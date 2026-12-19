/**
 * Read-only transcript viewer for the panel: reads persisted Session events through `ctx.sessionPersistence`
 * (service-level `flush()`, then a read-only handle opened with `open(id, 'read')`, then paginated
 * `handle.read(offset, length)`). Only the Superagent dispatcher Session and the worker Sessions bound to its
 * tickets may be read. The default entry is a bounded, secret-redacted summary with whitelisted fields
 * (time, role, summary, tool name, status); complete text, tool arguments and tool output are returned only
 * when the caller explicitly asks for `full=1`. The viewer never resolves, opens or resumes a Session.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { workerSessionId } from '../executor/dsh.ts'
import type { Store } from './store.ts'

export const TRANSCRIPT_DEFAULT_LIMIT = 50
export const TRANSCRIPT_MAX_LIMIT = 200
export const TRANSCRIPT_SUMMARY_CHARS = 240
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/

/** Persistence handle surface the viewer depends on; the host's read handle is a superset of this shape. */
export interface TranscriptHandle {
  read(offset?: number, length?: number): Promise<{ readonly events: readonly unknown[] }>
  close(): Promise<void>
}
/** The parts of `ctx.sessionPersistence` the viewer uses; the real persistence service satisfies this shape. */
export interface TranscriptPersistence {
  flush(): Promise<void>
  open(id: SessionId, access: 'read'): Promise<TranscriptHandle>
}
/** What the viewer reads: the dispatcher Session id, the ticket bindings and Session persistence. */
export interface TranscriptHost {
  readonly store: Pick<Store, 'tickets'>
  readonly orchestratorSessionId: string
  readonly sessionPersistence: TranscriptPersistence
}

/** The Superagent Session a transcript belongs to: the dispatcher itself or a ticket's worker Session. */
export type TranscriptOwner = { kind: 'orchestrator' } | { kind: 'worker'; ticket_id: string }
export type TranscriptRole = 'user' | 'assistant' | 'tool'
export type TranscriptKind = 'message' | 'tool-call' | 'tool-result'
export type TranscriptStatus = 'ok' | 'error' | 'interrupted'

/** One whitelisted transcript entry. `full` is present only on an explicit `full=1` read. */
export interface TranscriptEntry {
  seq: number
  time: string
  role: TranscriptRole
  kind: TranscriptKind
  /** Bounded, secret-redacted one-line preview. Tool calls and results never put arguments or output here. */
  summary: string
  /** Whether `summary` omits text that the complete entry carries (long text, tool arguments or tool output). */
  truncated: boolean
  /** Length in characters of the complete entry text (never the text itself). */
  chars: number
  /** Tool name of a tool call or result, when known. */
  tool?: string
  /** Tool names requested by an assistant message, without their arguments. */
  tool_names?: string[]
  /** Result status, or `interrupted` for an assistant message finalized mid-stream. */
  status?: TranscriptStatus
  call_id?: string
  /** Complete whitelisted text of the entry; present only when `full=1` was requested. */
  full?: string
}
/** One page of projected transcript entries plus the raw-log cursor for the next page. */
export interface TranscriptPage {
  session_id: string
  owner: 'orchestrator' | 'worker'
  ticket_id?: string
  full: boolean
  after: number
  limit: number
  entries: TranscriptEntry[]
  /** Raw event offset to pass as `after` for the next page. */
  next_after: number
  has_more: boolean
  /** Raw events scanned for this page, including event types the viewer does not display. */
  scanned: number
  generated_at: string
}
/** Parsed pagination options of `GET sessions/:id/transcript`. */
export interface TranscriptQuery { after: number; limit: number; full: boolean }

/** A refused transcript read: stable code, explicit message and the HTTP status the management route answers with. */
export class TranscriptError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 503, readonly code: string, message: string) { super(message) }
}

type Loose = Record<string, unknown>
const recordOf = (value: unknown): Loose => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Loose : {}
const stringOf = (value: unknown): string => typeof value === 'string' ? value : ''
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Patterns whose matches are masked in every default (summary) entry; full text is returned only on explicit request. */
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, '$1 [redacted]'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1=[redacted]'],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@'],
]

