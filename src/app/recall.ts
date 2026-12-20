/**
 * Ticket recall v1: conclusions of completed or merged tickets as deterministic Honeykeep long-term memories, the
 * retrying writer effect fed by terminal flow facts, and the read-only keyword search behind the `recall/<query>` resource.
 * Only substantive results are remembered (never progress logs); the ticket id is the stable key and Honeykeep's
 * content dedupe catches a crash between a successful write and its local marker.
 */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { reasonText, type Decision, type Ticket } from '../core/index.ts'
import type { HealthEntry } from '../infra/health.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

/** The Honeykeep project under which ticket conclusions live; `recall/<query>` searches only this project. */
export const RECALL_PROJECT = 'superagent-tickets'
/** Honeykeep module the live sink imports; `DSH_HONEYKEEP_MEMORY_MODULE` overrides this path. */
export const RECALL_DEFAULT_MODULE = 'D:/Documents/deepseek-harness/dsh-own/honeykeep/lib/memory.mjs'
/** Longest result summary kept in one memory, in characters; a longer one ends with an ellipsis. */
export const RECALL_SUMMARY_MAX = 600
const TITLE_MAX = 80
const EXCERPT_MAX = 240
/** Shorter latest summaries are acknowledgements, not conclusions, and are not remembered. */
const MIN_SUMMARY_CHARS = 8
const MAX_KEYWORDS = 13
const MAX_ERROR_CHARS = 500
const ELLIPSIS = '…'

/** Evidence carried by a ticket memory: the ticket aggregate is observed state, not a person's quote. */
export interface RecallEvidence { kind: 'session'; pointer: string; excerpt: string }

/** The deterministic memory a concluded ticket produces; equal tickets give equal drafts, so Honeykeep dedupes replays. */
export interface TicketRecallDraft {
  ticketId: string
  outcome: 'completed' | 'merged'
  /** Memory title, `工单结论：<ticket title>`. */
  title: string
  /** Memory body: outcome, result summary, decision reason, repository/PR and resolvable pointers. */
  content: string
  keywords: string[]
  /** The report the conclusion came from, in the same shape as TaskService's report id. */
  reportId: string
  evidence: RecallEvidence
  /** The worker Session whose ready report ended the ticket, `worker-<ticket id>`. */
  sourceSession: string
}

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()
/** Clip to `max` characters (code points); a clipped value ends with an ellipsis inside that budget. */
function clip(value: string, max: number): string {
  const chars = [...value]
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}${ELLIPSIS}` : value
}

interface PullRef { repository?: string; number: number }
/** Pull requests among the followed Threads, from `github:<number>` or `github:<repository>:<number>`. */
function pullRefs(ticket: Ticket): PullRef[] {
  const primary = ticket.execution?.repository?.trim()
  const refs: PullRef[] = []
  const seen = new Set<string>()
  for (const follow of ticket.follows ?? []) {
    if (!follow.thread.startsWith('github:')) continue
    const match = /^(?:(.+):)?(\d+)$/.exec(follow.thread.slice('github:'.length))
    if (!match) continue
    const number = Number(match[2])
    if (!Number.isSafeInteger(number)) continue
    const repository = match[1]?.trim() || primary
    const id = `${repository ?? ''}#${number}`
    if (seen.has(id)) continue
    seen.add(id)
    refs.push(repository ? { repository, number } : { number })
  }
  return refs
}

