/**
 * FrontBridge: the only owner of `notice`, `wake` and `bridge_cursor` (and therefore the only exit for waking or
 * notifying the human-facing conversation window). Domain transactions append `flow_fact`; this module folds those
 * facts in its own transaction and pumps one pointer digest through the host AgentDelivery queue path when the front
 * Agent is idle. It never writes domain state, never talks to the dispatcher window, and never trusts a stale notice:
 * every delivery re-reads the current Ticket/Question domain state first.
 */
import { randomUUID } from 'node:crypto'
import {
  isTerminalQuestionStatus,
  latestAssignment,
  liveTicket,
  type BridgeCursorRecord,
  type FlowFact,
  type FlowFactPriority,
  type NoticeRecord,
  type NoticeState,
  type QuestionRecord,
  type WakeNoticeRevision,
  type WakeRecord,
  type WakeStatus,
  type Ticket,
} from '../core/index.ts'
import type { HealthEntry } from '../infra/health.ts'
import type { Store } from './store.ts'
import { watchdogProgressActivityAt } from '../watchdog.ts'

/** The single logical consumer of FrontBridge notices; it is independent of any front Session id. */
export const FRONT_CONSUMER = 'front'
const ACTIVE_WAKE: ReadonlySet<WakeStatus> = new Set(['scheduled', 'delivering', 'queued_host', 'failed'])
const TERMINAL_NOTICE: ReadonlySet<string> = new Set(['resolved', 'superseded', 'cancelled', 'expired'])
const TERMINAL_FACT: ReadonlySet<string> = new Set(['task.completed', 'task.merged', 'task.stopped', 'task.cancelled', 'task.dropped'])
const TERMINAL_KIND_BY_OUTCOME: Record<string, string> = {
  completed: 'task.completed', merged: 'task.merged', closed: 'task.cancelled', dropped: 'task.dropped', stopped: 'task.stopped',
}
const REPORT_STATE_BY_KIND: Record<string, string> = {
  'task.ready': 'ready', 'task.blocked': 'blocked', 'task.failed': 'failed',
}
const PRIORITY_RANK: Record<FlowFactPriority, number> = { low: 1, normal: 2, urgent: 3 }
const STATE_LABEL: Record<string, string> = {
  ready: '待后续结果（ready）', blocked: '被阻塞，需要你处理（blocked）', failed: '失败，需要你处理（failed）',
  dropped: '已放弃（dropped）', completed: '已完成（completed）', merged: '已合并（merged）', stopped: '已停止（stopped）',
  cancelled: '已取消（cancelled）', closed: '已关闭（closed）', accepted: '已接受（accepted）',
}
const PREVIEW_CHARS = 200
const MAX_ERROR_CHARS = 500

/** What the real Runtime adapter sees for the human-facing Agent. `status` is the host's `idle | running`. */
export interface FrontTarget {
  readonly sessionId: string
  readonly status: string
}

export interface FrontSendInput {
  /** Request id passed to AgentDelivery; the host message id is `dsh-superagent:<requestId>`. */
  readonly requestId: string
  readonly text: string
}

/**
 * Host seam used by FrontBridge. The real implementation in Runtime reads `ctx.agents.get(frontSessionId)`, checks
 * `agent.status`, sends through the Sessions' shared AgentDelivery in queue mode and reports consumption only from
 * the host's `user/message` history. A fake adapter can script every transition deterministically in tests.
 */
export interface FrontBridgeAdapter {
  /** The current front Agent (id and host status), or undefined when no configured front Agent is loaded. */
  target(): FrontTarget | undefined | Promise<FrontTarget | undefined>
  /**
   * Sends one digest to the front Agent. Returns `accepted` only after the host accepted the message and the
   * persistence flush completed; `busy`/`unavailable` mean no message was handed to the host. May throw for a
   * failed host attempt (the Bridge retries the same wake id with backoff).
   */
  send(target: FrontTarget, input: FrontSendInput): Promise<'accepted' | 'busy' | 'unavailable'>
  /** `consumed` only after a host `user/message` with the matching flow message id; `pending` for inbox; else `absent`. */
  messageState(target: FrontTarget, requestId: string): Promise<'consumed' | 'pending' | 'absent'>
  /** Optional host event subscription (agent status/created, user/message) used to kick the pump. */
  subscribe?(listener: () => void): () => void
}

export interface FrontBridgeOptions {
  store: Store
  adapter: FrontBridgeAdapter
  /** The `front` health entry; the Bridge claims it in Runtime and reports waiting/dead/front_unavailable here. */
  health?: Pick<HealthEntry, 'set'>
  now?: () => number
  consumerId?: string
  /** Identifies this pump instance in a wake lease so an expired lease takeover cannot be overwritten by the old pump. */
  ownerId?: string
  leaseMs?: number
  queuedTimeoutMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  maxAttempts?: number
  deadCooldownMs?: number
  maxDigestEntries?: number
  pollIntervalMs?: number
  logger?: (message: string, error?: unknown) => void
}

export interface FoldSummary { processed: number; lastSeq: number }
export interface PumpSummary { delivered: number; consumed: number }

type NoticeLiveness =
  | { live: true; ticket: Ticket; question: QuestionRecord; report?: undefined }
  | { live: true; ticket: Ticket; question?: undefined; report?: { state: string; summary: string; at: string } }
  | { live: false; nextState: NoticeState; reason: string }

/**
 * Revalidates a notice pointer against the current domain truth (the Store's Ticket and Question rows, never the
 * notice). Shared with TaskService.inbox so the inbox's `live` verdict and the Bridge's delivery check are the same
 * rule. Returns the current ticket/question/report when live, or the next notice state and the reason when stale.
 */
