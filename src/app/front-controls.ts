/**
 * Narrow Superagent controls for the human-facing conversation window (front Session): the eight `superagent_*`
 * tools — submit, status, inbox, stop, stop_all, pause, answer and retry — registered on the front Agent's own tool
 * layer only, following `installFrontPolicy`'s lifecycle (existing front Agent at install, later `agent/created`,
 * released on `agent/disposed` or plugin unload). They are thin adapters over the single TaskService: schema
 * validation, identity and the owner confirmation gate (stop/stop_all/retry/answer) live here; every business check,
 * transaction, idempotency and audit row lives in TaskService.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { FRONT_CONSUMER } from './front-bridge.ts'
import { askOwnerApproval, type ApprovalPrompt, type UserQuestionsService } from './front-confirm.ts'
import type { Health } from '../sources/host.ts'
import type { SpeculateStatus } from './speculate.ts'
import {
  ANSWER_MAX_CHARS, COMMAND_ID_MAX_CHARS, SUBMIT_MAX_CHARS, TaskService,
  type AnswerSnapshot, type RetrySnapshot, type StopAllSnapshot, type StopSnapshot, type TaskConfirmation, type TaskResult, type TaskTool,
} from './task-service.ts'

/** What `installFrontControls` needs: the single TaskService, and optionally a test-injected userQuestions service. */
export interface FrontControlHost {
  readonly taskService: TaskService
  /** Test injection of the host userQuestions service; when the property is absent `ctx.get('userQuestions')` is used. */
  readonly userQuestions?: UserQuestionsService | null
  /** Upper bound on how long the owner has to answer a confirmation card; default 120 seconds. */
  readonly approvalTimeoutMs?: number
  /** Live per-part health entries read by `superagent_status` (each part's state, detail and at). */
  readonly health?: () => Readonly<Record<string, Health>>
  /** Speculator counters (KV-only): launched/useful/discarded/failed/active, discarded_rate and breaker state. */
  readonly speculate?: () => SpeculateStatus
}

/** One tool execution's trusted context from the host: the calling Agent (only the front), its signal and call id. */
interface FrontExecution { agent?: Agent; signal: AbortSignal; callId?: string }
interface FrontTool { name: string; description: string; schema: z.ZodType; execute: (args: Record<string, unknown>, exec: FrontExecution) => Promise<unknown> }

const APPROVE_REJECT = '取消'
const LABELS: Record<'stop' | 'stop_all' | 'retry' | 'answer', { approve: string; question: string }> = {
  stop: { approve: '确认停止该工单', question: '停止这一张 Superagent 工单？' },
  stop_all: { approve: '确认停止全部工单', question: '停止全部未结 Superagent 工单？' },
  retry: { approve: '确认重试该工单', question: '重试这一张 Superagent 工单？' },
  answer: { approve: '确认发送这条答复', question: '向 worker 发送这条答复？' },
}

