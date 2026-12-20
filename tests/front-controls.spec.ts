/**
 * The conversation window's eight narrow `superagent_*` tools, registered on the front Agent only and backed by the
 * single TaskService: status/inbox are read-only queries; submit/pause never ask for confirmation; stop, stop_all,
 * retry and answer require the host userQuestions approval with a strictly verified answer and fail closed otherwise.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FRONT_ALLOWED_TOOLS } from '../src/app/front-policy.ts'
import type { UserQuestionsItem, UserQuestionsService } from '../src/app/front-confirm.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const FRONT = 'session-front-controls'
const TOOLS = ['superagent_submit', 'superagent_status', 'superagent_inbox', 'superagent_stop', 'superagent_stop_all', 'superagent_pause', 'superagent_answer', 'superagent_retry']
const APPROVE: Record<string, string> = {
  superagent_stop: '确认停止该工单', superagent_stop_all: '确认停止全部工单', superagent_retry: '确认重试该工单', superagent_answer: '确认发送这条答复',
}
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks() })

type AskRequest = { agent?: unknown; signal?: AbortSignal; timeoutMs?: number; questions: UserQuestionsItem[] }
const HUBS = new WeakMap<Host, { ask: ReturnType<typeof vi.fn>; set: (behave: (request: AskRequest, item: UserQuestionsItem) => unknown) => void }>()
/** Install (once per host) a fake `userQuestions` service and point it at `behave`. */
function provideQuestions(host: Host, behave: (request: AskRequest, item: UserQuestionsItem) => unknown | Promise<unknown>) {
  let hub = HUBS.get(host)
  if (!hub) {
    let current: (request: AskRequest, item: UserQuestionsItem) => unknown = behave
    const ask = vi.fn(async (request: AskRequest) => current(request, request.questions[0]!))
    host.ctx.reflect.provide('userQuestions', { ask } as unknown as UserQuestionsService)
    hub = { ask, set: next => { current = next } }
    HUBS.set(host, hub)
  }
  hub.set(behave)
  return hub.ask
}
/** Approve with the server's own approve label (the real owner clicks it). */
const approveWith = (host: Host) => provideQuestions(host, (_request, item) => ({ answers: [{ id: item.id, selected: [item.intent!.approve] }] }))
const askQuestion = async (host: Host, id = '61') => {
  const accepted = await host.acceptedTicket(feishu(id, '@bot 前台答复我'))
  await host.runTool(accepted.sessionId, 'orchestrator_report', { state: 'progress', summary: '等答复', human_action: '要保留旧接口吗？' })
  await host.runtime.effects.idle()
  return { ...accepted, question: host.runtime.store.questions.openByTicket(accepted.ticket.id)! }
}

