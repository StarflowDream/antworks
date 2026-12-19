/**
 * Narrow Superagent controls for the human-facing conversation window (front Session): read-only status, single-ticket
 * stop, stop-all, pause/resume and answering a local-mailbox Attention question. They are registered on the front Agent's own tool layer only, following
 * `installFrontPolicy`'s lifecycle: existing front Agent at install, later `agent/created`, released on `agent/disposed`
 * or plugin unload. The stop helpers are shared with the management HTTP route so the tool and the panel do the same work.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { latestAssignment, latestReport, liveTicket, ticketStage, type EngineForPeople, type Ticket, type TicketOutcome } from '../core/index.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Settings } from './settings.ts'
import type { Store } from './store.ts'
import { executorLoad } from './views/tickets.ts'
import { tool, type Tool } from './tools/tool.ts'

/** What `superagent_status` reports for one ticket. `stage` follows the panel's wording: person/<action>, working, working/queued, idle, ended. */
export interface SuperagentTicketStatus {
  ticket_id: string
  title: string
  stage: string
  /** For an open ticket, its current assignment's start (or its creation time when no assignment has started); for an ended ticket, its creation time. */
  started_at: string
  /** For an open ticket, now minus `started_at`; for an ended ticket, `ended.at` minus its creation time. */
  elapsed_ms: number
  outcome?: TicketOutcome
  ended_at?: string
  waiting_on?: string[]
  report: { state: string; summary: string; at: string; chars?: number } | null
  attention: { question: string; trigger_id?: string } | null
  updated_at: string
}
export interface SuperagentStatusView {
  paused: boolean
  load: { running: number; queued: number }
  /** Open tickets, newest change first: working, queued, idle, or waiting for a person. */
  open: SuperagentTicketStatus[]
  /** The 10 most recently ended tickets, newest first. */
  ended: SuperagentTicketStatus[]
}
/** Result of stopping one ticket; `stopped` is false with `error` when `engine.stopTicket` refused it. */
export interface StopTicketResult {
  ticket_id: string
  title?: string
  stopped: boolean
  outcome?: string
  error?: string
}
export interface StopAllResult {
  total: number
  stopped: number
  failed: number
  results: StopTicketResult[]
}
/** A local-mailbox answer result: the appended message's id and its original thread root, or a refusal with the reason. */
export interface AnswerSuccess {
  answered: true
  ticket_id: string
  message_id: string
  root_message_id: string
  recipient: string
}
export interface AnswerRefusal { answered: false; error: string }
export type AnswerResult = AnswerSuccess | AnswerRefusal
/** The store, engine and executor pieces the status and stop tools read or call. */
export interface FrontControlHost {
  readonly store: Pick<Store, 'tickets' | 'settings' | 'triggers'>
  readonly engine: Pick<EngineForPeople, 'stopTicket'>
  readonly settings: Pick<Settings, 'pause'>
  readonly executor: Pick<DshExecutor, 'activeCount'>
}

