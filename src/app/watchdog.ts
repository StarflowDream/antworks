/**
 * Watchdog effect: the Runtime owner of the periodic read-only Watchdog tick. It reads durable Thread/Ticket/Question
 * state plus the Executor's read-only quiescence snapshot, and writes at most one watchdog.raised or watchdog.resolved
 * flow_fact per incident inside one transaction. It never calls TaskService, the outbox, retries, stops or settings:
 * recovery during observation is deliberately zero in v1 — suggestions are literal text for a person, never executed.
 */
import { FLOW_SUMMARY_MAX, type FlowFactInput } from '../core/index.ts'
import type { QuiescenceView } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import {
  scanWatchdog, watchdogIncidents, watchdogRaisedEventId, watchdogResolvedEventId,
  type WatchdogEvidence, type WatchdogFinding,
} from '../watchdog.ts'
import type { Store } from './store.ts'

export interface WatchdogHost {
  readonly store: Store
  /** The `watchdog` health entry; Runtime claims it and this effect reports ready/paused/error with the last tick time. */
  readonly health?: Pick<HealthEntry, 'set'>
  /** Read-only settlement snapshot (`DshExecutor.quiescence`); the only executor method the Watchdog ever calls. */
  quiescence(ticketIds: readonly string[]): Promise<QuiescenceView>
  configured(): boolean
  closing(): boolean
  now?: () => number
  /** Tick period in milliseconds (default 60s). */
  intervalMs?: number
  /** Passed to scanWatchdog; defaults to five minutes there. */
  staleMs?: number
  /** Passed to scanWatchdog; defaults to ten minutes there. */
  progressStaleMs?: number
  /** Passed to scanWatchdog; defaults to three failed reports there. */
  failureThreshold?: number
  /** Passed to scanWatchdog; defaults to six hours there. */
  failureWindowMs?: number
  /** Passed to scanWatchdog; defaults to thirty minutes there. */
  questionRemindMs?: number
  logger?: (message: string, error?: unknown) => void
}

export interface WatchdogTickSummary {
  skipped?: 'not_configured' | 'closing' | 'paused'
  /** Findings the pure scan produced in this tick (including ones already covered by another must notice). */
  findings: number
  /** New watchdog.raised facts written by this tick (idempotent replays do not count). */
  raised: number
  /** New watchdog.resolved facts written by this tick. */
  resolved: number
  /** Incidents this Watchdog instance currently holds as raised. */
  active: number
  error?: string
}

const MAX_ERROR_CHARS = 500
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS)

/** Deterministic one-line evidence text used inside the fact summary. */
function evidenceDigest(evidence: WatchdogEvidence): string {
  const parts: string[] = [`状态=${evidence.state}`]
  if (evidence.assignmentId !== undefined) parts.push(`assignment=${evidence.assignmentId}`)
  if (evidence.reportState !== undefined) parts.push(`report=${evidence.reportState}`)
  if (evidence.questionId !== undefined) parts.push(`question=${evidence.questionId}`)
  if (evidence.agent !== undefined) parts.push(`agent=${evidence.agent}`)
  if (evidence.at !== undefined) parts.push(`at=${evidence.at}`)
  if (evidence.elapsedMs !== undefined) parts.push(`已持续=${Math.round(evidence.elapsedMs / 1000)}s`)
  if (evidence.deliveryError !== undefined) parts.push(`error=${evidence.deliveryError.slice(0, 200)}`)
  if (evidence.failureCount !== undefined) parts.push(`失败次数=${evidence.failureCount}`)
  if (evidence.waitingOn?.length) parts.push(`waitingOn=${evidence.waitingOn.join(',')}`)
  if (evidence.checkedAt !== undefined) parts.push(`checked_at=${evidence.checkedAt}`)
  return parts.join('，')
}

/**
 * One periodic observer. `tick()` is serialized; a failure of one tick only sets the health entry to error and leaves
 * the active-incident memory and the flow log unchanged (the whole write runs in one Store exclusive transaction).
 */
