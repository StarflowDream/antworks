/**
 * P2 FrontBridge: fold the append-only flow facts into per-consumer notices, and pump one pointer digest to the
 * human-facing window through the host AgentDelivery queue path. Tests use the real SQLite Store and a controllable
 * fake host adapter with an explicit clock so busy, retry, timeout, dead-letter, crash and lease recovery are deterministic.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Assignment, FlowFactInput, NoticeRecord, QuestionRecord, Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { FRONT_CONSUMER, FrontBridge, type FrontBridgeAdapter, type FrontBridgeOptions, type FrontTarget } from '../src/app/front-bridge.ts'

let directory: string
let dbCounter = 0
const openStores = new Set<Store>()
function openStore(path: string): Store {
  const store = new Store(path)
  openStores.add(store)
  return store
}
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-front-bridge-')) })
afterEach(() => {
  for (const store of openStores) { try { store.close() } catch { /* already closed */ } }
  openStores.clear()
  rmSync(directory, { recursive: true, force: true })
})

const BASE = Date.parse('2026-12-19T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()
type HostState = 'pending' | 'consumed'
type Host = ReturnType<typeof makeHost>

function makeHost() {
  const state = new Map<string, HostState>()
  const calls: { target: FrontTarget; requestId: string; text: string }[] = []
  const hostMessages: { sessionId: string; requestId: string; text: string }[] = []
  let target: FrontTarget | undefined = { sessionId: 'front-1', status: 'idle' }
  let behavior: 'accept' | 'throw' | 'busy' | 'unavailable' = 'accept'
  let error = new Error('host persistence failed')
  const adapter: FrontBridgeAdapter = {
    target: () => target,
    async send(to, input) {
      calls.push({ target: to, requestId: input.requestId, text: input.text })
      if (behavior === 'throw') throw error
      if (behavior === 'busy') return 'busy'
      if (behavior === 'unavailable') return 'unavailable'
      const key = `${to.sessionId}:${input.requestId}`
      // Mirrors AgentDelivery: a pending or consumed message id is never delivered a second time.
      if (!state.has(key)) {
        state.set(key, 'pending')
        hostMessages.push({ sessionId: to.sessionId, requestId: input.requestId, text: input.text })
      }
      return 'accepted'
    },
    async messageState(to, requestId) {
      return state.get(`${to.sessionId}:${requestId}`) ?? 'absent'
    },
  }
  return {
    adapter, calls, hostMessages, state,
    get target() { return target }, setTarget(value: FrontTarget | undefined) { target = value },
    setBehavior(value: typeof behavior, next?: Error) { behavior = value; if (next) error = next },
    key(requestId: string, sessionId = 'front-1') { return `${sessionId}:${requestId}` },
    consume(requestId: string, sessionId = 'front-1') { state.set(`${sessionId}:${requestId}`, 'consumed') },
    drop(requestId: string, sessionId = 'front-1') { state.delete(`${sessionId}:${requestId}`) },
  }
}

interface Harness { store: Store; host: Host; bridge: FrontBridge; board: HealthBoard; advance(ms: number): void; now(): number; setNow(ms: number): void }

function bridgeHarness(host = makeHost(), options: Partial<FrontBridgeOptions> = {}, store?: Store): Harness {
  const db = store ?? openStore(join(directory, `db-${++dbCounter}.sqlite`))
  const board = new HealthBoard()
  const health = board.claim('front', { state: 'ready', detail: '', at: iso(BASE) })
  let now = BASE
  const bridge = new FrontBridge({
    store: db, adapter: host.adapter, health, now: () => now,
    leaseMs: 2_000, queuedTimeoutMs: 5_000, retryBaseMs: 1_000, retryMaxMs: 4_000, maxAttempts: 3, deadCooldownMs: 3_000,
    pollIntervalMs: 100_000, ...options,
  })
  return {
    store: db, host, bridge, board, advance(ms) { now += ms }, now() { return now }, setNow(ms) { now = ms },
  }
}

function assignment(id: string, fields: Partial<Assignment> = {}): Assignment {
  return { id, state: 'running', createdAt: iso(BASE), ...fields } as Assignment
}

function ticket(id: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    id, title: `工单 ${id}`, decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: iso(BASE), updatedAt: iso(BASE), origin: { triggerId: 'trg', triggerIds: ['trg'] }, ...fields,
  }
}

function saveTicket(store: Store, value: Ticket): void { store.tickets.save(value) }

function saveQuestion(store: Store, ticketId: string, questionId: string, fields: Partial<QuestionRecord> = {}): QuestionRecord {
  const record: QuestionRecord = {
    question_id: questionId, ticket_id: ticketId, text: `问题 ${questionId}`, version: 1, status: 'open', asked_at: iso(BASE), ...fields,
  }
  store.questions.save(record)
  return record
}

function append(store: Store, input: Partial<FlowFactInput> & Pick<FlowFactInput, 'event_id' | 'kind'>): void {
  store.flow.append({
    occurred_at: iso(BASE), wake: 'quiet', priority: 'normal', ...input,
  })
}

function notice(store: Store, key: string): NoticeRecord | undefined {
  return store.bridge.noticeByKey(FRONT_CONSUMER, key)
}

function wakes(store: Store) { return store.bridge.listWakes(FRONT_CONSUMER) }

