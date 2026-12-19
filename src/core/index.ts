/** Reusable proactive-agent core: model, ports, engine and in-memory repositories, plus the local flow vocabulary. */
import type { ChannelRef } from './model.ts'
export * from './model.ts'
export * from './ports.ts'
export { Engine, type EngineForExecutor, type EngineForMainSession, type EngineForPeople, type EngineForSettings, type EngineForSources,
  type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport } from './engine.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type Reason, type ReasonCode } from './reasons.ts'
export { MemoryRepositories } from './memory.ts'
export { canRetry, ticketStage, type TicketStage } from './stage.ts'
export { key } from './ids.ts'

/** Schema version stamped onto every `flow_fact` record by the Store unless a caller supplies one. */
export const FLOW_FACT_SCHEMA_VERSION = 1

/** Every fact kind allowed in `flow_fact` (§3.2 of the design). */
export const FLOW_FACT_KINDS = [
  'task.submitted', 'task.accepted', 'task.progress', 'task.waiting',
  'task.ready', 'task.blocked', 'task.failed', 'task.dropped',
  'task.completed', 'task.merged', 'task.stopped', 'task.cancelled', 'task.resumed',
  'attention.raised', 'answer.accepted', 'answer.delivered', 'answer.read', 'answer.delivery_failed',
  'attention.resolved', 'pause.changed',
] as const
export type FlowFactKind = (typeof FLOW_FACT_KINDS)[number]
export const FLOW_FACT_WAKES = ['quiet', 'must'] as const
export type FlowFactWake = (typeof FLOW_FACT_WAKES)[number]
export const FLOW_FACT_PRIORITIES = ['low', 'normal', 'urgent'] as const
export type FlowFactPriority = (typeof FLOW_FACT_PRIORITIES)[number]
/** Maximum length of a fact's plain-text `summary`; producers truncate and set `summary_truncated`. */
export const FLOW_SUMMARY_MAX = 1000
/** Structured references carried by a fact: the channel, Trigger or actor the fact is about. */
export interface FlowSourceRef { channel?: ChannelRef; trigger_id?: string; actor?: string }
/** The command, fact or Trigger that caused this fact. */
export interface FlowCausedBy { command_id?: string; event_id?: string; trigger_id?: string }
/** Small structured fact payload; never credentials or whole reports. */
export type FlowPayload = Record<string, unknown>
/**
 * One immutable, append-only domain fact stored in `flow_fact`. `seq` is assigned by SQLite; `recorded_at` is stamped
 * by the Store unless supplied, and `schema_version` defaults to `FLOW_FACT_SCHEMA_VERSION`.
 */
export interface FlowFact {
  seq: number
  event_id: string
  schema_version: number
  kind: FlowFactKind
  occurred_at: string
  recorded_at: string
  ticket_id?: string
  ticket_version?: number
  assignment_id?: string
  report_id?: string
  question_id?: string
  submission_id?: string
  state?: string
  outcome?: string
  title?: string
  /** Plain text, at most FLOW_SUMMARY_MAX characters; producers truncate and flag `summary_truncated`. */
  summary?: string
  summary_truncated?: boolean
  reason_code?: string
  source_ref?: FlowSourceRef
  caused_by?: FlowCausedBy
  wake: FlowFactWake
  priority: FlowFactPriority
  coalesce_key?: string
  /** IDs of facts/items this fact supersedes. */
  supersedes?: string[]
  payload?: FlowPayload
}
/** Input accepted by `flow.append`: everything but `seq`, with `recorded_at` and `schema_version` optional. */
export type FlowFactInput = Omit<FlowFact, 'seq' | 'recorded_at' | 'schema_version'> & { recorded_at?: string; schema_version?: number }

/** The status machine of a Question (§3.1 of the design). */
export const QUESTION_STATUSES = [
  'open', 'answered_pending_delivery', 'delivered_to_worker', 'read_by_worker',
  'resolved', 'delivery_failed', 'cancelled', 'superseded', 'expired',
] as const
/** Statuses that free the ticket's single non-terminal Question slot. */
export const TERMINAL_QUESTION_STATUSES = ['resolved', 'cancelled', 'superseded', 'expired'] as const
/** Statuses that occupy the ticket's single non-terminal Question slot. */
export const NON_TERMINAL_QUESTION_STATUSES = ['open', 'answered_pending_delivery', 'delivered_to_worker', 'read_by_worker', 'delivery_failed'] as const
export type TerminalQuestionStatus = (typeof TERMINAL_QUESTION_STATUSES)[number]
export type NonTerminalQuestionStatus = (typeof NON_TERMINAL_QUESTION_STATUSES)[number]
export type QuestionStatus = (typeof QUESTION_STATUSES)[number]
/** Whether a Question in `status` releases its ticket's single non-terminal slot. */
export const isTerminalQuestionStatus = (status: QuestionStatus): status is TerminalQuestionStatus =>
  (TERMINAL_QUESTION_STATUSES as readonly QuestionStatus[]).includes(status)