const REPORT_CHARS = 500
/** Elapsed milliseconds between two ISO timestamps, never negative; zero if either is unreadable. */
function elapsed(startedAt: string, untilMs: number): number {
  const from = Date.parse(startedAt)
  return Number.isFinite(from) && Number.isFinite(untilMs) ? Math.max(0, untilMs - from) : 0
}
/** Recent-report summary with its time, truncated to keep status answers bounded; null when no assignment reported yet. */
function reportOf(ticket: Ticket): SuperagentTicketStatus['report'] {
  const report = latestReport(ticket)
  if (!report) return null
  const summary = report.summary.length > REPORT_CHARS ? `${report.summary.slice(0, REPORT_CHARS)}…` : report.summary
  return { state: report.state, summary, at: report.at, ...report.summary.length > REPORT_CHARS ? { chars: report.summary.length } : {} }
}
/** One ticket as the conversation window sees it: id, title, stage, timing, latest report, attention question and other ticket facts. */
export function ticketStatus(ticket: Ticket, now: number = Date.now()): SuperagentTicketStatus {
  const stage = ticketStage(ticket)
  const state = ticket.ended ? 'ended'
    : stage.stage === 'person' ? `person/${stage.action}`
    : stage.stage === 'working' ? stage.action === 'queued' ? 'working/queued' : 'working'
    : 'idle'
  // An open ticket counts from its current assignment's start; an ended ticket counts its whole lifetime from creation to ending.
  const started_at = ticket.ended ? ticket.createdAt : latestAssignment(ticket)?.startedAt ?? ticket.createdAt
  const elapsed_ms = ticket.ended ? elapsed(ticket.createdAt, Date.parse(ticket.ended.at)) : elapsed(started_at, now)
  return {
    ticket_id: ticket.id, title: ticket.title, stage: state,
    started_at, elapsed_ms,
    ...ticket.ended ? { outcome: ticket.ended.outcome, ended_at: ticket.ended.at } : {},
    ...ticket.waitingOn?.length ? { waiting_on: [...ticket.waitingOn] } : {},
    report: reportOf(ticket),
    attention: ticket.attention ? { question: ticket.attention.question, ...ticket.attention.triggerId ? { trigger_id: ticket.attention.triggerId } : {} } : null,
    updated_at: ticket.updatedAt,
  }
}
const newestFirst = (a: Ticket, b: Ticket): number => b.updatedAt.localeCompare(a.updatedAt)
/** Reads the current Superagent state directly from the store and executor once per call: no polling, no writes. */
export function superagentStatus(host: Pick<FrontControlHost, 'store' | 'executor'>): SuperagentStatusView {
  const settings = host.store.settings()
  const now = Date.now()
  const open = host.store.tickets.open().slice().sort(newestFirst).map(ticket => ticketStatus(ticket, now))
  const ended = host.store.tickets.list().filter(ticket => !liveTicket(ticket))
    .sort((a, b) => (b.ended?.at ?? b.updatedAt).localeCompare(a.ended?.at ?? a.updatedAt)).slice(0, 10).map(ticket => ticketStatus(ticket, now))
  return { paused: settings.paused, load: executorLoad(host.store, host.executor.activeCount()), open, ended }
}
/**
 * Stops one open ticket through `engine.stopTicket` and reports its outcome. Only a ticket that was open before the call
 * and ended as a person's stop (`ended.by === 'human'` and `ended.outcome === 'stopped'`) returns `stopped: true`; an
 * already ended ticket (including one already stopped), an unknown ticket, or a no-op that ends another way returns
 * `stopped: false` with an explicit `error`, keeping the ticket's title when it exists.
 */
export function stopTicket(host: Pick<FrontControlHost, 'store' | 'engine'>, ticketId: string): StopTicketResult {
  const before = host.store.tickets.get(ticketId)
  if (!before) return { ticket_id: ticketId, stopped: false, error: 'Unknown ticket' }
  if (!liveTicket(before)) {
    const outcome = before.ended?.outcome ?? 'ended'
    const by = before.ended?.by ? `, by ${before.ended.by}` : ''
    return { ticket_id: before.id, title: before.title, stopped: false,
      error: `Ticket already ended (${outcome}${by}); not stopped` }
  }
  try {
    const ended = host.engine.stopTicket(ticketId)
    if (ended.ended?.by === 'human' && ended.ended.outcome === 'stopped') {
      return { ticket_id: ended.id, title: ended.title, stopped: true, outcome: ended.ended.outcome }
    }
    return { ticket_id: ended.id, title: ended.title, stopped: false,
      error: ended.ended
        ? `Ticket ended as ${ended.ended.outcome}${ended.ended.by ? `, by ${ended.ended.by}` : ''}; not stopped`
        : 'Ticket was not stopped (still open)' }
  } catch (error) {
    return { ticket_id: ticketId, title: before.title, stopped: false,
      error: error instanceof Error ? error.message : String(error) }
  }
}
/** Stops every open ticket through the same `engine.stopTicket`; each ticket's result is returned even when one fails. */
export function stopAllOpen(host: Pick<FrontControlHost, 'store' | 'engine'>): StopAllResult {
  const results = host.store.tickets.open().map(ticket => stopTicket(host, ticket.id))
  const stopped = results.filter(result => result.stopped).length
  return { total: results.length, stopped, failed: results.length - stopped, results }
}
/**
 * The root message id of a local-mailbox trigger: `meta.root` first, then the thread id (such as `夜间窗口:<root>`),
 * preferring the trigger's primary ThreadRef id and also accepting its `local:<recipient>:<root>` Channel thread.
 */
