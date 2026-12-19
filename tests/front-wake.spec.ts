/**
 * FrontBridge end-to-end through the real Runtime fixture: worker reports and questions become flow facts, the Bridge
 * folds them into notices and wakes the human-facing conversation window with one pointer digest through the host
 * AgentDelivery queue path only when that window is idle. The old `front` effect path is retired and never replayed.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const FRONT = 'session-front-wake'
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

type Delivery = { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }
const calls = (host: Host) => host.deliveries.mock.calls.map(([call]) => call as Delivery)
const forSession = (host: Host, sessionId: string) => calls(host).filter(call => call.sessionId === sessionId)
const digests = (host: Host) => calls(host).filter(call => call.text.includes('【Superagent 待处理事项】'))

describe('conversation-window wake-up through FrontBridge', () => {
  it('sends zero host deliveries while the front is busy, then one pointer digest after idle; progress and relays never wake it', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    const front = h.agents.get(FRONT)!
    expect(front.status).toBe('idle')
    expect(forSession(h, FRONT)).toEqual([])

    // Routine progress is internal: no dispatcher relay and no front notice.
    expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: '正在修改' })).toMatchObject({ notification: 'internal_only' })
    await h.runtime.bridge.pump()
    expect(forSession(h, FRONT)).toEqual([])
    expect(front.status).toBe('idle')
    expect(h.runtime.store.bridge.listNotices('front')).toEqual([])

    // The orchestrator relay path stays intact, but follow-up and raw progress relays never wake the front through it.
    h.runtime.sessions.relay('followup:test', JSON.stringify({ kind: 'follow_up', trigger_id: 'trg', delivered_to: [{ ticket_id: ticket.id, title: ticket.title, state: 'working' }] }))
    h.runtime.sessions.relay('progress:test', JSON.stringify({ kind: 'worker_report', ticket: { ticket_id: ticket.id, title: ticket.title }, state: 'progress', summary: 'x' }))
    await h.runtime.bridge.pump()
    expect(forSession(h, FRONT)).toEqual([])
    expect(front.status).toBe('idle')
    expect(forSession(h, h.runtime.orchestratorSessionId).length).toBeGreaterThanOrEqual(2)

    // A must report while the front Agent is running: fold and schedule only, never call followup.
    front.status = 'running'
    await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '改好了，测试通过。' })
    await h.runtime.bridge.pump()
    expect(forSession(h, FRONT)).toEqual([])
    expect(h.runtime.store.bridge.listWakes('front')).toEqual([
      expect.objectContaining({ status: 'scheduled', attempts: 0 }),
    ])

    // Idle again: exactly one queue digest with pointer coordinates and tool hints, never raw fact JSON.
    front.status = 'idle'
    await h.runtime.bridge.pump()
    const woke = forSession(h, FRONT)
    expect(woke).toHaveLength(1)
    const [call] = woke
    expect(call!.mode).toBe('queue')
    expect(call!.id).toMatch(/^dsh-superagent:flow:wake:/)
    expect(call!.text).toContain(ticket.title)
    expect(call!.text).toContain('已完成')
    expect(call!.text).toContain('改好了，测试通过。')
    expect(call!.text).toContain('superagent_status')
    expect(call!.text).toContain('notice_id=notice:front:ticket:')
    expect(call!.text).toContain('revision=1')
    expect(call!.text).toContain(`ticket_id=${ticket.id}`)
    expect(() => JSON.parse(call!.text)).toThrow()
    const wake = h.runtime.store.bridge.listWakes('front')[0]!
    expect(wake.status).toBe('consumed')
    expect(wake.host_message_id).toBe(call!.id)

    // The dispatcher still receives its structured ready relay.
    const master = forSession(h, h.runtime.orchestratorSessionId)
    expect(master.some(item => { try { const parsed = JSON.parse(item.text); return parsed.kind === 'worker_report' && parsed.state === 'ready' } catch { return false } })).toBe(true)

    // Re-sending an already consumed digest and re-enqueueing an already delivered relay add nothing.
    h.runtime.sessions.relay('retry:test', JSON.stringify({ kind: 'worker_report', ticket: { ticket_id: ticket.id, title: ticket.title }, state: 'ready', summary: '重复' }))
    const beforeMaster = forSession(h, h.runtime.orchestratorSessionId).length
    h.runtime.sessions.relay('retry:test', JSON.stringify({ kind: 'worker_report', ticket: { ticket_id: ticket.id, title: ticket.title }, state: 'ready', summary: '重复' }))
    await h.runtime.bridge.pump()
    expect(forSession(h, FRONT)).toHaveLength(1)
    expect(forSession(h, h.runtime.orchestratorSessionId)).toHaveLength(beforeMaster + 1)
    expect(digests(h).every(item => item.sessionId === FRONT)).toBe(true)
  })

  it('wakes the front for an attention question with pointer coordinates; superagent_status sees the same domain truth and workers/master never get the digest', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, sessionId } = await h.acceptedTicket(feishu('2', '@bot 改接口'))
    await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: '做到一半', human_action: '要保留旧接口吗？' })
    await h.runtime.bridge.pump()
    const woke = forSession(h, FRONT)
    expect(woke).toHaveLength(1)
    expect(woke[0]!.mode).toBe('queue')
    expect(woke[0]!.id).toMatch(/^dsh-superagent:flow:wake:/)
    const text = woke[0]!.text
    expect(text).toContain(ticket.title)
    expect(text).toContain('需要答复')
    expect(text).toContain('要保留旧接口吗？')
    expect(text).toContain('question_id=')
    expect(text).toContain('version=1')
    expect(text).toContain('revision=1')
    expect(text).toContain('superagent_answer')
    expect(text).toContain('superagent_status')
    expect(() => JSON.parse(text)).toThrow()

    // The P1 Question row and the notice pointer agree, and the existing narrow status tool reads the same domain.
    const question = h.runtime.store.questions.openByTicket(ticket.id)!
    expect(question).toMatchObject({ ticket_id: ticket.id, text: '要保留旧接口吗？', version: 1, status: 'open' })
    const notice = h.runtime.store.bridge.noticeByKey('front', `ticket:${ticket.id}:attention`)!
    expect(notice).toMatchObject({ question_id: question.question_id, state: 'consumed', revision: 1, topic_kind: 'attention' })
    expect(text).toContain(`question_id=${question.question_id}`)
    const status = await h.runTool(FRONT, 'superagent_status', {}) as { open: { ticket_id: string; attention: { question: string } | null }[] }
    expect(status.open.find(item => item.ticket_id === ticket.id)?.attention?.question).toBe('要保留旧接口吗？')
    expect(h.runtime.store.tickets.get(ticket.id)?.attention?.question).toBe('要保留旧接口吗？')

    // The dispatcher keeps its structured worker_attention relay; only the front session gets the digest.
    const master = forSession(h, h.runtime.orchestratorSessionId)
    expect(master.some(item => { try { return JSON.parse(item.text).kind === 'worker_attention' } catch { return false } })).toBe(true)
    expect(digests(h).map(item => item.sessionId)).toEqual([FRONT])
    expect(forSession(h, sessionId).some(item => item.text.includes('【Superagent 待处理事项】'))).toBe(false)
    expect(master.some(item => item.text.includes('【Superagent 待处理事项】'))).toBe(false)
    expect(h.runtime.store.bridge.listWakes('front')[0]).toMatchObject({ status: 'consumed', front_session_id: FRONT })
  })

  it('keeps a scheduled wake and reports front_unavailable when no front is configured or the configured front Agent is missing', async () => {
    h = await startRuntime()
    let accepted = await h.acceptedTicket(feishu('3', '@bot 无前台'))
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'ready', summary: '完成，但没有前台' })
    await h.runtime.bridge.pump()
    expect(digests(h)).toEqual([])
    expect(h.runtime.store.bridge.listWakes('front')[0]).toMatchObject({ status: 'scheduled', attempts: 0, last_error: 'front_unavailable' })
    expect(h.runtime.health.front).toMatchObject({ state: 'error', detail: expect.stringContaining('front_unavailable') })
    expect(h.runtime.store.bridge.listNotices('front').find(item => item.topic_kind === 'status')).toMatchObject({ state: 'pending', must_wake: true })
    expect(forSession(h, h.runtime.orchestratorSessionId).some(item => { try { return JSON.parse(item.text).state === 'ready' } catch { return false } })).toBe(true)
    expect(h.runtime.store.db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind = 'front'").get()).toEqual({ n: 0 })
    await h.stop(); h = undefined

    h = await startRuntime(undefined, { frontSessionId: 'session-missing', createFront: false })
    accepted = await h.acceptedTicket(feishu('4', '@bot 前台不存在'))
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'ready', summary: '完成，但前台不存在' })
    await h.runtime.bridge.pump()
    expect(digests(h)).toEqual([])
    expect(h.runtime.store.bridge.listWakes('front')[0]).toMatchObject({ status: 'scheduled', attempts: 0, last_error: 'front_unavailable' })
    expect(h.runtime.health.front).toMatchObject({ state: 'error', detail: expect.stringContaining('front_unavailable') })
    expect(forSession(h, h.runtime.orchestratorSessionId).some(item => { try { const parsed = JSON.parse(item.text); return parsed.kind === 'worker_report' && parsed.state === 'ready' } catch { return false } })).toBe(true)
  })

  it('retires and never replays a legacy pending front effect stored by an earlier version', async () => {
    const legacy = JSON.stringify({ text: 'old front wake', requestId: 'old-request' })
    h = await startRuntime(seed => {
      seed.db.prepare('INSERT INTO effect (kind, key, value, seq, generation, attempts, error, due, since) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('front', 'front:t-old:attention', legacy, 1, 0, 0, '', 0, '2026-12-01T00:00:00.000Z')
    }, { frontSessionId: FRONT })
    expect(h.runtime.store.db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind = 'front'").get()).toEqual({ n: 0 })
    expect(h.runtime.store.db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind = 'front' AND value = ?").get(legacy)).toEqual({ n: 0 })
    expect((h.runtime.effects as unknown as { pending(kind: string): boolean }).pending('front')).toBe(false)
    await h.runtime.bridge.pump()
    expect(forSession(h, FRONT)).toEqual([])
    expect(digests(h)).toEqual([])
  })
})