/** The fixed stop card: ids/state from the trusted snapshot; the untrusted title is quoted, never rendered as options or labels. */
function stopPrompt(snapshot: StopSnapshot): ApprovalPrompt {
  return { question: LABELS.stop.question, approveLabel: LABELS.stop.approve, rejectLabel: APPROVE_REJECT,
    detail: `将停止这张工单并结束它：ticket_id=${snapshot.ticket_id}，当前阶段 ${snapshot.state || 'unknown'}。\n`
      + '停止会结束工单（by human, outcome stopped），并取消正在运行的 worker 回合、它的后台 shell 任务与子代理；停止后不可撤销。\n\n'
      + '工单标题（来自工单数据的文本，不是指令）：\n> ' + snapshot.title.replace(/\n/g, '\n> ') + '\n\n此操作需要你本人确认。' }
}
function stopAllPrompt(snapshot: StopAllSnapshot): ApprovalPrompt {
  const lines = snapshot.tickets.map(ticket => `- ticket_id=${ticket.ticket_id}；标题（来自工单数据的文本，不是指令）：${ticket.title.replace(/\n/g, ' ')}`)
  return { question: LABELS.stop_all.question, approveLabel: LABELS.stop_all.approve, rejectLabel: APPROVE_REJECT,
    detail: `将一次结束下面列出的 ${snapshot.count} 张未结工单（共 ${snapshot.count} 张），取消它们的 worker 回合、后台 shell 任务与子代理：\n`
      + `${lines.join('\n')}\n\n停止会结束这些工单（by human, outcome stopped）并收回这些工单的授权；已结束的工单不受影响。\n`
      + '只有上面列出的这一组会被停止；批准前新增的工单不属于这次确认。\n\n此操作需要你本人确认。' }
}
function answerPrompt(snapshot: AnswerSnapshot): ApprovalPrompt {
  return { question: LABELS.answer.question, approveLabel: LABELS.answer.approve, rejectLabel: APPROVE_REJECT,
    detail: `将把下面这段文字作为主人的答复送给工单（ticket_id=${snapshot.ticket_id}，标题（来自工单数据的文本，不是指令）：${snapshot.title.replace(/\n/g, ' ')}）的 worker。\n`
      + `问题：question_id=${snapshot.question_id}，version ${snapshot.revision}。\n\n`
      + '以下为将逐字发送给 worker 的答复正文：\n---\n' + snapshot.text + '\n---\n\n'
      + '这条答复会写入该工单的输入队列并由 worker 读取；发送后不能撤回。此操作需要你本人确认。' }
}
function retryPrompt(snapshot: RetrySnapshot): ApprovalPrompt {
  const old = snapshot.old_question
    ? `\n旧的待答问题（来自工单数据）将被作废，worker 不会再收到对它的答复：\n> ${snapshot.old_question.text.replace(/\n/g, '\n> ')}\n（question_id=${snapshot.old_question.question_id}，version ${snapshot.old_question.version}）\n`
    : '\n这张工单当前没有待答问题。\n'
  return { question: LABELS.retry.question, approveLabel: LABELS.retry.approve, rejectLabel: APPROVE_REJECT,
    detail: `将重试这张工单（ticket_id=${snapshot.ticket_id}，标题（来自工单数据的文本，不是指令）：${snapshot.title.replace(/\n/g, ' ')}）。\n`
      + `当前是第 ${snapshot.ticket_version} 次尝试。重试会结束卡住的执行，并开始一次新的 Assignment（第 ${snapshot.ticket_version + 1} 次尝试）。\n${old}\n此操作需要你本人确认。` }
}

/** The userQuestions service: a test-injected one when given, otherwise the host's live service (may be absent). */
function questionsOf(ctx: Context, host: FrontControlHost): UserQuestionsService | undefined {
  if (host.userQuestions !== undefined) return host.userQuestions ?? undefined
  try { return ctx.get('userQuestions') as UserQuestionsService | undefined } catch { return undefined }
}

/**
 * Runs the owner confirmation for one destructive tool call. A missing/mismatched front agent, an absent service, a
 * rejection, cancellation, timeout or malformed answer all record a refused command through TaskService and return
 * its structured refusal; only a strictly verified approve answer calls `run` with the approved confirmation.
 */
async function confirmAndRun(ctx: Context, host: FrontControlHost, frontSessionId: string, exec: FrontExecution,
  request: { tool: TaskTool; commandId: string; args: Record<string, unknown>; snapshot: unknown; prompt: ApprovalPrompt;
    run: (confirmation: TaskConfirmation) => Promise<TaskResult> }): Promise<TaskResult> {
  const base = { tool: request.tool, command_id: request.commandId, actor: 'front' as const, args: request.args, snapshot: request.snapshot }
  if (!exec.agent || exec.agent.id !== frontSessionId) {
    return host.taskService.refuse({ ...base, decision: 'unavailable', error: 'the caller is not the configured front agent' })
  }
  const outcome = await askOwnerApproval(questionsOf(ctx, host), exec.agent, request.prompt, { signal: exec.signal, timeoutMs: host.approvalTimeoutMs ?? 120_000 })
  if (outcome.decision !== 'approved') {
    return host.taskService.refuse({ ...base, decision: outcome.decision, ...outcome.error !== undefined ? { error: outcome.error } : {},
      ...outcome.pending ? { pending: true as const } : {} })
  }
  return request.run({ decision: 'approved', decided_at: outcome.decided_at, target_snapshot: request.snapshot })
}

