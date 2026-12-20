/**
 * Watchdog v2 through the real Store and FrontBridge: the three new observer rules raise once, fold into a watchdog
 * notice with rule/evidence/suggestion, deliver a digest, resolve when the condition clears, and never write anything
 * but flow facts from the Watchdog side (observation only, zero automated recovery).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Assignment, QuestionRecord, Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Watchdog } from '../src/app/watchdog.ts'
import { FRONT_CONSUMER, FrontBridge, noticeLiveness, type FrontBridgeAdapter, type FrontTarget } from '../src/app/front-bridge.ts'
import type { QuiescenceView } from '../src/executor/dsh.ts'

let directory: string
let dbCounter = 0
const openStores = new Set<Store>()
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-watchdog-v2-flow-')) })
afterEach(() => {
  for (const store of openStores) { try { store.close() } catch { /* already closed */ } }
  openStores.clear()
  rmSync(directory, { recursive: true, force: true })
})

const BASE = Date.parse('2026-12-20T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()
const minutes = (n: number): number => n * 60_000

function ticket(id: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    id, title: `工单 ${id}`, decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: iso(BASE - minutes(120)), updatedAt: iso(BASE - minutes(60)), origin: { triggerId: 'trg', triggerIds: ['trg'] }, ...fields,
  }
}
const assignment = (id: string, fields: Partial<Assignment> = {}): Assignment =>
  ({ id, state: 'running', createdAt: iso(BASE - minutes(60)), ...fields })
const failed = (id: string, at: number, summary = '测试失败'): Assignment =>
  assignment(id, { state: 'ended', endedAt: iso(at), report: { state: 'failed', summary, at: iso(at) } })
const question = (patch: Partial<QuestionRecord> = {}): QuestionRecord => ({
  question_id: 'q1', ticket_id: 't-q', text: '要改名吗？', version: 1, status: 'open', asked_at: iso(BASE - minutes(45)), ...patch,
})

interface Harness {
  store: Store
  bridge: FrontBridge
  watchdog: Watchdog
  calls: { requestId: string; text: string }[]
  state: Map<string, 'pending' | 'consumed'>
  advance(ms: number): void
  now(): number
}
function harness(quiescence?: () => Promise<QuiescenceView>): Harness {
  const store = new Store(join(directory, `db-${++dbCounter}.sqlite`))
  openStores.add(store)
  let now = BASE
  const calls: { requestId: string; text: string }[] = []
  const state = new Map<string, 'pending' | 'consumed'>()
  const mode: { target: FrontTarget | undefined } = { target: { sessionId: 'front-1', status: 'idle' } }
  const adapter: FrontBridgeAdapter = {
    target: () => mode.target,
    async send(to, input) {
      calls.push({ requestId: input.requestId, text: input.text })
      const key = `${to.sessionId}:${input.requestId}`
      if (!state.has(key)) state.set(key, 'pending')
      return 'accepted'
    },
    async messageState(to, requestId) { return state.get(`${to.sessionId}:${requestId}`) ?? 'absent' },
  }
  const bridge = new FrontBridge({ store, adapter, health: new HealthBoard().claim('front', { state: 'ready', detail: '', at: iso(BASE) }), now: () => now, pollIntervalMs: 100_000 })
  const watchdog = new Watchdog({
    store, health: new HealthBoard().claim('watchdog', { state: 'ready', detail: '', at: iso(BASE) }), now: () => now,
    quiescence: quiescence ?? (async () => ({ checked_at: iso(now), quiet: false, pending: 0, tickets: [], unknown: [] })),
    configured: () => true, closing: () => false,
  })
  return { store, bridge, watchdog, calls, state, advance(ms) { now += ms }, now() { return now } }
}
const facts = (store: Store, kind: string) => store.flow.listAfter(0, 5000).filter(fact => fact.kind === kind)
const watchdogNotice = (store: Store, rule: string, ticketId: string) => store.bridge.noticeByKey(FRONT_CONSUMER, `watchdog:${rule}:${ticketId}`)
const count = (store: Store, table: string): number => Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)

