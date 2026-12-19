/** Normalizes GitHub issues, pull requests, comments, reviews, and CI transitions into domain Triggers, and owns repository-qualified GitHub identities. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { KV, type Key } from '../kv.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'github'
const REPOSITORY = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
/** Configured GitHub repositories of a deployment; a legacy single-repository deployment yields its one repository. */
export const githubRepositoriesOf = (deployment: { repository?: string; repositories?: readonly string[] } | undefined): string[] =>
  deployment?.repositories?.length ? [...deployment.repositories] : deployment?.repository ? [deployment.repository] : []
/** The primary (first) configured repository; legacy keys and threads without a repository belong to it. */
export const githubPrimary = (deployment: { repository?: string; repositories?: readonly string[] } | undefined): string => githubRepositoriesOf(deployment)[0] ?? ''
/** True when `repository` is the primary repository and therefore uses legacy, unqualified GitHub identities. */
export const githubIsPrimary = (repository: string | undefined, primary: string): boolean => !repository || sameName(repository, primary)
/** ThreadRef id for an Issue or PR; primary keeps the legacy bare number, others are `<owner>/<name>:<number>`. */
export const githubThreadId = (repository: string | undefined, primary: string, number: number): string =>
  githubIsPrimary(repository, primary) ? String(number) : `${repository}:${number}`
/** ThreadRef id for a default-branch CI thread; primary keeps `ci:<branch>`, others are `<owner>/<name>:ci:<branch>`. */
export const githubCiThreadId = (repository: string | undefined, primary: string, branch: string): string =>
  githubIsPrimary(repository, primary) ? `ci:${branch}` : `${repository}:ci:${branch}`
/** Full domain thread key for an Issue or PR. */
export const githubThreadKey = (repository: string | undefined, primary: string, number: number): string =>
  `${SOURCE}:${githubThreadId(repository, primary, number)}`
/** Full domain thread key for a default-branch CI thread. */
export const githubCiThreadKey = (repository: string | undefined, primary: string, branch: string): string =>
  `${SOURCE}:${githubCiThreadId(repository, primary, branch)}`
export interface GithubParsedThread { repository: string; number?: number; branch?: string; ci?: true }
/**
 * Parses a GitHub thread key or ThreadRef id. A legacy bare number or `ci:<branch>` belongs to the primary repository;
 * `<owner>/<name>:<number>` and `<owner>/<name>:ci:<branch>` name a secondary repository. Repository names cannot contain
 * a colon and Git ref names cannot contain one either, so the marker is unambiguous.
 */
export function parseGithubThread(threadKeyOrId: string, primary: string): GithubParsedThread | undefined {
  const id = threadKeyOrId.startsWith(`${SOURCE}:`) ? threadKeyOrId.slice(SOURCE.length + 1) : threadKeyOrId
  const ci = new RegExp(`^(${REPOSITORY}):ci:(.+)$`).exec(id)
  if (ci) return { repository: ci[1]!, ci: true, branch: ci[2]! }
  if (id.startsWith('ci:')) return { repository: primary, ci: true, branch: id.slice(3) }
  const qualified = new RegExp(`^(${REPOSITORY}):(\\d+)$`).exec(id)
  if (qualified) return { repository: qualified[1]!, number: Number(qualified[2]) }
  if (/^\d+$/.test(id)) return { repository: primary, number: Number(id) }
  return undefined
}
/** Repository an existing GitHub trigger belongs to; legacy triggers without repository meta belong to primary. */
export const githubTriggerRepository = (trigger: { meta?: Record<string, unknown> } | undefined, primary: string): string =>
  typeof trigger?.meta?.repository === 'string' && trigger.meta.repository ? trigger.meta.repository : primary
/** Repository-scoped KV keys; primary keeps every legacy key so existing state and single-repository tests are unchanged. */
export const githubState = {
  cursor: (repository: string, primary: string, number: number): Key<string> =>
    KV.github.cursor(githubIsPrimary(repository, primary) ? number : `${repository}:${number}`),
  ci: (repository: string, primary: string, number: number): Key<{ fingerprint: string; revision: number }> =>
    KV.github.ci(githubIsPrimary(repository, primary) ? number : `${repository}:${number}`),
  stream: (repository: string, primary: string, stream: string): Key<{ since: string; started: Record<string, string>; etag?: string }> =>
    KV.github.stream(githubIsPrimary(repository, primary) ? stream : `${repository}:${stream}`),
  branchCi: (repository: string, primary: string): Key<{ branch?: string; failures?: string[]; revision: number }> =>
    githubIsPrimary(repository, primary) ? KV.github.branchCi : KV.github.branchCiByRepo(repository),
  retry: (repository: string, primary: string, number: number): string =>
    githubIsPrimary(repository, primary) ? String(number) : `${repository}#${number}`,
}
/** GitHub reply address: issue/PR conversation, or a review thread when `url` points at a discussion comment. */
export const githubChannel = (number: number, url?: string, repository?: string, primary = repository ?? ''): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${repository ? githubThreadId(repository, primary, number) : number}`,
    address: { number: String(number), ...(url ? { url } : {}), ...(repository ? { repository } : {}) } })
export const githubPage = (repository: string, number: number, pr = false): string =>
  `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