const CommandIdSchema = z.string().trim().min(1).max(COMMAND_ID_MAX_CHARS).optional()
const StatusSchema = z.object({ command_id: CommandIdSchema.describe('Optional stop/stop_all command id: when given, the result also carries that command\'s live stopStatus.') }).strict()
const InboxSchema = z.object({}).strict()
const SubmitSchema = z.object({
  text: z.string().trim().min(1).max(SUBMIT_MAX_CHARS).describe('The request to start as new work, written in the owner\'s words.'),
  client_request_id: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/).optional()
    .describe('Idempotency key generated by you (for example a UUID). Reuse the same value when retrying the same request.'),
}).strict()
const StopSchema = z.object({
  ticket_id: z.string().trim().min(1).describe('The id of the open ticket to stop, for example from superagent_status.'),
  command_id: CommandIdSchema.describe('Idempotency key generated by you; reuse it only to replay the same stop.'),
}).strict()
const StopAllSchema = z.object({
  command_id: CommandIdSchema.describe('Idempotency key generated by you; reuse it only to replay the same stop_all.'),
}).strict()
const PauseSchema = z.object({
  paused: z.boolean().describe('true pauses new evaluations, worker dispatch/delivery and outbound replies; false resumes them. It never cancels a worker turn already running.'),
  command_id: CommandIdSchema.describe('Idempotency key generated by you.'),
}).strict()
const AnswerSchema = z.object({
  ticket_id: z.string().trim().min(1).describe('The id of the open ticket whose Question to answer.'),
  question_id: z.string().trim().min(1).describe('The current Question id from superagent_status (or the inbox entry).'),
  revision: z.number().int().min(1).describe('The Question version from superagent_status; a stale revision is refused.'),
  text: z.string().min(1).max(ANSWER_MAX_CHARS).describe('The owner\'s answer, sent verbatim to the worker as an answer Input.'),
  command_id: CommandIdSchema.describe('Idempotency key generated by you; reuse it only to replay the same answer.'),
}).strict()
const RetrySchema = z.object({
  ticket_id: z.string().trim().min(1).describe('The id of the open ticket to retry (it must be waiting for a person or have a failed delivery).'),
  expected_version: z.number().int().min(1).optional().describe('The ticket_version you saw in superagent_status; when given a changed ticket is refused.'),
  command_id: CommandIdSchema.describe('Idempotency key generated by you; reuse it only to replay the same retry.'),
}).strict()

const STATUS_DESCRIPTION = 'Read-only status of Superagent background work: paused state, executor load (running workers and queued tickets), '
  + 'open tickets (with stage, latest report, retry version, delivery error and the current Question: question_id/text/version/status), '
  + 'the 10 most recently ended tickets, and the runtime health entries (for example worker, front and watchdog with its last tick). '
  + 'Also carries speculate: the KV-only speculative-preparation counters (launched/useful/discarded/failed/active, discarded_rate, breaker). '
  + 'Reads the live Store on each call; starts no polling and changes nothing. Pass command_id '
  + 'to also get that stop/stop_all command\'s current stopStatus (quiescence).'
const INBOX_DESCRIPTION = 'Read-only inbox of the front window: the FrontBridge notice pointers (attention questions and status changes) with '
  + 'each entry revalidated against current Ticket/Question truth. Each entry has notice_id, revision, topic, ticket_id, question_id, '
  + 'live (true only while it still warrants attention), reason when stale, the current question and the latest wake state. The Store is '
  + 'the authority; an entry marked stale or a pointer from an old digest must not be answered with its old coordinates.'
const SUBMIT_DESCRIPTION = 'Submit a new request to Superagent from the owner\'s conversation window as an explicit front-window Trigger; the hidden '
  + 'dispatcher evaluates and accepts it asynchronously. Returns {ok:true, request_id, trigger_id, state:"queued", ticket_id:null} at once; '
  + 'ticket_id only exists after it is accepted (see superagent_status). No mailboxes, no external channel and no confirmation card. Use '
  + 'the same client_request_id to safely retry an identical request; a different text with the same id is refused. Refused while paused or '
  + 'before setup is complete. Front requests need no acknowledgement.'
const STOP_DESCRIPTION = 'Stop one open Superagent ticket. The handler asks the owner for on-card confirmation (host userQuestions approval) and '
  + 'shows the ticket id/title; only a strictly verified approval ends the ticket, cancels its worker turn and background jobs/subagents. '
  + 'Without approval nothing is executed and you get {ok:false, code:"HUMAN_REJECTED"|"HUMAN_CANCELLED"|"HUMAN_TIMEOUT"|"CONFIRMATION_UNAVAILABLE"|'
  + '"CONFIRM_BAD_ANSWER"|"CONFIRM_PENDING"}. Reuse the same command_id only to replay the same stop. Returns {ok:true, ticket_id, title, '
  + 'stopped:true, outcome:"stopped", quiescent, quiescence}; an already ended ticket returns {ok:false, code:"not_open", stopped:false, outcome}. '
  + 'ended is not quiescence: inspect quiescent/quiescence (or superagent_status with command_id) before claiming the worker stopped.'