export class Watchdog {
  private readonly store: Store
  private readonly health?: Pick<HealthEntry, 'set'>
  private readonly snapshot: (ticketIds: readonly string[]) => Promise<QuiescenceView>
  private readonly isConfigured: () => boolean
  private readonly isClosing: () => boolean
  private readonly nowMs: () => number
  private readonly intervalMs: number
  private readonly staleMs?: number
  private readonly progressStaleMs?: number
  private readonly failureThreshold?: number
  private readonly failureWindowMs?: number
  private readonly questionRemindMs?: number
  private readonly log: (message: string, error?: unknown) => void
  /** Incidents raised by this instance and not yet resolved, keyed by their stable evidence key. */
  private readonly active = new Map<string, WatchdogFinding>()
  private timer?: ReturnType<typeof setInterval>
  private started = false
  private stopped = false
  private current?: Promise<WatchdogTickSummary>

  constructor(host: WatchdogHost) {
    this.store = host.store
    this.health = host.health
    this.snapshot = host.quiescence
    this.isConfigured = host.configured
    this.isClosing = host.closing
    this.nowMs = host.now ?? (() => Date.now())
    this.intervalMs = host.intervalMs ?? 60_000
    this.staleMs = host.staleMs
    this.progressStaleMs = host.progressStaleMs
    this.failureThreshold = host.failureThreshold
    this.failureWindowMs = host.failureWindowMs
    this.questionRemindMs = host.questionRemindMs
    this.log = host.logger ?? (() => {})
  }

  private iso(): string { return new Date(this.nowMs()).toISOString() }

  /** Starts the periodic tick. It does not tick immediately; the first observation happens after one interval. */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.timer = setInterval(() => { void this.tick() }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Stops the timer and waits for an in-flight tick; a stopped Watchdog never ticks again. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    await this.current?.catch(() => undefined)
  }

  /** Runs one observation, coalescing concurrent callers into the tick already in flight. Never rejects. */
  tick(): Promise<WatchdogTickSummary> {
    if (this.current) return this.current
    const run = this.runTick().finally(() => { if (this.current === run) this.current = undefined })
    this.current = run
    return run
  }

  private async runTick(): Promise<WatchdogTickSummary> {
    const idle = (skipped?: WatchdogTickSummary['skipped']): WatchdogTickSummary =>
      ({ ...skipped !== undefined ? { skipped } : {}, findings: 0, raised: 0, resolved: 0, active: this.active.size })
    if (this.stopped || this.isClosing()) return idle('closing')
    if (!this.isConfigured()) return idle('not_configured')
    try {
      // Paused: produce no finding at all, and do not resolve the incidents already raised (resuming keeps them).
      if (this.store.settings().paused) {
        const at = this.iso()
        this.health?.set({ state: 'paused', detail: `Watchdog paused; nothing observed (last tick ${at})`, at })
        return idle('paused')
      }
      // Only an open ticket whose latest Assignment is running can be worker-lost; quiescence itself is read-only.
      const candidates = this.store.tickets.list().filter(ticket => !ticket.ended && ticket.assignments.at(-1)?.state === 'running')
      const before = new Map(candidates.map(ticket => [ticket.id, ticket.assignments.at(-1)!.id]))
      const snapshot = candidates.length ? await this.snapshot(candidates.map(ticket => ticket.id)) : undefined
      if (this.stopped || this.isClosing()) return idle('closing')
      const nowMs = this.nowMs()
      const tickets = this.store.tickets.list()
      const threads = this.store.threads.list()
      const questions = tickets.flatMap(ticket => this.store.questions.listByTicket(ticket.id))
      // Drop quiescence entries whose candidate Assignment changed while the snapshot was awaited (fail-conservative).
      const quiescence = snapshot === undefined ? undefined : {
        checked_at: snapshot.checked_at,
        tickets: snapshot.tickets.filter(entry => {
          const ticket = tickets.find(item => item.id === entry.ticket_id)
          const latest = ticket?.assignments.at(-1)
          return ticket !== undefined && !ticket.ended && latest?.state === 'running' && latest.id === before.get(ticket.id)
        }),
      }
      const findings = scanWatchdog({
        threads, tickets, questions, now: nowMs,
        ...this.staleMs !== undefined ? { staleMs: this.staleMs } : {},
        ...this.progressStaleMs !== undefined ? { progressStaleMs: this.progressStaleMs } : {},
        ...this.failureThreshold !== undefined ? { failureThreshold: this.failureThreshold } : {},
        ...this.failureWindowMs !== undefined ? { failureWindowMs: this.failureWindowMs } : {},
        ...this.questionRemindMs !== undefined ? { questionRemindMs: this.questionRemindMs } : {},
        ...quiescence !== undefined ? { quiescence } : {},
      })
      const current = new Map(watchdogIncidents(findings).map(finding => [finding.key, finding] as const))
      const toRaise = [...current.values()].filter(finding => !this.active.has(finding.key)).sort((a, b) => a.key.localeCompare(b.key))
      const toResolve = [...this.active.values()].filter(finding => !current.has(finding.key)).sort((a, b) => a.key.localeCompare(b.key))
      let raised = 0
      let resolved = 0
      if (toRaise.length || toResolve.length) {
        this.store.exclusive(() => {
          const at = this.iso()
          for (const finding of toRaise) {
            const input = this.raisedFact(finding, at)
            const existed = this.store.flow.get(input.event_id) !== undefined
            this.store.flow.append(input)
            if (!existed) raised++
          }
          for (const finding of toResolve) {
            const input = this.resolvedFact(finding, at)
            const existed = this.store.flow.get(input.event_id) !== undefined
            this.store.flow.append(input)
            if (!existed) resolved++
          }
        })
        for (const finding of toRaise) this.active.set(finding.key, finding)
        for (const finding of toResolve) this.active.delete(finding.key)
      }
      const at = this.iso()
      this.health?.set({ state: 'ready', detail: `Watchdog: ${findings.length} finding(s), ${this.active.size} active incident(s); last tick ${at}`, at })
      return { findings: findings.length, raised, resolved, active: this.active.size }
    } catch (error) {
      const at = this.iso()
      this.log('watchdog tick failed', error)
      this.health?.set({ state: 'error', detail: `Watchdog tick failed: ${errorText(error)} (last tick ${at})`, at })
      return { findings: 0, raised: 0, resolved: 0, active: this.active.size, error: errorText(error) }
    }
  }