describe('Watchdog v2 flow', () => {
  it('raises progress-stalled for an idle worker once, delivers a digest, and resolves when the worker runs again', async () => {
    let agent: 'idle' | 'running' = 'idle'
    const check = vi.fn(async () => ({
      checked_at: iso(BASE), quiet: false, pending: 0, unknown: [],
      tickets: [{ ticket_id: 't-stall', exists: true, ended: false, agent, stopping: false, settling: false, starting: false, resuming: false,
        pending_effects: [], jobs: [], subagents: [], unknown: [], quiet: false, pending: [] }],
    }))
    const h = harness(check)
    const reportAt = iso(BASE - minutes(20))
    h.store.tickets.save(ticket('t-stall', { assignments: [assignment('a-run', { createdAt: iso(BASE - minutes(60)), startedAt: iso(BASE - minutes(55)), report: { state: 'progress', summary: '做到一半', at: reportAt } })] }))
    expect(await h.watchdog.tick()).toMatchObject({ findings: 1, raised: 1, resolved: 0, active: 1 })
    const raised = facts(h.store, 'watchdog.raised')
    expect(raised).toHaveLength(1)
    expect(raised[0]).toMatchObject({
      event_id: `watchdog:raised:progress-stalled:t-stall:a-run:${reportAt}`, ticket_id: 't-stall', wake: 'must', priority: 'normal',
      coalesce_key: 'watchdog:progress-stalled:t-stall', state: 'progress', reason_code: 'progress-stalled',
      payload: { rule: 'progress-stalled', evidence: { state: 'progress', at: reportAt, elapsedMs: minutes(20), assignmentId: 'a-run', agent: 'idle', reportState: 'progress', checkedAt: iso(BASE) } },
    })
    expect(raised[0]!.summary).toContain('[watchdog/progress-stalled]')
    expect(raised[0]!.summary).toContain('agent=idle')
    expect(raised[0]!.summary).toContain('已持续=1200s')
    expect(raised[0]!.summary!.length).toBeLessThanOrEqual(1000)
    // Watchdog wrote only its facts; no command, outbox, notice (FrontBridge writes notices) or ticket mutation happened.
    expect(count(h.store, 'notice')).toBe(0)
    for (const table of ['command', 'outbox', 'effect', 'wake']) expect(count(h.store, table)).toBe(0)
    expect(h.store.tickets.get('t-stall')!.assignments[0]!.state).toBe('running')

    // Same evidence next tick: no new fact.
    expect(await h.watchdog.tick()).toMatchObject({ findings: 1, raised: 0, resolved: 0 })
    expect(facts(h.store, 'watchdog.raised')).toHaveLength(1)

    // FrontBridge folds one pending notice and delivers it once as a digest line (state becomes queued once handed off).
    await h.bridge.fold()
    const notice = watchdogNotice(h.store, 'progress-stalled', 't-stall')!
    expect(notice).toMatchObject({ state: 'pending', must_wake: true, topic_kind: 'watchdog', payload: { rule: 'progress-stalled', kind: 'watchdog.raised' } })
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: true })
    await h.bridge.pump()
    expect(watchdogNotice(h.store, 'progress-stalled', 't-stall')).toMatchObject({ state: 'queued' })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.text).toContain('Watchdog/progress-stalled')
    expect(h.calls[0]!.text).toContain('agent=idle')
    await h.bridge.fold(); await h.bridge.pump()
    expect(h.calls).toHaveLength(1)

    // The worker runs again: the condition clears, the old incident resolves quietly and the notice is retired.
    agent = 'running'
    expect(await h.watchdog.tick()).toMatchObject({ findings: 0, raised: 0, resolved: 1, active: 0 })
    expect(facts(h.store, 'watchdog.resolved')[0]).toMatchObject({
      event_id: `watchdog:resolved:progress-stalled:t-stall:a-run:${reportAt}`, supersedes: [`watchdog:raised:progress-stalled:t-stall:a-run:${reportAt}`], wake: 'quiet',
    })
    await h.bridge.fold(); await h.bridge.pump()
    expect(watchdogNotice(h.store, 'progress-stalled', 't-stall')).toMatchObject({ state: 'resolved', must_wake: false })
    expect(h.calls).toHaveLength(1)

  })

  it('a progress-stalled notice is not live once the ticket gets a parked report or new activity', async () => {
    const h = harness()
    const reportAt = iso(BASE - minutes(20))
    h.store.tickets.save(ticket('t-stall', { assignments: [assignment('a-run', { report: { state: 'progress', summary: 'x', at: reportAt } })] }))
    // Synthesize the notice exactly as foldWatchdogRaised would (no quiescence snapshot here, so raise through the flow fact).
    h.store.flow.append({
      event_id: `watchdog:raised:progress-stalled:t-stall:a-run:${reportAt}`, kind: 'watchdog.raised', occurred_at: iso(BASE), ticket_id: 't-stall',
      state: 'progress', wake: 'must', priority: 'normal', coalesce_key: 'watchdog:progress-stalled:t-stall', reason_code: 'progress-stalled',
      payload: { rule: 'progress-stalled', incident_key: `progress-stalled:t-stall:a-run:${reportAt}`, evidence: { state: 'progress', at: reportAt, assignmentId: 'a-run', agent: 'idle' } },
    })
    await h.bridge.fold()
    const notice = watchdogNotice(h.store, 'progress-stalled', 't-stall')!
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: true })
    // New input delivery after the evidence timestamp is progress, not silence.
    h.store.tickets.save(ticket('t-stall', { assignments: [assignment('a-run', { report: { state: 'progress', summary: 'x', at: reportAt }, deliveredAt: iso(BASE - minutes(1)) })] }))
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: false, nextState: 'resolved', reason: 'activity_changed' })
    // A parked report also means the worker is no longer silently running.
    h.store.tickets.save(ticket('t-stall', { assignments: [assignment('a-run', { report: { state: 'ready', summary: 'done', at: iso(BASE - minutes(1)) } })] }))
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: false, nextState: 'resolved', reason: 'report_changed' })
    // A new Assignment retires the pointer too.
    h.store.tickets.save(ticket('t-stall', { assignments: [assignment('a-run', { report: { state: 'progress', summary: 'x', at: reportAt } }), assignment('a2', {})] }))
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: false, reason: 'assignment_changed' })
  })

  it('raises repeated-failure once at the threshold, reopens on the next failure, and resolves when the latest report recovers', async () => {
    const h = harness()
    h.store.tickets.save(ticket('t-rep', { assignments: [failed('a1', BASE - minutes(30)), failed('a2', BASE - minutes(20)), failed('a3', BASE - minutes(2), '第三次失败')] }))
    expect(await h.watchdog.tick()).toMatchObject({ raised: 1, resolved: 0, active: 1 })
    const first = facts(h.store, 'watchdog.raised')
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ reason_code: 'repeated-failure', coalesce_key: 'watchdog:repeated-failure:t-rep', ticket_id: 't-rep', assignment_id: 'a3' })
    expect(first[0]!.summary).toContain('[watchdog/repeated-failure]')
    expect(first[0]!.summary).toContain('失败次数=3')
    expect(first[0]!.summary).toContain('连续 3 次报 failed')
    const incident3 = first[0]!.payload!.incident_key as string
    expect(incident3).toBe(`repeated-failure:t-rep:a3:${iso(BASE - minutes(2))}:3`)
    await h.bridge.fold()
    expect(watchdogNotice(h.store, 'repeated-failure', 't-rep')).toMatchObject({ state: 'pending', payload: { rule: 'repeated-failure', incident_key: incident3 } })
    await h.bridge.pump()
    expect(watchdogNotice(h.store, 'repeated-failure', 't-rep')).toMatchObject({ state: 'queued' })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.text).toContain('Watchdog/repeated-failure')

    // A fourth failure: a new incident is raised (new revision/incident_key) and the third incident resolves in the same tick.
    h.advance(minutes(1))
    h.store.tickets.save(ticket('t-rep', { assignments: [failed('a1', BASE - minutes(30)), failed('a2', BASE - minutes(20)), failed('a3', BASE - minutes(2), '第三次失败'), failed('a4', h.now(), '第四次失败')] }))
    expect(await h.watchdog.tick()).toMatchObject({ raised: 1, resolved: 1, active: 1 })
    const raised = facts(h.store, 'watchdog.raised')
    expect(raised).toHaveLength(2)
    expect(raised[1]!.payload!.incident_key).toContain(':4')
    expect(raised[1]!.summary).toContain('失败次数=4')
    expect(facts(h.store, 'watchdog.resolved')).toHaveLength(1)
    await h.bridge.fold()
    const reopened = watchdogNotice(h.store, 'repeated-failure', 't-rep')!
    expect(reopened).toMatchObject({ state: 'pending', must_wake: true, revision: 2 })
    expect(reopened.payload.incident_key).toBe(raised[1]!.payload!.incident_key)
    await h.bridge.pump()
    expect(h.calls).toHaveLength(2)

    // Recovery: latest report stops being failed → the active incident resolves and the notice retires.
    h.advance(minutes(1))
    const list = h.store.tickets.get('t-rep')!.assignments.slice(0, 3).concat(assignment('a4', { report: { state: 'progress', summary: '重试中', at: iso(h.now()) } }))
    h.store.tickets.save(ticket('t-rep', { assignments: list }))
    expect(await h.watchdog.tick()).toMatchObject({ findings: 0, resolved: 1, active: 0 })
    await h.bridge.fold(); await h.bridge.pump()
    expect(watchdogNotice(h.store, 'repeated-failure', 't-rep')).toMatchObject({ state: 'resolved', must_wake: false })
    expect(noticeLiveness(h.store, watchdogNotice(h.store, 'repeated-failure', 't-rep')!)).toMatchObject({ live: false })
    expect(h.calls).toHaveLength(2)
  })

  it('raises one question-reminder only while the Question stays open, then resolves it when answered without ever answering itself', async () => {
    const h = harness()
    const open = question()
    h.store.questions.save(open)
    h.store.tickets.save(ticket('t-q', { title: '改名任务', attention: { id: 'q1', question: '要改名吗？' } }))
    expect(await h.watchdog.tick()).toMatchObject({ raised: 1, resolved: 0, active: 1 })
    const raised = facts(h.store, 'watchdog.raised')
    expect(raised).toHaveLength(1)
    expect(raised[0]).toMatchObject({
      event_id: 'watchdog:raised:question-reminder:t-q:q1', ticket_id: 't-q', wake: 'must', coalesce_key: 'watchdog:question-reminder:t-q', reason_code: 'question-reminder',
      payload: { rule: 'question-reminder', evidence: { state: 'open', at: open.asked_at, elapsedMs: minutes(45), questionId: 'q1' } },
    })
    expect(raised[0]!.summary).toContain('已等待 45 分钟')
    expect(raised[0]!.summary).toContain('只提醒一次')
    await h.bridge.fold()
    const notice = watchdogNotice(h.store, 'question-reminder', 't-q')!
    expect(notice).toMatchObject({ state: 'pending', payload: { rule: 'question-reminder' } })
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: true })
    await h.bridge.pump()
    expect(watchdogNotice(h.store, 'question-reminder', 't-q')).toMatchObject({ state: 'queued' })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.text).toContain('Watchdog/question-reminder')
    // The front window consumed the digest; later ticks must not wake it again for the same reminder.
    h.state.set(`front-1:${h.calls[0]!.requestId}`, 'consumed')
    // Next ticks: no second reminder for the same Question, however long it stays open.
    h.advance(minutes(60))
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 0, active: 1 })
    expect(facts(h.store, 'watchdog.raised')).toHaveLength(1)
    await h.bridge.fold(); await h.bridge.pump()
    expect(h.calls).toHaveLength(1)
    // Nothing answered the question on the Watchdog's behalf.
    expect(h.store.questions.get('q1')).toMatchObject({ status: 'open', version: 1 })
    expect(count(h.store, 'command')).toBe(0)

    // The person answers (answer delivery pending): the reminder is resolved, the question is no longer reminded.
    h.store.questions.save(question({ status: 'answered_pending_delivery', answered_at: iso(h.now()) }))
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: false, nextState: 'resolved', reason: 'question_answered' })
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 1, active: 0 })
    await h.bridge.fold(); await h.bridge.pump()
    expect(watchdogNotice(h.store, 'question-reminder', 't-q')).toMatchObject({ state: 'resolved', must_wake: false })
    expect(h.calls).toHaveLength(1)
    expect(facts(h.store, 'watchdog.raised')).toHaveLength(1)
  })
})