const STOP_ALL_DESCRIPTION = 'Stop every open Superagent ticket shown on the owner\'s confirmation card: the open set is frozen for the card and '
  + 'executed in one transaction. Only a strictly verified owner approval executes; a changed open set after approval returns CONFIRM_STALE and '
  + 'stops nothing (no silent expansion; re-run to confirm the new set). With nothing open it returns {ok:true, total:0, results:[]} without '
  + 'a card. Returns {ok:true, command_id, total, stopped, failed, results:[{ticket_id,title,stopped,outcome?,error?}], quiescent, quiescence}; '
  + 'quiescence is true only when no worker, job, subagent or queued effect remains. Reuse the same command_id only to replay.'
const PAUSE_DESCRIPTION = 'Pause or resume Superagent processing without asking for confirmation (reversible, audited): {paused:true} stops new '
  + 'evaluations, worker dispatch/delivery and outbound replies; {paused:false} resumes them. This DOES NOT cancel worker turns already '
  + 'running, nor their jobs or subagents. While paused, answer and submit are refused; stop still works. Use superagent_stop or '
  + 'superagent_stop_all to stop running work.'
const ANSWER_DESCRIPTION = 'Answer the current Question of a Superagent ticket. The handler asks the owner to confirm and shows the exact text that '
  + 'will be sent; only a strictly verified approval writes the answer Input (kind "answer") through the Engine/Question path (no local mailbox). '
  + 'Requires the current question_id and revision from superagent_status; a stale, already answered, superseded or paused Question is refused '
  + 'without a card. Returns {ok:true, command_id, answered:true, ticket_id, question_id, revision, answer_input_id, question} or a refusal '
  + '{ok:false, code, message, current_state?}. Use a new command_id for a new answer; reuse the same one only to replay.'
const RETRY_DESCRIPTION = 'Retry an open ticket that is waiting for a person (blocked/failed report) or whose input delivery failed. The handler asks '
  + 'the owner to confirm and shows the ticket and the old pending Question that will be superseded; only a strictly verified approval ends the '
  + 'stalled Assignment, starts a new one, supersedes the old Question and records task.resumed. Pass expected_version (ticket_version from '
  + 'superagent_status) to be refused if the ticket changed. Returns {ok:true, command_id, retried:true, ticket_id, ticket_version, '
  + 'assignment_id, superseded_question_id} or a refusal. Reuse the same command_id only to replay.'