/** How a person is asked to answer a Question: in the front window, or back through the external channel. */
export const ANSWER_CHANNELS = ['front', 'original_channel'] as const
export type AnswerChannel = (typeof ANSWER_CHANNELS)[number]
/**
 * A question for a person, stored as JSON in `question.value`. At most one Question per ticket may have a non-terminal
 * status; the SQLite unique index on the generated `live_ticket` column enforces it.
 */
export interface QuestionRecord {
  question_id: string
  ticket_id: string
  assignment_id?: string
  text: string
  version: number
  status: QuestionStatus
  asked_at: string
  answered_at?: string
  answer_input_id?: string
  delivered_at?: string
  read_at?: string
  resolved_at?: string
  resolved_by?: string
  respond_via?: AnswerChannel
  /** The legacy human Trigger that raised a question migrated from `ticket.attention`; absent for native questions. */
  trigger_id?: string
}

/** Append-only fact log exposed as `store.flow`. */
export interface FlowRepository {
  /**
   * Appends `input` in its own savepoint (or the caller's transaction) and returns the saved fact with its `seq`.
   * Appending an `event_id` that already exists is idempotent: the stored fact is returned unchanged and never overwritten.
   */
  append(input: FlowFactInput): FlowFact
  /** Looks a fact up by its unique `event_id`. */
  get(eventId: string): FlowFact | undefined
  /** Facts with `seq > afterSeq` in ascending `seq` order, at most `limit` (default 100). */
  listAfter(afterSeq: number, limit?: number): FlowFact[]
}
/** Question records exposed as `store.questions`; answer-claim logic is not part of this layer. */
export interface QuestionRepository {
  /**
   * Validates and inserts or replaces the record. Throws `FlowConflictError` when another non-terminal Question already
   * holds the ticket's slot (the DB unique index enforces the same rule).
   */
  save(record: QuestionRecord): void
  get(questionId: string): QuestionRecord | undefined
  /** Every Question of the ticket, oldest first. */
  listByTicket(ticketId: string): QuestionRecord[]
  /** The ticket's single non-terminal Question, if one exists. */
  openByTicket(ticketId: string): QuestionRecord | undefined
}

/** A record failed validation before anything was written. */
export class FlowValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'FlowValidationError'
  }
}
/** A write would break a flow invariant (for example a ticket's single non-terminal Question). */
export class FlowConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'FlowConflictError'
  }
}

/** States of a FrontBridge-owned `notice` row. */
export const NOTICE_STATES = ['pending', 'queued', 'consumed', 'resolved', 'superseded', 'cancelled', 'expired', 'failed'] as const
export type NoticeState = (typeof NOTICE_STATES)[number]
/** One owner-facing notice per `(consumer_id, coalesce_key)`; the row identity is `notice_id`. Written by FrontBridge only. */
export interface NoticeRecord {
  notice_id: string
  consumer_id: string
  coalesce_key: string
  topic_kind: string
  ticket_id?: string
  question_id?: string
  state: NoticeState
  revision: number
  must_wake: boolean
  priority: FlowFactPriority
  payload: FlowPayload
  created_at: string
  updated_at: string
  resolved_at?: string
  superseded_by?: string
  last_delivered_revision?: number
}
/** States of a FrontBridge-owned `wake` row. */
export const WAKE_STATUSES = ['scheduled', 'delivering', 'queued_host', 'consumed', 'failed', 'dead', 'cancelled'] as const
export type WakeStatus = (typeof WAKE_STATUSES)[number]
/** One notice snapshot included in a wake digest: the notice identity and revision that were shown. */
export interface WakeNoticeRevision { notice_id: string; revision: number }
/** One attempt to deliver a digest of notices to the front window. Written by FrontBridge only. */
export interface WakeRecord {
  wake_id: string
  consumer_id: string
  /** Resolved when the wake is delivered, so a front-window rebuild receives pending notices. */
  front_session_id?: string
  notice_revisions: WakeNoticeRevision[]
  /** Host message identity (`dsh-superagent:flow:<wake_id>`), when one has been allocated. */
  host_message_id?: string
  status: WakeStatus
  attempts: number
  next_attempt_at?: string
  last_checked_at?: string
  lease_until?: string
  created_at: string
  accepted_at?: string
  consumed_at?: string
  last_error?: string
}
/** FrontBridge's monotonic fold cursor per logical consumer; `bridge_cursor.value` holds this record as JSON. */
export interface BridgeCursorRecord {
  consumer_id: string
  last_seq: number
  updated_at: string
}
/** Decisions a command waiting on human confirmation may record. */
export const COMMAND_DECISIONS = ['approved', 'rejected', 'cancelled', 'timeout', 'unavailable', 'bad_answer', 'stale'] as const
export type CommandDecision = (typeof COMMAND_DECISIONS)[number]
/** Audit/idempotency record of a control command; `command.value` holds this record as JSON. */
export interface CommandRecord {
  command_id: string
  tool: string
  actor: string
  ticket_id?: string
  question_id?: string
  args_digest: string
  target_snapshot: unknown
  decision?: CommandDecision
  decided_at?: string
  status: string
  result?: unknown
  created_at: string
  finished_at?: string
}