/** Masks common credential shapes (API keys, bearer tokens, `token=…` assignments, URL userinfo) in summary text. */
export function redactSecrets(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

/** Bounded, secret-redacted one-line preview of message text. */
function summarize(text: string): { summary: string; truncated: boolean } {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  const clean = redactSecrets(collapsed)
  if (clean.length <= TRANSCRIPT_SUMMARY_CHARS) return { summary: clean, truncated: false }
  return { summary: `${clean.slice(0, TRANSCRIPT_SUMMARY_CHARS)}…`, truncated: true }
}

const blocksOf = (message: unknown): Loose[] => {
  const content = recordOf(message).content
  return Array.isArray(content) ? content.map(recordOf) : []
}

/** Model-visible text of a message: text blocks verbatim, with image/file blocks replaced by markers. Reasoning is omitted. */
function messageText(message: unknown): string {
  const parts: string[] = []
  for (const block of blocksOf(message)) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push('[file]')
  }
  return parts.join('\n')
}

function toolCallOf(event: unknown): { call_id: string; name: string; arguments: string } | undefined {
  const raw = recordOf(event)
  if (raw.type !== 'tool/call') return undefined
  const data = recordOf(raw.data)
  return { call_id: stringOf(data.callId), name: stringOf(data.name) || 'unknown', arguments: stringOf(data.arguments) }
}

function toolResultCallId(event: unknown): string | undefined {
  const raw = recordOf(event)
  if (raw.type !== 'tool/result') return undefined
  const message = recordOf(recordOf(raw.data).message)
  return stringOf(message.toolCallId) || stringOf(recordOf(message.source).callId) || undefined
}

function projectEvent(event: unknown, fallbackSeq: number, full: boolean, toolNames: ReadonlyMap<string, string>): TranscriptEntry | undefined {
  const raw = recordOf(event)
  const type = stringOf(raw.type)
  const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : fallbackSeq
  const time = typeof raw.time === 'number' && Number.isFinite(raw.time) ? new Date(raw.time).toISOString()
    : typeof raw.time === 'string' ? raw.time : ''
  const data = recordOf(raw.data)
  switch (type) {
    case 'user/message': {
      const text = messageText(data)
      const { summary, truncated } = summarize(text)
      return { seq, time, role: 'user', kind: 'message', summary, truncated, chars: text.length, ...full ? { full: text } : {} }
    }
    case 'assistant/message': {
      const message = recordOf(data.message)
      const text = messageText(message)
      const tools = blocksOf(message).filter(block => block.type === 'tool-call' && typeof block.name === 'string' && block.name !== '')
        .map(block => block.name as string)
      const { summary, truncated } = summarize(text)
      return { seq, time, role: 'assistant', kind: 'message', summary, truncated, chars: text.length,
        ...tools.length ? { tool_names: tools } : {}, ...data.interrupted === true ? { status: 'interrupted' as const } : {},
        ...full ? { full: text } : {} }
    }
    case 'tool/call': {
      const call = toolCallOf(raw)
      if (!call) return undefined
      const { call_id, name, arguments: args } = call
      return { seq, time, role: 'assistant', kind: 'tool-call', summary: '', truncated: args.length > 0, chars: args.length,
        tool: name, ...call_id ? { call_id } : {}, ...full ? { full: args } : {} }
    }
    case 'tool/result': {
      const message = recordOf(data.message)
      const callId = stringOf(message.toolCallId) || stringOf(recordOf(message.source).callId)
      const text = messageText(message)
      const tool = callId ? toolNames.get(callId) : undefined
      return { seq, time, role: 'tool', kind: 'tool-result', summary: '', truncated: text.length > 0, chars: text.length,
        ...tool ? { tool } : {}, ...callId ? { call_id: callId } : {}, status: recordOf(message).isError === true ? 'error' : 'ok',
        ...full ? { full: text } : {} }
    }
    default:
      return undefined
  }
}

/** Whether `sessionId` is a Session this Superagent owns: the dispatcher, or the worker of a Ticket in the Store. */
export function transcriptOwner(host: Pick<TranscriptHost, 'store' | 'orchestratorSessionId'>, sessionId: string): TranscriptOwner | undefined {
  if (sessionId !== '' && sessionId === host.orchestratorSessionId) return { kind: 'orchestrator' }
  for (const ticket of host.store.tickets.list()) {
    if (workerSessionId(ticket.id) === sessionId) return { kind: 'worker', ticket_id: ticket.id }
  }
  return undefined
}