describe('FrontBridge projection and busy/idle digest', () => {
  it('folds quiet progress with no notice, creates no host delivery while busy, and sends one pointer digest after idle until consumed', async () => {
    const h = bridgeHarness()
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1')] }))
    for (let n = 0; n < 100; n++) {
      append(h.store, { event_id: `progress:${n}`, kind: 'task.progress', ticket_id: 't1', assignment_id: 'a1', state: 'progress', summary: `第 ${n} 步`, occurred_at: iso(BASE + n) })
    }
    await h.bridge.pump()
    expect(notice(h.store, 'ticket:t1:status')).toBeUndefined()
    expect(notice(h.store, 'ticket:t1:attention')).toBeUndefined()
    expect(wakes(h.store)).toEqual([])
    expect(h.host.calls).toEqual([])
    expect(h.store.bridge.cursor(FRONT_CONSUMER)?.last_seq).toBe(100)

    // A must report reaches the projection while the front window is busy: a scheduled wake, zero followup calls.
    const failedAt = iso(BASE + 200)
    saveTicket(h.store, ticket('t1', { updatedAt: failedAt, assignments: [assignment('a1', { report: { state: 'failed', summary: '测试挂了', at: failedAt } })] }))
    append(h.store, { event_id: 'report:t1:failed', kind: 'task.failed', ticket_id: 't1', assignment_id: 'a1', state: 'failed', title: '工单 t1',
      summary: '测试挂了', summary_truncated: false, wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: failedAt, payload: { state: 'failed' } })
    await h.bridge.pump()
    const current = notice(h.store, 'ticket:t1:status')!
    expect(current).toMatchObject({ topic_kind: 'status', ticket_id: 't1', state: 'pending', must_wake: true, revision: 1 })
    expect(wakes(h.store)).toHaveLength(1)
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled', attempts: 0, notice_revisions: [{ notice_id: current.notice_id, revision: 1 }] })
    expect(h.host.calls).toEqual([])
    // Repeated pump cycles while busy still do not call followup or enqueue per-fact host messages.
    await h.bridge.pump(); await h.bridge.pump()
    expect(h.host.calls).toEqual([])

    // After idle, exactly one queue digest is sent, with stable pointer coordinates and tool hints, never raw fact JSON.
    h.host.setTarget({ sessionId: 'front-1', status: 'idle' })
    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(1)
    const sent = h.host.hostMessages[0]!
    expect(sent.sessionId).toBe('front-1')
    expect(sent.requestId).toMatch(/^flow:wake:/)
    const text = sent.text
    expect(text).toContain('工单 t1')
    expect(text).toContain('测试挂了')
    expect(text).toContain(`notice_id=${current.notice_id}`)
    expect(text).toContain('revision=1')
    expect(text).toContain('ticket_id=t1')
    expect(text).toContain('superagent_status')
    expect(text).toContain('如需停止可调用 superagent_stop / superagent_stop_all')
    expect(() => JSON.parse(text)).toThrow()
    expect(text).not.toContain('event_id')
    const wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'queued_host', attempts: 1, front_session_id: 'front-1' })
    expect(wake.host_message_id).toBe(`dsh-superagent:${sent.requestId}`)
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'queued', revision: 1 })

    // Only the host user/message matching the flow message id consumes the wake and its live notice.
    h.host.consume(sent.requestId)
    await h.bridge.pump()
    expect(wakes(h.store)[0]).toMatchObject({ status: 'consumed', attempts: 1 })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'consumed', revision: 1 })
    expect(h.host.hostMessages).toHaveLength(1)
    h.store.close()
  })

  it('merges same-key facts and groups same-ticket notices into one digest entry', async () => {
    const h = bridgeHarness()
    const at1 = iso(BASE + 10), at2 = iso(BASE + 20)
    saveTicket(h.store, ticket('t1', { attention: { id: 'q1', question: '要保留旧接口吗？' },
      assignments: [assignment('a1', { report: { state: 'failed', summary: '新摘要', at: at2 } })] }))
    saveQuestion(h.store, 't1', 'q1', { text: '要保留旧接口吗？' })
    append(h.store, { event_id: 'blk', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '旧摘要',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at1, payload: { state: 'blocked' } })
    append(h.store, { event_id: 'fail', kind: 'task.failed', ticket_id: 't1', assignment_id: 'a1', state: 'failed', title: '工单 t1', summary: '新摘要',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at2, payload: { state: 'failed' } })
    append(h.store, { event_id: 'ask', kind: 'attention.raised', ticket_id: 't1', assignment_id: 'a1', question_id: 'q1', state: 'open', title: '工单 t1',
      summary: '要保留旧接口吗？', wake: 'must', priority: 'urgent', coalesce_key: 'ticket:t1:attention', occurred_at: at2, payload: { question: '要保留旧接口吗？', version: 1 } })
    await h.bridge.fold()
    const status = notice(h.store, 'ticket:t1:status')!
    expect(status).toMatchObject({ state: 'pending', must_wake: true, revision: 2 })
    expect(status.payload).toMatchObject({ state: 'failed', summary: '新摘要' })
    expect(notice(h.store, 'ticket:t1:attention')).toMatchObject({ state: 'pending', must_wake: true, question_id: 'q1', revision: 1, priority: 'urgent' })

    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(1)
    const text = h.host.hostMessages[0]!.text
    expect(text.match(/工单 t1/g)?.length).toBe(1)
    expect(text).toContain('新摘要')
    expect(text).not.toContain('旧摘要')
    expect(text).toContain('question_id=q1')
    expect(text).toContain('version=1')
    expect(text).toContain('要保留旧接口吗？')
    expect(text).toContain('superagent_answer')
    expect(text).toContain('superagent_status')
    const wake = wakes(h.store)[0]!
    expect(wake.notice_revisions).toHaveLength(2)
    expect(wake.notice_revisions).toEqual(expect.arrayContaining([
      { notice_id: status.notice_id, revision: 2 }, { notice_id: notice(h.store, 'ticket:t1:attention')!.notice_id, revision: 1 },
    ]))
    h.store.close()
  })

  it('caps a digest at the configured entry count, reports the remainder, and delivers the rest in the next wake', async () => {
    const h = bridgeHarness(makeHost(), { maxDigestEntries: 3 })
    for (let n = 1; n <= 6; n++) {
      const id = `t${n}`, at = iso(BASE + n)
      saveTicket(h.store, ticket(id, { assignments: [assignment('a1', { report: { state: 'blocked', summary: `阻塞 ${n}`, at } })] }))
      append(h.store, { event_id: `blocked:${id}`, kind: 'task.blocked', ticket_id: id, assignment_id: 'a1', state: 'blocked', title: `工单 ${id}`,
        summary: `阻塞 ${n}`, wake: 'must', coalesce_key: `ticket:${id}:status`, occurred_at: at, payload: { state: 'blocked' } })
    }
    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(1)
    const first = h.host.hostMessages[0]!
    expect(first.text).toContain('另有 3 项')
    for (const id of ['t1', 't2', 't3']) expect(first.text).toContain(`ticket_id=${id}`)
    expect(first.text).not.toContain('ticket_id=t6')
    expect(wakes(h.store)[0]!.notice_revisions).toHaveLength(3)
    expect(h.store.bridge.listNotices(FRONT_CONSUMER).filter(n => n.state === 'pending')).toHaveLength(3)

    h.host.consume(first.requestId)
    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(2)
    const second = h.host.hostMessages[1]!
    expect(second.requestId).not.toBe(first.requestId)
    expect(second.text).not.toContain('另有')
    for (const id of ['t4', 't5', 't6']) expect(second.text).toContain(`ticket_id=${id}`)
    h.host.consume(second.requestId)
    await h.bridge.pump()
    expect(h.store.bridge.listNotices(FRONT_CONSUMER).every(n => n.state === 'consumed')).toBe(true)
    expect(wakes(h.store).map(w => w.status)).toEqual(['consumed', 'consumed'])
    h.store.close()
  })

  it('is idempotent when facts are folded again from an earlier cursor', async () => {
    const h = bridgeHarness()
    saveTicket(h.store, ticket('t1', { attention: { id: 'q1', question: '继续吗？' } }))
    saveQuestion(h.store, 't1', 'q1', { text: '继续吗？' })
    append(h.store, { event_id: 'ask', kind: 'attention.raised', ticket_id: 't1', question_id: 'q1', state: 'open', title: '工单 t1', summary: '继续吗？',
      wake: 'must', priority: 'urgent', coalesce_key: 'ticket:t1:attention', payload: { question: '继续吗？', version: 1 } })
    const first = await h.bridge.fold()
    expect(first.processed).toBe(1)
    const snapshot = h.store.bridge.listNotices(FRONT_CONSUMER)
    h.store.bridge.saveCursor({ consumer_id: FRONT_CONSUMER, last_seq: 0, updated_at: iso(BASE) })
    const again = await h.bridge.fold()
    expect(again.processed).toBe(1)
    expect(h.store.bridge.listNotices(FRONT_CONSUMER)).toEqual(snapshot)
    expect(h.store.bridge.cursor(FRONT_CONSUMER)?.last_seq).toBe(1)
    h.store.close()
  })
})