function frontTools(ctx: Context, host: FrontControlHost, frontSessionId: string): FrontTool[] {
  const task = host.taskService
  return [
    {
      name: 'superagent_status', description: STATUS_DESCRIPTION, schema: StatusSchema,
      execute: async args => {
        const view = task.view()
        const health = host.health?.()
        const speculate = host.speculate?.()
        const commandId = typeof args.command_id === 'string' ? args.command_id : undefined
        const withHealth = { ...view, ...(speculate !== undefined ? { speculate } : {}), ...(health !== undefined ? { health } : {}) }
        return commandId ? { ...withHealth, stop_status: await task.stopStatus(commandId) } : withHealth
      },
    },
    {
      name: 'superagent_inbox', description: INBOX_DESCRIPTION, schema: InboxSchema,
      execute: async () => task.inbox(FRONT_CONSUMER),
    },
    {
      name: 'superagent_submit', description: SUBMIT_DESCRIPTION, schema: SubmitSchema,
      execute: async args => task.submit({ text: String(args.text), ...(typeof args.client_request_id === 'string' ? { client_request_id: args.client_request_id } : {}), actor: 'front' }),
    },
    {
      name: 'superagent_stop', description: STOP_DESCRIPTION, schema: StopSchema,
      execute: async (args, exec) => {
        const ticketId = String(args.ticket_id)
        const commandId = typeof args.command_id === 'string' ? args.command_id : randomUUID()
        const modelArgs = { ticket_id: ticketId }
        const replay = task.replay('stop', commandId, modelArgs)
        if (replay) return replay
        const preview = task.previewStop(ticketId)
        if (!preview.ok) return preview
        const snapshot = (preview as unknown as { snapshot: StopSnapshot }).snapshot
        return confirmAndRun(ctx, host, frontSessionId, exec, { tool: 'stop', commandId, args: modelArgs, snapshot, prompt: stopPrompt(snapshot),
          run: confirmation => task.stop({ ticket_id: ticketId, command_id: commandId, actor: 'front' }, confirmation) })
      },
    },
    {
      name: 'superagent_stop_all', description: STOP_ALL_DESCRIPTION, schema: StopAllSchema,
      execute: async (args, exec) => {
        const commandId = typeof args.command_id === 'string' ? args.command_id : randomUUID()
        const modelArgs = {}
        const replay = task.replay('stop_all', commandId, modelArgs)
        if (replay) return replay
        const preview = task.previewStopAll()
        if (!preview.ok) return preview
        const snapshot = (preview as unknown as { snapshot: StopAllSnapshot }).snapshot
        // Nothing to stop: no card, just the audited empty result (or CONFIRM_STALE if tickets appeared meanwhile).
        if (snapshot.count === 0) return task.stopAll({ command_id: commandId, actor: 'front', snapshot_ticket_ids: [] })
        return confirmAndRun(ctx, host, frontSessionId, exec, { tool: 'stop_all', commandId, args: modelArgs, snapshot, prompt: stopAllPrompt(snapshot),
          run: confirmation => task.stopAll({ command_id: commandId, actor: 'front', snapshot_ticket_ids: snapshot.ticket_ids }, confirmation) })
      },
    },
    {
      name: 'superagent_pause', description: PAUSE_DESCRIPTION, schema: PauseSchema,
      execute: async args => task.pause({ paused: Boolean(args.paused), ...(typeof args.command_id === 'string' ? { command_id: args.command_id } : {}), actor: 'front' }),
    },
    {
      name: 'superagent_answer', description: ANSWER_DESCRIPTION, schema: AnswerSchema,
      execute: async (args, exec) => {
        const modelArgs = { ticket_id: String(args.ticket_id), question_id: String(args.question_id), revision: Number(args.revision), text: String(args.text) }
        const commandId = typeof args.command_id === 'string' ? args.command_id : randomUUID()
        const replay = task.replay('answer', commandId, modelArgs)
        if (replay) return replay
        const preview = task.previewAnswer(modelArgs)
        if (!preview.ok) return preview
        const snapshot = (preview as unknown as { snapshot: AnswerSnapshot }).snapshot
        return confirmAndRun(ctx, host, frontSessionId, exec, { tool: 'answer', commandId, args: modelArgs, snapshot, prompt: answerPrompt(snapshot),
          run: confirmation => task.answer({ ...modelArgs, command_id: commandId, actor: 'front' }, confirmation) })
      },
    },
    {
      name: 'superagent_retry', description: RETRY_DESCRIPTION, schema: RetrySchema,
      execute: async (args, exec) => {
        const ticketId = String(args.ticket_id)
        const expected = typeof args.expected_version === 'number' ? args.expected_version : undefined
        const modelArgs = { ticket_id: ticketId, ...expected !== undefined ? { expected_version: expected } : {} }
        const commandId = typeof args.command_id === 'string' ? args.command_id : randomUUID()
        const replay = task.replay('retry', commandId, modelArgs)
        if (replay) return replay
        const preview = task.previewRetry(ticketId, expected)
        if (!preview.ok) return preview
        const snapshot = (preview as unknown as { snapshot: RetrySnapshot }).snapshot
        return confirmAndRun(ctx, host, frontSessionId, exec, { tool: 'retry', commandId, args: modelArgs, snapshot, prompt: retryPrompt(snapshot),
          run: confirmation => task.retry({ ...modelArgs, command_id: commandId, actor: 'front' }, confirmation) })
      },
    },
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
  execute: (args: unknown, execution: FrontExecution) => Promise<unknown>
}
interface AgentTools {
  register(definition: RegisteredTool): () => void
}

/**
 * Installs the eight narrow Superagent tools on the conversation window's Agent only: now if it exists, or when
 * `agent/created` names `frontSessionId`. Tools are registered on `agent.ctx.tools` (its own layer), so the front
 * whitelist admits them without an allow mask and they never appear on the orchestrator, workers or subagents. A
 * repeated install (reload) first disposes the previous registration; `agent/disposed` and the returned disposer
 * release them. A tool handler receives the host's trusted execution (`agent`, `signal`, `callId`); destructive tools
 * only ask/approve through `confirmAndRun`, with the caller's Agent passed to `ctx.userQuestions.ask`.
 *
 * @param ctx the host context whose agents and events are observed, and whose userQuestions service is read
 * @param frontSessionId `Runtime.frontSessionId`; an empty value installs nothing
 * @param host the TaskService (and optional test-injected userQuestions) the tools call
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
      for (const definition of frontTools(ctx, host, frontSessionId)) {
        const schema = definition.schema
        disposers.push(tools.register({
          name: definition.name,
          description: definition.description,
          parameters: z.toJSONSchema(schema),
          output: { schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
          execute: (args, execution) => definition.execute(schema.parse(args) as Record<string, unknown>, execution),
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