  /** The must-wake fact for one wake-eligible finding; its event_id is the stable evidence key, so appends are idempotent. */
  private raisedFact(finding: WatchdogFinding, at: string): FlowFactInput {
    const ticket = this.store.tickets.get(finding.id)
    const evidence = finding.evidence
    const body = [`[watchdog/${finding.kind}]`, finding.summary, ...evidence !== undefined ? [`证据：${evidenceDigest(evidence)}`] : [],
      ...finding.suggestion !== undefined ? [finding.suggestion] : []].join(' ')
    const summary = body.length > FLOW_SUMMARY_MAX ? body.slice(0, FLOW_SUMMARY_MAX) : body
    return {
      event_id: watchdogRaisedEventId(finding),
      kind: 'watchdog.raised',
      occurred_at: at,
      ticket_id: finding.id,
      ...evidence?.assignmentId !== undefined ? { assignment_id: evidence.assignmentId } : {},
      state: evidence?.state ?? finding.kind,
      ...ticket !== undefined ? { title: ticket.title } : {},
      summary,
      ...summary.length < body.length ? { summary_truncated: true } : {},
      wake: 'must',
      priority: 'normal',
      coalesce_key: `watchdog:${finding.kind}:${finding.id}`,
      reason_code: finding.kind,
      payload: {
        rule: finding.kind,
        incident_key: finding.key,
        severity: finding.severity,
        ...evidence !== undefined ? { evidence } : {},
        ...finding.suggestion !== undefined ? { suggestion: finding.suggestion } : {},
      },
    }
  }

  /** The quiet fact that retires one incident; `supersedes` names the raised fact it closes. */
  private resolvedFact(finding: WatchdogFinding, at: string): FlowFactInput {
    const ticket = this.store.tickets.get(finding.id)
    const reason = ticket?.ended ? 'ticket_ended' : 'condition_cleared'
    return {
      event_id: watchdogResolvedEventId(finding),
      kind: 'watchdog.resolved',
      occurred_at: at,
      ticket_id: finding.id,
      ...finding.evidence?.assignmentId !== undefined ? { assignment_id: finding.evidence.assignmentId } : {},
      state: 'resolved',
      wake: 'quiet',
      priority: 'normal',
      coalesce_key: `watchdog:${finding.kind}:${finding.id}`,
      reason_code: reason,
      supersedes: [watchdogRaisedEventId(finding)],
      payload: { rule: finding.kind, incident_key: finding.key, reason },
    }
  }
}