function localRoot(trigger: { meta?: Record<string, unknown>; threads?: readonly { id?: string }[]; channel?: { thread?: string } },
  recipient: string): string | undefined {
  const fromMeta = trigger.meta?.root
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim()
  const candidates = [
    ...(trigger.threads ?? []).map(ref => typeof ref.id === 'string' ? ref.id : undefined),
    typeof trigger.channel?.thread === 'string' ? trigger.channel.thread.replace(/^local:/, '') : undefined,
  ].filter((value): value is string => value !== undefined)
  for (const candidate of candidates) {
    const at = candidate.indexOf(':')
    if (at <= 0 || at === candidate.length - 1) continue
    if (candidate.slice(0, at) === recipient) return candidate.slice(at + 1)
  }
  return undefined
}
/**
 * Answers a local-mailbox ticket's open Attention question by appending one human follow-up message to its mailbox
 * file (`<dir>/<recipient>.jsonl`) on the ticket's original thread root. local-watch turns that line into a Trigger on
 * the same thread, so the ticket's worker receives it as a person's follow-up. Nothing is created or written on a
 * refusal: unknown or ended tickets, tickets without Attention, non-local origins, missing mailbox addresses/root,
 * and missing mailbox directories return `{ answered: false, error }`. This call does not wait for the worker.
 */