/** Parses a web or API URL for an Issue, PR, or review comment in one of `repositories`; returns undefined for other URLs or repositories. */
export function githubAddress(url: string, repositories: string): { number: number; pr: boolean; discussion?: number } | undefined
export function githubAddress(url: string, repositories: readonly string[]): { repository: string; number: number; pr: boolean; discussion?: number } | undefined
export function githubAddress(url: string, repositories: string | readonly string[]): { repository?: string; number: number; pr: boolean; discussion?: number } | undefined {
  const allowed = typeof repositories === 'string' ? [repositories] : repositories
  const address = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)\/(issues|pulls?)\/(\d+)\/?(?:#discussion_r(\d+)|#[\w-]*)?$/i
  const match = address.exec(url)
  if (!match) return undefined
  const repository = allowed.find(name => sameName(name, match[1]!))
  if (!repository) return undefined
  const found = { number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues', ...match[4] ? { discussion: Number(match[4]) } : {} }
  return typeof repositories === 'string' ? found : { repository, ...found }
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
/** A PR or review comment target; `repository`/`primary` let a source tag its triggers and choose the qualified thread id. */
export interface PullRef { number: number; isPr: boolean; url?: string; prAuthor?: string; repository?: string; primary?: string }
/** Builds trigger metadata carrying the canonical repository for new multi-repository triggers; legacy calls without a repository keep the old shape. */
const repositoryMeta = (repository: string | undefined): { repository?: string } => repository ? { repository } : {}
/** The trailing key arguments that qualify trigger IDs only for secondary repositories; primary keeps legacy IDs. */
export const repositoryKey = (repository: string | undefined, primary: string | undefined): string[] =>
  repository && primary && !sameName(repository, primary) ? [repository] : []
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GithubComment, ref: PullRef, kind: 'conversation' | 'inline' | 'review', agent: string): Trigger {
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  const repository = ref.repository
  const primary = ref.primary ?? repository ?? ''
  const repoPart = repositoryKey(repository, primary)
  const fallback = repository && repoPart.length ? `github:${repository}:${ref.number}` : `github:${ref.number}`
  const id = key('github-comment', comment.html_url ?? fallback, String(comment.id), version, ...repoPart)
  return { id, source: SOURCE, threads: [{ source: SOURCE, id: repository ? githubThreadId(repository, primary, ref.number) : String(ref.number) }], ...author(comment.user, agent), at,
    text: commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(ref.number, comment.html_url ?? undefined, repository, primary),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { number: ref.number, isPr: ref.isPr, ...repositoryMeta(repository), ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/**
 * Builds the trigger for a newly opened Issue's title and body.
 * The ID is the same as when Issue bodies were stored previously, so already-stored bodies are not ingested again.
 */
export function issueTrigger(issue: Opened, agent: string, repository?: string, primary = repository ?? ''): Trigger {
  const body = issue.body ?? ''
  return { id: key('github-issue', ...repositoryKey(repository, primary), String(issue.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: repository ? githubThreadId(repository, primary, issue.number) : String(issue.number) }], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(issue.number, issue.html_url, repository, primary), url: issue.html_url,
    meta: { number: issue.number, isPr: false, ...repositoryMeta(repository), kind: 'issue' } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence in GitHub and never collide, so this reuses `issueTrigger`'s `github-issue` ID format.
 */
export function pullTrigger(pull: Opened, agent: string, repository?: string, primary = repository ?? ''): Trigger {
  return { ...issueTrigger(pull, agent, repository, primary), meta: { number: pull.number, isPr: true, ...repositoryMeta(repository), prAuthor: pull.user.login, kind: 'pull' } }
}
/** Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string, repository?: string, primary = repository ?? ''): Trigger {
  return { id: key('github-ci', ...repositoryKey(repository, primary), `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: repository ? githubCiThreadId(repository, primary, branch) : `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha, revision, ...repositoryMeta(repository) } }
}
export function ciTrigger(pr: { number: number; html_url: string; user: { login: string } }, revision: number, summary: string, repository?: string, primary = repository ?? ''): Trigger {
  return { id: key('github-ci', ...repositoryKey(repository, primary), String(pr.number), String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: repository ? githubThreadId(repository, primary, pr.number) : String(pr.number) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.number, undefined, repository, primary), url: pr.html_url,
    meta: { number: pr.number, isPr: true, ...repositoryMeta(repository), prAuthor: pr.user.login, ci: true, revision } }
}