describe('FrontBridge revalidation before delivery', () => {
  it('drops an answered question from the digest without waking, then wakes on answer.delivery_failed', async () => {
    const h = bridgeHarness()
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { attention: { id: 'q1', question: '要保留旧接口吗？' } }))
    saveQuestion(h.store, 't1', 'q1', { text: '要保留旧接口吗？' })
    append(h.store, { event_id: 'ask', kind: 'attention.raised', ticket_id: 't1', question_id: 'q1', state: 'open', title: '工单 t1',
      summary: '要保留旧接口吗？', wake: 'must', priority: 'urgent', coalesce_key: 'ticket:t1:attention', occurred_at: at, payload: { question: '要保留旧接口吗？', version: 1 } })
    await h.bridge.pump()
    expect(notice(h.store, 'ticket:t1:attention')).toMatchObject({ state: 'pending', must_wake: true, revision: 1 })
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled' })

    // The question is answered and accepted before the window becomes idle: quiet progress only updates the notice.
    saveTicket(h.store, ticket('t1'))
    saveQuestion(h.store, 't1', 'q1', { text: '要保留旧接口吗？', status: 'answered_pending_delivery', answered_at: iso(BASE + 2), answer_input_id: 'in-1' })
    append(h.store, { event_id: 'ans-accepted', kind: 'answer.accepted', ticket_id: 't1', question_id: 'q1', state: 'answered_pending_delivery',
      occurred_at: iso(BASE + 2), coalesce_key: 'ticket:t1:attention', payload: { question_version: 1, answer_input_id: 'in-1' } })
    await h.bridge.pump()
    expect(notice(h.store, 'ticket:t1:attention')).toMatchObject({ state: 'pending', must_wake: false, revision: 2 })
    expect(h.host.hostMessages).toEqual([])
    h.host.setTarget({ sessionId: 'front-1', status: 'idle' })
    await h.bridge.pump()
    expect(h.host.hostMessages).toEqual([])
    expect(wakes(h.store)[0]).toMatchObject({ status: 'cancelled', attempts: 0 })

    // The answer could not be delivered: the quiet notice is reopened as must-wake with its coordinates.
    saveQuestion(h.store, 't1', 'q1', { text: '要保留旧接口吗？', status: 'delivery_failed', answered_at: iso(BASE + 2), answer_input_id: 'in-1' })
    append(h.store, { event_id: 'ans-failed', kind: 'answer.delivery_failed', ticket_id: 't1', question_id: 'q1', state: 'delivery_failed', summary: 'worker 会话不可达',
      wake: 'must', priority: 'normal', occurred_at: iso(BASE + 5), coalesce_key: 'ticket:t1:attention', payload: { question_version: 1, answer_input_id: 'in-1', error: 'worker 会话不可达' } })
    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(1)
    const text = h.host.hostMessages[0]!.text
    expect(text).toContain('q1')
    expect(text).toContain('要保留旧接口吗？')
    expect(text).toContain('投递失败')
    expect(wakes(h.store).at(-1)).toMatchObject({ status: 'queued_host', attempts: 1 })
    expect(notice(h.store, 'ticket:t1:attention')).toMatchObject({ must_wake: true, state: 'queued', revision: 3 })
    h.store.close()
  })

  it('filters a resolved question and a ticket stopped before delivery, delivering only the live terminal entry', async () => {
    const h = bridgeHarness()
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    saveTicket(h.store, ticket('t1', { attention: { id: 'q1', question: '还要继续吗？' } }))
    saveQuestion(h.store, 't1', 'q1', { text: '还要继续吗？' })
    append(h.store, { event_id: 'ask', kind: 'attention.raised', ticket_id: 't1', question_id: 'q1', state: 'open', title: '工单 t1', summary: '还要继续吗？',
      wake: 'must', priority: 'urgent', coalesce_key: 'ticket:t1:attention', payload: { question: '还要继续吗？', version: 1 } })
    await h.bridge.pump()
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled' })

    const endedAt = iso(BASE + 3)
    saveTicket(h.store, ticket('t1', { ended: { at: endedAt, by: 'human', outcome: 'stopped' }, updatedAt: endedAt }))
    saveQuestion(h.store, 't1', 'q1', { text: '还要继续吗？', status: 'cancelled', resolved_at: endedAt, resolved_by: 'ticket_end' })
    append(h.store, { event_id: 'q1-resolved', kind: 'attention.resolved', ticket_id: 't1', question_id: 'q1', state: 'cancelled', reason_code: 'ended',
      occurred_at: endedAt, coalesce_key: 'ticket:t1:attention', supersedes: ['q1'], payload: { question_version: 1, status: 'cancelled' } })
    append(h.store, { event_id: 't1-ended', kind: 'task.stopped', ticket_id: 't1', state: 'stopped', outcome: 'stopped', title: '工单 t1', wake: 'must',
      coalesce_key: 'ticket:t1:status', occurred_at: endedAt, payload: { by: 'human', outcome: 'stopped' } })
    h.host.setTarget({ sessionId: 'front-1', status: 'idle' })
    await h.bridge.pump()
    expect(notice(h.store, 'ticket:t1:attention')).toMatchObject({ state: 'cancelled', must_wake: false, revision: 2 })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'queued', must_wake: true, revision: 1 })
    expect(h.host.hostMessages).toHaveLength(1)
    const text = h.host.hostMessages[0]!.text
    expect(text).toContain('已停止')
    // The ticket has ended: its status notice must not suggest stop/answer controls on a closed ticket.
    expect(text).toContain('该工单已结束，无需再停止或答复')
    expect(text).not.toContain('如需停止')
    expect(text).toContain('ticket_id=t1')
    expect(text).not.toContain('question_id=q1')
    expect(text).not.toContain('superagent_answer')
    h.store.close()
  })

  it('replaces a stale question pointer with the current question and revision before the next delivery', async () => {
    const h = bridgeHarness()
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    saveTicket(h.store, ticket('t1', { attention: { id: 'q-old', question: '旧问题' } }))
    saveQuestion(h.store, 't1', 'q-old', { text: '旧问题' })
    append(h.store, { event_id: 'ask-old', kind: 'attention.raised', ticket_id: 't1', question_id: 'q-old', state: 'open', title: '工单 t1', summary: '旧问题',
      wake: 'must', priority: 'urgent', coalesce_key: 'ticket:t1:attention', payload: { question: '旧问题', version: 1 } })
    await h.bridge.pump()
    const oldNotice = notice(h.store, 'ticket:t1:attention')!
    expect(oldNotice.revision).toBe(1)

    const newAt = iso(BASE + 4)
    saveTicket(h.store, ticket('t1', { attention: { id: 'q-new', question: '新问题？' }, updatedAt: newAt }))
    saveQuestion(h.store, 't1', 'q-old', { text: '旧问题', status: 'superseded', resolved_at: newAt, resolved_by: 'report' })
    saveQuestion(h.store, 't1', 'q-new', { text: '新问题？', asked_at: newAt })
    append(h.store, { event_id: 'old-resolved', kind: 'attention.resolved', ticket_id: 't1', question_id: 'q-old', state: 'superseded', reason_code: 'replaced',
      occurred_at: newAt, coalesce_key: 'ticket:t1:attention', supersedes: ['q-old'], payload: { question_version: 1, status: 'superseded' } })
    append(h.store, { event_id: 'ask-new', kind: 'attention.raised', ticket_id: 't1', question_id: 'q-new', state: 'open', title: '工单 t1', summary: '新问题？',
      wake: 'must', priority: 'urgent', coalesce_key: 'ticket:t1:attention', occurred_at: newAt, payload: { question: '新问题？', version: 1 } })
    h.host.setTarget({ sessionId: 'front-1', status: 'idle' })
    await h.bridge.pump()
    const updated = notice(h.store, 'ticket:t1:attention')!
    expect(updated).toMatchObject({ question_id: 'q-new', state: 'queued', must_wake: true })
    expect(updated.revision).toBeGreaterThan(oldNotice.revision)
    expect(h.host.hostMessages).toHaveLength(1)
    const text = h.host.hostMessages[0]!.text
    expect(text).toContain('q-new')
    expect(text).toContain('新问题？')
    expect(text).toContain(`revision=${updated.revision}`)
    expect(text).not.toContain('q-old')
    expect(wakes(h.store).at(-1)!.notice_revisions).toEqual([{ notice_id: updated.notice_id, revision: updated.revision }])
    h.store.close()
  })

  it('filters a stale notice when the domain changed after folding and before the host became idle', async () => {
    const h = bridgeHarness()
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'failed', summary: '失败', at } })] }))
    append(h.store, { event_id: 'fail', kind: 'task.failed', ticket_id: 't1', assignment_id: 'a1', state: 'failed', title: '工单 t1', summary: '失败',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'failed' } })
    await h.bridge.pump()
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true })
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled' })

    // Domain moves on without (yet) a foldable fact: the ticket is retried with a fresh pending assignment.
    saveTicket(h.store, ticket('t1', { updatedAt: iso(BASE + 2), assignments: [assignment('a1', { state: 'ended', report: { state: 'failed', summary: '失败', at } }), assignment('a2', { state: 'pending' })] }))
    h.host.setTarget({ sessionId: 'front-1', status: 'idle' })
    await h.bridge.pump()
    expect(h.host.hostMessages).toEqual([])
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'superseded', must_wake: false })
    expect(wakes(h.store)[0]).toMatchObject({ status: 'cancelled', attempts: 0 })
    expect(h.host.calls).toEqual([])
    h.store.close()
  })

  it('marks a retried ticket stale on task.resumed and clears a reopened notice on a later terminal fact', async () => {
    const h = bridgeHarness()
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'failed', summary: '失败', at } })] }))
    append(h.store, { event_id: 'fail', kind: 'task.failed', ticket_id: 't1', assignment_id: 'a1', state: 'failed', title: '工单 t1', summary: '失败',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'failed' } })
    await h.bridge.pump()
    append(h.store, { event_id: 'resumed', kind: 'task.resumed', ticket_id: 't1', state: 'pending', title: '工单 t1', coalesce_key: 'ticket:t1:status',
      occurred_at: iso(BASE + 2), payload: { reason: 'retry' } })
    await h.bridge.fold()
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'superseded', must_wake: false, revision: 2 })
    // A subsequent report reopens the notification; a terminal fact updates the same key to its terminal state once.
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { state: 'ended' }), assignment('a2', { report: { state: 'blocked', summary: '又阻塞', at: iso(BASE + 3) } })] }))
    append(h.store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a2', state: 'blocked', title: '工单 t1', summary: '又阻塞',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: iso(BASE + 3), payload: { state: 'blocked' } })
    const endedAt = iso(BASE + 4)
    saveTicket(h.store, ticket('t1', { updatedAt: endedAt, ended: { at: endedAt, by: 'executor', outcome: 'completed' },
      assignments: [assignment('a1', { state: 'ended' }), assignment('a2', { state: 'ended', report: { state: 'ready', summary: '都好了', at: endedAt } })] }))
    append(h.store, { event_id: 'done', kind: 'task.completed', ticket_id: 't1', state: 'completed', outcome: 'completed', title: '工单 t1', wake: 'must',
      coalesce_key: 'ticket:t1:status', occurred_at: endedAt, payload: { by: 'executor', outcome: 'completed' } })
    await h.bridge.fold()
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true, revision: 4 })
    expect(notice(h.store, 'ticket:t1:status')!.payload).toMatchObject({ kind: 'task.completed', state: 'completed', outcome: 'completed', ended_at: endedAt })
    h.store.close()
  })
})