export function answerTicket(host: Pick<FrontControlHost, 'store'>, ticketId: string, text: string): AnswerResult {
  const ticket = host.store.tickets.get(ticketId)
  if (!ticket) return { answered: false, error: `Unknown ticket: ${ticketId}` }
  if (!liveTicket(ticket)) {
    return { answered: false, error: `Ticket already ended (${ticket.ended?.outcome ?? 'ended'}); cannot answer` }
  }
  if (!ticket.attention) return { answered: false, error: 'Ticket has no open attention question to answer' }
  const origin = host.store.triggers.get(ticket.origin.triggerId)
  if (!origin) return { answered: false, error: 'Origin trigger not found; cannot answer this ticket' }
  if (origin.source !== 'local') {
    return { answered: false, error: '只有本机信箱来源的工单可从对话窗答复；B站等来源请在原渠道回答' }
  }
  const address = origin.channel?.address ?? {}
  const dir = typeof address.dir === 'string' ? address.dir.trim() : ''
  const recipient = typeof address.recipient === 'string' ? address.recipient.trim() : ''
  if (!dir || !recipient) return { answered: false, error: 'Origin local mailbox address is missing dir or recipient' }
  const root = localRoot(origin, recipient)
  if (!root) return { answered: false, error: 'Origin local mailbox root message id is missing' }
  if (!/^[^\s/\\:*?"<>|]+$/.test(recipient)) return { answered: false, error: `Invalid local mailbox recipient: ${recipient}` }
  let directory = false
  try { directory = fs.existsSync(dir) && fs.statSync(dir).isDirectory() } catch { directory = false }
  if (!directory) return { answered: false, error: `Local mailbox directory does not exist: ${dir}` }
  const record = { kind: 'msg' as const, id: `msg-${randomUUID()}`, ts: new Date().toISOString(), from: origin.actor.id,
    to: recipient, text, re: root }
  try {
    // Append only: the mailbox directory and its other lines are left untouched, and the directory is never created here.
    fs.appendFileSync(path.join(dir, `${recipient}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
  } catch (error) {
    return { answered: false, error: `Could not append to local mailbox: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { answered: true, ticket_id: ticket.id, message_id: record.id, root_message_id: root, recipient }
}

const StatusSchema = z.object({}).strict()
const StopSchema = z.object({
  ticket_id: z.string().trim().min(1).describe('The ticket id, for example from superagent_status.'),
}).strict()
const StopAllSchema = z.object({}).strict()
const PauseSchema = z.object({
  paused: z.boolean().describe('true pauses new evaluations, worker dispatch and outbound replies; false resumes them. It never cancels a worker turn already running.'),
}).strict()
const AnswerSchema = z.object({
  ticket_id: z.string().min(1).describe('The id of the open ticket whose Attention question to answer.'),
  text: z.string().min(1).describe('The person\'s answer, written verbatim as the reply in the ticket\'s local mailbox thread.'),
}).strict()

const STATUS_DESCRIPTION = 'Read-only status of Superagent background work: paused state, executor load (running sessions and queued tickets), '
  + 'open tickets, and the 10 most recently ended tickets. Each ticket has ticket_id, title, stage (working, working/queued, idle, '
  + 'person/answer, person/blocked, person/failed, person/review, person/delivery or ended), its latest report state/summary/time, '
  + 'and any Attention question waiting for a person. Reads the local store on each call; starts no polling and changes nothing.'
const STOP_DESCRIPTION = 'Stop one Superagent ticket immediately by ticket_id, as the panel ticket stop does: engine.stopTicket ends the '
  + 'ticket and cancels its running worker turn, background jobs and subagents. Use when the person asks to stop that ticket. Returns '
  + '{ ticket_id, title, stopped: true, outcome } or { ticket_id, stopped: false, error } if the ticket is unknown or refused.'
const STOP_ALL_DESCRIPTION = 'Stop all currently open Superagent tickets immediately, including active, queued, idle and person-blocked '
  + 'ones: calls engine.stopTicket for each and returns { total, stopped, failed, results } with every ticket\'s result. Already ended '
  + 'tickets are not touched. Use only when the person asks to stop all Superagent work.'
const PAUSE_DESCRIPTION = 'Pause or resume Superagent processing, like the panel pause switch: { paused: true } stops new evaluations, '
  + 'worker dispatch/launches and outbound replies; { paused: false } resumes them. This DOES NOT cancel worker turns that are already '
  + 'running, nor their jobs or subagents. To stop running work, call superagent_stop or superagent_stop_all.'
const ANSWER_DESCRIPTION = 'Answer the open Attention question of a Superagent ticket that came from the local mailbox. Appends the '
  + 'person\'s reply to the ticket\'s original thread in its local mailbox file so local-watch delivers it to the worker as a person\'s '
  + 'follow-up; returns immediately. Returns { answered: true, ticket_id, message_id, root_message_id, recipient }, or { answered: false, '
  + 'error } without writing anything for an unknown or ended ticket, a ticket without an open Attention question, a non-local source '
  + '(Bilibili etc. must be answered in their original channel), or a missing mailbox directory.'

function frontTools(host: FrontControlHost): Tool[] {
  return [
    tool({ name: 'superagent_status', description: STATUS_DESCRIPTION, schema: StatusSchema,
      execute: async () => superagentStatus(host) }),
    tool({ name: 'superagent_stop', description: STOP_DESCRIPTION, schema: StopSchema,
      execute: async args => stopTicket(host, args.ticket_id) }),
    tool({ name: 'superagent_stop_all', description: STOP_ALL_DESCRIPTION, schema: StopAllSchema,
      execute: async () => stopAllOpen(host) }),
    tool({ name: 'superagent_pause', description: PAUSE_DESCRIPTION, schema: PauseSchema,
      execute: async args => host.settings.pause(args.paused, 'tool') }),
    tool({ name: 'superagent_answer', description: ANSWER_DESCRIPTION, schema: AnswerSchema,
      execute: async args => answerTicket(host, args.ticket_id, args.text) }),
  ]
}

/** Process-wide (shared across plugin copies): each front Agent mapped to the disposer of the controls left on it. */
const FRONT_CONTROLS = Symbol.for('dsh-superagent.front-controls')
type FrontControls = WeakMap<object, () => void>
function frontControls(): FrontControls {
  const global = globalThis as unknown as Record<symbol, FrontControls | undefined>
  return global[FRONT_CONTROLS] ??= new WeakMap()
}
interface RegisteredTool {
  name: string
  description: string
  parameters: unknown
  output: { schema: unknown; render: (args: unknown, value: unknown) => unknown }
  execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown>
}
interface AgentTools {
  register(definition: RegisteredTool): () => void
}

/**
 * Installs the five narrow Superagent tools on the conversation window's Agent only: now if it exists, or when
 * `agent/created` names `frontSessionId`. Tools are registered on `agent.ctx.tools` (its own layer), so the front
 * whitelist admits them without an allow mask and they never appear on the orchestrator, workers or subagents. A repeated
 * install (reload) first disposes the previous registration; `agent/disposed` and the returned disposer release them.
 *
 * @param ctx the host context whose agents and events are observed
 * @param frontSessionId `Runtime.frontSessionId`; an empty value installs nothing
 * @param host the store, engine, settings and executor the tools call
 * @returns an idempotent disposer that unregisters the tools and listeners
 */
export function installFrontControls(ctx: Context, frontSessionId: string, host: FrontControlHost): () => void {
  if (frontSessionId === '') return () => {}
  let active: { agent: Agent; dispose: () => void } | undefined

  const release = (): void => {
    const current = active
    active = undefined
    if (current === undefined) return
    const controls = frontControls()
    if (controls.get(current.agent) === current.dispose) controls.delete(current.agent)
    current.dispose()
  }

  const install = (agent: Agent): void => {
    if (agent.id !== frontSessionId) return
    release()
    const controls = frontControls()
    const previous = controls.get(agent)
    if (previous !== undefined) {
      controls.delete(agent)
      try { previous() } catch { /* an earlier plugin copy may already have released its scope */ }
    }
    const tools = agent.ctx.tools as unknown as AgentTools
    const disposers: (() => void)[] = []
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (active?.dispose === dispose) active = undefined
      if (controls.get(agent) === dispose) controls.delete(agent)
      for (const off of disposers.splice(0).reverse()) {
        try { off() } catch (error) { ctx.logger.warn('dsh-superagent could not release a conversation-window control tool: %s', String(error)) }
      }
    }
    try {
      for (const definition of frontTools(host)) {
        const schema = definition.schema
        disposers.push(tools.register({
          name: definition.name,
          description: definition.description,
          parameters: z.toJSONSchema(schema),
          output: { schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
          execute: (args, execution) => definition.execute(schema.parse(args), execution.signal),
        }))
      }
    } catch (error) {
      dispose()
      throw error
    }
    active = { agent, dispose }
    controls.set(agent, dispose)
  }

  const off = [
    ctx.on('agent/created', ({ agent }) => { if (agent.id === frontSessionId) install(agent) }),
    ctx.on('agent/disposed', ({ agent }) => { if (active?.agent === agent) release() }),
  ]
  const existing = ctx.agents.get(frontSessionId as SessionId)
  if (existing !== undefined) install(existing)

  return () => {
    for (const dispose of off) { try { dispose() } catch { /* plugin unloading: the context drops its listeners anyway */ } }
    release()
  }
}