/** Stable, deduplicated keywords (at most 13): ticket id, outcome, repository, title tokens, sources and PRs. */
function recallKeywords(ticket: Ticket, outcome: string, decision: Decision | undefined): string[] {
  const keywords: string[] = []
  const add = (value: string | undefined, max = 60): void => {
    const clean = oneLine(value ?? '')
    if (!clean || keywords.length >= MAX_KEYWORDS) return
    const keyword = clip(clean, max)
    if (keywords.some(existing => existing.toLowerCase() === keyword.toLowerCase())) return
    keywords.push(keyword)
  }
  add(ticket.id)
  add(outcome)
  add(ticket.execution?.repository)
  const title = oneLine(ticket.title)
  const tokens = title.split(/[\s,，。;；:：、/\\|()（）\[\]【】"'“”‘’!?！？#]+/u).filter(token => [...token].length >= 2)
  let added = 0
  for (const token of tokens) {
    if (added >= 3) break
    const before = keywords.length
    add(token, 60)
    if (keywords.length > before) added++
  }
  add(title, TITLE_MAX)
  for (const channel of ticket.channels ?? []) add(channel.source, 32)
  const pulls = pullRefs(ticket)
  for (const ref of pulls) add(ref.repository ? `${ref.repository}#${ref.number}` : `#${ref.number}`, 60)
  for (const ref of pulls) add(`#${ref.number}`, 16)
  if (decision?.kind) add(decision.kind, 24)
  return keywords
}

/**
 * The memory draft for a ticket that ended with a substantive ready result, or undefined for everything else
 * (open tickets, dropped/stopped/closed outcomes, a latest report that is not `ready`, or a summary too short to
 * be a conclusion). Pure and deterministic: it reads the ticket and its acceptance Decision, never the clock.
 */
export function ticketRecallDraft(ticket: Ticket, decision?: Decision): TicketRecallDraft | undefined {
  const ended = ticket.ended
  if (!ended) return undefined
  const outcome = ended.outcome
  if (outcome !== 'completed' && outcome !== 'merged') return undefined
  const assignment = ticket.assignments.findLast(item => item.report !== undefined)
  const report = assignment?.report
  if (!assignment || !report || report.state !== 'ready') return undefined
  const summary = oneLine(String(report.summary ?? ''))
  if ([...summary].length < MIN_SUMMARY_CHARS || !/[\p{L}\p{N}]/u.test(summary)) return undefined
  // A Decision supplied for another ticket never lends its reason to this one.
  const accepted = decision && (!decision.ticketId || decision.ticketId === ticket.id) ? decision : undefined
  const result = clip(summary, RECALL_SUMMARY_MAX)
  const rawTitle = oneLine(ticket.title) || ticket.id
  const title = `工单结论：${clip(rawTitle, TITLE_MAX)}`
  const repository = ticket.execution?.repository?.trim()
  const pulls = pullRefs(ticket)
  const follows = ticket.follows ?? []
  const reportId = `report:${ticket.id}:${assignment.id}:${report.at}:${report.state}`
  const pointers = [`ticket/${ticket.id}`, `ticket/${ticket.id}/result`, `ticket/${ticket.id}/transcript`, `ticket/${ticket.id}/report/${assignment.id}`]
  if (ticket.origin?.triggerId) pointers.push(`trigger/${ticket.origin.triggerId}`)
  const decisionId = accepted?.id ?? ticket.decisionId
  if (decisionId) pointers.push(`decision/${decisionId}`)
  pointers.push(`superagent:ticket/${ticket.id}`)
  const lines = [`工单结论：${outcome} · ticket ${ticket.id}`, `标题：${rawTitle}`, `结果摘要：${result}`]
  if (accepted) {
    const why = oneLine(reasonText(accepted.reason))
    lines.push(`决定理由：${accepted.kind}${why ? ` — ${why}` : ''}（decision/${accepted.id}）`)
  }
  const endParts = [`outcome=${outcome}`, `by=${ended.by}`, `at=${ended.at}`]
  if (ended.reason) endParts.push(`reason=${oneLine(ended.reason)}`)
  lines.push(`结束：${endParts.join('，')}`)
  if (repository) lines.push(`仓库：${repository}`)
  if (pulls.length) lines.push(`PR：${pulls.map(ref => ref.repository ? `${ref.repository}#${ref.number}` : `#${ref.number}`).join('、')}`)
  if (follows.length) lines.push(`关注：${follows.map(follow => `${follow.thread}${follow.closed ? `（${follow.closed.outcome}）` : ''}`).join('、')}`)
  lines.push(`指针：${pointers.join(' · ')}`)
  lines.push(`report_id：${reportId}`)
  return {
    ticketId: ticket.id, outcome, title, content: lines.join('\n'), keywords: recallKeywords(ticket, outcome, accepted), reportId,
    evidence: { kind: 'session', pointer: `superagent:ticket/${ticket.id}`, excerpt: clip(result, EXCERPT_MAX) },
    sourceSession: `worker-${ticket.id}`,
  }
}

/** One Honeykeep row returned by `searchMemories`; only the fields a recall card reads are typed. */
export interface RecallMemoryRow {
  id: string
  title?: string | null
  content?: string | null
  keywords?: string[] | null
  updated_at?: number | null
  freshness?: string | null
  score?: number | null
}
/** The compact card `recall/<query>` returns for one remembered ticket conclusion. */
export interface RecallCard {
  memory_id: string
  ticket_id: string | null
  title: string
  outcome: string | null
  summary: string
  decision: string | null
  pointers: string[]
  report_id: string | null
  updated_at: number | null
  freshness: string | null
}

/** Parse a stored ticket memory into a compact card; a row of another shape falls back to its title and text. */
export function recallCard(row: RecallMemoryRow): RecallCard {
  const content = String(row.content ?? '')
  const lines = content.split('\n')
  const field = (name: string): string | undefined => {
    const prefix = `${name}：`
    const line = lines.find(item => item.startsWith(prefix))
    return line?.slice(prefix.length)
  }
  const header = /^工单结论：([a-z]+) · ticket (\S+)$/.exec(lines[0] ?? '')
  const pointers = (field('指针') ?? '').split(' · ').map(part => part.trim()).filter(Boolean)
  return {
    memory_id: row.id,
    ticket_id: header?.[2] ?? null,
    title: field('标题') ?? String(row.title ?? '').replace(/^工单结论：/, ''),
    outcome: header?.[1] ?? null,
    summary: field('结果摘要') ?? clip(oneLine(content), RECALL_SUMMARY_MAX),
    decision: field('决定理由') ?? null,
    pointers,
    report_id: field('report_id') ?? null,
    updated_at: typeof row.updated_at === 'number' ? row.updated_at : null,
    freshness: row.freshness ?? null,
  }
}

/** Writes one deterministic ticket draft to Honeykeep; a throw (missing module, bad DB) keeps the ticket pending. */
export type RecallSink = (draft: TicketRecallDraft) => Promise<unknown> | unknown

/** `DSH_HONEYKEEP_MEMORY_MODULE`, else the Honeykeep checkout this machine installs. */
export function recallModulePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HONEYKEEP_MEMORY_MODULE?.trim() || RECALL_DEFAULT_MODULE
}
/** `HONEYKEEP_DB` (or the compatible `MEMORY_DB`), else undefined so Honeykeep resolves its own default DB. */
export function recallDbFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.HONEYKEEP_DB?.trim() || env.MEMORY_DB?.trim() || undefined
}

interface HoneykeepMemoryModule {
  rememberMemory(input: Record<string, unknown>): unknown
  searchMemories(query: string, options?: Record<string, unknown>, dbFile?: string): RecallMemoryRow[]
}
async function loadRecallModule(modulePath: string): Promise<HoneykeepMemoryModule> {
  const target = modulePath.startsWith('file:') ? modulePath : pathToFileURL(resolve(modulePath)).href
  return await import(target) as HoneykeepMemoryModule
}

/**
 * The live Honeykeep sink: imports the memory module dynamically (its CLI has no evidence/title/provenance flags) and
 * calls `rememberMemory` with observed evidence and the project's fixed identity. The environment is read per write,
 * so `HONEYKEEP_DB` and `DSH_HONEYKEEP_MEMORY_MODULE` redirect it without rebuilding the Runtime.
 */
export function liveRecallSink(options: { env?: NodeJS.ProcessEnv } = {}): RecallSink {
  return async draft => {
    const env = options.env ?? process.env
    const memory = await loadRecallModule(recallModulePath(env))
    const dbFile = recallDbFile(env)
    return memory.rememberMemory({
      level: 'project', project: RECALL_PROJECT, subcategory: 'overview', title: draft.title, content: draft.content,
      keywords: draft.keywords, importance: 2, provenance: 'observed', evidence: [draft.evidence], sourceSession: draft.sourceSession,
      ...(dbFile ? { dbFile } : {}),
    })
  }
}

/** Keyword search over the `superagent-tickets` project only; non-current (archived/stale/refuted/expired) rows are excluded by Honeykeep. */
export async function searchTicketRecall(query: string, options: { k?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RecallCard[]> {
  const text = query.trim()
  if (!text) return []
  const env = options.env ?? process.env
  const memory = await loadRecallModule(recallModulePath(env))
  const rows = memory.searchMemories(text, { project: RECALL_PROJECT, level: 'project', k: options.k ?? 500 }, recallDbFile(env))
  return Array.isArray(rows) ? rows.map(row => recallCard(row)) : []
}

/** Test seam for the `recall/` resource: a Runtime supplies the live search, while a unit test may supply a fake reader. */
export type RecallReader = (query: string) => Promise<RecallCard[]>

export interface RecallHost {
  readonly store: Store
  /** The `recall` health entry; Runtime claims it and this effect reports ready/paused/error with the last tick time. */
  readonly health?: Pick<HealthEntry, 'set'>
  readonly sink: RecallSink
  configured(): boolean
  closing(): boolean
  now?: () => number
  /** Tick period in milliseconds (default 15s). */
  intervalMs?: number
  logger?: (message: string, error?: unknown) => void
}

export interface RecallTickSummary {
  skipped?: 'not_configured' | 'closing' | 'paused'
  /** Tickets whose conclusion was written by this tick. */
  written: number
  /** Tickets whose sink write failed in this tick; they stay pending for the next tick. */
  failed: number
  /** Total tickets this effect has remembered (the persisted marker count). */
  remembered: number
  error?: string
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS)

/**
 * The ticket recall writer effect. Each tick consumes `task.completed` / `task.merged` flow facts from a persisted
 * cursor, builds the pure draft from the ticket and its acceptance Decision, and calls the injected sink at most once
 * per ticket (persisted KV marker). A failed write leaves the cursor before that fact and reports health=error; the next
 * tick retries it. A ticket without a substantive ready result is skipped, not remembered. A stopped, closing,
 * unconfigured or paused Runtime never writes.
 */
export class Recall {
  private readonly store: Store
  private readonly health?: Pick<HealthEntry, 'set'>
  private readonly sink: RecallSink
  private readonly isConfigured: () => boolean
  private readonly isClosing: () => boolean
  private readonly nowMs: () => number
  private readonly intervalMs: number
  private readonly log: (message: string, error?: unknown) => void
  private cursor?: number
  private done?: Set<string>
  private lastWriteAt?: string
  private timer?: ReturnType<typeof setInterval>
  private started = false
  private stopped = false
  private current?: Promise<RecallTickSummary>

  constructor(host: RecallHost) {
    this.store = host.store
    this.health = host.health
    this.sink = host.sink
    this.isConfigured = host.configured
    this.isClosing = host.closing
    this.nowMs = host.now ?? (() => Date.now())
    this.intervalMs = host.intervalMs ?? 15_000
    this.log = host.logger ?? (() => {})
    // First run starts from the end of the fact log: historical tickets (mostly probes and duty logs) are not
    // backfilled into Honeykeep; a ticket that concludes after this point is remembered on the next tick.
    const savedCursor = this.store.get(KV.runtime.recallCursor)
    if (typeof savedCursor === 'number' && Number.isInteger(savedCursor) && savedCursor >= 0) this.cursor = savedCursor
    else {
      const row = this.store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM flow_fact').get() as { m?: number } | undefined
      this.cursor = Number(row?.m ?? 0)
      this.store.set(KV.runtime.recallCursor, this.cursor)
    }
  }

  private iso(): string { return new Date(this.nowMs()).toISOString() }

  /** Starts the periodic tick; the first tick happens after one interval, or earlier when called directly. */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.timer = setInterval(() => { void this.tick() }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Stops the timer and waits for an in-flight tick; a stopped Recall never ticks again. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    await this.current?.catch(() => undefined)
  }

  /** Runs one tick, coalescing concurrent callers into the tick already in flight. Never rejects. */
  tick(): Promise<RecallTickSummary> {
    if (this.current) return this.current
    const run = this.runTick().finally(() => { if (this.current === run) this.current = undefined })
    this.current = run
    return run
  }

  private loadState(): void {
    if (this.done === undefined) {
      const saved = this.store.get(KV.runtime.recallDone)
      this.done = new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [])
    }
    if (this.lastWriteAt === undefined) {
      const saved = this.store.get(KV.runtime.recallLastWriteAt)
      this.lastWriteAt = typeof saved === 'string' ? saved : ''
    }
  }

  private async runTick(): Promise<RecallTickSummary> {
    const idle = (skipped?: RecallTickSummary['skipped']): RecallTickSummary =>
      ({ ...skipped !== undefined ? { skipped } : {}, written: 0, failed: 0, remembered: this.done?.size ?? 0 })
    if (this.stopped || this.isClosing()) return idle('closing')
    if (!this.isConfigured()) return idle('not_configured')
    let written = 0
    try {
      this.loadState()
      const done = this.done!
      if (this.store.settings().paused) {
        const at = this.iso()
        this.health?.set({ state: 'paused', detail: `Recall paused; nothing remembered (last tick ${at})`, at })
        return idle('paused')
      }
      let cursor = this.cursor!
      // Persist only up to the last fact fully handled; a failing fact stays pending for the next tick.
      const saveCursor = (): void => {
        if (this.cursor !== cursor) { this.cursor = cursor; this.store.set(KV.runtime.recallCursor, cursor) }
      }
      let more = true
      while (more) {
        if (this.stopped || this.isClosing()) { saveCursor(); return { skipped: 'closing', written, failed: 0, remembered: done.size } }
        const facts = this.store.flow.listAfter(cursor, 200)
        for (const fact of facts) {
          if (fact.kind === 'task.completed' || fact.kind === 'task.merged') {
            const ticketId = fact.ticket_id
            if (ticketId && !done.has(ticketId)) {
              const ticket = this.store.tickets.get(ticketId)
              const decision = ticket ? this.store.decisions.get(ticket.decisionId) : undefined
              const draft = ticket ? ticketRecallDraft(ticket, decision) : undefined
              if (draft) {
                try {
                  await this.sink(draft)
                } catch (error) {
                  saveCursor()
                  const at = this.iso()
                  const message = errorText(error)
                  this.log(`recall write failed for ticket ${ticketId}`, error)
                  this.health?.set({ state: 'error', detail: `Recall tick failed: ${message} (ticket ${ticketId}, last tick ${at})`, at })
                  return { written, failed: 1, remembered: done.size, error: message }
                }
                written++
                done.add(ticketId)
                this.lastWriteAt = this.iso()
                // The ticket marker comes before the cursor: a crash between them re-runs the same deterministic draft,
                // which Honeykeep merges by content instead of adding a second memory.
                this.store.set(KV.runtime.recallDone, [...done])
                this.store.set(KV.runtime.recallLastWriteAt, this.lastWriteAt)
              }
            }
          }
          cursor = fact.seq
          saveCursor()
        }
        more = facts.length === 200
      }
      saveCursor()
      const at = this.iso()
      this.health?.set({ state: 'ready', detail: `Recall: ${done.size} ticket conclusion(s) remembered, last write ${this.lastWriteAt || 'never'}; last tick ${at}`, at })
      return { written, failed: 0, remembered: done.size }
    } catch (error) {
      const at = this.iso()
      const message = errorText(error)
      this.log('recall tick failed', error)
      this.health?.set({ state: 'error', detail: `Recall tick failed: ${message} (last tick ${at})`, at })
      return { written, failed: 1, remembered: this.done?.size ?? 0, error: message }
    }
  }
}
