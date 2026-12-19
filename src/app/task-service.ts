/**
 * P3 TaskService: the single control and query implementation for Superagent work. The front window's eight
 * `superagent_*` tools, the panel's HTTP routes and the dispatcher's retry/note/pause tools are thin adapters over this
 * class: every submit, stop, stopAll, pause/resume, answer, retry and note is validated, made idempotent by its
 * command id, executed in one Store transaction (with the matching `flow_fact` rows) and audited in the `command`
 * ledger here. Queries (`view`, `inbox`, `stopStatus`) read the same Store/Question/executor truth the FrontBridge and
 * the panel use; notices are only pointers and are revalidated against the domain.
 */
import { randomUUID } from 'node:crypto'
import {
  AnswerError, canRetry, key, latestAssignment, latestReport, liveTicket, ticketStage,
  type CommandDecision, type CommandRecord, type Engine, type FlowFactInput, type QuestionRecord, type QuestionStatus,
  type Ticket, type TicketOutcome, type Trigger,
} from '../core/index.ts'
import type { DshExecutor, QuiescenceView } from '../executor/dsh.ts'
import { FRONT_CONSUMER, noticeLiveness } from './front-bridge.ts'
import { FRONT_OWNER_ID, FRONT_SOURCE, frontTrigger } from '../sources/front.ts'
import type { Settings } from './settings.ts'
import type { Store } from './store.ts'

/** Who issued a control command: the front window's tools, the panel's HTTP routes, or the hidden dispatcher's tools. */
export type TaskActor = 'front' | 'panel' | 'orchestrator'
/** Commands recorded in the ledger. */
export type TaskTool = 'submit' | 'stop' | 'stop_all' | 'pause' | 'answer' | 'retry' | 'note'
/** Lifecycle of a command row: executed, refused before execution, stale at execution, or unexpectedly failed. */
export type TaskCommandStatus = 'succeeded' | 'refused' | 'stale' | 'failed'
/** Structured refusal: every failure has `ok:false` plus a stable code, a message, and optional current state. */
export interface TaskFailure { ok: false; code: string; message: string; current_state?: unknown; [extra: string]: unknown }
export type TaskResult = ({ ok: true } & Record<string, unknown>) | TaskFailure
/** What the tool handler obtained from the host userQuestions approval; only `approved` lets a front command run. */
export interface TaskConfirmation {
  decision: CommandDecision
  decided_at: string
  target_snapshot?: unknown
  error?: string
  pending?: true
}

/** Snapshots shown on approval cards and stored on the command row. */
export interface StopSnapshot { kind: 'stop'; ticket_id: string; title: string; state: string }
export interface StopAllSnapshot { kind: 'stop_all'; ticket_ids: string[]; tickets: { ticket_id: string; title: string }[]; count: number }
export interface AnswerSnapshot { kind: 'answer'; ticket_id: string; title: string; question_id: string; revision: number; text: string }
export interface RetrySnapshot { kind: 'retry'; ticket_id: string; title: string; ticket_version: number; old_question: { question_id: string; version: number; text: string } | null }

export const ANSWER_MAX_CHARS = 4000
export const NOTE_MAX_CHARS = 4000
export const SUBMIT_MAX_CHARS = 20000
export const COMMAND_ID_MAX_CHARS = 120
/** How long stop/stopAll wait for the executor to settle before answering with the truthful current quiescence. */
export const STOP_WAIT_MS = 300

/** A Question as the query layer reports it (the Store's Question row, not the legacy attention projection). */
export interface TaskQuestionView {
  question_id: string
  ticket_id: string
  text: string
  version: number
  status: QuestionStatus
  asked_at: string
  assignment_id?: string
  respond_via?: string
  answered_at?: string
  answer_input_id?: string
  delivered_at?: string
  read_at?: string
  resolved_at?: string
  resolved_by?: string
}
export interface TaskReportView { state: string; summary: string; at: string; report_id: string; truncated: boolean; chars: number }
export interface TaskAssignmentView { id: string; state: string; started_at?: string; ended_at?: string; ended_reason?: string; report_state?: string }
export interface TaskTicketView {
  ticket_id: string
  title: string
  stage: string
  state: 'open' | 'ended'
  outcome?: TicketOutcome
  ended_at?: string
  ended_by?: string
  ended_reason?: string
  waiting_on?: string[]
  started_at: string
  elapsed_ms: number
  updated_at: string
  /** The ticket's optimistic revision for retry: its number of Assignments (attempts). */
  ticket_version: number
  assignment: TaskAssignmentView | null
  report: TaskReportView | null
  question: TaskQuestionView | null
  /** Compatibility alias derived from the current Question (never from `ticket.attention`). */
  attention: { question: string; question_id: string; version: number; status: QuestionStatus; trigger_id?: string } | null
  reason?: string
  delivery_error?: string
}
export interface TaskView {
  as_of: string
  domain_version: number
  paused: boolean
  pause: { paused: boolean; at?: string; by?: string; command_id?: string }
  load: { running: number; queued: number }
  setup: { configured: boolean }
  open: TaskTicketView[]
  ended: TaskTicketView[]
}
export interface TaskInboxWake { wake_id: string; status: string; attempts: number; host_message_id?: string; created_at: string; accepted_at?: string; last_error?: string }
export interface TaskInboxEntry {
  notice_id: string
  revision: number
  coalesce_key: string
  topic: string
  ticket_id?: string
  question_id?: string
  /** Domain revalidation of the pointer: true only while the Ticket/Question still warrants the notice. */
  live: boolean
  reason?: string
  title?: string
  stage?: string
  summary?: string
  question: TaskQuestionView | null
  notice_state: string
  must_wake: boolean
  priority: string
  wake: TaskInboxWake | null
  updated_at: string
}
export interface TaskInboxView {
  as_of: string
  consumer: string
  paused: boolean
  entries: TaskInboxEntry[]
  live_count: number
  stale_count: number
  wakes: Record<string, number>
  stop_status?: unknown
}

export interface TaskServiceHost {
  readonly store: Store
  readonly engine: Pick<Engine, 'receive' | 'stopTicket' | 'retryTicket' | 'answerQuestion' | 'note'>
  readonly settings: Pick<Settings, 'pause'>
  readonly executor: Pick<DshExecutor, 'activeCount' | 'quiescence' | 'awaitQuiet'>
  /** Whether setup is complete enough to accept new work (Front source and every required account verified). */
  configured(): boolean
  /** Schedules an Engine pass after a submit committed (never inside the transaction). */
  requestPass(): void
  now?: () => number
  stopWaitMs?: number
}

const fail = (code: string, message: string, current_state?: unknown): TaskFailure =>
  ({ ok: false, code, message, ...(current_state !== undefined ? { current_state } : {}) })

