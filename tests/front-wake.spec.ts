/**
 * Conversation-window wake-ups from worker reports: important result relays (ready/blocked/failed/dropped) and attention
 * questions also wake the idle front Session with a short Chinese notice through the durable `front` effect (queue mode,
 * DSH followup). Progress, waiting and follow_up relays do not wake it; retries are idempotent; an empty or missing front
 * Session is harmless, while the dispatcher relay keeps its original JSON payload.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { frontNotice, reportRelay } from '../src/app/notices.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const FRONT = 'session-front-wake'
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

type Delivery = { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }
const calls = (host: Host) => host.deliveries.mock.calls.map(([call]) => call as Delivery)
const forSession = (host: Host, sessionId: string) => calls(host).filter(call => call.sessionId === sessionId)

describe('front wake notice construction', () => {
  it('is a short Chinese notice for ready/blocked/failed/dropped reports and attention questions, never for progress, waiting or follow_up', () => {
    const card = { ticket_id: 't1', title: '修复回归' }
    for (const state of ['ready', 'blocked', 'failed', 'dropped']) {
      const notice = frontNotice({ id: `report:${state}`, text: JSON.stringify({ kind: 'worker_report', ticket: card, state, summary: '摘要内容' }) })
      expect(notice, state).toMatchObject({ requestId: `report:${state}` })
      expect(notice!.text).toContain('修复回归')
      expect(notice!.text).toContain('摘要内容')
      expect(() => JSON.parse(notice!.text)).toThrow()
    }
    const attention = frontNotice({ id: 'attention:t1:a1', text: JSON.stringify({ kind: 'worker_attention', ticket: { ...card, attention: { question: '要保留旧接口吗？' } }, state: 'progress' }) })
    expect(attention?.requestId).toBe('attention:t1:a1')
    expect(attention?.text).toContain('修复回归')
    expect(attention?.text).toContain('要保留旧接口吗？')
    expect(attention?.text).toContain('需要你答复')
    expect(attention?.text).toContain('superagent_answer')
    for (const state of ['progress', 'waiting']) {
      expect(frontNotice({ id: `report:${state}`, text: JSON.stringify({ kind: 'worker_report', ticket: card, state, summary: 'x' }) }), state).toBeUndefined()
    }
    expect(frontNotice({ id: 'followup:t1', text: JSON.stringify({ kind: 'follow_up', trigger_id: 't1', delivered_to: [] }) })).toBeUndefined()
    expect(frontNotice({ id: 'bad', text: 'not json' })).toBeUndefined()
    // Consecutive same-kind notices of one ticket coalesce on the same waiting key, while each event keeps its own stable request ID.
    const first = frontNotice({ id: 'report:a', text: JSON.stringify({ kind: 'worker_report', ticket: card, state: 'failed', summary: 'first' }) })
    const second = frontNotice({ id: 'report:b', text: JSON.stringify({ kind: 'worker_report', ticket: card, state: 'failed', summary: 'second' }) })
    expect(first?.key).toBe(second?.key)
    expect(first?.requestId).not.toBe(second?.requestId)
  })
})

describe('conversation-window wake-up through worker reports', () => {
  it('wakes an idle front Session with queue mode on a ready report, does not wake for progress or follow_up, and stays idempotent on retry', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    const front = h.agents.get(FRONT)!
    expect(front.status).toBe('idle')
    expect(forSession(h, FRONT)).toEqual([])

    // Routine progress is internal: no dispatcher relay and no front wake.
    expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: '正在修改' })).toMatchObject({ notification: 'internal_only' })
    await h.runtime.effects.idle()
    expect(forSession(h, FRONT)).toEqual([])
    expect(front.status).toBe('idle')

    // A follow_up relay (and even a raw progress worker_report relay) never wakes the front window.
    h.runtime.sessions.relay('followup:test', JSON.stringify({ kind: 'follow_up', trigger_id: 'trg', delivered_to: [{ ticket_id: ticket.id, title: ticket.title, state: 'working' }] }))
    h.runtime.sessions.relay('progress:test', JSON.stringify({ kind: 'worker_report', ticket: { ticket_id: ticket.id, title: ticket.title }, state: 'progress', summary: 'x' }))
    await h.runtime.effects.idle()
    expect(forSession(h, FRONT)).toEqual([])
    expect(front.status).toBe('idle')

    // ready is relayed to the dispatcher as before, and wakes the idle front Session with a short Chinese notice.
    await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '改好了，测试通过。' })
    await h.runtime.effects.idle()
    const master = forSession(h, h.runtime.masterId)
    const readyRelay = master.findLast(call => { try { return JSON.parse(call.text).kind === 'worker_report' && JSON.parse(call.text).state === 'ready' } catch { return false } })!
    expect(readyRelay.mode).toBe('steer')
    expect(JSON.parse(readyRelay.text)).toMatchObject({ kind: 'worker_report', state: 'ready', summary: '改好了，测试通过。' })
    const woke = forSession(h, FRONT)
    expect(woke).toHaveLength(1)
    expect(woke[0]!.mode).toBe('queue')
    expect(woke[0]!.text).toContain(ticket.title)
    expect(woke[0]!.text).toContain('完成')
    expect(woke[0]!.text).toContain('改好了，测试通过。')
    expect(() => JSON.parse(woke[0]!.text)).toThrow()
    expect(woke[0]!.id).toBe(readyRelay.id)
    expect(front.status).toBe('running')

    // Re-enqueueing the same relay (a retry of the same request ID and payload) delivers nothing twice.
    const retry = reportRelay(h.runtime.store.tickets.get(ticket.id)!, { state: 'ready', summary: '改好了，测试通过。' })!
    expect(retry.id).toMatch(/^report:/)
    h.runtime.sessions.relay(retry.id, retry.text)
    await h.runtime.effects.idle()
    expect(forSession(h, FRONT)).toHaveLength(1)
    const masterCount = forSession(h, h.runtime.masterId).length
    h.runtime.sessions.relay(retry.id, retry.text)
    await h.runtime.effects.idle()
    expect(forSession(h, FRONT)).toHaveLength(1)
    expect(forSession(h, h.runtime.masterId)).toHaveLength(masterCount)
  })

  it('wakes the front Session for an attention question, including the ticket title and the question text', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { ticket, sessionId } = await h.acceptedTicket(feishu('2', '@bot 改接口'))
    expect(h.agents.get(FRONT)!.status).toBe('idle')
    await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: '做到一半', human_action: '要保留旧接口吗？' })
    await h.runtime.effects.idle()
    const woke = forSession(h, FRONT)
    expect(woke).toHaveLength(1)
    expect(woke[0]!.mode).toBe('queue')
    expect(woke[0]!.text).toContain(ticket.title)
    expect(woke[0]!.text).toContain('需要你答复')
    expect(woke[0]!.text).toContain('要保留旧接口吗？')
    expect(h.runtime.store.tickets.get(ticket.id)?.attention?.question).toBe('要保留旧接口吗？')
    expect(h.agents.get(FRONT)!.status).toBe('running')
    // The dispatcher keeps receiving its structured worker_attention relay.
    const master = forSession(h, h.runtime.masterId)
    expect(master.some(call => { try { return JSON.parse(call.text).kind === 'worker_attention' } catch { return false } })).toBe(true)
  })

  it('does not crash or leave a pending effect when no front window is configured or the configured front Session does not exist', async () => {
    h = await startRuntime()
    let accepted = await h.acceptedTicket(feishu('3', '@bot 无前台'))
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'ready', summary: '完成，但没有前台' })
    await h.runtime.effects.idle()
    expect(h.runtime.effects.pending('front')).toBe(false)
    await h.stop(); h = undefined

    h = await startRuntime(undefined, { frontSessionId: 'session-missing', createFront: false })
    accepted = await h.acceptedTicket(feishu('4', '@bot 前台不存在'))
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'ready', summary: '完成，但前台不存在' })
    await h.runtime.effects.idle()
    expect(h.runtime.effects.pending('front')).toBe(false)
    // The dispatcher relay was still recorded even though no front Agent could be resolved.
    expect(forSession(h, h.runtime.masterId).some(call => { try { return JSON.parse(call.text).kind === 'worker_report' && JSON.parse(call.text).state === 'ready' } catch { return false } })).toBe(true)
  })
})
