/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubThreadId, githubThreadKey, githubTriggerRepository, githubPage, parseGithubThread, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository?: string }
export interface PullRef { repository: string; number: number }
const primaryOf = (ctx: Pick<SourceContext, 'deployment'>): string => {
  const deployment = ctx.deployment
  return deployment.repositories?.length ? deployment.repositories[0]! : deployment.repository
}
const repositoryOfPull = (ctx: Pick<SourceContext, 'deployment'>, pr: Pull): string => pr.repository ?? primaryOf(ctx)
/** Repository an existing ticket belongs to: its persisted execution repository, its origin trigger's repository, or primary. */
export const ticketRepository = (ctx: Pick<SourceContext, 'deployment' | 'tickets' | 'triggers'>, ticket: Ticket): string => {
  const primary = primaryOf(ctx)
  if (ticket.execution?.repository) return ticket.execution.repository
  const origin = ticket.origin ? ctx.triggers.get(ticket.origin.triggerId) : undefined
  return githubTriggerRepository(origin, primary)
}
/** Reads a PR in `repository` (primary by default), returning the repository alongside the PR so later binding never guesses from the number alone. */
export const readPull = async (ctx: Pick<SourceContext, 'commands' | 'deployment'>, number: number, signal?: AbortSignal, repository?: string): Promise<Pull> => {
  const target = repository ?? primaryOf(ctx)
  const commands = repository && typeof ctx.commands.withRepository === 'function' ? ctx.commands.withRepository(target) : ctx.commands
  return { ...await commands.withSignal(signal).api(PullSchema, `pulls/${number}`), number, repository: target }
}
/** Every followed PR of a ticket with its repository, optionally only the still-open ones; legacy `github:<number>` threads belong to primary. */
export const pullRefsOf = (ticket: Pick<Ticket, 'follows'>, primary: string, open = false): PullRef[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => {
    const parsed = parseGithubThread(item.thread, primary)
    return parsed?.number !== undefined ? [{ repository: parsed.repository, number: parsed.number }] : []
  })
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false, primary = ''): number[] =>
  pullRefsOf(ticket, primary, open).map(ref => ref.number)
export const pullOf = (ticket: Pick<Ticket, 'follows'>, primary = ''): number | undefined =>
  (pullRefsOf(ticket, primary, true).at(-1) ?? pullRefsOf(ticket, primary).at(-1))?.number
/** True when the PR was opened by the agent account from a branch in the PR's repository (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null; repository?: string },
  deployment: Pick<Deployment, 'github' | 'repository'> & { repositories?: string[] }): boolean =>
  sameName(pr.user.login, deployment.github.login)
  && sameName(pr.head?.repo?.full_name ?? '', pr.repository ?? deployment.repositories?.[0] ?? deployment.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on
 * the ticket's branch in the same repository, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const primary = primaryOf(ctx)
  const repository = repositoryOfPull(ctx, pr)
  const ticketRepo = ticketRepository(ctx, ticket)
  if (!sameName(ticketRepo, repository)) return `PR does not belong to this ticket: its repository is ${ticketRepo}, but the PR is in ${repository}`
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const sourceRepository = githubTriggerRepository(source, primary)
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number && sameName(sourceRepository, repository)
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => sameName(ticketRepository(ctx, item), repository)
    && pullRefsOf(item, primary, true).some(ref => sameName(ref.repository, repository) && ref.number === pr.number))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const followThread = githubThreadKey(repository, primary, pr.number)
  const follow = ticket.follows?.find(item => item.thread === followThread)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket in the same repository.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const primary = primaryOf(ctx)
  const repository = repositoryOfPull(ctx, pr)
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment)
      ? ctx.tickets.open().filter(ticket => sameName(ticketRepository(ctx, ticket), repository) && ticketBranch(ticket, pr.head.ref))
      : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => {
      const parsed = parseGithubThread(item.thread, primary)
      return parsed?.number === pr.number && sameName(parsed.repository, repository) && item.closed
    })
    const refs = ticket ? pullRefsOf(ticket, primary, true) : []
    if (ticket && (reopened || refs.every(ref => ref.number === pr.number && sameName(ref.repository, repository)))) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(githubThreadKey(repository, primary, pr.number), { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  const primary = primaryOf(ctx)
  const repository = repositoryOfPull(ctx, pr)
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: githubThreadId(repository, primary, pr.number) }, own)
    ctx.threads.patch(githubThreadKey(repository, primary, pr.number), { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it in the same repository, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  const primary = primaryOf(ctx)
  const repository = repositoryOfPull(ctx, pr)
  if (!ctx.tickets.open().some(ticket => sameName(ticketRepository(ctx, ticket), repository)
    && pullRefsOf(ticket, primary, true).some(ref => sameName(ref.repository, repository) && ref.number === pr.number))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: githubThreadId(repository, primary, pr.number) }, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). `primary` resolves legacy unqualified follow threads. The notice language
 * follows the ticket's source request: Chinese when it contains Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, primary: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).flatMap(item => {
    const parsed = parseGithubThread(item.thread, primary)
    return item.closed && parsed?.number !== undefined ? [{ item, repository: parsed.repository, number: parsed.number }] : []
  })
  const latest = (items: typeof follows) => items.sort((a, b) => b.item.closed!.at.localeCompare(a.item.closed!.at))[0]
  const follow = latest(follows.filter(entry => entry.item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { number, repository } = follow
  const url = githubPage(repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