/** Recursively key-sorted value for a stable args digest. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const name of Object.keys(value as Record<string, unknown>).sort()) sorted[name] = stable((value as Record<string, unknown>)[name])
    return sorted
  }
  return value
}
const digestArgs = (tool: string, args: unknown): string => key('command-args', tool, JSON.stringify(stable(args ?? {})))
const iso = (ms: number): string => new Date(ms).toISOString()
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const textValue = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
const numberValue = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined

function questionView(question: QuestionRecord): TaskQuestionView {
  return { question_id: question.question_id, ticket_id: question.ticket_id, text: question.text, version: question.version, status: question.status,
    asked_at: question.asked_at,
    ...question.assignment_id !== undefined ? { assignment_id: question.assignment_id } : {},
    ...question.respond_via !== undefined ? { respond_via: question.respond_via } : {},
    ...question.answered_at !== undefined ? { answered_at: question.answered_at } : {},
    ...question.answer_input_id !== undefined ? { answer_input_id: question.answer_input_id } : {},
    ...question.delivered_at !== undefined ? { delivered_at: question.delivered_at } : {},
    ...question.read_at !== undefined ? { read_at: question.read_at } : {},
    ...question.resolved_at !== undefined ? { resolved_at: question.resolved_at } : {},
    ...question.resolved_by !== undefined ? { resolved_by: question.resolved_by } : {} }
}

function elapsed(startedAt: string, untilMs: number): number {
  const from = Date.parse(startedAt)
  return Number.isFinite(from) && Number.isFinite(untilMs) ? Math.max(0, untilMs - from) : 0
}
/** The panel-facing stage wording: person/<action>, working, working/queued, idle or ended. */
export function taskStageLabel(ticket: Ticket): string {
  const stage = ticketStage(ticket)
  return ticket.ended ? 'ended'
    : stage.stage === 'person' ? `person/${stage.action}`
    : stage.stage === 'working' ? stage.action === 'queued' ? 'working/queued' : 'working'
    : 'idle'
}
const REPORT_PREVIEW = 500

/** One ticket as TaskQuery reports it: live Store truth plus its current Question. */
export function taskTicketView(store: Pick<Store, 'questions'>, ticket: Ticket, nowMs: number): TaskTicketView {
  const stage = taskStageLabel(ticket)
  const started_at = ticket.ended ? ticket.createdAt : latestAssignment(ticket)?.startedAt ?? ticket.createdAt
  const elapsed_ms = ticket.ended ? elapsed(ticket.createdAt, Date.parse(ticket.ended.at)) : elapsed(started_at, nowMs)
  const assignment = latestAssignment(ticket) ?? null
  const report = latestReport(ticket)
  const reportView: TaskReportView | null = report && assignment
    ? { state: report.state, summary: report.summary.length > REPORT_PREVIEW ? `${report.summary.slice(0, REPORT_PREVIEW)}…` : report.summary,
      at: report.at, report_id: `report:${ticket.id}:${assignment.id}:${report.at}:${report.state}`,
      truncated: report.summary.length > REPORT_PREVIEW, chars: report.summary.length }
    : null
  const current = store.questions.openByTicket(ticket.id)
  const question = current ? questionView(current) : null
  return {
    ticket_id: ticket.id, title: ticket.title, stage, state: ticket.ended ? 'ended' : 'open',
    ...ticket.ended ? { outcome: ticket.ended.outcome, ended_at: ticket.ended.at, ended_by: ticket.ended.by,
      ...ticket.ended.reason !== undefined ? { ended_reason: ticket.ended.reason } : {} } : {},
    ...ticket.waitingOn?.length ? { waiting_on: [...ticket.waitingOn] } : {},
    started_at, elapsed_ms, updated_at: ticket.updatedAt, ticket_version: ticket.assignments.length,
    assignment: assignment ? { id: assignment.id, state: assignment.state,
      ...assignment.startedAt !== undefined ? { started_at: assignment.startedAt } : {},
      ...assignment.endedAt !== undefined ? { ended_at: assignment.endedAt } : {},
      ...assignment.endedReason !== undefined ? { ended_reason: assignment.endedReason } : {},
      ...assignment.report?.state !== undefined ? { report_state: assignment.report.state } : {} } : null,
    report: reportView, question,
    attention: question ? { question: question.text, question_id: question.question_id, version: question.version, status: question.status,
      ...current?.trigger_id !== undefined ? { trigger_id: current.trigger_id } : {} } : null,
    ...report && (report.state === 'blocked' || report.state === 'failed') ? { reason: report.summary } : {},
    ...current && current.status === 'delivery_failed' ? { reason: `answer delivery failed${ticket.delivery ? `: ${ticket.delivery.error}` : ''}` } : {},
    ...ticket.delivery ? { delivery_error: ticket.delivery.error } : {},
  }
}

const REFUSAL: Record<Exclude<CommandDecision, 'approved'>, { code: string; message: string }> = {
  rejected: { code: 'HUMAN_REJECTED', message: 'The owner rejected this action; nothing was executed.' },
  cancelled: { code: 'HUMAN_CANCELLED', message: 'The confirmation was cancelled; nothing was executed.' },
  timeout: { code: 'HUMAN_TIMEOUT', message: 'The owner did not answer the confirmation in time; nothing was executed.' },
  unavailable: { code: 'CONFIRMATION_UNAVAILABLE', message: 'The owner could not be asked to confirm; nothing was executed.' },
  bad_answer: { code: 'CONFIRM_BAD_ANSWER', message: 'The confirmation answer was not a valid owner approval; nothing was executed.' },
  stale: { code: 'CONFIRM_STALE', message: 'The state changed after confirmation; nothing was executed. Confirm again.' },
}
const STALE_CODES = new Set(['not_open', 'question_not_open', 'version_mismatch', 'question_not_found', 'not_retryable', 'CONFIRM_STALE', 'ticket_ended'])

/**
 * The one TaskService. Construct with the Store, Engine, Settings pause, executor quiescence, setup state and pass
 * scheduler; the Runtime creates exactly one and hands it to the front tools, HTTP routes and dispatcher tools.
 */
export class TaskService {
  private readonly store: Store
  private readonly host: TaskServiceHost
  private readonly nowMs: () => number
  private readonly stopWaitMs: number
  constructor(host: TaskServiceHost) {
    this.host = host
    this.store = host.store
    this.nowMs = host.now ?? (() => Date.now())
    this.stopWaitMs = host.stopWaitMs ?? STOP_WAIT_MS
  }
  private isoNow(): string { return iso(this.nowMs()) }

  // ---------------------------------------------------------------------------------------------------------------
  // Query

  /** The single status view: live Store stages/reports/current Questions, paused state and executor load. */
  view(endedLimit = 10): TaskView {
    const now = this.nowMs()
    const settings = this.store.settings()
    const openTickets = this.store.tickets.open().slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const endedTickets = this.store.tickets.list().filter(ticket => !liveTicket(ticket))
      .sort((a, b) => (b.ended?.at ?? b.updatedAt).localeCompare(a.ended?.at ?? a.updatedAt)).slice(0, Math.max(0, endedLimit))
    const queued = openTickets.filter(ticket => { const stage = ticketStage(ticket); return stage.stage === 'working' && stage.action === 'queued' }).length
    const version = this.store.db.prepare('SELECT IFNULL(MAX(seq), 0) AS seq FROM flow_fact').get()
    const pauseRow = this.store.db.prepare("SELECT value FROM flow_fact WHERE kind = 'pause.changed' ORDER BY seq DESC LIMIT 1").get()
    const pauseFact = pauseRow ? JSON.parse(String(pauseRow.value)) as { occurred_at?: string; payload?: Record<string, unknown> } : undefined
    const pausePayload = pauseFact?.payload ?? {}
    const pauseAt = pauseFact?.occurred_at
    const pauseBy = textValue(pausePayload.actor)
    const pauseCommand = textValue(pausePayload.command_id)
    return {
      as_of: iso(now), domain_version: Number(version?.seq ?? 0), paused: settings.paused,
      pause: { paused: settings.paused, ...pauseAt !== undefined ? { at: pauseAt } : {}, ...pauseBy !== undefined ? { by: pauseBy } : {},
        ...pauseCommand !== undefined ? { command_id: pauseCommand } : {} },
      load: { running: this.host.executor.activeCount(), queued },
      setup: { configured: this.host.configured() },
      open: openTickets.map(ticket => taskTicketView(this.store, ticket, now)),
      ended: endedTickets.map(ticket => taskTicketView(this.store, ticket, now)),
    }
  }