describe('FrontBridge wake retry, timeout, dead-letter and recovery', () => {
  it('retries a failed host send with exponential backoff on the same wake/request id, then succeeds and consumes', async () => {
    const h = bridgeHarness()
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '需要处理', at } })] }))
    append(h.store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '需要处理',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    h.host.setBehavior('throw', new Error('disk full'))
    await h.bridge.pump()
    let wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'failed', attempts: 1, last_error: 'disk full' })
    expect(wake.next_attempt_at).toBe(iso(BASE + 1_000))
    expect(h.host.calls).toHaveLength(1)
    const requestId = h.host.calls[0]!.requestId
    await h.bridge.pump() // backoff not elapsed
    expect(h.host.calls).toHaveLength(1)

    h.advance(1_000)
    await h.bridge.pump()
    wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'failed', attempts: 2, last_error: 'disk full' })
    expect(wake.next_attempt_at).toBe(iso(BASE + 1_000 + 2_000))
    expect(h.host.calls.map(call => call.requestId)).toEqual([requestId, requestId])

    h.advance(2_000)
    h.host.setBehavior('accept')
    await h.bridge.pump()
    wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'queued_host', attempts: 3 })
    expect(h.host.hostMessages).toHaveLength(1)
    expect(h.host.calls.map(call => call.requestId)).toEqual([requestId, requestId, requestId])
    expect(h.host.hostMessages[0]!.requestId).toBe(requestId)
    h.host.consume(requestId)
    await h.bridge.pump()
    expect(wakes(h.store)[0]).toMatchObject({ status: 'consumed' })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'consumed' })
    h.store.close()
  })

  it('dead-letters after the attempt limit, keeps notices pending, backs off before a fresh wake id succeeds', async () => {
    const h = bridgeHarness()
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'failed', summary: '坏了', at } })] }))
    append(h.store, { event_id: 'fail', kind: 'task.failed', ticket_id: 't1', assignment_id: 'a1', state: 'failed', title: '工单 t1', summary: '坏了',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'failed' } })
    h.host.setBehavior('throw', new Error('host down'))
    await h.bridge.pump()
    h.advance(1_000); await h.bridge.pump()
    h.advance(2_000); await h.bridge.pump()
    let wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'dead', attempts: 3, last_error: 'host down' })
    expect(h.host.calls).toHaveLength(3)
    expect(h.host.calls.every(call => call.requestId === h.host.calls[0]!.requestId)).toBe(true)
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true })
    expect(h.board.all.front).toMatchObject({ state: 'error', detail: expect.stringContaining('dead') })

    // Within the dead cooldown no new wake is created and no send is attempted.
    await h.bridge.pump()
    expect(wakes(h.store)).toHaveLength(1)
    expect(h.host.calls).toHaveLength(3)

    h.advance(3_000)
    h.host.setBehavior('accept')
    await h.bridge.pump()
    expect(wakes(h.store)).toHaveLength(2)
    const fresh = wakes(h.store)[1]!
    expect(fresh.wake_id).not.toBe(wake.wake_id)
    expect(fresh).toMatchObject({ status: 'queued_host', attempts: 1 })
    expect(h.host.hostMessages).toHaveLength(1)
    expect(h.host.hostMessages[0]!.requestId).not.toBe(h.host.calls[0]!.requestId)
    h.host.consume(h.host.hostMessages[0]!.requestId)
    await h.bridge.pump()
    expect(wakes(h.store).at(-1)).toMatchObject({ status: 'consumed' })
    expect(h.board.all.front).toMatchObject({ state: 'ready' })
    h.store.close()
  })

  it('redelivers the same queued_host wake after timeout (host idempotency prevents duplicates) and dead-letters an unread digest', async () => {
    const h = bridgeHarness()
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '未读', at } })] }))
    append(h.store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '未读',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    await h.bridge.pump()
    let wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'queued_host', attempts: 1 })
    expect(h.host.calls).toHaveLength(1)
    expect(h.host.hostMessages).toHaveLength(1)
    const requestId = h.host.calls[0]!.requestId

    // Still pending/unread in the host inbox after the timeout: retry the same wake_id/requestId; the host dedups the message.
    h.advance(5_000)
    await h.bridge.pump()
    wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'queued_host', attempts: 2 })
    expect(h.host.calls).toHaveLength(2)
    expect(h.host.calls.every(call => call.requestId === requestId)).toBe(true)
    expect(h.host.hostMessages).toHaveLength(1)

    h.advance(5_000)
    await h.bridge.pump()
    wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'queued_host', attempts: 3 })
    expect(h.host.hostMessages).toHaveLength(1)
    // One more timeout reaches the attempt limit: dead, notices back to pending for a later fresh wake.
    h.advance(5_000)
    await h.bridge.pump()
    wake = wakes(h.store)[0]!
    expect(wake).toMatchObject({ status: 'dead', attempts: 3 })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true })
    expect(h.board.all.front).toMatchObject({ state: 'error', detail: expect.stringContaining('dead') })
    h.store.close()
  })

  it('observes a late host consumption of a dead wake from history and never resends its notice', async () => {
    const h = bridgeHarness(makeHost(), { maxAttempts: 2 })
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '迟到已读', at } })] }))
    append(h.store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '迟到已读',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    await h.bridge.pump()
    const requestId = h.host.hostMessages[0]!.requestId
    h.advance(5_000); await h.bridge.pump()
    expect(wakes(h.store)[0]).toMatchObject({ status: 'queued_host', attempts: 2 })
    h.advance(5_000); await h.bridge.pump()
    expect(wakes(h.store)[0]).toMatchObject({ status: 'dead', attempts: 2 })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true })

    // The message was consumed late, after the wake was declared dead: the next pump observes it and sends nothing more.
    h.host.consume(requestId)
    await h.bridge.pump()
    expect(wakes(h.store)[0]).toMatchObject({ status: 'consumed' })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'consumed' })
    h.advance(3_000); await h.bridge.pump()
    expect(wakes(h.store)).toHaveLength(1)
    expect(h.host.hostMessages).toHaveLength(1)
    h.store.close()
  })

  it('recovers a lost queued_host message after restart with the same wake id and does not resend a consumed one', async () => {
    const dbPath = join(directory, 'restart.sqlite')
    const at = iso(BASE + 1)
    {
      const store = openStore(dbPath)
      const host = makeHost()
      const h = bridgeHarness(host, {}, store)
      saveTicket(store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '重启测试', at } })] }))
      append(store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '重启测试',
        wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
      await h.bridge.pump()
      expect(h.host.hostMessages).toHaveLength(1)
      store.close()
    }
    // A consumed message is detected from the restored host history without another send.
    {
      const store = openStore(dbPath)
      const host = makeHost()
      const first = wakes(store)[0]!
      const requestId = `flow:${first.wake_id}`
      host.consume(requestId)
      const h = bridgeHarness(host, {}, store)
      h.setNow(BASE + 500)
      await h.bridge.pump()
      expect(host.hostMessages).toEqual([])
      expect(wakes(store)[0]).toMatchObject({ status: 'consumed' })
      expect(notice(store, 'ticket:t1:status')).toMatchObject({ state: 'consumed' })
      store.close()
    }
    // A fresh restart where the host lost the pending inbox message resends the same request id after timeout.
    {
      const store = openStore(dbPath)
      // Reopen the wake/notice to simulate a lost, unconsumed message: previous run consumed it, so reset to queued/pending.
      const oldWake = wakes(store)[0]!
      store.bridge.saveWake({ ...oldWake, status: 'queued_host', accepted_at: iso(BASE), consumed_at: undefined, attempts: 1 })
      store.bridge.saveNotice({ ...notice(store, 'ticket:t1:status')!, state: 'queued', must_wake: true, revision: oldWake.notice_revisions[0]!.revision + 1 })
      store.bridge.saveWake({ ...oldWake, status: 'queued_host', accepted_at: iso(BASE), consumed_at: undefined, attempts: 1,
        notice_revisions: [{ notice_id: notice(store, 'ticket:t1:status')!.notice_id, revision: notice(store, 'ticket:t1:status')!.revision }] })
      const host = makeHost()
      const h = bridgeHarness(host, {}, store)
      h.setNow(BASE + 5_000)
      await h.bridge.pump()
      expect(host.hostMessages).toHaveLength(1)
      expect(host.hostMessages[0]!.requestId).toBe(`flow:${oldWake.wake_id}`)
      expect(wakes(store)[0]).toMatchObject({ status: 'queued_host', attempts: 2 })
      host.consume(`flow:${oldWake.wake_id}`)
      await h.bridge.pump()
      expect(wakes(store)[0]).toMatchObject({ status: 'consumed' })
      store.close()
    }
  })

  it('holds a SQLite lease so a second pump does not send a delivering wake; an expired lease is taken over once', async () => {
    const dbPath = join(directory, 'lease.sqlite')
    const host = makeHost()
    const store1 = openStore(dbPath)
    const h1 = bridgeHarness(host, { leaseMs: 2_000 }, store1)
    const store2 = openStore(dbPath)
    const h2 = bridgeHarness(host, { leaseMs: 2_000 }, store2)
    h2.setNow(BASE)
    const at = iso(BASE + 1)
    saveTicket(store1, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '租约', at } })] }))
    append(store1, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '租约',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    await h1.bridge.pump()
    const wake = wakes(store1)[0]!
    expect(wake.status).toBe('queued_host')

    // Pretend the delivering pump crashed after claiming the lease and before the host accepted the message.
    store1.bridge.saveWake({ ...wake, status: 'delivering', attempts: 1, accepted_at: undefined, front_session_id: undefined,
      lease_owner: 'crashed-pump', lease_until: iso(BASE + 2_000), notice_revisions: wake.notice_revisions })
    store1.bridge.saveNotice({ ...notice(store1, 'ticket:t1:status')!, state: 'pending', must_wake: true })
    host.state.clear()
    host.calls.splice(0); host.hostMessages.splice(0)
    h2.setNow(BASE + 1_000)
    await h2.bridge.pump()
    expect(host.calls).toHaveLength(0)
    expect(wakes(store2)[0]!.status).toBe('delivering')

    // After the lease expires, the second connection claims and sends the same wake id.
    h2.setNow(BASE + 3_000)
    await h2.bridge.pump()
    expect(host.calls).toHaveLength(1)
    expect(host.calls[0]!.requestId).toBe(`flow:${wake.wake_id}`)
    expect(wakes(store2)[0]).toMatchObject({ status: 'queued_host', attempts: 2 })
    expect(wakes(store2)[0]!.lease_until).toBeUndefined()
    store1.close(); store2.close()
  })

  it('recovers front deletion/rebuild: unavailable keeps a scheduled wake with health, a new front id receives the digest', async () => {
    const h = bridgeHarness()
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '重建', at } })] }))
    append(h.store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '重建',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    h.host.setTarget(undefined)
    await h.bridge.pump()
    expect(h.host.calls).toHaveLength(0)
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled', attempts: 0, last_error: 'front_unavailable' })
    expect(h.board.all.front).toMatchObject({ state: 'error', detail: expect.stringContaining('front_unavailable') })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true })

    // Busy is not a failure: still no send, wake stays scheduled, health returns ready.
    h.host.setTarget({ sessionId: 'front-1', status: 'running' })
    await h.bridge.pump()
    expect(h.host.calls).toHaveLength(0)
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled', attempts: 0 })
    expect(wakes(h.store)[0]!.last_error).toBeUndefined()

    // A rebuilt window with a new session id receives the pending digest.
    h.host.setTarget({ sessionId: 'front-2', status: 'idle' })
    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(1)
    expect(h.host.hostMessages[0]).toMatchObject({ sessionId: 'front-2' })
    expect(wakes(h.store)[0]).toMatchObject({ status: 'queued_host', front_session_id: 'front-2', attempts: 1 })
    h.store.close()
  })

  it('serializes two pumps over the same SQLite file: the second waits while the first holds the delivering lease', async () => {
    const dbPath = join(directory, 'two-pumps.sqlite')
    const store1 = openStore(dbPath)
    const store2 = openStore(dbPath)
    const at = iso(BASE + 1)
    saveTicket(store1, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '并发', at } })] }))
    append(store1, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '并发',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    const shared = new Map<string, 'pending' | 'consumed'>()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const calls1: string[] = []; const calls2: string[] = []
    const b1 = new FrontBridge({
      store: store1, now: () => BASE, leaseMs: 2_000, queuedTimeoutMs: 5_000,
      adapter: {
        target: () => ({ sessionId: 'front-1', status: 'idle' }),
        async send(_target, input) {
          calls1.push(input.requestId); entered.resolve()
          await gate.promise
          if (!shared.has(input.requestId)) shared.set(input.requestId, 'pending')
          return 'accepted'
        },
        async messageState(_target, requestId) { return shared.get(requestId) ?? 'absent' },
      },
    })
    const b2 = new FrontBridge({
      store: store2, now: () => BASE, leaseMs: 2_000, queuedTimeoutMs: 5_000,
      adapter: {
        target: () => ({ sessionId: 'front-1', status: 'idle' }),
        async send(_target, input) { calls2.push(input.requestId); shared.set(input.requestId, 'pending'); return 'accepted' },
        async messageState(_target, requestId) { return shared.get(requestId) ?? 'absent' },
      },
    })
    const p1 = b1.pump()
    await entered.promise
    // While b1's host send is in flight, its wake is `delivering` with an unexpired SQLite lease: b2 must not send.
    await b2.pump()
    expect(calls1).toHaveLength(1)
    expect(calls2).toEqual([])
    expect(wakes(store1)[0]!.status).toBe('delivering')
    gate.resolve()
    await p1
    expect(calls1).toHaveLength(1)
    expect(calls2).toEqual([])
    expect(wakes(store2)[0]).toMatchObject({ status: 'queued_host', attempts: 1 })

    // Once the host message is consumed, the second connection observes it from the wake id alone and sends nothing.
    shared.set(calls1[0]!, 'consumed')
    await b2.pump()
    expect(calls2).toEqual([])
    expect(wakes(store2)[0]).toMatchObject({ status: 'consumed' })
    expect(notice(store2, 'ticket:t1:status')).toMatchObject({ state: 'consumed' })
  })

  it('treats an adapter busy answer at send time as no attempt: releases the wake without marking notices queued', async () => {
    const h = bridgeHarness()
    const at = iso(BASE + 1)
    saveTicket(h.store, ticket('t1', { assignments: [assignment('a1', { report: { state: 'blocked', summary: '忙', at } })] }))
    append(h.store, { event_id: 'blocked', kind: 'task.blocked', ticket_id: 't1', assignment_id: 'a1', state: 'blocked', title: '工单 t1', summary: '忙',
      wake: 'must', coalesce_key: 'ticket:t1:status', occurred_at: at, payload: { state: 'blocked' } })
    // target() reports idle, then the fresh send-time status check observes busy.
    h.host.setBehavior('busy')
    await h.bridge.pump()
    expect(h.host.hostMessages).toEqual([])
    expect(h.host.state.size).toBe(0)
    expect(wakes(h.store)[0]).toMatchObject({ status: 'scheduled', attempts: 0 })
    expect(notice(h.store, 'ticket:t1:status')).toMatchObject({ state: 'pending', must_wake: true, revision: 1 })

    h.host.setBehavior('accept')
    await h.bridge.pump()
    expect(h.host.hostMessages).toHaveLength(1)
    expect(wakes(h.store)[0]).toMatchObject({ status: 'queued_host', attempts: 1 })
  })
})
