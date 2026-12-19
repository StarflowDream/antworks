/**
 * P3 TaskService: the single control/query implementation. Runs against a real Runtime/Store/Engine: front submit
 * through the real `front` Source (Engine → Eval → Policy → Ticket), stop/stopAll in one transaction with truthful
 * executor quiescence, answer through the Question/answer-Input lifecycle (delivered/read/delivery_failed/report clear),
 * retry superseding an old Question, pause audit, note delivery and command idempotency/audit.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { frontKind, FRONT_OWNER_ID, FRONT_SOURCE } from '../src/sources/front.ts'
import { localTrigger, mailboxFile } from '../src/sources/local.ts'
import { NOTE_MAX_CHARS } from '../src/app/task-service.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const FRONT = 'session-front-task'
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks() })

const FRONT_ACTOR = 'front' as const
const facts = (host: Host, kind: string) => {
  const found: Record<string, unknown>[] = []
  let after = 0
  for (;;) {
    const page = host.runtime.store.flow.listAfter(after, 200) as unknown as Record<string, unknown>[]
    if (!page.length) break
    for (const fact of page) if (fact.kind === kind) found.push(fact)
    after = Number(page.at(-1)!.seq)
    if (page.length < 200) break
  }
  return found
}
const settle = async (host: Host) => { await host.runtime.idle(); await host.runtime.effects.idle() }

describe('TaskService.submit and the front Source', () => {
  it('registers a real internal SourceKind without exposing it as a configurable Source', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    expect(h.runtime.sources.kind(FRONT_SOURCE)).toBe(frontKind)
    expect(h.runtime.sources.kind(FRONT_SOURCE)!.channel).toBeUndefined()
    // no external channel, polling or configurable card: not listed among Source instances / settings sources
    expect(h.runtime.sources.instances().some(instance => instance.id === FRONT_SOURCE)).toBe(false)
    expect((await h.api('GET', 'settings')).body.sources as { id: string }[]).not.toContainEqual(expect.objectContaining({ id: FRONT_SOURCE }))
    // The built-in Policy part allows the fixed owner and survives the runtime's own settings saves.
    expect(h.runtime.store.settings().policy.sources[FRONT_SOURCE]!.allowed).toContainEqual(expect.objectContaining({ id: FRONT_OWNER_ID }))
  })

  it('submit goes through Engine.receive → Eval → route accept as an explicit front Trigger with no channel', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const result = await h.runtime.taskService.submit({ text: '请修一下 README 的错字', client_request_id: 'req-1', actor: FRONT_ACTOR })
    expect(result).toMatchObject({ ok: true, request_id: 'req-1', trigger_id: 'front:req-1', state: 'queued', ticket_id: null })
    const trigger = h.runtime.store.triggers.get('front:req-1')!
    expect(trigger).toMatchObject({ source: 'front', human: true, addressed: 'direct', actor: { source: 'front', id: 'owner' },
      threads: [{ source: 'front', id: 'owner:req-1' }], text: '请修一下 README 的错字' })
    expect(trigger.channel).toBeUndefined()
    // Engine.receive queued it on its owner thread for a real Eval (or the pass already took it into an Eval).
    const threadNow = h.runtime.store.threads.get('front:owner:req-1')!
    expect(threadNow.key).toBe('front:owner:req-1')
    expect(threadNow.pending.includes('front:req-1') || !!threadNow.evaluating?.triggerIds.includes('front:req-1')).toBe(true)
    expect(facts(h, 'task.submitted')).toHaveLength(1)
    expect(facts(h, 'task.submitted')[0]).toMatchObject({ submission_id: 'req-1', wake: 'quiet' })
    expect(facts(h, 'task.submitted')[0]!.ticket_id).toBeUndefined()
    // A pass starts the Eval and delivers the candidate to the dispatcher window (real Policy gate: explicit, listed owner).
    h.runtime.passes.request()
    await settle(h)
    expect(h.candidates()).toContain('front:req-1')
    // Accept without an acknowledgement: front has no channel to acknowledge to.
    const routed = await h.route({ kind: 'accept', trigger_id: 'front:req-1', title: '修 README 错字', worktree_name: 'fix-readme-typo' })
    const ticketId = (routed.ticket as { ticket_id: string }).ticket_id
    expect(ticketId).toMatch(/^[0-9a-f]+$/)
    await settle(h)
    const ticket = h.runtime.store.tickets.get(ticketId)!
    expect(ticket).toMatchObject({ origin: { triggerId: 'front:req-1' }, channels: [] })
    expect(Number(h.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()!.n)).toBe(0)
    // The ticket's mandate records the front source and explicit strength.
    expect(ticket.mandate).toMatchObject({ strength: 'explicit', actor: { source: 'front', id: 'owner' } })
    // A replay returns the same request/trigger without a second Trigger or fact.
    const replay = await h.runtime.taskService.submit({ text: '请修一下 README 的错字', client_request_id: 'req-1', actor: FRONT_ACTOR })
    expect(replay).toMatchObject({ ok: true, request_id: 'req-1', trigger_id: 'front:req-1' })
    expect(facts(h, 'task.submitted')).toHaveLength(1)
    // Reusing the id for different text is an idempotency conflict, not a new Trigger.
    const reused = await h.runtime.taskService.submit({ text: '另一件事', client_request_id: 'req-1', actor: FRONT_ACTOR })
    expect(reused).toMatchObject({ ok: false, code: 'command_conflict' })
    expect(facts(h, 'task.submitted')).toHaveLength(1)
  })

  it('a second submit while a ticket is open is a new request on its own owner thread and also reaches Eval', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.runtime.taskService.submit({ text: '第一件事', client_request_id: 'req-a', actor: FRONT_ACTOR })
    h.runtime.passes.request(); await settle(h)
    const routed = await h.route({ kind: 'accept', trigger_id: String(first.trigger_id), title: '第一件', worktree_name: 'first-work' })
    await settle(h)
    expect(h.runtime.store.tickets.open()).toHaveLength(1)
    const second = await h.runtime.taskService.submit({ text: '第二件事', client_request_id: 'req-b', actor: FRONT_ACTOR })
    h.runtime.passes.request(); await settle(h)
    expect(h.candidates()).toContain('front:req-b')
    // Not attached as a follow-up to the first ticket.
    expect(h.runtime.store.tickets.get((routed.ticket as { ticket_id: string }).ticket_id)!.inputs.some(input => input.kind === 'trigger' && input.triggerId === 'front:req-b')).toBe(false)
    expect(facts(h, 'task.submitted')).toHaveLength(2)
    expect(String(second.trigger_id)).toBe('front:req-b')
  })

  it.each(['off', 'observe', 'auto'] as const)('submit is evaluated under eval.mode=%s for an explicit front Trigger', async mode => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode } })
    const result = await h.runtime.taskService.submit({ text: '显式请求不受评估模式影响', client_request_id: `req-${mode}`, actor: FRONT_ACTOR })
    expect(result.ok).toBe(true)
    h.runtime.passes.request(); await settle(h)
    expect(h.candidates()).toContain(`front:req-${mode}`)
    const routed = await h.route({ kind: 'accept', trigger_id: `front:req-${mode}`, title: '任务', worktree_name: 'task-work' })
    expect(routed.ticket).toBeDefined()
    await settle(h)
  })

  it('refuses submit while paused or before setup completes, without storing a Trigger or fact', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    await h.runtime.taskService.pause({ paused: true, command_id: 'pause-for-submit', actor: FRONT_ACTOR })
    const paused = await h.runtime.taskService.submit({ text: '暂停时提交', client_request_id: 'req-paused', actor: FRONT_ACTOR })
    expect(paused).toMatchObject({ ok: false, code: 'paused' })
    expect(h.runtime.store.triggers.get('front:req-paused')).toBeUndefined()
    expect(facts(h, 'task.submitted')).toHaveLength(0)
    await h.runtime.taskService.pause({ paused: false, command_id: 'resume-for-submit', actor: FRONT_ACTOR })
    const spy = vi.spyOn(h.runtime.setup, 'configured').mockReturnValue(false)
    const unconfigured = await h.runtime.taskService.submit({ text: 'setup 未完成', client_request_id: 'req-setup', actor: FRONT_ACTOR })
    expect(unconfigured).toMatchObject({ ok: false, code: 'setup_incomplete' })
    expect(h.runtime.store.triggers.get('front:req-setup')).toBeUndefined()
    spy.mockRestore()
    const ok = await h.runtime.taskService.submit({ text: '好了', client_request_id: 'req-setup', actor: FRONT_ACTOR })
    expect(ok).toMatchObject({ ok: true, trigger_id: 'front:req-setup' })
  })

  it('refuses a front-source acknowledgement/reply without a channel as a structured no-op instead of throwing', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const result = await h.runtime.taskService.submit({ text: '给个结论就好', client_request_id: 'req-reply', actor: FRONT_ACTOR })
    h.runtime.passes.request(); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: String(result.trigger_id), title: '结论', worktree_name: 'just-a-note' })
    const ticketId = (routed.ticket as { ticket_id: string }).ticket_id
    await settle(h)
    // Worker asks a question; the dispatcher's attention reply is a no-op for the channel-less front ticket.
    await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'progress', summary: '需要确认', human_action: '要现在发布吗？' })
    await h.runtime.effects.idle()
    const reply = await h.runTool(h.runtime.orchestratorSessionId, 'orchestrator_reply', { ticket_id: ticketId, purpose: 'attention', human_action: '要现在发布吗？', text: '要现在发布吗？' })
    expect(reply).toMatchObject({ frontNoReply: true })
    // Nothing was queued in the outbox for this ticket.
    expect(h.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()!.n).toBe(0)
    // The question is visible to the front window instead.
    const view = h.runtime.taskService.view()
    expect(view.open.find(ticket => ticket.ticket_id === ticketId)!.question).toMatchObject({ text: '要现在发布吗？', status: 'open' })
  })
})

describe('TaskService answer, retry, pause and note', () => {
  async function askQuestion(host: Host) {
    const accepted = await host.acceptedTicket(feishu('21', '@bot 需要你确认'))
    await host.runTool(accepted.sessionId, 'orchestrator_report', { state: 'progress', summary: '做到一半', human_action: '要保留旧接口吗？' })
    await host.runtime.effects.idle()
    const question = host.runtime.store.questions.openByTicket(accepted.ticket.id)!
    return { ...accepted, question }
  }

  it('answer moves the Question through answered_pending_delivery → delivered_to_worker → read_by_worker and the next report resolves it', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, question, sessionId } = await askQuestion(h)
    const view = h.runtime.taskService.view()
    const shown = view.open.find(item => item.ticket_id === ticket.id)!
    expect(shown.question).toMatchObject({ question_id: question.question_id, text: '要保留旧接口吗？', version: 1, status: 'open' })
    expect(shown.stage).toBe('person/answer')

    const before = readFileSync(new URL('../src/app/front-controls.ts', import.meta.url), 'utf8')
    const answered = await h.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '保留旧接口', command_id: 'ans-1', actor: 'panel' })
    expect(answered).toMatchObject({ ok: true, command_id: 'ans-1', answered: true, ticket_id: ticket.id, question_id: question.question_id })
    expect(readFileSync(new URL('../src/app/front-controls.ts', import.meta.url), 'utf8')).toBe(before)
    let current = h.runtime.store.questions.get(question.question_id)!
    expect(current.status).toBe('answered_pending_delivery')
    expect(facts(h, 'answer.accepted')).toHaveLength(1)
    const input = h.runtime.store.tickets.get(ticket.id)!.inputs.find(item => item.kind === 'answer')!
    expect(input).toMatchObject({ kind: 'answer', questionId: question.question_id, commandId: 'ans-1', text: '保留旧接口' })
    // Idempotent replay returns the same result and writes nothing new.
    const replay = await h.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '保留旧接口', command_id: 'ans-1', actor: 'panel' })
    expect(replay).toEqual(answered)
    expect(h.runtime.store.tickets.get(ticket.id)!.inputs.filter(item => item.kind === 'answer')).toHaveLength(1)
    expect(facts(h, 'answer.accepted')).toHaveLength(1)
    // Same command id with different text is a conflict, not a second answer.
    expect(await h.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '别的', command_id: 'ans-1', actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'command_conflict' })
    // A new command answering the now-answered question is refused as not open.
    expect(await h.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '再答', command_id: 'ans-2', actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'question_not_open' })

    // Delivery effect hands the answer Input to the worker session and records delivered.
    await h.runtime.effects.idle()
    current = h.runtime.store.questions.get(question.question_id)!
    expect(current.status).toBe('delivered_to_worker')
    expect(facts(h, 'answer.delivered')).toHaveLength(1)
    expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === `worker-${ticket.id}` && call.text.includes('保留旧接口'))).toBe(true)
    // Worker takes the message into a step: read_by_worker.
    h.step(sessionId)
    await new Promise(resolve => setTimeout(resolve, 0))
    current = h.runtime.store.questions.get(question.question_id)!
    expect(current.status).toBe('read_by_worker')
    expect(facts(h, 'answer.read')).toHaveLength(1)
    // The first report after the read resolves the old question in the report transaction.
    await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: '继续做' })
    await h.runtime.effects.idle()
    current = h.runtime.store.questions.get(question.question_id)!
    expect(current).toMatchObject({ status: 'resolved', resolved_by: 'report' })
    expect(facts(h, 'attention.resolved').some(fact => fact.question_id === question.question_id)).toBe(true)
    expect(h.runtime.taskService.view().open.find(item => item.ticket_id === ticket.id)!.question).toBeNull()
  })

  it('refuses an answer for a paused, stale-version, unknown or ended ticket/question without changing the Question', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, question } = await askQuestion(h)
    const attempt = (over: Record<string, unknown> = {}) => h!.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '保留', command_id: `ans-${Math.random()}`, actor: 'panel', ...over } as never)
    expect(await attempt({ revision: 2 })).toMatchObject({ ok: false, code: 'version_mismatch' })
    expect(await attempt({ question_id: 'no-such-question' })).toMatchObject({ ok: false, code: 'question_not_found' })
    expect(await attempt({ ticket_id: 'no-such-ticket' })).toMatchObject({ ok: false, code: 'unknown_ticket' })
    await h.runtime.taskService.pause({ paused: true, actor: 'panel' })
    const paused = await attempt({ text: '暂停时答复' })
    expect(paused).toMatchObject({ ok: false, code: 'paused', message: '先恢复派发再提交答复' })
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('open')
    expect(h.runtime.store.tickets.get(ticket.id)!.inputs.some(item => item.kind === 'answer')).toBe(false)
    await h.runtime.taskService.pause({ paused: false, actor: 'panel' })
    // Ended ticket/question: accepted answer then stop ends the ticket and cancels the question; a later answer is refused.
    const ok = await attempt({ command_id: 'ans-ended' })
    expect(ok).toMatchObject({ ok: true })
    await h.runtime.taskService.stop({ ticket_id: ticket.id, command_id: 'stop-after-answer', actor: 'panel' })
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('cancelled')
    expect(await attempt({ command_id: 'ans-after-stop', text: '太晚' })).toMatchObject({ ok: false, code: 'ticket_ended' })
    expect(h.runtime.store.tickets.get(ticket.id)!.inputs.filter(item => item.kind === 'answer')).toHaveLength(1)
  })

  it('records answer.delivery_failed as a must fact, removes the failed Input, and lets the owner answer again', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, question, sessionId } = await askQuestion(h)
    const worker = h.agents.get(sessionId)!
    worker.steer.mockImplementationOnce(() => { throw new Error('worker session refused the steer') })
    const answered = await h.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '保留', command_id: 'ans-fail', actor: 'panel' })
    expect(answered).toMatchObject({ ok: true })
    await h.runtime.effects.idle()
    let current = h.runtime.store.questions.get(question.question_id)!
    expect(current.status).toBe('delivery_failed')
    const failed = facts(h, 'answer.delivery_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ kind: 'answer.delivery_failed', ticket_id: ticket.id, question_id: question.question_id, wake: 'must', payload: { question_version: 1 } })
    expect(h.runtime.store.tickets.get(ticket.id)!.delivery?.error).toContain('refused the steer')
    expect(h.runtime.store.tickets.get(ticket.id)!.undelivered).not.toContain(String(answered.answer_input_id))
    // The question is visible as delivery_failed in the query truth.
    expect(h.runtime.taskService.view().open.find(item => item.ticket_id === ticket.id)!.question).toMatchObject({ status: 'delivery_failed' })
    // A new command answers the still-live (delivery_failed) question again.
    const again = await h.runtime.taskService.answer({ ticket_id: ticket.id, question_id: question.question_id, revision: 1, text: '保留，不改', command_id: 'ans-again', actor: 'panel' })
    expect(again).toMatchObject({ ok: true, command_id: 'ans-again' })
    current = h.runtime.store.questions.get(question.question_id)!
    expect(current.status).toBe('answered_pending_delivery')
    await h.runtime.effects.idle()
    current = h.runtime.store.questions.get(question.question_id)!
    expect(current.status).toBe('delivered_to_worker')
    h.step(sessionId)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('read_by_worker')
  })

  it('retry supersedes the old Question, is idempotent by command id and checks open/retryable/expected_version', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('22', '@bot 重试一下'))
    // while working: not retryable
    expect(await h.runtime.taskService.retry({ ticket_id: accepted.ticket.id, command_id: 'retry-too-early', actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'not_retryable' })
    // A failed report with a question waits for a person and can be retried.
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'failed', summary: '掉线了', human_action: '要继续吗？' })
    await h.runtime.effects.idle()
    const old = h.runtime.store.questions.openByTicket(accepted.ticket.id)!
    expect(old.status).toBe('open')
    const version = h.runtime.store.tickets.get(accepted.ticket.id)!.assignments.length
    expect(await h.runtime.taskService.retry({ ticket_id: accepted.ticket.id, command_id: 'retry-bad-version', expected_version: version + 5, actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'version_mismatch' })
    const retried = await h.runtime.taskService.retry({ ticket_id: accepted.ticket.id, command_id: 'retry-1', expected_version: version, actor: 'panel' })
    expect(retried).toMatchObject({ ok: true, command_id: 'retry-1', retried: true, ticket_id: accepted.ticket.id, ticket_version: version + 1 })
    expect(h.runtime.store.questions.get(old.question_id)!.status).toBe('superseded')
    expect(facts(h, 'attention.resolved').some(fact => fact.question_id === old.question_id && fact.reason_code === 'retried')).toBe(true)
    expect(facts(h, 'task.resumed').some(fact => fact.ticket_id === accepted.ticket.id)).toBe(true)
    const stored = h.runtime.store.tickets.get(accepted.ticket.id)!
    expect(stored.attention).toBeUndefined()
    expect(stored.assignments).toHaveLength(version + 1)
    await settle(h)
    // Replay returns the same result and creates no second Assignment.
    const replay = await h.runtime.taskService.retry({ ticket_id: accepted.ticket.id, command_id: 'retry-1', expected_version: version, actor: 'panel' })
    expect(replay).toEqual(retried)
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.assignments).toHaveLength(version + 1)
    // The old question can no longer be answered.
    expect(await h.runtime.taskService.answer({ ticket_id: accepted.ticket.id, question_id: old.question_id, revision: old.version, text: '答旧题', command_id: 'ans-old', actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'question_not_open' })
    // Ended tickets are refused.
    await h.runtime.taskService.stop({ ticket_id: accepted.ticket.id, command_id: 'stop-retried', actor: 'panel' })
    expect(await h.runtime.taskService.retry({ ticket_id: accepted.ticket.id, command_id: 'retry-ended', actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'not_open' })
  })

  it('pause/resume saves audit facts and command records, keeps a running worker alive and blocks answers', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('23', '@bot 别停我'))
    const worker = h.agents.get(accepted.sessionId)!
    const paused = await h.runtime.taskService.pause({ paused: true, command_id: 'pause-1', actor: FRONT_ACTOR })
    expect(paused).toMatchObject({ ok: true, command_id: 'pause-1', paused: true, changed: true })
    expect(h.runtime.store.settings().paused).toBe(true)
    expect(worker.status).toBe('running')
    expect(worker.cancel).not.toHaveBeenCalled()
    const pauseFacts = facts(h, 'pause.changed')
    expect(pauseFacts).toHaveLength(1)
    expect(pauseFacts[0]).toMatchObject({ state: 'paused', wake: 'quiet' })
    expect(pauseFacts[0]!.ticket_id).toBeUndefined()
    expect(pauseFacts[0]!.payload).toMatchObject({ paused: true, actor: 'front', command_id: 'pause-1' })
    const view = h.runtime.taskService.view()
    expect(view.paused).toBe(true)
    expect(view.pause).toMatchObject({ paused: true, by: 'front', command_id: 'pause-1' })
    const cmd = h.runtime.taskService.command('pause-1')!
    expect(cmd).toMatchObject({ tool: 'pause', actor: 'front', decision: 'approved', status: 'succeeded' })
    // Idempotent replay: same result, no second fact.
    expect(await h.runtime.taskService.pause({ paused: true, command_id: 'pause-1', actor: FRONT_ACTOR })).toEqual(paused)
    expect(facts(h, 'pause.changed')).toHaveLength(1)
    // A new command that does not change the state is audited without a new fact.
    const noop = await h.runtime.taskService.pause({ paused: true, command_id: 'pause-2', actor: FRONT_ACTOR })
    expect(noop).toMatchObject({ ok: true, paused: true, changed: false })
    expect(facts(h, 'pause.changed')).toHaveLength(1)
    const resumed = await h.runtime.taskService.pause({ paused: false, command_id: 'pause-3', actor: FRONT_ACTOR })
    expect(resumed).toMatchObject({ ok: true, paused: false, changed: true })
    expect(facts(h, 'pause.changed')).toHaveLength(2)
    expect(facts(h, 'pause.changed')[1]).toMatchObject({ state: 'resumed' })
    expect(h.runtime.store.settings().paused).toBe(false)
    expect(worker.status).toBe('running')
  })

  it('note adds a note Input to an open ticket, delivers it to the worker, and is refused for an ended ticket', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('24', '@bot 记一下'))
    const noted = await h.runtime.taskService.note({ ticket_id: accepted.ticket.id, text: '另一张工单发现配置键在 settings.ts', command_id: 'note-1', actor: 'orchestrator' })
    expect(noted).toMatchObject({ ok: true, command_id: 'note-1', ticket_id: accepted.ticket.id, noted: true })
    const input = h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.find(item => item.kind === 'note')!
    expect(input).toMatchObject({ kind: 'note', text: '另一张工单发现配置键在 settings.ts' })
    await h.runtime.effects.idle()
    expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === accepted.sessionId && call.text.includes('配置键在 settings.ts'))).toBe(true)
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.some(item => item.kind === 'note' && item.text.includes('配置键'))).toBe(true)
    const replay = await h.runtime.taskService.note({ ticket_id: accepted.ticket.id, text: '另一张工单发现配置键在 settings.ts', command_id: 'note-1', actor: 'orchestrator' })
    expect(replay).toEqual(noted)
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.filter(item => item.kind === 'note')).toHaveLength(1)
    // The same command id with different text is an idempotency conflict, not a second note.
    expect(await h.runtime.taskService.note({ ticket_id: accepted.ticket.id, text: '不同内容', command_id: 'note-1', actor: 'orchestrator' }))
      .toMatchObject({ ok: false, code: 'command_conflict' })
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.filter(item => item.kind === 'note')).toHaveLength(1)
    expect(h.runtime.taskService.command('note-1')).toMatchObject({ tool: 'note', actor: 'orchestrator', decision: 'approved', status: 'succeeded' })
    expect(await h.runtime.taskService.note({ ticket_id: accepted.ticket.id, text: '   ', command_id: 'note-empty', actor: 'orchestrator' }))
      .toMatchObject({ ok: false, code: 'invalid_arguments' })
    expect(await h.runtime.taskService.note({ ticket_id: accepted.ticket.id, text: 'x'.repeat(NOTE_MAX_CHARS + 1), command_id: 'note-long', actor: 'orchestrator' }))
      .toMatchObject({ ok: false, code: 'invalid_arguments' })
    expect(h.runtime.taskService.command('note-long')).toBeUndefined()
    // An unknown ticket is refused and audited as a failed panel command.
    expect(await h.runtime.taskService.note({ ticket_id: 'missing-ticket', text: '给不存在的工单', command_id: 'note-unknown', actor: 'panel' }))
      .toMatchObject({ ok: false, code: 'unknown_ticket' })
    expect(h.runtime.taskService.command('note-unknown')).toMatchObject({ tool: 'note', actor: 'panel', decision: 'approved', status: 'failed' })
    await h.runtime.taskService.stop({ ticket_id: accepted.ticket.id, command_id: 'stop-note', actor: 'panel' })
    expect(await h.runtime.taskService.note({ ticket_id: accepted.ticket.id, text: '晚了', command_id: 'note-2', actor: 'orchestrator' }))
      .toMatchObject({ ok: false, code: 'not_open' })
    expect(h.runtime.taskService.command('note-2')).toMatchObject({ tool: 'note', status: 'stale', decision: 'stale' })
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.filter(item => item.kind === 'note')).toHaveLength(1)
  })
})

describe('TaskService stop, stopAll, quiescence and audit', () => {
  it('stop ends one ticket in one transaction, returns truthful quiescence and is idempotent by command id', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('31', '@bot 第一个'))
    const second = await h.acceptedTicket(feishu('32', '@bot 第二个'))
    const stopped = await h.runtime.taskService.stop({ ticket_id: first.ticket.id, command_id: 'stop-1', actor: FRONT_ACTOR }, { decision: 'approved', decided_at: new Date().toISOString(), target_snapshot: {} })
    expect(stopped).toMatchObject({ ok: true, command_id: 'stop-1', ticket_id: first.ticket.id, title: first.ticket.title, stopped: true, outcome: 'stopped', quiescent: true })
    expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    expect(h.runtime.store.tickets.get(second.ticket.id)!.ended).toBeUndefined()
    expect(h.agents.get(first.sessionId)!.status).toBe('idle')
    expect(facts(h, 'task.stopped').some(fact => fact.ticket_id === first.ticket.id)).toBe(true)
    const record = h.runtime.taskService.command('stop-1')!
    expect(record).toMatchObject({ tool: 'stop', actor: 'front', decision: 'approved', status: 'succeeded', ticket_id: first.ticket.id })
    expect(record.result).toMatchObject({ stopped: true })
    expect(typeof record.decided_at).toBe('string')
    // Replay with the same command id returns the stored result and does not throw or stop anything else.
    expect(await h.runtime.taskService.stop({ ticket_id: first.ticket.id, command_id: 'stop-1', actor: FRONT_ACTOR }, { decision: 'approved', decided_at: new Date().toISOString(), target_snapshot: {} })).toEqual(stopped)
    // A new command for an already ended ticket reports stopped:false with the actual ending.
    const late = await h.runtime.taskService.stop({ ticket_id: first.ticket.id, command_id: 'stop-2', actor: FRONT_ACTOR }, { decision: 'approved', decided_at: new Date().toISOString(), target_snapshot: {} })
    expect(late).toMatchObject({ ok: false, code: 'not_open', stopped: false, outcome: 'stopped', ticket_id: first.ticket.id })
    expect(late).toMatchObject({ current_state: { ended: { outcome: 'stopped', by: 'human' } } })
    expect(await h.runtime.taskService.stop({ ticket_id: 'missing', command_id: 'stop-3', actor: FRONT_ACTOR }, { decision: 'approved', decided_at: new Date().toISOString(), target_snapshot: {} }))
      .toMatchObject({ ok: false, code: 'unknown_ticket', stopped: false })
    // Quiescence is reported truthfully after a worker with a shell job is stopped.
    const third = await h.acceptedTicket(feishu('33', '@bot 带后台任务'))
    const job = h.jobs.run(third.sessionId, 'long server')
    const withJob = await h.runtime.taskService.stop({ ticket_id: third.ticket.id, command_id: 'stop-job', actor: FRONT_ACTOR }, { decision: 'approved', decided_at: new Date().toISOString(), target_snapshot: {} })
    expect(withJob).toMatchObject({ ok: true, stopped: true, quiescent: true })
    expect(String(h.jobs.service.kill.mock.calls.length)).not.toBe('0')
    expect(h.jobs.service.list(third.sessionId).every((entry: { status: string }) => entry.status === 'killed')).toBe(true)
  })

  it('does not claim quiescence while background work is still stopping; stopStatus reflects the real state later', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('34', '@bot 卡住的后台任务'))
    const job = h.jobs.run(accepted.sessionId, '无法立即结束的任务')
    // The kill is requested but the job does not settle until the test ends it.
    const original = h.jobs.service.kill.getMockImplementation()!
    h.jobs.service.kill.mockImplementation((id: string) => { void original; void id; return 'requested' })
    expect(await h.runtime.taskService.stop({ ticket_id: accepted.ticket.id, command_id: 'stop-pending', actor: 'panel' }))
      .toMatchObject({ ok: true, stopped: true, quiescent: false })
    const during = await h.runtime.taskService.stopStatus('stop-pending')
    expect(during).toMatchObject({ ok: true, command_id: 'stop-pending', quiet: false, status: 'pending' })
    expect(during.tickets![0]!.pending.some((reason: string) => reason.startsWith('job:'))).toBe(true)
    expect(during.tickets![0]!.jobs.map((entry: { id: string }) => entry.id)).toContain(job)
    // Ending the job settles the stop; stopStatus now reports quiescent.
    h.jobs.end(job)
    await new Promise(resolve => setTimeout(resolve, 20))
    const after = await h.runtime.taskService.stopStatus('stop-pending')
    expect(after).toMatchObject({ ok: true, quiet: true, status: 'quiescent' })
    expect((await h.runtime.taskService.stopStatus('unknown-command')).ok).toBe(false)
    await h.runtime.taskService.submit({ text: '不是停止命令', client_request_id: 'req-not-stop', actor: 'front' })
    expect(await h.runtime.taskService.stopStatus('front-submit:req-not-stop')).toMatchObject({ ok: false, code: 'not_stop_command' })
  })

  it('stopAll freezes its open snapshot in one transaction, returns every ticket result and enforces the approved snapshot', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const a = await h.acceptedTicket(feishu('41', '@bot A'))
    const b = await h.acceptedTicket(feishu('42', '@bot B'))
    const done = await h.acceptedTicket(feishu('43', '@bot 已结束'))
    await h.runTool(done.sessionId, 'orchestrator_report', { state: 'ready', summary: '完成' })
    await h.runtime.effects.idle()
    const preview = h.runtime.taskService.previewStopAll()
    expect(preview).toMatchObject({ ok: true, snapshot: { kind: 'stop_all', count: 2 } })
    const snapshot = (preview as unknown as { snapshot: { ticket_ids: string[] } }).snapshot
    expect([...snapshot.ticket_ids].sort()).toEqual([a.ticket.id, b.ticket.id].sort())
    // Approve that snapshot after a new ticket appears: stale, nothing stopped.
    const c = await h.acceptedTicket(feishu('44', '@bot C'))
    const stale = await h.runtime.taskService.stopAll({ command_id: 'stop-all-stale', actor: FRONT_ACTOR, snapshot_ticket_ids: snapshot.ticket_ids },
      { decision: 'approved', decided_at: new Date().toISOString(), target_snapshot: snapshot })
    expect(stale).toMatchObject({ ok: false, code: 'CONFIRM_STALE' })
    expect(h.runtime.store.tickets.open().map(ticket => ticket.id).sort()).toEqual([a.ticket.id, b.ticket.id, c.ticket.id].sort())
    expect(h.runtime.taskService.command('stop-all-stale')).toMatchObject({ decision: 'stale', status: 'stale' })
    expect(stale.current_state).toMatchObject({ open: expect.arrayContaining([a.ticket.id, b.ticket.id, c.ticket.id]) })
    // One transaction: if ending a later ticket throws, every earlier end and the command row roll back together.
    const originalStop = h.runtime.engine.stopTicket.bind(h.runtime.engine)
    let calls = 0
    const stopSpy = vi.spyOn(h.runtime.engine, 'stopTicket').mockImplementation((id: string) => {
      if (++calls === 2) throw new Error('injected failure on the second ticket')
      return originalStop(id)
    })
    const rolled = await h.runtime.taskService.stopAll({ command_id: 'stop-all-rollback', actor: 'panel' })
    expect(rolled).toMatchObject({ ok: false, code: 'stop_failed' })
    stopSpy.mockRestore()
    expect(h.runtime.store.tickets.open().map(ticket => ticket.id).sort()).toEqual([a.ticket.id, b.ticket.id, c.ticket.id].sort())
    expect(facts(h, 'task.stopped')).toHaveLength(0)
    expect(h.runtime.taskService.command('stop-all-rollback')).toBeUndefined()
    // A fresh panel stopAll freezes all three open tickets and ends them in one transaction.
    const all = await h.runtime.taskService.stopAll({ command_id: 'stop-all-1', actor: 'panel' })
    expect(all).toMatchObject({ ok: true, command_id: 'stop-all-1', total: 3, stopped: 3, failed: 0 })
    const results = (all as unknown as { results: { ticket_id: string; stopped: boolean; outcome?: string }[] }).results
    expect(results.map(result => result.ticket_id).sort()).toEqual([a.ticket.id, b.ticket.id, c.ticket.id].sort())
    for (const result of results) expect(result).toMatchObject({ stopped: true, outcome: 'stopped' })
    expect(h.runtime.store.tickets.open()).toEqual([])
    expect(h.runtime.store.tickets.get(done.ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
    expect(h.runtime.taskService.command('stop-all-1')).toMatchObject({ tool: 'stop_all', actor: 'panel', decision: 'approved', status: 'succeeded' })
    // Replay is the same result; empty stopAll is a harmless audited no-op.
    expect(await h.runtime.taskService.stopAll({ command_id: 'stop-all-1', actor: 'panel' })).toEqual(all)
    const empty = await h.runtime.taskService.stopAll({ command_id: 'stop-all-2', actor: 'panel' })
    expect(empty).toMatchObject({ ok: true, total: 0, stopped: 0, failed: 0, results: [] })
  })
})

describe('panel HTTP routes and retired mailbox path', () => {
  it('HTTP control routes are thin TaskService adapters: pause, retry, note, answer, stop-all share the command/fact audit', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const paused = await h.api('POST', 'executor/pause', { paused: true })
    expect(paused.status).toBe(200)
    expect(paused.body).toMatchObject({ ok: true, paused: true })
    expect(h.runtime.taskService.command(String(paused.body.command_id))).toMatchObject({ tool: 'pause', actor: 'panel', status: 'succeeded' })
    expect(facts(h, 'pause.changed')).toHaveLength(1)
    expect((await h.api('POST', 'executor/pause', { paused: false })).status).toBe(200)
    expect(facts(h, 'pause.changed')).toHaveLength(2)

    const accepted = await h.acceptedTicket(feishu('91', '@bot 面板操作'))
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'failed', summary: '卡住了', human_action: '要继续吗？' })
    await h.runtime.effects.idle()
    const oldQuestion = h.runtime.store.questions.openByTicket(accepted.ticket.id)!
    const retried = await h.api('POST', `tickets/${accepted.ticket.id}/retry`)
    expect(retried.status).toBe(200)
    expect(retried.body).toMatchObject({ ok: true, retried: true, ticket_id: accepted.ticket.id, command_id: expect.any(String) })
    expect(h.runtime.taskService.command(String(retried.body.command_id))).toMatchObject({ tool: 'retry', actor: 'panel', status: 'succeeded' })
    expect(h.runtime.store.questions.get(oldQuestion.question_id)!.status).toBe('superseded')
    await h.runtime.effects.idle()

    const noted = await h.api('POST', `tickets/${accepted.ticket.id}/note`, { text: '面板注记：另一个工单发现了配置键' })
    expect(noted.status).toBe(200)
    expect(noted.body).toMatchObject({ ok: true, noted: true, ticket_id: accepted.ticket.id })
    await h.runtime.effects.idle()
    expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === accepted.sessionId && call.text.includes('面板注记'))).toBe(true)
    // Panel notes with a command id are idempotent; reused ids with different text conflict; empty text is refused client-side.
    const repeated = await h.api('POST', `tickets/${accepted.ticket.id}/note`, { text: '面板重复注记', command_id: 'panel-note-1' })
    expect(repeated.status).toBe(200)
    expect(repeated.body).toMatchObject({ ok: true, command_id: 'panel-note-1', noted: true })
    const repeatedAgain = await h.api('POST', `tickets/${accepted.ticket.id}/note`, { text: '面板重复注记', command_id: 'panel-note-1' })
    expect(repeatedAgain.body).toEqual(repeated.body)
    const conflict = await h.api('POST', `tickets/${accepted.ticket.id}/note`, { text: '面板另一条', command_id: 'panel-note-1' })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ code: 'command_conflict' })
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.filter(item => item.kind === 'note' && item.text === '面板重复注记')).toHaveLength(1)
    expect(h.runtime.taskService.command('panel-note-1')).toMatchObject({ tool: 'note', actor: 'panel', decision: 'approved', status: 'succeeded' })
    expect((await h.api('POST', `tickets/${accepted.ticket.id}/note`, { text: '   ' })).status).toBe(400)
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'progress', summary: '新问题', human_action: '面板能回答吗？' })
    await h.runtime.effects.idle()
    const question = h.runtime.store.questions.openByTicket(accepted.ticket.id)!
    const answered = await h.api('POST', `tickets/${accepted.ticket.id}/answer`, { question_id: question.question_id, revision: 1, text: '可以' })
    expect(answered.status).toBe(200)
    expect(answered.body).toMatchObject({ ok: true, answered: true, question_id: question.question_id })
    expect(h.runtime.taskService.command(String(answered.body.command_id))).toMatchObject({ tool: 'answer', actor: 'panel', status: 'succeeded' })
    expect(h.runtime.store.questions.get(question.question_id)!.status).toBe('answered_pending_delivery')

    const second = await h.acceptedTicket(feishu('92', '@bot 面板全停'))
    const all = await h.api('POST', 'tickets/stop-all')
    expect(all.status).toBe(200)
    expect(all.body).toMatchObject({ ok: true, total: 2, stopped: 2, failed: 0 })
    expect(h.runtime.store.tickets.open()).toEqual([])
    const commandId = String(all.body.command_id)
    expect(h.runtime.taskService.command(commandId)).toMatchObject({ tool: 'stop_all', actor: 'panel', status: 'succeeded' })
    const listed = await h.api('GET', `commands/${commandId}`)
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({ command_id: commandId, tool: 'stop_all', actor: 'panel' })
    const status = await h.api('GET', `commands/${commandId}/stop-status`)
    expect(status.status).toBe(200)
    expect(status.body).toMatchObject({ ok: true, command_id: commandId, status: expect.stringMatching(/quiescent|pending/) })
    expect(second.ticket.ended).toBeUndefined()
    // After the ticket ended, the HTTP route refuses the note with 409 not_open and no Input is added.
    const closed = await h.api('POST', `tickets/${accepted.ticket.id}/note`, { text: '结束后不能再注' })
    expect(closed.status).toBe(409)
    expect(closed.body).toMatchObject({ code: 'not_open' })
    expect(h.runtime.store.tickets.get(accepted.ticket.id)!.inputs.some(item => item.kind === 'note' && item.text === '结束后不能再注')).toBe(false)
  })

  it('answering a local-source ticket through TaskService writes an answer Input only and never touches the local mailbox file', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const dir = mkdtempSync(join(tmpdir(), 'task-local-answer-'))
    try {
      const root = { kind: 'msg' as const, id: 'msg-root-local-1', ts: '2026-12-19T00:00:00.000Z', from: '主人', to: '夜间窗口', text: '要蓝色吗？', re: null }
      const file = mailboxFile(dir, '夜间窗口')
      writeFileSync(file, `${JSON.stringify(root)}\n`, 'utf8')
      const origin = localTrigger(root, '夜间窗口', 'dsh-superagent', dir)!
      h.runtime.store.triggers.save(origin)
      const at = '2026-12-19T00:00:00.000Z'
      h.runtime.store.tickets.save({ id: 'ticket-local-1', title: '本机信箱工单', decisionId: 'decision', mandate: {}, channels: [], assignments: [], inputs: [],
        undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: origin.id, triggerIds: [origin.id] } } as never)
      h.runtime.store.questions.save({ question_id: 'q-local-1', ticket_id: 'ticket-local-1', text: '要蓝色吗？', version: 1, status: 'open', asked_at: at })
      const before = readFileSync(file, 'utf8')
      const result = await h.runtime.taskService.answer({ ticket_id: 'ticket-local-1', question_id: 'q-local-1', revision: 1, text: '蓝色', command_id: 'local-answer-1', actor: 'panel' })
      expect(result).toMatchObject({ ok: true, answered: true, command_id: 'local-answer-1' })
      // The retired path appended to the mailbox; TaskService only writes the Engine's answer Input and Question.
      expect(readFileSync(file, 'utf8')).toBe(before)
      expect(h.runtime.store.tickets.get('ticket-local-1')!.inputs.find(input => input.kind === 'answer'))
        .toMatchObject({ kind: 'answer', questionId: 'q-local-1', text: '蓝色', commandId: 'local-answer-1' })
      expect(h.runtime.store.questions.get('q-local-1')!.status).toBe('answered_pending_delivery')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('single writer and retired mailbox path', () => {
  it('front-controls/http/tools do not call engine control methods or pause settings directly; TaskService is the writer', () => {
    const root = fileURLToPath(new URL('../src/', import.meta.url))
    const repo = fileURLToPath(new URL('../', import.meta.url))
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const child = join(dir, name)
        if (statSync(child).isDirectory()) walk(child); else if (name.endsWith('.ts') || name.endsWith('.tsx')) files.push(relative(repo, child).replaceAll('\\', '/'))
      }
    }
    walk(root)
    const text = (file: string) => readFileSync(join(repo, file), 'utf8')
    const controls = text('src/app/front-controls.ts')
    expect(controls).not.toMatch(/\.(stopTicket|retryTicket|answerQuestion|note)\(/)
    expect(controls).not.toMatch(/settings\.pause\(/)
    expect(controls).not.toMatch(/appendFileSync|answerTicket|mailboxFile/)
    expect(controls).not.toMatch(/export function (answerTicket|stopTicket|stopAllOpen)/)
    expect(controls).toMatch(/taskService/)
    const http = text('src/app/http.ts')
    expect(http).not.toMatch(/engine\.(stopTicket|retryTicket|answerQuestion|note)\(/)
    expect(http).not.toMatch(/settings\.pause\(/)
    expect(http).toMatch(/taskService/)
    const main = text('src/app/tools/main.ts')
    expect(main).not.toMatch(/engine\.(retryTicket|note)\(/)
    expect(main).not.toMatch(/settings\.pause\(/)
    // Across all of src, only TaskService (and the Engine's own definition) invokes the control Engine methods.
    const callers = files.filter(file => /\.(stopTicket|retryTicket|answerQuestion)\(/.test(text(file)))
      .filter(file => !/^src\/core\//.test(file))
    expect(callers).toEqual(['src/app/task-service.ts'])
    // The only `settings.pause(` caller outside Settings itself is TaskService.
    const pauseCallers = files.filter(file => /settings\.pause\(|this\.pause\(/.test(text(file))).filter(file => file !== 'src/app/task-service.ts' && !file.startsWith('src/app/settings.ts') && file !== 'src/app/front-controls.ts' && file !== 'src/app/tools/main.ts')
    expect(pauseCallers.filter(file => text(file).includes('settings.pause('))).toEqual([])
  })
})