  /** The front window's inbox: current FrontBridge notice pointers, each revalidated against domain truth. */
  async inbox(consumer = FRONT_CONSUMER, options: { command_id?: string } = {}): Promise<TaskInboxView> {
    const notices = this.store.bridge.listNotices(consumer)
    const wakes = this.store.bridge.listWakes(consumer)
    const wakesByStatus: Record<string, number> = {}
    for (const wake of wakes) wakesByStatus[wake.status] = (wakesByStatus[wake.status] ?? 0) + 1
    const rank: Record<string, number> = { urgent: 3, normal: 2, low: 1 }
    const entries: TaskInboxEntry[] = notices.map(notice => {
      const verdict = noticeLiveness(this.store, notice)
      const ticket = notice.ticket_id ? this.store.tickets.get(notice.ticket_id) : undefined
      const questionId = notice.question_id ?? textValue(notice.payload.question_id)
      const question = questionId ? this.store.questions.get(questionId) : undefined
      const wake = wakes.filter(item => item.notice_revisions.some(revision => revision.notice_id === notice.notice_id))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.wake_id.localeCompare(a.wake_id))[0]
      const summary = textValue(notice.payload.summary) ?? (verdict.live && verdict.report ? textValue(verdict.report.summary) : undefined)
      return {
        notice_id: notice.notice_id, revision: notice.revision, coalesce_key: notice.coalesce_key, topic: notice.topic_kind,
        ...notice.ticket_id ? { ticket_id: notice.ticket_id } : {}, ...questionId ? { question_id: questionId } : {},
        live: verdict.live, ...verdict.live ? {} : { reason: verdict.reason },
        ...ticket ? { title: ticket.title, stage: taskStageLabel(ticket) } : {},
        ...summary !== undefined ? { summary } : {},
        question: question ? questionView(question) : null,
        notice_state: notice.state, must_wake: notice.must_wake, priority: notice.priority,
        wake: wake ? { wake_id: wake.wake_id, status: wake.status, attempts: wake.attempts,
          ...wake.host_message_id !== undefined ? { host_message_id: wake.host_message_id } : {},
          created_at: wake.created_at, ...wake.accepted_at !== undefined ? { accepted_at: wake.accepted_at } : {},
          ...wake.last_error !== undefined ? { last_error: wake.last_error } : {} } : null,
        updated_at: notice.updated_at,
      }
    }).sort((a, b) => Number(b.live) - Number(a.live) || (rank[b.priority] ?? 2) - (rank[a.priority] ?? 2) || a.notice_id.localeCompare(b.notice_id))
    const live = entries.filter(entry => entry.live).length
    return {
      as_of: this.isoNow(), consumer, paused: this.store.settings().paused, entries,
      live_count: live, stale_count: entries.length - live, wakes: wakesByStatus,
      ...options.command_id ? { stop_status: await this.stopStatus(options.command_id) } : {},
    }
  }

  /** The audited command row for `commandId`, or undefined. */
  command(commandId: string): CommandRecord | undefined { return this.store.commands.get(commandId) }

  /**
   * Truthful quiescence of the tickets a stop/stopAll command froze: asks the executor for the live snapshot and
   * reports `quiescent` only when the worker/agent, background jobs and subagents, settling looks, startup/retry
   * reservations and queued launch/delivery effects are all done. `ended` alone is never quiescence.
   */
  async stopStatus(commandId: string): Promise<TaskResult & { quiet?: boolean; status?: 'quiescent' | 'pending'; tickets?: QuiescenceView['tickets']; unknown?: string[]; checked_at?: string; command_id?: string; tool?: string; decision?: string; command_status?: string }> {
    const record = this.store.commands.get(commandId)
    if (!record) return fail('unknown_command', `Unknown command: ${commandId}`)
    if (record.tool !== 'stop' && record.tool !== 'stop_all') {
      return fail('not_stop_command', `Command ${commandId} is ${record.tool}, not a stop command`, { tool: record.tool, command_id: commandId })
    }
    const snapshot = isRecord(record.target_snapshot) ? record.target_snapshot : {}
    const ids = record.tool === 'stop'
      ? [textValue(record.ticket_id) ?? textValue(snapshot.ticket_id)].filter((id): id is string => id !== undefined)
      : (Array.isArray(snapshot.ticket_ids) ? snapshot.ticket_ids.filter((id): id is string => typeof id === 'string') : [])
    const view = await this.host.executor.quiescence(ids)
    return { ok: true, command_id: commandId, tool: record.tool, decision: record.decision, command_status: record.status,
      quiet: view.quiet, status: view.quiet ? 'quiescent' : 'pending', tickets: view.tickets, unknown: view.unknown, checked_at: view.checked_at }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Command ledger helpers

  /** Digest of the caller-supplied (model) arguments of one command, excluding command_id and internal snapshots. */
  private digest(tool: TaskTool, args: unknown): string { return digestArgs(tool, args) }

  private replayOrConflict(existing: CommandRecord, tool: TaskTool, args: unknown): TaskResult {
    if (existing.tool !== tool || existing.args_digest !== digestArgs(tool, args)) {
      return fail('command_conflict', `command_id ${existing.command_id} was already used for a different command`, { command_id: existing.command_id, tool: existing.tool })
    }
    return existing.result as TaskResult
  }

  /** Returns the stored result/refusal of an already-recorded command id, undefined when the id is new. */
  replay(tool: TaskTool, commandId: string, args: Record<string, unknown>): TaskResult | undefined {
    const existing = this.store.commands.get(commandId)
    return existing ? this.replayOrConflict(existing, tool, args) : undefined
  }

  /**
   * Records a refused (not approved) confirmation as the command's definitive result and returns the refusal the tool
   * handler shows the model. Nothing in the domain changes. A command id already used returns its stored outcome.
   */
  async refuse(input: { tool: TaskTool; command_id: string; actor: TaskActor; args: Record<string, unknown>; snapshot?: unknown;
    decision: Exclude<CommandDecision, 'approved'>; error?: string; pending?: true }): Promise<TaskFailure> {
    const existing = this.store.commands.get(input.command_id)
    if (existing) return this.replayOrConflict(existing, input.tool, input.args) as TaskFailure
    const mapped = REFUSAL[input.decision]
    const code = input.decision === 'unavailable' && input.pending ? 'CONFIRM_PENDING' : mapped.code
    const message = input.decision === 'unavailable' && input.pending
      ? 'Another Superagent confirmation is already waiting for the owner; nothing was executed.'
      : mapped.message
    const result: TaskFailure = { ok: false, code, message, command_id: input.command_id, decision: input.decision,
      ...input.error !== undefined ? { error: input.error } : {} }
    const at = this.isoNow()
    const args = input.args
    try {
      this.store.exclusive(() => {
        if (this.store.commands.get(input.command_id)) return
        this.store.commands.save({ command_id: input.command_id, tool: input.tool, actor: input.actor,
          ...textValue(args.ticket_id) !== undefined ? { ticket_id: textValue(args.ticket_id) } : {},
          ...textValue(args.question_id) !== undefined ? { question_id: textValue(args.question_id) } : {},
          args_digest: digestArgs(input.tool, input.args), target_snapshot: input.snapshot ?? null,
          decision: input.decision, decided_at: at, status: input.decision === 'stale' ? 'stale' : 'refused', result, created_at: at, finished_at: at })
      })
    } catch { /* the refusal result still stands; the audit write is best-effort here */ }
    return result
  }

  /** Records a command row inside the caller's open transaction. */
  private saveCommand(record: { command_id: string; tool: TaskTool; actor: TaskActor; ticket_id?: string; question_id?: string; args: Record<string, unknown>;
    snapshot: unknown; decision: CommandDecision; decided_at: string; status: TaskCommandStatus; result: TaskResult; at: string }): CommandRecord {
    const row: CommandRecord = { command_id: record.command_id, tool: record.tool, actor: record.actor,
      ...record.ticket_id !== undefined ? { ticket_id: record.ticket_id } : {},
      ...record.question_id !== undefined ? { question_id: record.question_id } : {},
      args_digest: digestArgs(record.tool, record.args), target_snapshot: record.snapshot,
      decision: record.decision, decided_at: record.decided_at, status: record.status, result: record.result,
      created_at: record.at, finished_at: this.isoNow() }
    this.store.commands.save(row)
    return row
  }

  // ---------------------------------------------------------------------------------------------------------------
  // submit

  /**
   * Submits a new front-window request: one transaction writes the command, the real front Trigger via
   * `Engine.receive` (which queues a real Eval under the front Source's Policy) and the quiet `task.submitted` fact.
   * Idempotent by `client_request_id` (same id + same text returns the original result; different text conflicts).
   * Refused while setup is incomplete or processing is paused, without storing a Trigger or fact.
   */
  async submit(input: { text: string; client_request_id?: string; actor?: TaskActor }): Promise<TaskResult> {
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (text === '') return fail('invalid_arguments', 'text must be a non-empty string')
    if (text.length > SUBMIT_MAX_CHARS) return fail('invalid_arguments', `text is too long (max ${SUBMIT_MAX_CHARS} characters)`)
    const requestId = (input.client_request_id ?? '').trim() || randomUUID()
    if (!/^[A-Za-z0-9._:-]{1,120}$/.test(requestId)) return fail('invalid_arguments', 'client_request_id must match [A-Za-z0-9._:-]{1,120}')
    const tool: TaskTool = 'submit'
    const commandId = `front-submit:${requestId}`
    const args = { text, client_request_id: requestId }
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    if (!this.host.configured()) return fail('setup_incomplete', 'Setup is not complete; no work was submitted.')
    if (this.store.settings().paused) return fail('paused', 'Processing is paused; resume before submitting new work.')
    const trigger = frontTrigger(requestId, text, this.isoNow())
    let outcome: TaskResult | undefined
    try {
      this.store.exclusive(() => {
        const again = this.store.commands.get(commandId)
        if (again) { outcome = this.replayOrConflict(again, tool, args); return }
        const received = this.host.engine.receive(trigger)
        if (received === 'filtered') { outcome = fail('submit_rejected', 'The front Source is not listening; no work was submitted.'); return }
        const at = trigger.at
        const truncated = text.length > 1000
        const fact: FlowFactInput = { event_id: `submit:${requestId}:submitted`, kind: 'task.submitted', occurred_at: at, submission_id: requestId,
          title: text.slice(0, 200), summary: truncated ? text.slice(0, 1000) : text, ...truncated ? { summary_truncated: true } : {},
          wake: 'quiet', priority: 'normal', coalesce_key: `submit:${requestId}`,
          source_ref: { trigger_id: trigger.id, actor: FRONT_OWNER_ID }, caused_by: { command_id: commandId, trigger_id: trigger.id },
          payload: { request_id: requestId, trigger_id: trigger.id, source: FRONT_SOURCE, received } }
        this.store.flow.append(fact)
        const result: TaskResult = { ok: true, command_id: commandId, request_id: requestId, trigger_id: trigger.id, state: 'queued', ticket_id: null }
        this.saveCommand({ command_id: commandId, tool, actor: input.actor ?? 'front', ticket_id: undefined, args, snapshot: { request_id: requestId, trigger_id: trigger.id },
          decision: 'approved', decided_at: at, status: 'succeeded', result, at })
        outcome = result
      })
    } catch (error) {
      return fail('submit_failed', error instanceof Error ? error.message : String(error))
    }
    if (outcome?.ok) this.host.requestPass()
    return outcome ?? fail('submit_failed', 'submit produced no result')
  }

  // ---------------------------------------------------------------------------------------------------------------
  // stop / stopAll

  /** Pre-confirmation check and frozen snapshot for stopping one ticket; no writes. */
  previewStop(ticketId: string): TaskResult {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return fail('unknown_ticket', `Unknown ticket: ${ticketId}`, { ticket_id: ticketId })
    if (!liveTicket(ticket)) return this.notOpen(ticket)
    const snapshot: StopSnapshot = { kind: 'stop', ticket_id: ticket.id, title: ticket.title, state: taskStageLabel(ticket) }
    return { ok: true, snapshot }
  }
  private notOpen(ticket: Ticket, extra: Record<string, unknown> = {}): TaskFailure {
    const ended = ticket.ended!
    return { ok: false, code: 'not_open', message: `Ticket already ended (${ended.outcome}${ended.by ? `, by ${ended.by}` : ''}); not stopped`,
      ticket_id: ticket.id, title: ticket.title, stopped: false, outcome: ended.outcome, ended, current_state: { ended, ticket_version: ticket.assignments.length },
      ...extra } as TaskFailure
  }

  private gate(actor: TaskActor, confirmation?: TaskConfirmation): TaskFailure | undefined {
    if (confirmation && confirmation.decision === 'approved') return undefined
    if (actor === 'front') return fail('CONFIRMATION_REQUIRED', 'A front-window control command needs the owner\'s confirmation; nothing was executed.')
    return undefined
  }
  private async refusalFor(actor: TaskActor, confirmation: TaskConfirmation | undefined, tool: TaskTool, commandId: string, args: Record<string, unknown>, snapshot?: unknown): Promise<TaskFailure | undefined> {
    if (!confirmation || confirmation.decision === 'approved') return undefined
    return this.refuse({ tool, command_id: commandId, actor, args, snapshot: confirmation.target_snapshot ?? snapshot,
      decision: confirmation.decision as Exclude<CommandDecision, 'approved'>,
      ...confirmation.error !== undefined ? { error: confirmation.error } : {}, ...confirmation.pending ? { pending: true as const } : {} })
  }

  /**
   * Stops one open ticket in one transaction (human stop, fact, command). `ticketId` ended by another path returns
   * `stopped:false` with its actual ending; replaying the same command id returns the stored result. Front-origin calls
   * need an approved confirmation. After commit the executor cancels the worker/background work and the result carries
   * the truthful quiescence after a short wait.
   */
  async stop(input: { ticket_id: string; command_id?: string; actor: TaskActor }, confirmation?: TaskConfirmation): Promise<TaskResult> {
    const ticketId = typeof input.ticket_id === 'string' ? input.ticket_id.trim() : ''
    if (ticketId === '') return fail('invalid_arguments', 'ticket_id must be a non-empty string')
    const commandId = (input.command_id ?? '').trim() || randomUUID()
    if (commandId.length > COMMAND_ID_MAX_CHARS) return fail('invalid_arguments', `command_id is too long (max ${COMMAND_ID_MAX_CHARS} characters)`)
    const tool: TaskTool = 'stop'
    const args = { ticket_id: ticketId }
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    const gate = this.gate(input.actor, confirmation)
    if (gate) return gate
    const refusal = await this.refusalFor(input.actor, confirmation, tool, commandId, args)
    if (refusal) return refusal
    const at = this.isoNow()
    const decidedAt = confirmation?.decided_at ?? at
    let outcome: TaskResult | undefined
    let stopped = false
    try {
      this.store.exclusive(() => {
        const again = this.store.commands.get(commandId)
        if (again) { outcome = this.replayOrConflict(again, tool, args); return }
        const ticket = this.store.tickets.get(ticketId)
        if (!ticket) {
          const result: TaskFailure = { ...fail('unknown_ticket', `Unknown ticket: ${ticketId}`), ticket_id: ticketId, stopped: false }
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args, snapshot: { kind: 'stop', ticket_id: ticketId },
            decision: 'approved', decided_at: decidedAt, status: 'failed', result, at })
          outcome = result
          return
        }
        if (!liveTicket(ticket)) {
          const result = this.notOpen(ticket)
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args,
            snapshot: { kind: 'stop', ticket_id: ticketId, title: ticket.title, state: taskStageLabel(ticket) },
            decision: 'stale', decided_at: decidedAt, status: 'stale', result, at })
          outcome = result
          return
        }
        const ended = this.host.engine.stopTicket(ticketId, 'Stopped by the owner')
        const ok = ended.ended?.by === 'human' && ended.ended.outcome === 'stopped'
        const result: TaskResult = ok
          ? { ok: true, command_id: commandId, ticket_id: ended.id, title: ended.title, stopped: true, outcome: 'stopped', ended: ended.ended }
          : fail('not_stopped', `Ticket ended as ${ended.ended?.outcome ?? 'open'}; not stopped`, { ticket_id: ended.id, title: ended.title, stopped: false, ended: ended.ended, outcome: ended.ended?.outcome })
        this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args,
          snapshot: { kind: 'stop', ticket_id: ticketId, title: ticket.title, state: taskStageLabel(ticket) },
          decision: 'approved', decided_at: decidedAt, status: ok ? 'succeeded' : 'failed', result, at })
        outcome = result
        stopped = ok
      })
    } catch (error) {
      return fail('stop_failed', error instanceof Error ? error.message : String(error))
    }
    if (!outcome) return fail('stop_failed', 'stop produced no result')
    if (stopped && outcome.ok) {
      // The end has committed: the executor's afterCommit cancel/stop has started; wait briefly and report truth.
      const view = await this.host.executor.awaitQuiet([ticketId], this.stopWaitMs)
      const final: TaskResult = { ...outcome, quiescent: view.quiet, timed_out: view.timedOut, quiescence: view }
      this.updateResult(commandId, final)
      return final
    }
    return outcome
  }

  /** Updates a command's stored result after the post-commit quiescence check (still TaskService's own ledger row). */
  private updateResult(commandId: string, result: TaskResult): void {
    const record = this.store.commands.get(commandId)
    if (!record) return
    this.store.exclusive(() => {
      const current = this.store.commands.get(commandId)
      if (current) this.store.commands.save({ ...current, result, finished_at: this.isoNow() })
    })
  }

  /** Pre-confirmation snapshot of every open ticket for stopAll; no writes. */
  previewStopAll(): TaskResult {
    const open = this.store.tickets.open()
    const snapshot: StopAllSnapshot = { kind: 'stop_all', ticket_ids: open.map(ticket => ticket.id),
      tickets: open.map(ticket => ({ ticket_id: ticket.id, title: ticket.title })), count: open.length }
    return { ok: true, snapshot, empty: open.length === 0 }
  }

  /**
   * Stops every ticket in the command-start open snapshot inside ONE transaction: each end (human stop/fact) and the
   * single command row commit together. With `snapshot_ticket_ids` (the set the owner approved) the current open set
   * must still be exactly that set, else CONFIRM_STALE and nothing is stopped (no silent expansion). Every ticket's
   * actual result is returned, even when another path ended it first; quiescence is measured afterwards.
   */
  async stopAll(input: { command_id?: string; actor: TaskActor; snapshot_ticket_ids?: readonly string[] }, confirmation?: TaskConfirmation): Promise<TaskResult> {
    const commandId = (input.command_id ?? '').trim() || randomUUID()
    if (commandId.length > COMMAND_ID_MAX_CHARS) return fail('invalid_arguments', `command_id is too long (max ${COMMAND_ID_MAX_CHARS} characters)`)
    const tool: TaskTool = 'stop_all'
    const args: Record<string, unknown> = {}
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    // An approved empty snapshot has nothing to confirm: the tool handler calls this without a card when the open set is empty.
    const emptyApproved = input.snapshot_ticket_ids !== undefined && input.snapshot_ticket_ids.length === 0
    const effective = confirmation ?? (emptyApproved ? { decision: 'approved' as const, decided_at: this.isoNow() } : undefined)
    const gate = this.gate(input.actor, effective)
    if (gate) return gate
    const refusal = await this.refusalFor(input.actor, effective, tool, commandId, args)
    if (refusal) return refusal
    const at = this.isoNow()
    const decidedAt = effective?.decided_at ?? at
    const approvedIds = input.snapshot_ticket_ids ? [...input.snapshot_ticket_ids] : undefined
    type Tx = { result: TaskResult; ticketIds?: string[]; stopped?: boolean }
    let tx: Tx | undefined
    try {
      tx = this.store.exclusive((): Tx => {
        const again = this.store.commands.get(commandId)
        if (again) return { result: this.replayOrConflict(again, tool, args) }
        const open = this.store.tickets.open()
        const idsNow = open.map(ticket => ticket.id)
        if (approvedIds !== undefined) {
          const same = approvedIds.length === idsNow.length && approvedIds.every(id => idsNow.includes(id))
          if (!same) {
            const result: TaskFailure = { ok: false, code: 'CONFIRM_STALE',
              message: 'The open ticket set changed after confirmation; nothing was stopped. Confirm again with the new open set.',
              current_state: { open: idsNow, snapshot: approvedIds } }
            this.saveCommand({ command_id: commandId, tool, actor: input.actor, args,
              snapshot: { kind: 'stop_all', ticket_ids: approvedIds, tickets: [], count: approvedIds.length },
              decision: 'stale', decided_at: decidedAt, status: 'stale', result, at })
            return { result }
          }
        }
        const targetIds = approvedIds ?? idsNow
        const titles = new Map(open.map(ticket => [ticket.id, ticket.title]))
        const results: Record<string, unknown>[] = []
        for (const id of targetIds) {
          const before = this.store.tickets.get(id)
          if (!before) {
            results.push({ ticket_id: id, stopped: false, error: 'Unknown ticket' })
            continue
          }
          titles.set(id, before.title)
          let ended = before
          const wasLive = liveTicket(before)
          if (wasLive) ended = this.host.engine.stopTicket(id, 'Stopped by the owner (stop all)')
          const stopped = wasLive && ended.ended?.by === 'human' && ended.ended.outcome === 'stopped'
          results.push({ ticket_id: ended.id, title: ended.title, stopped,
            ...ended.ended ? { outcome: ended.ended.outcome, ended: ended.ended } : {},
            ...stopped ? {} : { error: ended.ended
              ? `Ticket already ended (${ended.ended.outcome}${ended.ended.by ? `, by ${ended.ended.by}` : ''}); not stopped`
              : 'Ticket was not stopped (still open)' } })
        }
        const stoppedCount = results.filter(item => item.stopped === true).length
        const result: TaskResult = { ok: true, command_id: commandId, total: results.length, stopped: stoppedCount, failed: results.length - stoppedCount, results, frozen_at: at }
        const snapshot: StopAllSnapshot = { kind: 'stop_all', ticket_ids: targetIds,
          tickets: targetIds.map(id => ({ ticket_id: id, title: titles.get(id) ?? '' })), count: targetIds.length }
        this.saveCommand({ command_id: commandId, tool, actor: input.actor, args, snapshot,
          decision: 'approved', decided_at: decidedAt, status: 'succeeded', result, at })
        return { result, ticketIds: targetIds, stopped: stoppedCount > 0 }
      })
    } catch (error) {
      return fail('stop_failed', error instanceof Error ? error.message : String(error))
    }
    const result = tx.result
    if (result.ok && tx.stopped) {
      const view = await this.host.executor.awaitQuiet(tx.ticketIds ?? [], this.stopWaitMs)
      const final: TaskResult = { ...result, quiescent: view.quiet, timed_out: view.timedOut, quiescence: view }
      this.updateResult(commandId, final)
      return final
    }
    return result
  }

  // ---------------------------------------------------------------------------------------------------------------
  // answer

  /** Pre-confirmation check and frozen snapshot for answering one Question; no writes. */
  previewAnswer(input: { ticket_id: string; question_id: string; revision: number; text: string }): TaskResult {
    const ticketId = typeof input.ticket_id === 'string' ? input.ticket_id.trim() : ''
    const questionId = typeof input.question_id === 'string' ? input.question_id.trim() : ''
    const text = typeof input.text === 'string' ? input.text : ''
    if (ticketId === '' || questionId === '') return fail('invalid_arguments', 'ticket_id and question_id must be non-empty strings')
    if (text.trim() === '') return fail('invalid_arguments', 'An answer needs non-empty text')
    if (text.length > ANSWER_MAX_CHARS) return fail('invalid_arguments', `An answer is at most ${ANSWER_MAX_CHARS} characters`)
    if (!Number.isInteger(input.revision) || input.revision < 1) return fail('invalid_arguments', 'revision must be a positive integer')
    if (this.store.settings().paused) return fail('paused', '先恢复派发再提交答复')
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return fail('unknown_ticket', `Unknown ticket: ${ticketId}`, { ticket_id: ticketId })
    if (!liveTicket(ticket)) return { ok: false, code: 'ticket_ended', message: `Ticket ${ticket.id} has ended (${ticket.ended!.outcome}); cannot answer`, current_state: { ended: ticket.ended } }
    const question = this.store.questions.get(questionId)
    if (!question || question.ticket_id !== ticket.id) return fail('question_not_found', `Question ${questionId} was not found for ticket ${ticket.id}`, { question: null })
    if (question.status !== 'open' && question.status !== 'delivery_failed') {
      return { ok: false, code: 'question_not_open', message: `Question ${questionId} is ${question.status}, not open`, current_state: { question: questionView(question) } }
    }
    if (question.version !== input.revision) {
      return { ok: false, code: 'version_mismatch', message: `Question ${questionId} is at version ${question.version}, not ${input.revision}`, current_state: { question: questionView(question) } }
    }
    const snapshot: AnswerSnapshot = { kind: 'answer', ticket_id: ticket.id, title: ticket.title, question_id: question.question_id, revision: question.version, text }
    return { ok: true, snapshot }
  }

  /**
   * Answers the ticket's live Question through `Engine.answerQuestion` (a `TicketInput kind:'answer'`): validates ticket
   * live, Question open/delivery_failed at `revision`, writes the input, moves the Question to
   * `answered_pending_delivery` and appends `answer.accepted` in one transaction. Refused while paused before any
   * write. Idempotent by command id; a stale/answered question never gets a second answer. Front-origin calls need an
   * approved confirmation.
   */
  async answer(input: { ticket_id: string; question_id: string; revision: number; text: string; command_id?: string; actor: TaskActor }, confirmation?: TaskConfirmation): Promise<TaskResult> {
    const ticketId = typeof input.ticket_id === 'string' ? input.ticket_id.trim() : ''
    const questionId = typeof input.question_id === 'string' ? input.question_id.trim() : ''
    const text = typeof input.text === 'string' ? input.text : ''
    if (ticketId === '' || questionId === '') return fail('invalid_arguments', 'ticket_id and question_id must be non-empty strings')
    if (text.trim() === '') return fail('invalid_arguments', 'An answer needs non-empty text')
    if (text.length > ANSWER_MAX_CHARS) return fail('invalid_arguments', `An answer is at most ${ANSWER_MAX_CHARS} characters`)
    if (!Number.isInteger(input.revision) || input.revision < 1) return fail('invalid_arguments', 'revision must be a positive integer')
    const commandId = (input.command_id ?? '').trim() || randomUUID()
    if (commandId.length > COMMAND_ID_MAX_CHARS) return fail('invalid_arguments', `command_id is too long (max ${COMMAND_ID_MAX_CHARS} characters)`)
    const tool: TaskTool = 'answer'
    const args = { ticket_id: ticketId, question_id: questionId, revision: input.revision, text }
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    const gate = this.gate(input.actor, confirmation)
    if (gate) return gate
    const refusal = await this.refusalFor(input.actor, confirmation, tool, commandId, args)
    if (refusal) return refusal
    // Paused answers are refused directly, without recording a command that would shadow a later retry.
    if (this.store.settings().paused) return fail('paused', '先恢复派发再提交答复')
    const at = this.isoNow()
    const decidedAt = confirmation?.decided_at ?? at
    let outcome: TaskResult | undefined
    try {
      this.store.exclusive(() => {
        const again = this.store.commands.get(commandId)
        if (again) { outcome = this.replayOrConflict(again, tool, args); return }
        if (this.store.settings().paused) { outcome = fail('paused', '先恢复派发再提交答复'); return }
        const before = this.store.tickets.get(ticketId)
        const beforeQuestion = this.store.questions.get(questionId)
        try {
          const answered = this.host.engine.answerQuestion({ ticketId, questionId, version: input.revision, text, commandId })
          const result: TaskResult = { ok: true, command_id: commandId, answered: true, ticket_id: ticketId, question_id: questionId,
            revision: input.revision, answer_input_id: answered.input.id, question: questionView(answered.question),
            ticket_version: answered.ticket.assignments.length }
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, question_id: questionId, args,
            snapshot: { kind: 'answer', ticket_id: ticketId, title: before?.title ?? '', question_id: questionId, revision: input.revision, text },
            decision: 'approved', decided_at: decidedAt, status: 'succeeded', result, at })
          outcome = result
        } catch (error) {
          if (error instanceof AnswerError) {
            const code = ({ unknownTicket: 'unknown_ticket', ticketEnded: 'ticket_ended', questionNotFound: 'question_not_found',
              questionNotOpen: 'question_not_open', versionMismatch: 'version_mismatch', emptyAnswer: 'invalid_arguments' } as const)[error.code]
            const current = error.current ? questionView(error.current) : beforeQuestion ? questionView(beforeQuestion) : null
            const result: TaskFailure = { ...fail(code, error.message, current ? { question: current } : undefined), ticket_id: ticketId, question_id: questionId }
            this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, question_id: questionId, args,
              snapshot: { kind: 'answer', ticket_id: ticketId, title: before?.title ?? '', question_id: questionId, revision: input.revision, text },
              decision: 'stale', decided_at: decidedAt, status: 'stale', result, at })
            outcome = result
            return
          }
          throw error
        }
      })
    } catch (error) {
      return fail('answer_failed', error instanceof Error ? error.message : String(error))
    }
    return outcome ?? fail('answer_failed', 'answer produced no result')
  }

  // ---------------------------------------------------------------------------------------------------------------
  // retry

  /** Pre-confirmation check and frozen snapshot for retrying one ticket; no writes. */
  previewRetry(ticketId: string, expectedVersion?: number): TaskResult {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return fail('unknown_ticket', `Unknown ticket: ${ticketId}`)
    if (!liveTicket(ticket)) return fail('not_open', `Ticket ${ticket.id} has ended (${ticket.ended!.outcome}); cannot retry`, { ended: ticket.ended })
    const version = ticket.assignments.length
    if (expectedVersion !== undefined && expectedVersion !== version) {
      return fail('version_mismatch', `Ticket ${ticket.id} is at version ${version}, not ${expectedVersion}`, { ticket_version: version })
    }
    if (!canRetry(ticket)) return fail('not_retryable', `Ticket ${ticket.id} is not waiting for a person or a failed delivery; it cannot be retried now`)
    const oldQuestion = this.store.questions.openByTicket(ticketId)
    const snapshot: RetrySnapshot = { kind: 'retry', ticket_id: ticket.id, title: ticket.title, ticket_version: version,
      old_question: oldQuestion ? { question_id: oldQuestion.question_id, version: oldQuestion.version, text: oldQuestion.text } : null }
    return { ok: true, snapshot }
  }

  /**
   * Retries a stalled open ticket: one transaction ends the stalled Assignment, appends a new one and `task.resumed`,
   * supersedes the live Question (if any, with `attention.resolved`/reason retried), starts the new launch. Requires an
   * open, retryable ticket; `expected_version` checks the ticket's attempt count; same command id replays its result.
   */
  async retry(input: { ticket_id: string; command_id?: string; expected_version?: number; actor: TaskActor }, confirmation?: TaskConfirmation): Promise<TaskResult> {
    const ticketId = typeof input.ticket_id === 'string' ? input.ticket_id.trim() : ''
    if (ticketId === '') return fail('invalid_arguments', 'ticket_id must be a non-empty string')
    if (input.expected_version !== undefined && (!Number.isInteger(input.expected_version) || input.expected_version < 1)) {
      return fail('invalid_arguments', 'expected_version must be a positive integer')
    }
    const commandId = (input.command_id ?? '').trim() || randomUUID()
    if (commandId.length > COMMAND_ID_MAX_CHARS) return fail('invalid_arguments', `command_id is too long (max ${COMMAND_ID_MAX_CHARS} characters)`)
    const tool: TaskTool = 'retry'
    const args: Record<string, unknown> = { ticket_id: ticketId, ...input.expected_version !== undefined ? { expected_version: input.expected_version } : {} }
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    const gate = this.gate(input.actor, confirmation)
    if (gate) return gate
    const refusal = await this.refusalFor(input.actor, confirmation, tool, commandId, args)
    if (refusal) return refusal
    const at = this.isoNow()
    const decidedAt = confirmation?.decided_at ?? at
    let outcome: TaskResult | undefined
    try {
      this.store.exclusive(() => {
        const again = this.store.commands.get(commandId)
        if (again) { outcome = this.replayOrConflict(again, tool, args); return }
        const ticket = this.store.tickets.get(ticketId)
        const snapshotOf = (value: Ticket | undefined): unknown => value ? { kind: 'retry', ticket_id: value.id, title: value.title,
          ticket_version: value.assignments.length } : { kind: 'retry', ticket_id: ticketId }
        if (!ticket) {
          const result: TaskFailure = { ...fail('unknown_ticket', `Unknown ticket: ${ticketId}`), ticket_id: ticketId }
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args, snapshot: snapshotOf(ticket),
            decision: 'approved', decided_at: decidedAt, status: 'failed', result, at })
          outcome = result
          return
        }
        const version = ticket.assignments.length
        const reject = (result: TaskFailure): void => {
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args, snapshot: snapshotOf(ticket),
            decision: 'stale', decided_at: decidedAt, status: 'stale', result, at })
          outcome = result
        }
        if (!liveTicket(ticket)) { reject(fail('not_open', `Ticket ${ticket.id} has ended (${ticket.ended!.outcome}); cannot retry`, { ended: ticket.ended })); return }
        if (input.expected_version !== undefined && input.expected_version !== version) {
          reject(fail('version_mismatch', `Ticket ${ticket.id} is at version ${version}, not ${input.expected_version}`, { ticket_version: version, ticket_id: ticket.id }))
          return
        }
        if (!canRetry(ticket)) { reject(fail('not_retryable', `Ticket ${ticket.id} is not waiting for a person or a failed delivery; it cannot be retried now`, { ticket_id: ticket.id })); return }
        const oldQuestion = this.store.questions.openByTicket(ticketId)
        const previous = latestAssignment(ticket)
        const retried = this.host.engine.retryTicket(ticketId)
        const latest = latestAssignment(retried)
        const result: TaskResult = { ok: true, command_id: commandId, ticket_id: ticketId, retried: true,
          ticket_version: retried.assignments.length, assignment_id: latest?.id, superseded_question_id: oldQuestion?.question_id ?? null,
          old_question: oldQuestion ? questionView(oldQuestion) : null }
        this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args,
          snapshot: { kind: 'retry', ticket_id: ticketId, title: ticket.title, ticket_version: version, previous_assignment_id: previous?.id,
            old_question: oldQuestion ? { question_id: oldQuestion.question_id, version: oldQuestion.version, text: oldQuestion.text } : null },
          decision: 'approved', decided_at: decidedAt, status: 'succeeded', result, at })
        outcome = result
      })
    } catch (error) {
      return fail('retry_failed', error instanceof Error ? error.message : String(error))
    }
    return outcome ?? fail('retry_failed', 'retry produced no result')
  }

  // ---------------------------------------------------------------------------------------------------------------
  // note

  /** Pre-confirmation (none needed) note validation snapshot. */
  previewNote(ticketId: string, text: string): TaskResult {
    const body = typeof text === 'string' ? text.trim() : ''
    if (body === '') return fail('invalid_arguments', 'note text must be non-empty')
    if (body.length > NOTE_MAX_CHARS) return fail('invalid_arguments', `note text is at most ${NOTE_MAX_CHARS} characters`)
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return fail('unknown_ticket', `Unknown ticket: ${ticketId}`)
    if (!liveTicket(ticket)) return fail('not_open', `Ticket ${ticket.id} has ended (${ticket.ended!.outcome}); cannot add a note`, { ended: ticket.ended })
    return { ok: true, snapshot: { kind: 'note', ticket_id: ticket.id, title: ticket.title } }
  }

  /**
   * Adds a context note to an open ticket as a `kind:'note'` Input through `Engine.note` (delivered to the worker like
   * other automatic inputs; no authority, no confirmation), with its own audited command row.
   */
  async note(input: { ticket_id: string; text: string; command_id?: string; actor: TaskActor }): Promise<TaskResult> {
    const ticketId = typeof input.ticket_id === 'string' ? input.ticket_id.trim() : ''
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (ticketId === '') return fail('invalid_arguments', 'ticket_id must be a non-empty string')
    if (text === '') return fail('invalid_arguments', 'note text must be non-empty')
    if (text.length > NOTE_MAX_CHARS) return fail('invalid_arguments', `note text is at most ${NOTE_MAX_CHARS} characters`)
    const commandId = (input.command_id ?? '').trim() || randomUUID()
    if (commandId.length > COMMAND_ID_MAX_CHARS) return fail('invalid_arguments', `command_id is too long (max ${COMMAND_ID_MAX_CHARS} characters)`)
    const tool: TaskTool = 'note'
    const args = { ticket_id: ticketId, text }
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    const at = this.isoNow()
    let outcome: TaskResult | undefined
    try {
      this.store.exclusive(() => {
        const again = this.store.commands.get(commandId)
        if (again) { outcome = this.replayOrConflict(again, tool, args); return }
        const ticket = this.store.tickets.get(ticketId)
        if (!ticket) {
          const result: TaskFailure = { ...fail('unknown_ticket', `Unknown ticket: ${ticketId}`), ticket_id: ticketId }
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args, snapshot: { kind: 'note', ticket_id: ticketId },
            decision: 'approved', decided_at: at, status: 'failed', result, at })
          outcome = result
          return
        }
        if (!liveTicket(ticket)) {
          const result: TaskFailure = { ...fail('not_open', `Ticket ${ticket.id} has ended (${ticket.ended!.outcome}); cannot add a note`, { ended: ticket.ended }), ticket_id: ticket.id, title: ticket.title }
          this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args,
            snapshot: { kind: 'note', ticket_id: ticketId, title: ticket.title }, decision: 'stale', decided_at: at, status: 'stale', result, at })
          outcome = result
          return
        }
        const noted = this.host.engine.note(ticketId, text)
        const inputAdded = noted.inputs.findLast(item => item.kind === 'note' && item.text === text)
        const result: TaskResult = { ok: true, command_id: commandId, ticket_id: ticketId, noted: true,
          ...inputAdded ? { input_id: inputAdded.id } : {} }
        this.saveCommand({ command_id: commandId, tool, actor: input.actor, ticket_id: ticketId, args,
          snapshot: { kind: 'note', ticket_id: ticketId, title: ticket.title }, decision: 'approved', decided_at: at, status: 'succeeded', result, at })
        outcome = result
      })
    } catch (error) {
      return fail('note_failed', error instanceof Error ? error.message : String(error))
    }
    return outcome ?? fail('note_failed', 'note produced no result')
  }

  // ---------------------------------------------------------------------------------------------------------------
  // pause / resume

  /**
   * Pauses or resumes processing through Settings (the same settings block the panel edits), recording the command and
   * a quiet `pause.changed` fact in the SAME transaction as the settings save. A no-op (already in that state) still
   * records its command but writes no `pause.changed` fact. Pausing never cancels a running worker turn.
   */
  async pause(input: { paused: boolean; command_id?: string; actor: TaskActor; origin?: 'tool' | 'panel' }): Promise<TaskResult> {
    if (typeof input.paused !== 'boolean') return fail('invalid_arguments', 'paused must be a boolean')
    const commandId = (input.command_id ?? '').trim() || randomUUID()
    if (commandId.length > COMMAND_ID_MAX_CHARS) return fail('invalid_arguments', `command_id is too long (max ${COMMAND_ID_MAX_CHARS} characters)`)
    const tool: TaskTool = 'pause'
    const args = { paused: input.paused }
    const existing = this.store.commands.get(commandId)
    if (existing) return this.replayOrConflict(existing, tool, args)
    const origin = input.origin ?? (input.actor === 'panel' ? 'panel' : 'tool')
    const at = this.isoNow()
    const before = this.store.settings().paused
    let changedResult: TaskResult | undefined
    const afterSave = (): void => {
      const again = this.store.commands.get(commandId)
      if (again) { changedResult = this.replayOrConflict(again, tool, args); return }
      const result: TaskResult = { ok: true, command_id: commandId, paused: input.paused, changed: true, origin }
      this.saveCommand({ command_id: commandId, tool, actor: input.actor, args, snapshot: { kind: 'pause', to: input.paused, was: before },
        decision: 'approved', decided_at: at, status: 'succeeded', result, at })
      this.store.flow.append({ event_id: `pause:${commandId}:changed`, kind: 'pause.changed', occurred_at: at,
        state: input.paused ? 'paused' : 'resumed', wake: 'quiet', priority: 'normal', caused_by: { command_id: commandId },
        payload: { paused: input.paused, actor: input.actor, command_id: commandId, origin } })
      changedResult = result
    }
    try {
      const outcome = await this.host.settings.pause(input.paused, origin, afterSave)
      if (changedResult) return changedResult
      const again = this.store.commands.get(commandId)
      if (again) return this.replayOrConflict(again, tool, args)
      // Unchanged state: record the command without a pause.changed fact.
      const result: TaskResult = { ok: true, command_id: commandId, paused: outcome.paused, changed: false, origin }
      this.store.exclusive(() => {
        if (this.store.commands.get(commandId)) return
        this.saveCommand({ command_id: commandId, tool, actor: input.actor, args, snapshot: { kind: 'pause', to: input.paused, was: before },
          decision: 'approved', decided_at: at, status: 'succeeded', result, at })
      })
      return result
    } catch (error) {
      return fail('pause_failed', error instanceof Error ? error.message : String(error))
    }
  }
}