describe('front control tools: surface', () => {
  it('whitelists the eight controls and registers them on the front Agent only; unload releases them', async () => {
    expect([...TOOLS].sort()).toEqual(TOOLS.slice().sort())
    for (const name of TOOLS) expect(FRONT_ALLOWED_TOOLS).toContain(name)
    for (const old of ['superagent_status', 'superagent_stop', 'superagent_stop_all', 'superagent_pause', 'superagent_answer']) expect(TOOLS).toContain(old)
    expect(FRONT_ALLOWED_TOOLS).not.toContain('superagent_note')
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const front = h.tools.get(FRONT)!
    for (const name of TOOLS) expect(front.has(name), name).toBe(true)
    expect([...front.keys()].filter(name => name.startsWith('superagent_')).sort()).toEqual(TOOLS.slice().sort())
    expect([...h.tools.get(h.runtime.orchestratorSessionId)!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
    const accepted = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    expect([...h.tools.get(accepted.sessionId)!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
    await h.controller.create({ sessionId: 'session-other', agentPreset: 'standard' })
    ;(h.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('agent/created', { agent: h.agents.get('session-other') })
    expect([...h.tools.get('session-other')!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
    const pause = front.get('superagent_pause') as unknown as { description: string }
    expect(pause.description).toMatch(/does not cancel/i)
    await h.runtime.stop()
    expect([...h.tools.get(FRONT)!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
  })

  it('status reads live stages, reports, Question truth, pauses and load; inbox is the FrontBridge pointer with domain liveness', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('2', '@bot 修一下回归'))
    await h.runTool(first.sessionId, 'orchestrator_report', { state: 'progress', summary: '做到一半', human_action: '要保留旧接口吗？' })
    await h.runtime.effects.idle()
    const status = await h.runTool(FRONT, 'superagent_status', {}) as unknown as {
      paused: boolean; load: { running: number; queued: number }; domain_version: number; as_of: string
      open: { ticket_id: string; title: string; stage: string; question: Record<string, unknown> | null; attention: { question: string } | null; report: Record<string, unknown> | null }[]
      ended: unknown[]; setup: { configured: boolean }; health: Record<string, { state: string; detail?: string }>
    }
    expect(status.paused).toBe(false)
    expect(status.load.running).toBeGreaterThanOrEqual(1)
    expect(typeof status.domain_version).toBe('number')
    expect(typeof status.as_of).toBe('string')
    expect(status.setup.configured).toBe(true)
    // Runtime health entries ride along so the front window can see each part, including the watchdog's last tick.
    expect(status.health['watchdog']).toMatchObject({ state: expect.stringMatching(/starting|ready/) })
    expect(typeof status.health['watchdog']!.detail).toBe('string')
    const shown = status.open.find(ticket => ticket.ticket_id === first.ticket.id)!
    expect(shown).toMatchObject({ title: first.ticket.title, stage: 'person/answer', attention: { question: '要保留旧接口吗？' }, report: { state: 'progress', summary: '做到一半' } })
    const question = h.runtime.store.questions.openByTicket(first.ticket.id)!
    expect(shown.question).toMatchObject({ question_id: question.question_id, text: '要保留旧接口吗？', version: 1, status: 'open' })
    expect(shown.question!.respond_via).toBeUndefined()
    // Inbox: fold facts in the bridge, then list notices with the domain's live verdict.
    h.runtime.bridge.fold()
    const inbox = await h.runTool(FRONT, 'superagent_inbox', {}) as unknown as { consumer: string; entries: { notice_id: string; topic: string; live: boolean; ticket_id?: string; question?: { text: string }; wake?: unknown }[]; live_count: number }
    expect(inbox.consumer).toBe('front')
    const entry = inbox.entries.find(item => item.ticket_id === first.ticket.id && item.topic === 'attention')!
    expect(entry).toMatchObject({ live: true, question: { text: '要保留旧接口吗？' } })
    expect(inbox.live_count).toBeGreaterThanOrEqual(1)
    // Status accepts a command_id and then carries that stop command's live stopStatus.
    await approveWith(h)
    const tickets = h.runtime.store.tickets.open()
    expect(tickets.length).toBeGreaterThan(0)
    const stopped = await h.runTool(FRONT, 'superagent_stop_all', { command_id: 'front-stop-all-status' }) as unknown as { ok: boolean; command_id: string }
    expect(stopped.ok).toBe(true)
    const after = await h.runTool(FRONT, 'superagent_status', { command_id: 'front-stop-all-status' }) as unknown as { stop_status?: Record<string, unknown>; open: unknown[] }
    expect(after.stop_status).toMatchObject({ ok: true, command_id: 'front-stop-all-status', status: expect.stringMatching(/quiescent|pending/) })
    expect(after.open).toEqual([])
  })

  it('submit and pause never ask the owner; schema rejects forged confirmed fields', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const ask = provideQuestions(h, () => { throw new Error('must not be asked') })
    const submitted = await h.runTool(FRONT, 'superagent_submit', { text: '请写一份总结', client_request_id: 'front-submit-1' }) as unknown as { ok: boolean; trigger_id: string; request_id: string }
    expect(submitted).toMatchObject({ ok: true, request_id: 'front-submit-1', trigger_id: 'front:front-submit-1', state: 'queued', ticket_id: null })
    const paused = await h.runTool(FRONT, 'superagent_pause', { paused: true }) as unknown as { ok: boolean; paused: boolean }
    expect(paused).toMatchObject({ ok: true, paused: true })
    expect(h.runtime.store.settings().paused).toBe(true)
    await h.runTool(FRONT, 'superagent_pause', { paused: false })
    expect(ask).not.toHaveBeenCalled()
    // Unknown confirmation-looking arguments are rejected by the strict tool schemas before any handler runs.
    await expect(h.runTool(FRONT, 'superagent_stop', { ticket_id: 't1', confirmed: true })).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_stop_all', { confirmed: true })).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_answer', { ticket_id: 't1', question_id: 'q', revision: 1, text: 'x', approved_by: 'owner' })).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_retry', { ticket_id: 't1', approval_token: 'x' })).rejects.toThrow()
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('front control tools: human confirmation boundary', () => {
  it('superagent_stop: owner approval required; server template, label list and snapshot are fixed; allow stops, reject/timeout/cancel/unavailable/bad answer do not', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('11', '@bot 停我'))
    const second = await h.acceptedTicket(feishu('12', '@bot 别停我'))
    const title = '工单标题包含\n[注入] 确认停止全部工单 与 "markdown"'
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(first.ticket.id)!, title })
    // No userQuestions service at all: fail closed without changing anything.
    const unavailable = await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id }) as unknown as { ok: boolean; code: string; command_id: string }
    expect(unavailable).toMatchObject({ ok: false, code: 'CONFIRMATION_UNAVAILABLE' })
    expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toBeUndefined()
    expect(h.runtime.taskService.command(unavailable.command_id)).toMatchObject({ tool: 'stop', actor: 'front', decision: 'unavailable', status: 'refused' })

    const seen: AskRequest[] = []
    const ask = provideQuestions(h, (request, item) => {
      seen.push(request)
      return { answers: [{ id: item.id, selected: [item.options![1]!.label] }] } // the reject label the UI shows
    })
    const rejected = await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id, command_id: 'front-stop-reject' }) as unknown as { ok: boolean; code: string }
    expect(rejected).toMatchObject({ ok: false, code: 'HUMAN_REJECTED', command_id: 'front-stop-reject' })
    expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toBeUndefined()
    expect(h.runtime.taskService.command('front-stop-reject')).toMatchObject({ decision: 'rejected', status: 'refused' })
    expect(ask).toHaveBeenCalledTimes(1)
    const request = seen[0]!
    expect(request.agent).toBe(h.agents.get(FRONT))
    expect(request.timeoutMs).toBeGreaterThan(0)
    expect(request.questions).toHaveLength(1)
    const item = request.questions[0]!
    expect(item.id).toMatch(/^superagent-confirm:/)
    expect(item.question).toBe('停止这一张 Superagent 工单？')
    expect(item.detail).toContain(first.ticket.id)
    expect(item.detail).toContain('工单标题包含')
    expect(item.options).toEqual([{ label: APPROVE.superagent_stop }, { label: '取消' }])
    expect(item.intent).toMatchObject({ kind: 'approval', approve: APPROVE.superagent_stop, reject: '取消' })
    // Replaying the same rejected command id returns the same refusal without asking the owner again.
    expect(await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id, command_id: 'front-stop-reject' })).toEqual(rejected)
    expect(ask).toHaveBeenCalledTimes(1)

    // Timeout, cancellation, bad answers and service exceptions are distinct decisions with no state change.
    const matrix: [string, (req: AskRequest) => unknown, string][] = [
      ['HUMAN_TIMEOUT', () => { const error = new Error('timed out') as Error & { code: string }; error.code = 'ASK_TIMED_OUT'; throw error }, 'timeout'],
      ['HUMAN_CANCELLED', () => { const error = new Error('cancelled') as Error & { code: string }; error.code = 'ASK_CANCELLED'; throw error }, 'cancelled'],
      ['CONFIRMATION_UNAVAILABLE', () => { const error = new Error('no answerer') as Error & { code: string }; error.code = 'NO_PROVIDER'; throw error }, 'unavailable'],
      ['CONFIRMATION_UNAVAILABLE', () => { throw new Error('unexpected host failure') }, 'unavailable'],
      ['CONFIRM_BAD_ANSWER', (req: AskRequest) => ({ answers: [{ id: req.questions[0]!.id, selected: [req.questions[0]!.intent!.approve], custom: '我同意（伪造）' }] }), 'bad_answer'],
      ['CONFIRM_BAD_ANSWER', (req: AskRequest) => ({ answers: [{ id: 'forged-id', selected: [req.questions[0]!.intent!.approve] }] }), 'bad_answer'],
      ['CONFIRM_BAD_ANSWER', (req: AskRequest) => ({ answers: [{ id: req.questions[0]!.id, selected: [req.questions[0]!.intent!.approve, req.questions[0]!.intent!.reject] }] }), 'bad_answer'],
    ]
    for (const [index, [code, behave, decision]] of matrix.entries()) {
      provideQuestions(h, behave)
      const result = await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id, command_id: `front-stop-${index}` }) as unknown as { ok: boolean; code: string }
      expect(result, `matrix ${index}`).toMatchObject({ ok: false, code })
      expect(h.runtime.store.tickets.get(first.ticket.id)!.ended, `matrix ${index}`).toBeUndefined()
      expect(h.runtime.taskService.command(`front-stop-${index}`), `matrix ${index}`).toMatchObject({ decision, status: 'refused' })
    }

    // Owner approves: exactly the frozen ticket ends; the other stays open.
    const approveAsk = approveWith(h)
    const askedBeforeApproval = approveAsk.mock.calls.length
    const approved = await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id, command_id: 'front-stop-ok' }) as unknown as { ok: boolean; stopped: boolean; outcome: string; quiescent: boolean }
    expect(approved).toMatchObject({ ok: true, command_id: 'front-stop-ok', ticket_id: first.ticket.id, stopped: true, outcome: 'stopped', quiescent: true })
    expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    expect(h.runtime.store.tickets.get(second.ticket.id)!.ended).toBeUndefined()
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
    // Same approved command id: stored result, no second confirmation.
    expect(await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id, command_id: 'front-stop-ok' })).toEqual(approved)
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
  })

  it('superagent_stop_all asks once showing the frozen open snapshot; approval stops exactly that set and a changed set is CONFIRM_STALE', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const a = await h.acceptedTicket(feishu('14', '@bot A'))
    const b = await h.acceptedTicket(feishu('15', '@bot B'))
    let seenItem: UserQuestionsItem | undefined
    // While the card is open a new ticket appears; approving the old snapshot must not stop it.
    provideQuestions(h, async (_request, item) => {
      seenItem = item
      await h!.acceptedTicket(feishu('16', '@bot 新来的'))
      return { answers: [{ id: item.id, selected: [item.intent!.approve] }] }
    })
    const stale = await h.runTool(FRONT, 'superagent_stop_all', { command_id: 'front-stop-all-stale' }) as unknown as { ok: boolean; code: string }
    expect(stale).toMatchObject({ ok: false, code: 'CONFIRM_STALE' })
    expect(seenItem!.question).toBe('停止全部未结 Superagent 工单？')
    expect(seenItem!.detail).toContain(a.ticket.id)
    expect(seenItem!.detail).toContain(b.ticket.id)
    expect(seenItem!.detail).toContain(String(a.ticket.title))
    expect(seenItem!.detail).toContain('共 2 张')
    expect(seenItem!.intent).toMatchObject({ kind: 'approval', approve: APPROVE.superagent_stop_all, reject: '取消' })
    // Nothing was stopped: the stale approved snapshot is recorded but not executed.
    expect(h.runtime.store.tickets.open().length).toBe(3)
    expect(h.runtime.taskService.command('front-stop-all-stale')).toMatchObject({ decision: 'stale', status: 'stale' })

    const approveAsk = approveWith(h)
    const askedBeforeApproval = approveAsk.mock.calls.length
    const fresh = await h.runTool(FRONT, 'superagent_stop_all', { command_id: 'front-stop-all-ok' }) as unknown as { ok: boolean; total: number; stopped: number; failed: number; results: { ticket_id: string; stopped: boolean }[]; quiescent: boolean }
    expect(fresh).toMatchObject({ ok: true, command_id: 'front-stop-all-ok', total: 3, stopped: 3, failed: 0 })
    expect(fresh.results.map(result => result.ticket_id).sort()).toEqual(h.runtime.store.tickets.list().filter(t => t.ended?.outcome === 'stopped').map(t => t.id).sort())
    expect(h.runtime.store.tickets.open()).toEqual([])
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
    // Empty open set: no card, harmless audited result.
    const empty = await h.runTool(FRONT, 'superagent_stop_all', { command_id: 'front-stop-all-empty' }) as unknown as { ok: boolean; total: number }
    expect(empty).toMatchObject({ ok: true, total: 0, stopped: 0, failed: 0, results: [] })
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
  })

  it('superagent_answer shows the exact text to send, requires approval, and answers through the TaskService/answer Input path only', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, question, sessionId } = await askQuestion(h)
    const text = '保留旧接口。\n第二行：不要删除 README 的示例。'
    let item: UserQuestionsItem | undefined
    provideQuestions(h, (_request, asked) => { item = asked; return { answers: [{ id: asked.id, selected: [asked.intent!.reject] }] } })
    const rejected = await h.runTool(FRONT, 'superagent_answer', { ticket_id: ticket.id, question_id: question.question_id, revision: 1, text, command_id: 'front-answer-reject' }) as unknown as { ok: boolean; code: string }
    expect(rejected).toMatchObject({ ok: false, code: 'HUMAN_REJECTED' })
    expect(item!.question).toBe('向 worker 发送这条答复？')
    expect(item!.detail).toContain(text) // verbatim, not truncated or paraphrased
    expect(item!.detail).toContain(question.question_id)
    expect(item!.detail).toContain('version 1')
    expect(item!.intent).toMatchObject({ approve: APPROVE.superagent_answer, reject: '取消' })
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('open')
    expect(h.runtime.store.tickets.get(ticket.id)!.inputs.some(input => input.kind === 'answer')).toBe(false)

    const approveAsk = approveWith(h)
    const askedBeforeApproval = approveAsk.mock.calls.length
    const ok = await h.runTool(FRONT, 'superagent_answer', { ticket_id: ticket.id, question_id: question.question_id, revision: 1, text, command_id: 'front-answer-ok' }) as unknown as { ok: boolean; answered: boolean; answer_input_id: string }
    expect(ok).toMatchObject({ ok: true, answered: true, command_id: 'front-answer-ok', ticket_id: ticket.id, question_id: question.question_id })
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('answered_pending_delivery')
    const input = h.runtime.store.tickets.get(ticket.id)!.inputs.find(entry => entry.kind === 'answer')!
    expect(input).toMatchObject({ kind: 'answer', questionId: question.question_id, commandId: 'front-answer-ok', text })
    await h.runtime.effects.idle()
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('delivered_to_worker')
    h.step(sessionId)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('read_by_worker')
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
    // A stale answer (old revision / already answered question) never reaches the owner as a card.
    const before = approveAsk.mock.calls.length
    const stale = await h.runTool(FRONT, 'superagent_answer', { ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '再答', command_id: 'front-answer-stale' }) as unknown as { ok: boolean; code: string }
    expect(stale).toMatchObject({ ok: false, code: 'question_not_open' })
    expect(approveAsk.mock.calls.length).toBe(before)
  })

  it('superagent_retry shows the ticket and old question it will supersede, and only retries after approval', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('17', '@bot 重试'))
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'failed', summary: '断了', human_action: '要继续吗？' })
    await h.runtime.effects.idle()
    const old = h.runtime.store.questions.openByTicket(accepted.ticket.id)!
    let item: UserQuestionsItem | undefined
    provideQuestions(h, (_request, asked) => { item = asked; return { answers: [{ id: asked.id, selected: [asked.intent!.reject] }] } })
    const rejected = await h.runTool(FRONT, 'superagent_retry', { ticket_id: accepted.ticket.id, command_id: 'front-retry-reject' }) as unknown as { ok: boolean; code: string }
    expect(rejected).toMatchObject({ ok: false, code: 'HUMAN_REJECTED' })
    expect(item!.question).toBe('重试这一张 Superagent 工单？')
    expect(item!.detail).toContain(accepted.ticket.id)
    expect(item!.detail).toContain('要继续吗？')
    expect(item!.intent).toMatchObject({ approve: APPROVE.superagent_retry, reject: '取消' })
    expect(h.runtime.store.questions.get(old.question_id)!.status).toBe('open')
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.assignments).toHaveLength(1)

    const approveAsk = approveWith(h)
    const askedBeforeApproval = approveAsk.mock.calls.length
    const ok = await h.runTool(FRONT, 'superagent_retry', { ticket_id: accepted.ticket.id, command_id: 'front-retry-ok' }) as unknown as { ok: boolean; retried: boolean; ticket_version: number }
    expect(ok).toMatchObject({ ok: true, retried: true, command_id: 'front-retry-ok', ticket_id: accepted.ticket.id, ticket_version: 2 })
    expect(h.runtime.store.questions.get(old.question_id)!.status).toBe('superseded')
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.assignments).toHaveLength(2)
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
    // Not retryable / wrong version prechecks never ask for a card.
    const again = await h.runTool(FRONT, 'superagent_retry', { ticket_id: accepted.ticket.id, command_id: 'front-retry-again' }) as unknown as { ok: boolean; code: string }
    expect(again).toMatchObject({ ok: false, code: 'not_retryable' })
    expect(approveAsk.mock.calls.length).toBe(askedBeforeApproval + 1)
  })

  it('refuses a second concurrent confirmation on the same front agent with CONFIRM_PENDING and keeps the first intact', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const a = await h.acceptedTicket(feishu('18', '@bot A1'))
    const b = await h.acceptedTicket(feishu('19', '@bot B1'))
    let resolve!: (value: unknown) => void
    let item: UserQuestionsItem | undefined
    const ask = provideQuestions(h, (_request, asked) => { item = asked; return new Promise(resolve_ => { resolve = resolve_ }) })
    const first = h.runTool(FRONT, 'superagent_stop', { ticket_id: a.ticket.id, command_id: 'front-concurrent-1' })
    await new Promise(resolve_ => setTimeout(resolve_, 0))
    const second = await h.runTool(FRONT, 'superagent_stop', { ticket_id: b.ticket.id, command_id: 'front-concurrent-2' }) as unknown as { ok: boolean; code: string }
    expect(second).toMatchObject({ ok: false, code: 'CONFIRM_PENDING' })
    expect(ask).toHaveBeenCalledTimes(1)
    expect(h.runtime.taskService.command('front-concurrent-2')).toMatchObject({ decision: 'unavailable', status: 'refused' })
    // Only the first ticket's approval proceeds.
    resolve({ answers: [{ id: item!.id, selected: [item!.intent!.approve] }] })
    expect(await first).toMatchObject({ ok: true, ticket_id: a.ticket.id, stopped: true })
    expect(h.runtime.store.tickets.get(b.ticket.id)!.ended).toBeUndefined()
  })

  it('a non-front agent cannot obtain the approval path; HTTP panel actions bypass userQuestions as direct human actions', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('20', '@bot 面板按钮'))
    const ask = provideQuestions(h, () => { throw new Error('panel must not ask a tool confirmation') })
    // The panel's own click is the human action: routes call TaskService with the panel actor and no confirmation.
    const stopped = await h.api('POST', `tickets/${accepted.ticket.id}/stop`)
    expect(stopped.status).toBe(200)
    expect(stopped.body).toMatchObject({ ok: true, stopped: true, command_id: expect.any(String) })
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    const command = h.runtime.taskService.command(String(stopped.body.command_id))!
    expect(command).toMatchObject({ tool: 'stop', actor: 'panel', decision: 'approved', status: 'succeeded' })
    expect(ask).not.toHaveBeenCalled()
  })
})