export function noticeLiveness(store: Pick<Store, 'tickets' | 'questions'>, notice: NoticeRecord): NoticeLiveness {
  const ticket = notice.ticket_id ? store.tickets.get(notice.ticket_id) : undefined
  if (!ticket) return { live: false, nextState: 'cancelled', reason: 'unknown_ticket' }
  if (notice.topic_kind === 'attention') {
    const questionId = notice.question_id ?? textOf(notice.payload.question_id)
    const question = questionId ? store.questions.get(questionId) : undefined
    if (!question) return { live: false, nextState: liveTicket(ticket) ? 'superseded' : 'resolved', reason: 'question_missing' }
    if (question.ticket_id !== ticket.id) return { live: false, nextState: 'superseded', reason: 'question_ticket_mismatch' }
    const expectedVersion = numberValue(notice.payload.question_version)
    if (expectedVersion !== undefined && question.version !== expectedVersion) return { live: false, nextState: 'superseded', reason: 'question_version_changed' }
    if (!liveTicket(ticket)) {
      return { live: false, nextState: isTerminalQuestionStatus(question.status) ? question.status : 'resolved', reason: 'ticket_ended' }
    }
    if (question.status === 'open' || question.status === 'delivery_failed') return { live: true, ticket, question }
    if (isTerminalQuestionStatus(question.status)) return { live: false, nextState: question.status, reason: `question_${question.status}` }
    return { live: false, nextState: 'resolved', reason: `question_${question.status}` }
  }
  if (notice.topic_kind === 'watchdog') {
    // A watchdog notice is a pointer to a condition, not to the ticket: it is live only while its own evidence still
    // matches the current domain. A resolved fact (or any terminal state), an ended ticket or a changed condition retires
    // it even though the ticket itself is still open.
    if (TERMINAL_NOTICE.has(notice.state)) return { live: false, nextState: notice.state as NoticeState, reason: `watchdog_${notice.state}` }
    if (!liveTicket(ticket)) return { live: false, nextState: 'resolved', reason: 'ticket_ended' }
    const rule = textOf(notice.payload.rule)
    const evidence = recordOf(notice.payload.evidence) ?? {}
    const latest = ticket.assignments.at(-1)
    if (rule === 'delivery-error') {
      if (!ticket.delivery || ticket.delivery.at !== textOf(evidence.at)) return { live: false, nextState: 'resolved', reason: 'delivery_recovered' }
      return { live: true, ticket }
    }
    if (rule === 'assignment-not-started') {
      if (!latest || latest.id !== textOf(evidence.assignmentId) || latest.state !== 'pending' || latest.createdAt !== textOf(evidence.at) || ticket.waitingOn?.length) {
        return { live: false, nextState: 'resolved', reason: 'assignment_changed' }
      }
      return { live: true, ticket }
    }
    if (rule === 'worker-lost') {
      if (!latest || latest.id !== textOf(evidence.assignmentId) || latest.state !== 'running') return { live: false, nextState: 'resolved', reason: 'assignment_changed' }
      if (ticket.attention || (latest.report !== undefined && latest.report.state !== 'progress')) return { live: false, nextState: 'resolved', reason: 'report_changed' }
      return { live: true, ticket }
    }
    if (rule === 'progress-stalled') {
      if (!latest || latest.id !== textOf(evidence.assignmentId) || latest.state !== 'running') return { live: false, nextState: 'resolved', reason: 'assignment_changed' }
      if (ticket.attention || ticket.undelivered.length > 0 || (latest.report !== undefined && latest.report.state !== 'progress')) return { live: false, nextState: 'resolved', reason: 'report_changed' }
      if (watchdogProgressActivityAt(latest) !== textOf(evidence.at)) return { live: false, nextState: 'resolved', reason: 'activity_changed' }
      return { live: true, ticket }
    }
    if (rule === 'repeated-failure') {
      if (!latest || latest.id !== textOf(evidence.assignmentId) || latest.report?.state !== 'failed' || latest.report.at !== textOf(evidence.at)) {
        return { live: false, nextState: 'resolved', reason: 'report_changed' }
      }
      return { live: true, ticket }
    }
    if (rule === 'question-reminder') {
      const questionId = textOf(evidence.questionId)
      const question = questionId ? store.questions.get(questionId) : undefined
      if (!question || question.ticket_id !== ticket.id || question.status !== 'open') return { live: false, nextState: 'resolved', reason: 'question_answered' }
      if (ticket.attention?.id !== questionId) return { live: false, nextState: 'resolved', reason: 'question_cleared' }
      return { live: true, ticket }
    }
    return { live: false, nextState: 'resolved', reason: 'unknown_watchdog_rule' }
  }
  const payload = notice.payload
  const kind = textOf(payload.kind) ?? ''
  const terminal = TERMINAL_FACT.has(kind)
  if (ticket.ended) {
    const expectedKind = TERMINAL_KIND_BY_OUTCOME[ticket.ended.outcome]
    const outcome = textOf(payload.outcome)
    const state = textOf(payload.state)
    const endedAt = textOf(payload.ended_at)
    if (terminal && kind === expectedKind && outcome === ticket.ended.outcome && state === ticket.ended.outcome && endedAt === ticket.ended.at) {
      const report = latestAssignment(ticket)?.report
      return { live: true, ticket, ...report ? { report } : {} }
    }
    return { live: false, nextState: 'superseded', reason: terminal ? 'ticket_ended_differently' : 'ticket_ended' }
  }
  if (terminal) return { live: false, nextState: 'superseded', reason: 'ticket_reopened' }
  const latest = ticket.assignments.at(-1)
  const payloadAssignment = textOf(payload.assignment_id)
  if (!latest || (payloadAssignment && latest.id !== payloadAssignment)) return { live: false, nextState: 'superseded', reason: 'assignment_changed' }
  const report = latest.report
  const state = textOf(payload.state)
  const expectedState = REPORT_STATE_BY_KIND[kind]
  const reportAt = textOf(payload.report_at)
  if (!report || !expectedState || report.state !== state || report.state !== expectedState || report.at !== reportAt) {
    return { live: false, nextState: 'superseded', reason: 'report_changed' }
  }
  return { live: true, ticket, report }
}