/** Parses `after`, `limit` and `full`; malformed values fail explicitly instead of defaulting to an unexpected page. */
export function parseTranscriptQuery(query: Record<string, string | undefined>): TranscriptQuery {
  const integer = (name: string, raw: string | undefined): number | undefined => {
    if (raw === undefined || raw === '') return undefined
    if (!/^\d+$/.test(raw)) throw new TranscriptError(400, 'invalid_query', `${name} must be a non-negative integer`)
    const value = Number(raw)
    if (!Number.isSafeInteger(value)) throw new TranscriptError(400, 'invalid_query', `${name} is too large`)
    return value
  }
  const after = integer('after', query.after) ?? 0
  const requested = integer('limit', query.limit)
  if (requested === 0) throw new TranscriptError(400, 'invalid_query', 'limit must be a positive integer')
  const limit = Math.min(requested ?? TRANSCRIPT_DEFAULT_LIMIT, TRANSCRIPT_MAX_LIMIT)
  const fullRaw = query.full ?? ''
  if (fullRaw !== '' && fullRaw !== '0' && fullRaw !== '1') throw new TranscriptError(400, 'invalid_query', 'full must be 0 or 1')
  return { after, limit, full: fullRaw === '1' }
}

function failureFor(error: unknown, sessionId: string, action: 'open' | 'read'): TranscriptError {
  if (error instanceof TranscriptError) return error
  const name = error instanceof Error ? error.name : ''
  if (name === 'SessionPersistenceNotFoundError') {
    return new TranscriptError(404, 'transcript_not_found', `No persisted transcript for session ${sessionId}; it may not have been materialized yet`)
  }
  if (name === 'SessionFormatUnsupportedError' || name === 'SessionPersistenceCorruptionError') {
    return new TranscriptError(409, 'transcript_unreadable', `The persisted transcript for session ${sessionId} cannot be read: ${reason(error)}`)
  }
  return new TranscriptError(503, 'transcript_unavailable', `Could not ${action} the transcript of session ${sessionId}: ${reason(error)}`)
}

/**
 * Reads one page of a Superagent Session's persisted transcript. Flush is the service-wide durability barrier and
 * runs once per call; the handle is opened read-only and closed before returning. An unowned or malformed Session id
 * is refused before persistence is touched, and unreadable or absent logs are reported explicitly, never as an empty page.
 */
export async function readTranscript(host: TranscriptHost, request: { sessionId: string } & TranscriptQuery): Promise<TranscriptPage> {
  const { sessionId, after, limit, full } = request
  if (!SESSION_ID.test(sessionId)) throw new TranscriptError(400, 'invalid_session_id', 'Session id is malformed')
  const owner = transcriptOwner(host, sessionId)
  if (!owner) throw new TranscriptError(404, 'session_not_found', `Session ${sessionId} is not a dispatcher or worker Session of this Superagent`)
  try {
    await host.sessionPersistence.flush()
  } catch (error) {
    throw new TranscriptError(503, 'transcript_unavailable', `Could not flush Session persistence before reading ${sessionId}: ${reason(error)}`)
  }
  let handle: TranscriptHandle
  try {
    handle = await host.sessionPersistence.open(sessionId as SessionId, 'read')
  } catch (error) {
    throw failureFor(error, sessionId, 'open')
  }
  try {
    const slice = await handle.read(after, limit + 1)
    const all = Array.isArray(slice?.events) ? slice.events : []
    const raw = all.slice(0, limit)
    const hasMore = all.length > limit
    const toolNames = new Map<string, string>()
    for (const event of raw) {
      const call = toolCallOf(event)
      if (call?.call_id) toolNames.set(call.call_id, call.name)
    }
    // A tool result may live on a later page than its call: resolve the tool name from the earlier log only when needed.
    const missing = raw.some(event => { const id = toolResultCallId(event); return id !== undefined && !toolNames.has(id) })
    if (missing && after > 0) {
      for (let offset = 0; offset < after;) {
        const earlier = await handle.read(offset, Math.min(256, after - offset))
        if (!earlier.events.length) break
        for (const event of earlier.events) {
          const call = toolCallOf(event)
          if (call?.call_id) toolNames.set(call.call_id, call.name)
        }
        offset += earlier.events.length
      }
    }
    const entries: TranscriptEntry[] = []
    raw.forEach((event, index) => {
      const entry = projectEvent(event, after + index, full, toolNames)
      if (entry) entries.push(entry)
    })
    return {
      session_id: sessionId, owner: owner.kind, ...owner.kind === 'worker' ? { ticket_id: owner.ticket_id } : {},
      full, after, limit, entries, next_after: after + raw.length, has_more: hasMore, scanned: raw.length,
      generated_at: new Date().toISOString(),
    }
  } catch (error) {
    throw failureFor(error, sessionId, 'read')
  } finally {
    await handle.close().catch(() => { /* closing a read handle never changes what was already read */ })
  }
}