const byCreated = (a: WakeRecord, b: WakeRecord): number => a.created_at.localeCompare(b.created_at) || a.wake_id.localeCompare(b.wake_id)
const rank = (priority: FlowFactPriority): number => PRIORITY_RANK[priority] ?? 2
const textOf = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const numberValue = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
/** Deterministic `key=value` list of a watchdog notice's evidence, sorted by key. */
const evidenceEntries = (evidence: Record<string, unknown>): string[] =>
  Object.entries(evidence)
    .filter(([, value]) => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value === undefined ? '' : Array.isArray(value) ? value.join(',')
      : typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`)
const preview = (value: string, max = PREVIEW_CHARS): string => {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS)

/**
 * Projects `flow_fact` into FrontBridge notices and delivers pointer digests to the front window. All projection
 * writes happen in one exclusive SQLite transaction along with the cursor; all delivery attempts are serialized by a
 * per-wake lease in SQLite so overlapping pumps or processes cannot both send a wake.
 */
export class FrontBridge {
  private readonly store: Store
  private readonly adapter: FrontBridgeAdapter
  private readonly health?: Pick<HealthEntry, 'set'>
  private readonly nowMs: () => number
  private readonly consumerId: string
  private readonly ownerId: string
  private readonly leaseMs: number
  private readonly queuedTimeoutMs: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly maxAttempts: number
  private readonly deadCooldownMs: number
  private readonly maxDigestEntries: number
  private readonly pollIntervalMs: number
  private readonly log: (message: string, error?: unknown) => void
  private started = false
  private stopped = false
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly offs: (() => void)[] = []
  private kickQueued = false
  private current?: Promise<PumpSummary>
  private queued?: Promise<PumpSummary>

  constructor(options: FrontBridgeOptions) {
    this.store = options.store
    this.adapter = options.adapter
    this.health = options.health
    this.nowMs = options.now ?? (() => Date.now())
    this.consumerId = options.consumerId ?? FRONT_CONSUMER
    this.ownerId = options.ownerId ?? `bridge-${randomUUID()}`
    this.leaseMs = options.leaseMs ?? 30_000
    this.queuedTimeoutMs = options.queuedTimeoutMs ?? 60_000
    this.retryBaseMs = options.retryBaseMs ?? 2_000
    this.retryMaxMs = options.retryMaxMs ?? 60_000
    this.maxAttempts = options.maxAttempts ?? 5
    this.deadCooldownMs = options.deadCooldownMs ?? 60_000
    this.maxDigestEntries = options.maxDigestEntries ?? 8
    this.pollIntervalMs = options.pollIntervalMs ?? 1_500
    this.log = options.logger ?? (() => {})
  }

  private isoNow(): string { return new Date(this.nowMs()).toISOString() }

  /** Starts periodic pumping and host/fact scheduling notifications. Call after the host and effects are ready. */
  start(): void {
    if (this.started) return
    this.started = true
    this.offs.push(this.store.onFlowChanged(() => this.kick()))
    if (this.adapter.subscribe) this.offs.push(this.adapter.subscribe(() => this.kick()))
    this.timer = setInterval(() => this.kick(), this.pollIntervalMs)
    this.timer.unref?.()
    this.kick()
  }

  /** Stops timers/listeners, waits for an in-flight pump and releases this instance's unaccepted lease for restart. */
  async stop(): Promise<void> {
    if (this.stopped) { await this.current?.catch(() => undefined); return }
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    for (const off of this.offs.splice(0).reverse()) { try { off() } catch { /* unloading */ } }
    await this.current?.catch(() => undefined)
    try {
      this.store.exclusive(() => {
        const now = this.isoNow()
        for (const wake of this.store.bridge.listWakes(this.consumerId)) {
          if (wake.status === 'delivering' && wake.lease_owner === this.ownerId) {
            this.store.bridge.saveWake({
              ...wake, status: wake.accepted_at ? 'queued_host' : 'scheduled',
              lease_owner: undefined, lease_until: undefined, last_checked_at: now,
            })
          }
        }
      })
    } catch (error) { this.log('front bridge could not release its lease on stop', error) }
  }

  /** Requests an asynchronous pump without overlapping one already running for this Bridge instance. */
  kick(): void {
    if (!this.started || this.stopped || this.kickQueued) return
    this.kickQueued = true
    queueMicrotask(() => {
      this.kickQueued = false
      if (!this.started || this.stopped) return
      void this.pump().catch(error => this.log('front bridge pump failed', error))
    })
  }

  /** Folds committed facts into notices using a monotonic cursor. Idempotent on replay of already-applied facts. */
  fold(): FoldSummary {
    return this.store.exclusive(() => {
      const previous = this.store.bridge.cursor(this.consumerId)
      let cursor = previous?.last_seq ?? 0
      let processed = 0
      for (;;) {
        const batch = this.store.flow.listAfter(cursor, 200)
        if (!batch.length) break
        for (const fact of batch) {
          this.applyFact(fact)
          cursor = fact.seq
          processed++
        }
      }
      if (processed) {
        const record: BridgeCursorRecord = { consumer_id: this.consumerId, last_seq: cursor, updated_at: this.isoNow() }
        this.store.bridge.saveCursor(record)
      }
      return { processed, lastSeq: cursor }
    })
  }

  /**
   * Runs one fold + delivery cycle: project facts, observe the current front and existing wakes, validate notices
   * against the current domain, and either deliver (only when the front Agent is idle), retry, dead-letter or wait.
   */
  pump(): Promise<PumpSummary> {
    if (this.stopped) return Promise.resolve({ delivered: 0, consumed: 0 })
    if (this.current) {
      if (!this.queued) {
        const current = this.current
        this.queued = current.catch(() => undefined).then(() => {
          this.queued = undefined
          return this.pump()
        })
      }
      return this.queued
    }
    const run = this.runPump().finally(() => { if (this.current === run) this.current = undefined })
    this.current = run
    return run
  }

  private async runPump(): Promise<PumpSummary> {
    const summary: PumpSummary = { delivered: 0, consumed: 0 }
    if (this.stopped) return summary
    try { this.fold() } catch (error) {
      this.log('front bridge fold failed', error)
      this.updateHealth(`fold failed: ${errorText(error)}`)
      return summary
    }
    for (let iteration = 0; iteration < 8; iteration++) {
      if (this.stopped) break
      let target: FrontTarget | undefined
      try { target = await this.adapter.target() } catch (error) {
        this.log('front bridge could not resolve the front window', error)
        target = undefined
      }
      // A host can consume an older message after its wake timed out or was cancelled. Consume that wake (and any
      // still-matching live notice) from history before creating another wake, so the same digest is never resent.
      if (target && await this.reconcileLateConsumption(target, summary)) continue
      const active = this.store.bridge.listWakes(this.consumerId).filter(wake => ACTIVE_WAKE.has(wake.status)).sort(byCreated)[0]
      if (active) {
        const action = await this.stepActiveWake(active, target, summary)
        if (action === 'again') continue
        break
      }
      if (this.createWakeIfNeeded(target)) continue
      break
    }
    this.updateHealth()
    return summary
  }

  private async reconcileLateConsumption(target: FrontTarget, summary: PumpSummary): Promise<boolean> {
    const candidates = this.store.bridge.listWakes(this.consumerId).filter(wake =>
      (wake.status === 'dead' || wake.status === 'cancelled')
      && wake.host_message_id !== undefined && wake.attempts > 0 && wake.front_session_id === target.sessionId
      && wake.consumed_at === undefined)
    for (const wake of candidates) {
      try {
        if (await this.adapter.messageState(target, `flow:${wake.wake_id}`) !== 'consumed') continue
      } catch (error) {
        this.log('front bridge could not read a late host message state', error)
        continue
      }
      this.markConsumed(wake.wake_id)
      summary.consumed++
      return true
    }
    return false
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Projection: flow_fact -> notice (one current row per coalesce key; monotonic revision)

  private noticeSeq(notice: NoticeRecord): number {
    return numberValue(notice.payload.last_seq) ?? 0
  }

  private noticeIdFor(coalesceKey: string): string {
    return `notice:${this.consumerId}:${coalesceKey}`
  }

  private applyFact(fact: FlowFact): void {
    const now = this.isoNow()
    switch (fact.kind) {
      case 'attention.raised': this.foldAttentionRaised(fact, now); break
      case 'attention.resolved': this.foldAttentionResolved(fact, now); break
      case 'answer.accepted':
      case 'answer.delivered':
      case 'answer.read': this.foldAnswerProgress(fact, now); break
      case 'answer.delivery_failed': this.foldAnswerFailed(fact, now); break
      case 'task.progress':
      case 'task.waiting':
      case 'task.resumed': this.foldQuietStatus(fact, now); break
      case 'task.ready':
      case 'task.blocked':
      case 'task.failed':
      case 'task.dropped':
      case 'task.completed':
      case 'task.merged':
      case 'task.stopped':
      case 'task.cancelled': this.foldStatusMust(fact, now); break
      case 'watchdog.raised': this.foldWatchdogRaised(fact, now); break
      case 'watchdog.resolved': this.foldWatchdogResolved(fact, now); break
      default: break
    }
  }

  private foldAttentionRaised(fact: FlowFact, now: string): void {
    if (!fact.ticket_id || !fact.question_id) return
    const coalesceKey = fact.coalesce_key ?? `ticket:${fact.ticket_id}:attention`
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (existing && this.noticeSeq(existing) >= fact.seq) return
    const payload = fact.payload ?? {}
    const questionVersion = numberValue(payload.version) ?? numberValue(payload.question_version) ?? 1
    const question = textOf(fact.summary) ?? textOf(payload.question) ?? textOf(existing?.payload.question)
    const truncated = fact.summary_truncated === true || payload.question_truncated === true
    const notice: NoticeRecord = {
      notice_id: existing?.notice_id ?? this.noticeIdFor(coalesceKey),
      consumer_id: this.consumerId,
      coalesce_key: coalesceKey,
      topic_kind: 'attention',
      ticket_id: fact.ticket_id,
      question_id: fact.question_id,
      state: 'pending',
      revision: (existing?.revision ?? 0) + 1,
      must_wake: true,
      priority: fact.priority ?? 'urgent',
      payload: {
        kind: fact.kind,
        state: 'open',
        question_status: 'open',
        question_id: fact.question_id,
        question_version: questionVersion,
        ...question !== undefined ? { question } : {},
        ...truncated ? { question_truncated: true } : {},
        ...fact.title !== undefined ? { title: fact.title } : {},
        asked_at: fact.occurred_at,
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
      created_at: existing?.created_at ?? now,
      updated_at: now,
    }
    this.store.bridge.saveNotice(notice)
  }

  private foldAttentionResolved(fact: FlowFact, now: string): void {
    const coalesceKey = fact.coalesce_key ?? (fact.ticket_id ? `ticket:${fact.ticket_id}:attention` : undefined)
    if (!coalesceKey) return
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (!existing || existing.topic_kind !== 'attention') return
    if (fact.question_id && existing.question_id && existing.question_id !== fact.question_id) return
    if (this.noticeSeq(existing) >= fact.seq) return
    if (existing.state !== 'pending' && existing.state !== 'queued') return
    const payload = fact.payload ?? {}
    const state: NoticeState = TERMINAL_NOTICE.has(fact.state ?? '') ? fact.state as NoticeState : 'resolved'
    const notice: NoticeRecord = {
      ...existing,
      state,
      must_wake: false,
      revision: existing.revision + 1,
      updated_at: now,
      resolved_at: now,
      payload: {
        ...existing.payload,
        question_status: state,
        ...fact.reason_code !== undefined ? { resolved_reason: fact.reason_code } : {},
        ...textOf(payload.by) !== undefined ? { resolved_by: payload.by } : {},
        ...textOf(payload.status) !== undefined ? { resolved_status: payload.status } : {},
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
    }
    this.store.bridge.saveNotice(notice)
  }

  private foldAnswerProgress(fact: FlowFact, now: string): void {
    if (!fact.ticket_id || !fact.question_id) return
    const coalesceKey = fact.coalesce_key ?? `ticket:${fact.ticket_id}:attention`
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (!existing || existing.topic_kind !== 'attention' || existing.question_id !== fact.question_id) return
    if (this.noticeSeq(existing) >= fact.seq) return
    if (existing.state !== 'pending' && existing.state !== 'queued' && existing.state !== 'consumed') return
    const payload = fact.payload ?? {}
    const questionStatus = textOf(fact.state) ?? (fact.kind === 'answer.accepted' ? 'answered_pending_delivery'
      : fact.kind === 'answer.delivered' ? 'delivered_to_worker' : 'read_by_worker')
    const state: NoticeState = existing.state === 'queued' ? 'pending' : existing.state
    const notice: NoticeRecord = {
      ...existing,
      state,
      must_wake: false,
      revision: existing.revision + 1,
      updated_at: now,
      payload: {
        ...existing.payload,
        question_status: questionStatus,
        answer_fact_kind: fact.kind,
        ...textOf(payload.answer_input_id) !== undefined ? { answer_input_id: payload.answer_input_id } : {},
        ...textOf(payload.answer_id) !== undefined ? { answer_id: payload.answer_id } : {},
        ...textOf(payload.command_id) !== undefined ? { command_id: payload.command_id } : {},
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
    }
    this.store.bridge.saveNotice(notice)
  }

  private foldAnswerFailed(fact: FlowFact, now: string): void {
    if (!fact.ticket_id || !fact.question_id) return
    const coalesceKey = fact.coalesce_key ?? `ticket:${fact.ticket_id}:attention`
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (!existing || existing.topic_kind !== 'attention' || existing.question_id !== fact.question_id) return
    if (this.noticeSeq(existing) >= fact.seq) return
    if (existing.state === 'superseded' || existing.state === 'cancelled' || existing.state === 'expired') return
    const payload = fact.payload ?? {}
    const error = textOf(fact.summary) ?? textOf(payload.error) ?? textOf(existing.payload.error)
    const { resolved_at: _resolvedAt, superseded_by: _supersededBy, ...base } = existing
    const notice: NoticeRecord = {
      ...base,
      state: 'pending',
      must_wake: true,
      priority: fact.priority ?? 'normal',
      revision: existing.revision + 1,
      updated_at: now,
      payload: {
        ...existing.payload,
        question_status: 'delivery_failed',
        phase: 'delivery_failed',
        delivery_failed: true,
        ...error !== undefined ? { error } : {},
        ...fact.reason_code !== undefined ? { failure_code: fact.reason_code } : {},
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
    }
    this.store.bridge.saveNotice(notice)
  }

  private foldQuietStatus(fact: FlowFact, now: string): void {
    if (!fact.ticket_id) return
    const coalesceKey = fact.coalesce_key ?? `ticket:${fact.ticket_id}:status`
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (!existing || existing.topic_kind !== 'status' || this.noticeSeq(existing) >= fact.seq) return
    if (existing.state !== 'pending' && existing.state !== 'queued') return
    const notice: NoticeRecord = {
      ...existing,
      state: 'superseded',
      must_wake: false,
      revision: existing.revision + 1,
      updated_at: now,
      resolved_at: now,
      payload: {
        ...existing.payload,
        invalidated_by: fact.kind,
        ...fact.reason_code !== undefined ? { invalidated_reason: fact.reason_code } : {},
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
    }
    this.store.bridge.saveNotice(notice)
  }

  private foldStatusMust(fact: FlowFact, now: string): void {
    if (!fact.ticket_id) return
    const ticketId = fact.ticket_id
    const coalesceKey = fact.coalesce_key ?? `ticket:${ticketId}:status`
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (existing && this.noticeSeq(existing) >= fact.seq) return
    const payload = fact.payload ?? {}
    const terminal = TERMINAL_FACT.has(fact.kind)
    const state = fact.state ?? textOf(payload.outcome) ?? fact.kind.slice('task.'.length)
    const outcome = fact.outcome ?? textOf(payload.outcome)
    const notice: NoticeRecord = {
      notice_id: existing?.notice_id ?? this.noticeIdFor(coalesceKey),
      consumer_id: this.consumerId,
      coalesce_key: coalesceKey,
      topic_kind: 'status',
      ticket_id: ticketId,
      state: 'pending',
      revision: (existing?.revision ?? 0) + 1,
      must_wake: true,
      priority: fact.priority ?? 'normal',
      payload: {
        kind: fact.kind,
        state,
        ...outcome !== undefined ? { outcome } : {},
        ...fact.title !== undefined ? { title: fact.title } : {},
        ...fact.summary !== undefined ? { summary: fact.summary } : {},
        ...fact.summary_truncated !== undefined ? { summary_truncated: fact.summary_truncated } : {},
        ...fact.reason_code !== undefined ? { reason_code: fact.reason_code } : {},
        ...textOf(fact.assignment_id) !== undefined ? { assignment_id: fact.assignment_id } : {},
        ...textOf(payload.by) !== undefined ? { by: payload.by } : {},
        ...textOf(payload.reason) !== undefined ? { reason: payload.reason } : {},
        ...terminal ? { ended_at: fact.occurred_at } : { report_at: fact.occurred_at },
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
      created_at: existing?.created_at ?? now,
      updated_at: now,
    }
    this.store.bridge.saveNotice(notice)
    if (!terminal) return
    this.invalidateWatchdogForTicket(ticketId, fact, now)
    // A terminal fact invalidates any still-pending attention notice of the same ticket; only the terminal entry stays wakeable.
    const attentionKey = `ticket:${ticketId}:attention`
    const attention = this.store.bridge.noticeByKey(this.consumerId, attentionKey)
    if (!attention || attention.topic_kind !== 'attention' || this.noticeSeq(attention) >= fact.seq) return
    if (attention.state !== 'pending' && attention.state !== 'queued') return
    this.store.bridge.saveNotice({
      ...attention,
      state: 'superseded',
      must_wake: false,
      revision: attention.revision + 1,
      updated_at: now,
      resolved_at: now,
      superseded_by: notice.notice_id,
      payload: {
        ...attention.payload,
        invalidated_by: fact.kind,
        invalidated_reason: 'ticket_ended',
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
    })
  }

  /** Folds a Watchdog raise into one pending notice per (ticket, rule); a newer raise reopens the same row with a new revision. */
  private foldWatchdogRaised(fact: FlowFact, now: string): void {
    if (!fact.ticket_id) return
    const payload = fact.payload ?? {}
    const rule = textOf(payload.rule) ?? fact.reason_code
    if (!rule) return
    const coalesceKey = fact.coalesce_key ?? `watchdog:${rule}:${fact.ticket_id}`
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (existing && this.noticeSeq(existing) >= fact.seq) return
    const summary = textOf(payload.summary) ?? textOf(fact.summary)
    const evidence = recordOf(payload.evidence)
    const suggestion = textOf(payload.suggestion)
    const notice: NoticeRecord = {
      notice_id: existing?.notice_id ?? this.noticeIdFor(coalesceKey),
      consumer_id: this.consumerId,
      coalesce_key: coalesceKey,
      topic_kind: 'watchdog',
      ticket_id: fact.ticket_id,
      state: 'pending',
      revision: (existing?.revision ?? 0) + 1,
      must_wake: true,
      priority: fact.priority ?? 'normal',
      payload: {
        kind: fact.kind,
        rule,
        incident_key: textOf(payload.incident_key) ?? fact.event_id,
        raised_event_id: fact.event_id,
        state: fact.state ?? textOf(evidence?.state) ?? 'unknown',
        ...summary !== undefined ? { summary } : {},
        ...fact.summary_truncated === true ? { summary_truncated: true } : {},
        ...evidence !== undefined ? { evidence } : {},
        ...suggestion !== undefined ? { suggestion } : {},
        ...fact.title !== undefined ? { title: fact.title } : {},
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
      created_at: existing?.created_at ?? now,
      updated_at: now,
    }
    this.store.bridge.saveNotice(notice)
  }

  /** Retires the watchdog notice named by a resolved fact (quiet; the front window is not woken again). */
  private foldWatchdogResolved(fact: FlowFact, now: string): void {
    const payload = fact.payload ?? {}
    const rule = textOf(payload.rule) ?? fact.reason_code
    const coalesceKey = fact.coalesce_key ?? (fact.ticket_id && rule ? `watchdog:${rule}:${fact.ticket_id}` : undefined)
    if (!coalesceKey) return
    const existing = this.store.bridge.noticeByKey(this.consumerId, coalesceKey)
    if (!existing || existing.topic_kind !== 'watchdog') return
    if (this.noticeSeq(existing) >= fact.seq) return
    if (TERMINAL_NOTICE.has(existing.state)) return
    // A resolution names the incident it closes: it must not retire a newer notice that reuses the same (ticket, rule).
    const incidentKey = textOf(payload.incident_key)
    const currentKey = textOf(existing.payload.incident_key)
    if (incidentKey && currentKey && incidentKey !== currentKey) return
    const raised = textOf(existing.payload.raised_event_id)
    if (fact.supersedes?.length && raised && !fact.supersedes.includes(raised)) return
    this.store.bridge.saveNotice({
      ...existing,
      state: 'resolved',
      must_wake: false,
      revision: existing.revision + 1,
      updated_at: now,
      resolved_at: now,
      payload: {
        ...existing.payload,
        ...fact.reason_code !== undefined ? { resolved_reason: fact.reason_code } : {},
        last_seq: fact.seq,
        last_event_id: fact.event_id,
      },
    })
  }

  /** A ticket's terminal fact retires its pending/queued watchdog notices at once, like a pending attention notice. */
  private invalidateWatchdogForTicket(ticketId: string, fact: FlowFact, now: string): void {
    for (const notice of this.store.bridge.listNotices(this.consumerId)) {
      if (notice.topic_kind !== 'watchdog' || notice.ticket_id !== ticketId) continue
      if (this.noticeSeq(notice) >= fact.seq) continue
      if (notice.state !== 'pending' && notice.state !== 'queued') continue
      this.store.bridge.saveNotice({
        ...notice,
        state: 'resolved',
        must_wake: false,
        revision: notice.revision + 1,
        updated_at: now,
        resolved_at: now,
        payload: { ...notice.payload, invalidated_by: fact.kind, invalidated_reason: 'ticket_ended', last_seq: fact.seq, last_event_id: fact.event_id },
      })
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Domain revalidation (the Store Ticket/Question is the only truth; notices are pointers)

  private validateNotice(notice: NoticeRecord): NoticeLiveness {
    return noticeLiveness(this.store, notice)
  }

  private invalidateNotice(notice: NoticeRecord, nextState: NoticeState, reason: string, now: string): NoticeRecord {
    const current = this.store.bridge.getNotice(notice.notice_id) ?? notice
    const updated: NoticeRecord = {
      ...current,
      state: nextState,
      must_wake: false,
      revision: current.revision + 1,
      updated_at: now,
      resolved_at: now,
      payload: { ...current.payload, invalidated_reason: reason },
    }
    this.store.bridge.saveNotice(updated)
    return updated
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Grouping and digest text

  private groupNotices(notices: readonly NoticeRecord[]): NoticeRecord[][] {
    const map = new Map<string, NoticeRecord[]>()
    for (const notice of notices) {
      const ticketKey = notice.ticket_id ?? `notice:${notice.notice_id}`
      const list = map.get(ticketKey)
      if (list) list.push(notice)
      else map.set(ticketKey, [notice])
    }
    const groups = [...map.entries()].map(([ticketKey, list]) => {
      list.sort((a, b) => (a.topic_kind === 'attention' ? 0 : 1) - (b.topic_kind === 'attention' ? 0 : 1)
        || this.noticeSeq(a) - this.noticeSeq(b) || a.notice_id.localeCompare(b.notice_id))
      return { ticketKey, list }
    })
    groups.sort((a, b) => {
      const pa = Math.max(...a.list.map(notice => rank(notice.priority)))
      const pb = Math.max(...b.list.map(notice => rank(notice.priority)))
      if (pa !== pb) return pb - pa
      const sa = Math.min(...a.list.map(notice => this.noticeSeq(notice)))
      const sb = Math.min(...b.list.map(notice => this.noticeSeq(notice)))
      if (sa !== sb) return sa - sb
      return a.ticketKey.localeCompare(b.ticketKey)
    })
    return groups.map(group => group.list)
  }

  /** Builds the pointer-only digest for the included live notices, counting other pending tickets as remaining. */
  private buildDigest(included: readonly NoticeRecord[]): string {
    const includedGroups = this.groupNotices(included)
    const allPending = this.store.bridge.listNotices(this.consumerId).filter(notice => notice.state === 'pending' && notice.must_wake)
    const allGroups = this.groupNotices(allPending)
    const remaining = Math.max(0, allGroups.length - includedGroups.length)
    const lines: string[] = [`【Superagent 待处理事项】共 ${allGroups.length} 项（当前状态以 superagent_status 等工具读取的 Store 为准）`]
    let index = 0
    for (const group of includedGroups) {
      index++
      const ticketId = group[0]!.ticket_id ?? ''
      const ticket = ticketId ? this.store.tickets.get(ticketId) : undefined
      const title = ticket?.title ?? textOf(group[0]!.payload.title) ?? ticketId ?? '未命名工单'
      lines.push(`${index}. 工单「${preview(title, 80)}」（ticket_id=${ticketId || 'unknown'}）`)
      for (const notice of group) {
        if (notice.topic_kind === 'attention') {
          const verdict = this.validateNotice(notice)
          const question = verdict.live ? verdict.question : undefined
          const qid = notice.question_id ?? textOf(notice.payload.question_id) ?? 'unknown'
          const qversion = question?.version ?? numberValue(notice.payload.question_version) ?? 1
          const qstatus = question?.status ?? textOf(notice.payload.question_status) ?? 'open'
          const questionText = question?.text ?? textOf(notice.payload.question) ?? '（请查看当前问题）'
          const failed = qstatus === 'delivery_failed' || notice.payload.phase === 'delivery_failed'
          if (failed) {
            const failure = textOf(notice.payload.error)
            lines.push(`  需要处理：答复投递失败，未能送达 worker（question_id=${qid}, version=${qversion}）${failure ? `：${preview(failure)}` : ''}；原问题：${preview(questionText)}`)
            lines.push(`  指针：notice_id=${notice.notice_id} revision=${notice.revision} topic=attention ticket_id=${ticketId} question_id=${qid}`)
            lines.push('  提示：调用 superagent_status 查看当前状态；按当前工具 schema 决定重试或再次答复（旧坐标可能已失效）。')
          } else {
            lines.push(`  需要答复：${preview(questionText)}（question_id=${qid}, version=${qversion}）`)
            lines.push(`  指针：notice_id=${notice.notice_id} revision=${notice.revision} topic=attention ticket_id=${ticketId} question_id=${qid}`)
            lines.push('  提示：调用 superagent_status 确认该问题仍待答复；答复时按当前 superagent_answer 工具的 schema 调用（旧坐标可能已失效）；任何来源的问题都可以在前台回答。')
          }
          continue
        }
        if (notice.topic_kind === 'watchdog') {
          const payload = notice.payload
          const rule = textOf(payload.rule) ?? 'unknown'
          const summary = textOf(payload.summary) ?? '（请查看当前状态）'
          const evidence = evidenceEntries(recordOf(payload.evidence) ?? {})
          const suggestion = textOf(payload.suggestion) ?? '（无建议）'
          lines.push(`  主动观察（Watchdog/${rule}）：${preview(summary)}`)
          lines.push(`  证据：${evidence.length ? evidence.map(part => preview(part, 220)).join('；') : '（无）'}`)
          lines.push(`  建议（需确认，Watchdog 不会自动执行）：${preview(suggestion, 300)}`)
          lines.push(`  指针：notice_id=${notice.notice_id} revision=${notice.revision} topic=watchdog ticket_id=${ticketId}`)
          continue
        }
        const verdict = this.validateNotice(notice)
        const payload = notice.payload
        const state = textOf(payload.state) ?? textOf(payload.outcome) ?? 'unknown'
        const label = STATE_LABEL[state] ?? state
        const reportSummary = verdict.live ? textOf(verdict.report?.summary) : undefined
        const summary = textOf(payload.summary) ?? reportSummary ?? textOf(payload.reason)
        lines.push(`  状态：${label}${summary ? `；摘要：${preview(summary)}` : ''}`)
        lines.push(`  指针：notice_id=${notice.notice_id} revision=${notice.revision} topic=status ticket_id=${ticketId}`)
        lines.push(ticket?.ended !== undefined
          ? '  提示：该工单已结束，无需再停止或答复；可调用 superagent_status 查看当前状态与历史。'
          : '  提示：调用 superagent_status 查看当前状态与可操作项；如需停止可调用 superagent_stop / superagent_stop_all（按当前工具 schema）。')
      }
    }
    if (remaining > 0) lines.push(`另有 ${remaining} 项未列出；请调用 superagent_status 查看全部。`)
    return lines.join('\n')
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Pending notice collection and wake creation

  /** Inside an exclusive transaction: validates pending must-wake notices, invalidating stale rows, returns live ones. */
  private pendingLiveNotices(): NoticeRecord[] {
    const now = this.isoNow()
    const live: NoticeRecord[] = []
    const pending = this.store.bridge.listNotices(this.consumerId)
      .filter(notice => notice.state === 'pending' && notice.must_wake)
      .sort((a, b) => rank(b.priority) - rank(a.priority) || this.noticeSeq(a) - this.noticeSeq(b) || a.notice_id.localeCompare(b.notice_id))
    for (const notice of pending) {
      const verdict = this.validateNotice(notice)
      if (verdict.live) live.push(notice)
      else this.invalidateNotice(notice, verdict.nextState, verdict.reason, now)
    }
    return live
  }

  private createWakeIfNeeded(target: FrontTarget | undefined): boolean {
    return this.store.exclusive(() => {
      const nowMs = this.nowMs()
      const now = new Date(nowMs).toISOString()
      const existing = this.store.bridge.listWakes(this.consumerId)
      if (existing.some(wake => ACTIVE_WAKE.has(wake.status))) return false
      const live = this.pendingLiveNotices()
      if (!live.length) return false
      const dead = existing.filter(wake => wake.status === 'dead')
      if (dead.length) {
        const lastDeadAt = Math.max(...dead.map(wake => Date.parse(wake.last_checked_at ?? wake.created_at) || 0))
        if (nowMs - lastDeadAt < this.deadCooldownMs) return false
      }
      const groups = this.groupNotices(live)
      const included = groups.slice(0, Math.max(1, this.maxDigestEntries)).flat()
      const wakeId = `wake:${randomUUID()}`
      const wake: WakeRecord = {
        wake_id: wakeId,
        consumer_id: this.consumerId,
        notice_revisions: included.map(notice => ({ notice_id: notice.notice_id, revision: notice.revision })),
        host_message_id: `dsh-superagent:flow:${wakeId}`,
        status: 'scheduled',
        attempts: 0,
        created_at: now,
        last_checked_at: now,
        ...target === undefined ? { last_error: 'front_unavailable' } : {},
      }
      this.store.bridge.saveWake(wake)
      return true
    })
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Delivery state machine

  private releaseClaim(wakeId: string, status: 'scheduled' | 'queued_host', lastError?: string): void {
    this.store.exclusive(() => {
      const wake = this.store.bridge.getWake(wakeId)
      if (!wake || wake.status !== 'delivering' || wake.lease_owner !== this.ownerId) return
      const now = this.isoNow()
      this.store.bridge.saveWake({
        ...wake, status, lease_owner: undefined, lease_until: undefined, last_checked_at: now,
        ...lastError !== undefined ? { last_error: lastError } : { last_error: undefined },
      })
    })
  }

  private touchWake(wakeId: string, patch: Partial<WakeRecord>): void {
    this.store.exclusive(() => {
      const wake = this.store.bridge.getWake(wakeId)
      if (!wake) return
      this.store.bridge.saveWake({ ...wake, ...patch })
    })
  }

  private markDeadInTx(wake: WakeRecord, reason: string, now: string): void {
    this.store.bridge.saveWake({
      ...wake, status: 'dead', last_error: reason.slice(0, MAX_ERROR_CHARS), last_checked_at: now,
      lease_owner: undefined, lease_until: undefined, next_attempt_at: undefined,
    })
    for (const ref of wake.notice_revisions) {
      const notice = this.store.bridge.getNotice(ref.notice_id)
      if (!notice || notice.revision !== ref.revision || notice.state !== 'queued' || !notice.must_wake) continue
      this.store.bridge.saveNotice({ ...notice, state: 'pending', updated_at: now })
    }
  }

  private markDead(wakeId: string, reason: string): void {
    this.store.exclusive(() => {
      const wake = this.store.bridge.getWake(wakeId)
      if (!wake || wake.status === 'dead' || wake.status === 'consumed' || wake.status === 'cancelled') return
      this.markDeadInTx(wake, reason, this.isoNow())
    })
  }

  private markConsumed(wakeId: string): void {
    this.store.exclusive(() => {
      const wake = this.store.bridge.getWake(wakeId)
      if (!wake || wake.status === 'consumed') return
      const now = this.isoNow()
      this.store.bridge.saveWake({
        ...wake, status: 'consumed', consumed_at: now, accepted_at: wake.accepted_at ?? now, last_checked_at: now,
        lease_owner: undefined, lease_until: undefined, next_attempt_at: undefined,
      })
      for (const ref of wake.notice_revisions) {
        const notice = this.store.bridge.getNotice(ref.notice_id)
        if (!notice || notice.revision !== ref.revision || (notice.state !== 'pending' && notice.state !== 'queued') || !notice.must_wake) continue
        this.store.bridge.saveNotice({
          ...notice, state: 'consumed', must_wake: false, updated_at: now, last_delivered_revision: ref.revision,
        })
      }
    })
  }

  private async stepActiveWake(wakeIn: WakeRecord, target: FrontTarget | undefined, summary: PumpSummary): Promise<'again' | 'wait'> {
    const wake = this.store.bridge.getWake(wakeIn.wake_id) ?? wakeIn
    const nowMs = this.nowMs()
    const now = new Date(nowMs).toISOString()
    const requestId = `flow:${wake.wake_id}`
    // A live lease belongs to another pump (or an in-flight attempt of this one): leave it alone.
    if (wake.status === 'delivering' && wake.lease_until && Date.parse(wake.lease_until) > nowMs) return 'wait'

    const sameFront = target !== undefined && wake.front_session_id !== undefined && target.sessionId === wake.front_session_id
    const mayHaveHostMessage = wake.host_message_id !== undefined && wake.attempts > 0 && wake.front_session_id !== undefined
    let hostState: 'consumed' | 'pending' | 'absent' | 'unknown' = 'unknown'
    if (target && sameFront && mayHaveHostMessage) {
      try { hostState = await this.adapter.messageState(target, requestId) } catch (error) {
        this.log('front bridge could not read host message state', error)
        return 'wait'
      }
      if (hostState === 'consumed') {
        this.markConsumed(wake.wake_id)
        summary.consumed++
        return 'again'
      }
      if (hostState === 'pending' && wake.status !== 'queued_host' && wake.status !== 'consumed') {
        // The host already holds the message (for example a flush failed after enqueue, or a crash happened after send).
        this.store.exclusive(() => {
          const current = this.store.bridge.getWake(wake.wake_id)
          if (!current || current.status === 'queued_host' || current.status === 'consumed' || current.status === 'dead' || current.status === 'cancelled') return
          this.store.bridge.saveWake({
            ...current, status: 'queued_host', accepted_at: current.accepted_at ?? now,
            lease_owner: undefined, lease_until: undefined, last_checked_at: now, last_error: undefined,
          })
        })
        return 'wait'
      }
    }

    const rebuiltToOther = target !== undefined && wake.front_session_id !== undefined && target.sessionId !== wake.front_session_id
      && (wake.status === 'queued_host' || wake.status === 'delivering' || (wake.attempts > 0 && wake.accepted_at !== undefined))

    if (!target) {
      // Missing front window: never drop notices; prune stale references, record front_unavailable and wait. A stale
      // scheduled wake is cancelled so it cannot hold the single-flight slot for newer notices.
      if (wake.status === 'scheduled' || wake.status === 'failed') {
        const outcome = this.store.exclusive(() => {
          const current = this.store.bridge.getWake(wake.wake_id)
          if (!current) return 'gone' as const
          const nowIso = this.isoNow()
          const liveRefs: WakeNoticeRevision[] = []
          for (const ref of current.notice_revisions) {
            const notice = this.store.bridge.getNotice(ref.notice_id)
            if (!notice || notice.revision !== ref.revision) continue
            if ((notice.state !== 'pending' && notice.state !== 'queued') || !notice.must_wake) continue
            const verdict = this.validateNotice(notice)
            if (verdict.live) { liveRefs.push(ref); continue }
            this.invalidateNotice(notice, verdict.nextState, verdict.reason, nowIso)
          }
          if (!liveRefs.length) {
            this.store.bridge.saveWake({
              ...current, status: 'cancelled', last_error: 'all notices stale', last_checked_at: nowIso,
              lease_owner: undefined, lease_until: undefined, next_attempt_at: undefined,
            })
            return 'cancelled' as const
          }
          this.store.bridge.saveWake({
            ...current, notice_revisions: liveRefs, last_checked_at: nowIso, last_error: 'front_unavailable',
            lease_owner: undefined, lease_until: undefined,
          })
          return 'kept' as const
        })
        if (outcome === 'cancelled') return 'again'
        return 'wait'
      }
      if (wake.status === 'delivering') {
        this.releaseClaim(wake.wake_id, wake.accepted_at ? 'queued_host' : 'scheduled', 'front_unavailable')
      } else {
        this.touchWake(wake.wake_id, { last_error: 'front_unavailable', last_checked_at: now })
      }
      return 'wait'
    }

    if (wake.status === 'queued_host') {
      const acceptedMs = Date.parse(wake.accepted_at ?? wake.created_at)
      const timedOut = rebuiltToOther || nowMs - acceptedMs >= this.queuedTimeoutMs
      if (!timedOut) {
        this.touchWake(wake.wake_id, { last_checked_at: now, last_error: undefined })
        return 'wait'
      }
      if (target.status !== 'idle') {
        this.touchWake(wake.wake_id, { last_checked_at: now })
        return 'wait'
      }
      if (wake.attempts >= this.maxAttempts) {
        this.markDead(wake.wake_id, `queued_host timed out after ${wake.attempts} attempts`)
        return 'again'
      }
      return this.deliverWake(wake, target, summary, 'queued_host')
    }

    if (wake.status === 'delivering') {
      // Expired or owner-less lease from a crashed/stopped attempt.
      if (hostState === 'pending') { this.touchWake(wake.wake_id, { last_checked_at: now }); return 'wait' }
      if (target.status !== 'idle') {
        this.releaseClaim(wake.wake_id, wake.accepted_at ? 'queued_host' : 'scheduled')
        return 'wait'
      }
      if (wake.attempts >= this.maxAttempts) {
        this.markDead(wake.wake_id, `delivery was interrupted after ${wake.attempts} attempts`)
        return 'again'
      }
      return this.deliverWake(wake, target, summary, wake.accepted_at ? 'queued_host' : 'scheduled')
    }

    // scheduled or failed (backoff)
    if (wake.next_attempt_at && Date.parse(wake.next_attempt_at) > nowMs) return 'wait'
    if (target.status !== 'idle') {
      this.touchWake(wake.wake_id, {
        last_checked_at: now,
        ...wake.status === 'scheduled' && wake.last_error === 'front_unavailable' ? { last_error: undefined } : {},
      })
      return 'wait'
    }
    if (wake.attempts >= this.maxAttempts) {
      this.markDead(wake.wake_id, `delivery failed after ${wake.attempts} attempts`)
      return 'again'
    }
    return this.deliverWake(wake, target, summary, 'scheduled')
  }

  private async deliverWake(wake: WakeRecord, target: FrontTarget, summary: PumpSummary, revertStatus: 'scheduled' | 'queued_host'): Promise<'again' | 'wait'> {
    const wakeId = wake.wake_id
    // Claim the single-flight lease atomically against other connections.
    const claimed = this.store.exclusive(() => {
      const current = this.store.bridge.getWake(wakeId)
      if (!current || !ACTIVE_WAKE.has(current.status)) return undefined
      const nowMs = this.nowMs()
      if (current.status === 'delivering' && current.lease_until && Date.parse(current.lease_until) > nowMs) return undefined
      const next: WakeRecord = {
        ...current, status: 'delivering', lease_owner: this.ownerId, lease_until: new Date(nowMs + this.leaseMs).toISOString(),
        last_checked_at: new Date(nowMs).toISOString(), front_session_id: target.sessionId,
      }
      this.store.bridge.saveWake(next)
      return next
    })
    if (!claimed) return 'wait'

    // Re-read the domain and the notice revisions in the same transaction; prune everything stale before sending.
    const prepared = this.store.exclusive(() => {
      const current = this.store.bridge.getWake(wakeId)
      if (!current || current.status !== 'delivering' || current.lease_owner !== this.ownerId) return undefined
      const now = this.isoNow()
      const liveRefs: WakeNoticeRevision[] = []
      for (const ref of current.notice_revisions) {
        const notice = this.store.bridge.getNotice(ref.notice_id)
        if (!notice || notice.revision !== ref.revision) continue
        if ((notice.state !== 'pending' && notice.state !== 'queued') || !notice.must_wake) continue
        const verdict = this.validateNotice(notice)
        if (verdict.live) { liveRefs.push(ref); continue }
        this.invalidateNotice(notice, verdict.nextState, verdict.reason, now)
      }
      if (!liveRefs.length) {
        this.store.bridge.saveWake({
          ...current, status: 'cancelled', last_error: 'all notices stale', last_checked_at: now,
          lease_owner: undefined, lease_until: undefined, next_attempt_at: undefined,
        })
        return { cancelled: true as const }
      }
      const liveNotices = liveRefs.map(ref => this.store.bridge.getNotice(ref.notice_id)).filter((notice): notice is NoticeRecord => notice !== undefined)
      const text = this.buildDigest(liveNotices)
      const nextWake: WakeRecord = { ...current, notice_revisions: liveRefs }
      this.store.bridge.saveWake(nextWake)
      return { cancelled: false as const, wake: nextWake, liveNotices, text }
    })
    if (!prepared) return 'wait'
    if (prepared.cancelled) return 'again'

    // Fresh status check right before the host call. A TOCTOU race after this check is allowed: the host queues to
    // next-turn and AgentDelivery deduplicates, so nothing is lost; the pump itself never calls followup while busy.
    let fresh: FrontTarget | undefined
    try { fresh = await this.adapter.target() } catch (error) {
      this.log('front bridge could not resolve the front window before send', error)
      fresh = undefined
    }
    if (!fresh || fresh.sessionId !== target.sessionId || fresh.status !== 'idle') {
      this.releaseClaim(wakeId, revertStatus, fresh ? undefined : 'front_unavailable')
      return 'wait'
    }

    // Count the attempt before calling the host; this survives a crash between here and the host call, bounding retries.
    const sending = this.store.exclusive(() => {
      const current = this.store.bridge.getWake(wakeId)
      if (!current || current.status !== 'delivering' || current.lease_owner !== this.ownerId) return undefined
      const now = this.isoNow()
      const next: WakeRecord = {
        ...current, attempts: current.attempts + 1, last_checked_at: now,
        next_attempt_at: undefined, last_error: undefined, front_session_id: fresh.sessionId,
        host_message_id: current.host_message_id ?? `dsh-superagent:flow:${wakeId}`,
      }
      this.store.bridge.saveWake(next)
      return next
    })
    if (!sending) return 'wait'

    const requestId = `flow:${wakeId}`
    let result: 'accepted' | 'busy' | 'unavailable'
    try {
      result = await this.adapter.send(fresh, { requestId, text: prepared.text })
    } catch (error) {
      const message = errorText(error)
      const aborted = this.stopped || (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message)))
      this.store.exclusive(() => {
        const current = this.store.bridge.getWake(wakeId)
        if (!current || current.status !== 'delivering' || current.lease_owner !== this.ownerId) return
        const nowMs = this.nowMs()
        const now = new Date(nowMs).toISOString()
        if (aborted) {
          this.store.bridge.saveWake({
            ...current, status: revertStatus, attempts: Math.max(0, current.attempts - 1),
            lease_owner: undefined, lease_until: undefined, last_checked_at: now, last_error: undefined,
          })
          return
        }
        if (current.attempts >= this.maxAttempts) {
          this.markDeadInTx(current, message, now)
          return
        }
        const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.max(0, current.attempts - 1))
        this.store.bridge.saveWake({
          ...current, status: 'failed', next_attempt_at: new Date(nowMs + delay).toISOString(), last_error: message,
          lease_owner: undefined, lease_until: undefined, last_checked_at: now,
        })
        for (const ref of current.notice_revisions) {
          const notice = this.store.bridge.getNotice(ref.notice_id)
          if (!notice || notice.revision !== ref.revision || notice.state !== 'queued' || !notice.must_wake) continue
          this.store.bridge.saveNotice({ ...notice, state: 'pending', updated_at: now })
        }
      })
      this.log(`front bridge host send failed for ${wakeId}: ${message}`)
      return 'wait'
    }

    if (result === 'busy' || result === 'unavailable') {
      this.store.exclusive(() => {
        const current = this.store.bridge.getWake(wakeId)
        if (!current || current.status !== 'delivering' || current.lease_owner !== this.ownerId) return
        const now = this.isoNow()
        this.store.bridge.saveWake({
          ...current, status: revertStatus, attempts: Math.max(0, current.attempts - 1),
          lease_owner: undefined, lease_until: undefined, last_checked_at: now,
          ...result === 'unavailable' ? { last_error: 'front_unavailable' } : { last_error: undefined },
        })
      })
      return 'wait'
    }

    // Host accepted and flushed the message: record queued_host and mark the delivered notice revisions queued.
    this.store.exclusive(() => {
      const current = this.store.bridge.getWake(wakeId)
      if (!current) return
      const now = this.isoNow()
      const owned = current.status === 'delivering' && current.lease_owner === this.ownerId
      const next: WakeRecord = owned
        ? {
          ...current, status: 'queued_host', accepted_at: now, front_session_id: fresh.sessionId,
          host_message_id: current.host_message_id ?? `dsh-superagent:flow:${wakeId}`,
          lease_owner: undefined, lease_until: undefined, next_attempt_at: undefined, last_checked_at: now, last_error: undefined,
        }
        : current
      if (owned) this.store.bridge.saveWake(next)
      for (const ref of next.notice_revisions) {
        const notice = this.store.bridge.getNotice(ref.notice_id)
        if (!notice || notice.revision !== ref.revision || notice.state !== 'pending' || !notice.must_wake) continue
        this.store.bridge.saveNotice({
          ...notice, state: 'queued', must_wake: true, last_delivered_revision: notice.revision, updated_at: now,
        })
      }
    })
    summary.delivered++
    // The host may already have consumed the message (for example a synchronous fake host); check once without blocking.
    try {
      const state = await this.adapter.messageState(fresh, requestId)
      if (state === 'consumed') {
        this.markConsumed(wakeId)
        summary.consumed++
        return 'again'
      }
    } catch (error) { this.log('front bridge could not confirm message state after send', error) }
    return 'wait'
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Health

  private updateHealth(overrideDetail?: string): void {
    if (!this.health) return
    const nowMs = this.nowMs()
    const at = new Date(nowMs).toISOString()
    if (overrideDetail !== undefined) {
      this.health.set({ state: 'error', detail: `front_unavailable: ${overrideDetail}`, at })
      return
    }
    const wakes = this.store.bridge.listWakes(this.consumerId)
    const active = wakes.filter(wake => ACTIVE_WAKE.has(wake.status)).sort(byCreated)[0]
    const pending = this.store.bridge.listNotices(this.consumerId).filter(notice => notice.state === 'pending' && notice.must_wake)
    const dead = wakes.filter(wake => wake.status === 'dead').sort(byCreated).at(-1)
    const recentlyDead = dead !== undefined && nowMs - (Date.parse(dead.last_checked_at ?? dead.created_at) || 0) < this.deadCooldownMs
    if (recentlyDead && pending.length) {
      this.health.set({
        state: 'error', at,
        detail: `Wake ${dead.wake_id} is dead after ${dead.attempts} attempts: ${dead.last_error ?? 'unknown'}; ${pending.length} notice(s) still pending`,
      })
      return
    }
    const liveRefCount = active ? active.notice_revisions.filter(ref => {
      const notice = this.store.bridge.getNotice(ref.notice_id)
      return notice !== undefined && notice.revision === ref.revision && (notice.state === 'pending' || notice.state === 'queued') && notice.must_wake
    }).length : 0
    if (active?.last_error === 'front_unavailable' && (pending.length > 0 || liveRefCount > 0)) {
      this.health.set({
        state: 'error', at, detail: `front_unavailable: the front Agent is not loaded; wake ${active.wake_id} is ${active.status}, ${pending.length} notice(s) pending`,
      })
      return
    }
    if (active?.last_error === 'front_unavailable') {
      this.health.set({ state: 'ready', at, detail: 'Nothing waiting' })
      return
    }
    if (active?.status === 'failed') {
      this.health.set({
        state: 'error', at,
        detail: `Wake ${active.wake_id} failed attempt ${active.attempts}/${this.maxAttempts}: ${active.last_error ?? 'unknown'}; retrying at ${active.next_attempt_at ?? 'unknown'}`,
      })
      return
    }
    if (active) {
      this.health.set({ state: 'ready', at, detail: `Wake ${active.wake_id} is ${active.status}; ${pending.length} notice(s) pending` })
      return
    }
    if (pending.length) {
      this.health.set({ state: 'ready', at, detail: `${pending.length} pending notice(s) waiting for an idle front window` })
      return
    }
    this.health.set({ state: 'ready', at, detail: 'Nothing waiting' })
  }
}
