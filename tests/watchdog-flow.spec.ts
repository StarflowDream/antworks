/**
 * Watchdog v1 through the real Store and FrontBridge: the Watchdog effect raises/resolves flow facts, the Bridge folds
 * them into one current notice per (ticket, rule), the digest carries the evidence and the literal suggestion, and a
 * resolved, recovered or ended ticket leaves no live/stale watchdog notice behind.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Watchdog } from '../src/app/watchdog.ts'
import { FRONT_CONSUMER, FrontBridge, noticeLiveness, type FrontBridgeAdapter, type FrontTarget } from '../src/app/front-bridge.ts'

let directory: string
let dbCounter = 0
const openStores = new Set<Store>()
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-watchdog-flow-')) })
afterEach(() => {
  for (const store of openStores) { try { store.close() } catch { /* already closed */ } }
  openStores.clear()
  rmSync(directory, { recursive: true, force: true })
})

const BASE = Date.parse('2026-12-20T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()

function assignment(id: string, fields: Partial<Assignment> = {}): Assignment {
  return { id, state: 'running', createdAt: iso(BASE), ...fields } as Assignment
}
function ticket(id: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    id, title: `工单 ${id}`, decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: iso(BASE), updatedAt: iso(BASE), origin: { triggerId: 'trg', triggerIds: ['trg'] }, ...fields,
  }
}

interface Harness {
  store: Store
  bridge: FrontBridge
  watchdog: Watchdog
  calls: { requestId: string; text: string }[]
  mode: { target: FrontTarget | undefined }
  state: Map<string, 'pending' | 'consumed'>
  advance(ms: number): void
  now(): number
}
function harness(): Harness {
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
  const bridge = new FrontBridge({
    store, adapter, health: new HealthBoard().claim('front', { state: 'ready', detail: '', at: iso(BASE) }), now: () => now, pollIntervalMs: 100_000,
  })
  const watchdog = new Watchdog({
    store, health: new HealthBoard().claim('watchdog', { state: 'ready', detail: '', at: iso(BASE) }), now: () => now,
    quiescence: async () => ({ checked_at: iso(now), quiet: false, pending: 0, tickets: [], unknown: [] }),
    configured: () => true, closing: () => false,
  })
  return { store, bridge, watchdog, calls, mode, state, advance(ms) { now += ms }, now() { return now } }
}

const raised = (store: Store): number => store.flow.listAfter(0, 1000).filter(fact => fact.kind === 'watchdog.raised').length
const resolved = (store: Store): number => store.flow.listAfter(0, 1000).filter(fact => fact.kind === 'watchdog.resolved').length
const watchdogNotice = (store: Store, rule: string, ticketId: string) => store.bridge.noticeByKey(FRONT_CONSUMER, `watchdog:${rule}:${ticketId}`)

describe('Watchdog v1 projection through FrontBridge', () => {
  it('folds one raised fact into one pending notice and delivers a digest with rule, evidence and suggestion', async () => {
    const h = harness()
    const badDelivery = ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } })
    h.store.tickets.save(badDelivery)
    expect(await h.watchdog.tick()).toMatchObject({ findings: 1, raised: 1, resolved: 0, active: 1 })
    expect(raised(h.store)).toBe(1)
    const fact = h.store.flow.listAfter(0, 100).find(item => item.kind === 'watchdog.raised')!
    expect(fact).toMatchObject({
      event_id: `watchdog:raised:delivery-error:t-del:${iso(BASE - 60_000)}`,
      kind: 'watchdog.raised', ticket_id: 't-del', wake: 'must', priority: 'normal',
      coalesce_key: 'watchdog:delivery-error:t-del', reason_code: 'delivery-error',
      payload: { rule: 'delivery-error', incident_key: `delivery-error:t-del:${iso(BASE - 60_000)}`,
        evidence: { state: 'delivery_failed', at: iso(BASE - 60_000), elapsedMs: 60_000, deliveryError: 'no such session' } },
      summary: expect.stringContaining('superagent_retry(ticket_id=t-del'),
    })
    expect(fact.summary).toContain('证据')

    await h.bridge.pump()
    const notice = watchdogNotice(h.store, 'delivery-error', 't-del')!
    expect(notice).toMatchObject({ topic_kind: 'watchdog', ticket_id: 't-del', state: 'queued', must_wake: true, priority: 'normal', revision: 1 })
    expect(notice.payload).toMatchObject({ rule: 'delivery-error', incident_key: `delivery-error:t-del:${iso(BASE - 60_000)}`, state: 'delivery_failed' })
    expect(h.calls).toHaveLength(1)
    const digest = h.calls[0]!.text
    expect(digest).toContain('Watchdog/delivery-error')
    expect(digest).toContain('证据：')
    expect(digest).toContain('deliveryError=no such session')
    expect(digest).toContain('建议')
    expect(digest).toContain('superagent_retry(ticket_id=t-del, expected_version=…)')
    expect(digest).toContain('需确认')
    expect(digest).toContain('topic=watchdog')
  })

  it('does not raise again on a repeated tick, and redelivers nothing once the wake was consumed', async () => {
    const h = harness()
    h.store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } }))
    await h.watchdog.tick()
    await h.bridge.pump()
    expect(h.calls).toHaveLength(1)
    const notice = watchdogNotice(h.store, 'delivery-error', 't-del')!
    h.state.set(`front-1:${h.calls[0]!.requestId}`, 'consumed')
    await h.bridge.pump()
    expect(watchdogNotice(h.store, 'delivery-error', 't-del')).toMatchObject({ state: 'consumed', revision: 1 })

    h.advance(60_000)
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 0, active: 1 })
    expect(raised(h.store)).toBe(1)
    await h.bridge.pump()
    expect(watchdogNotice(h.store, 'delivery-error', 't-del')!.revision).toBe(1)
    expect(h.calls).toHaveLength(1)
    expect(notice.notice_id).toBe(watchdogNotice(h.store, 'delivery-error', 't-del')!.notice_id)
  })

  it('resolves the notice and drops it from later digests when the incident disappears', async () => {
    const h = harness()
    h.store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } }))
    await h.watchdog.tick()
    await h.bridge.pump()
    expect(h.calls).toHaveLength(1)
    // Consume the delivered digest so only an unresolved notice could ever wake again.
    h.state.set(`front-1:${h.calls[0]!.requestId}`, 'consumed')
    await h.bridge.pump()
    h.mode.target = { sessionId: 'front-1', status: 'idle' }
    // A successful delivery clears ticket.delivery.
    h.store.tickets.save(ticket('t-del'))
    h.advance(60_000)
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 1, active: 0 })
    expect(resolved(h.store)).toBe(1)
    const fact = h.store.flow.listAfter(0, 100).find(item => item.kind === 'watchdog.resolved')!
    expect(fact).toMatchObject({
      event_id: `watchdog:resolved:delivery-error:t-del:${iso(BASE - 60_000)}`, kind: 'watchdog.resolved', ticket_id: 't-del',
      wake: 'quiet', priority: 'normal', coalesce_key: 'watchdog:delivery-error:t-del', supersedes: [`watchdog:raised:delivery-error:t-del:${iso(BASE - 60_000)}`],
      payload: { rule: 'delivery-error', incident_key: `delivery-error:t-del:${iso(BASE - 60_000)}` },
    })
    await h.bridge.fold()
    const notice = watchdogNotice(h.store, 'delivery-error', 't-del')!
    expect(notice).toMatchObject({ state: 'resolved', must_wake: false, revision: 2 })
    expect(noticeLiveness(h.store, notice)).toMatchObject({ live: false })
    await h.bridge.pump()
    expect(h.calls).toHaveLength(1)
    // A further tick neither raises the old incident nor resolves it twice.
    h.advance(60_000)
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 0, active: 0 })
    expect(resolved(h.store)).toBe(1)
  })

  it('invalidates a pending watchdog notice at once when its ticket ends, leaving no stale wake or live notice', async () => {
    const h = harness()
    h.store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } }))
    await h.watchdog.tick()
    await h.bridge.fold()
    expect(watchdogNotice(h.store, 'delivery-error', 't-del')).toMatchObject({ state: 'pending', must_wake: true })
    // A terminal task fact invalidates the pending watchdog notice of the same ticket, like a pending attention notice.
    h.store.flow.append({
      event_id: 'task:t-del:completed', kind: 'task.completed', occurred_at: iso(BASE), ticket_id: 't-del', state: 'completed', outcome: 'completed',
      wake: 'must', priority: 'normal', coalesce_key: 'ticket:t-del:status', payload: { outcome: 'completed' },
    })
    await h.bridge.fold()
    expect(watchdogNotice(h.store, 'delivery-error', 't-del')).toMatchObject({ state: 'resolved', must_wake: false, revision: 2 })
    expect(watchdogNotice(h.store, 'delivery-error', 't-del')!.payload.invalidated_reason).toBe('ticket_ended')
    await h.bridge.pump()
    expect(h.calls.every(call => !call.text.includes('Watchdog/delivery-error'))).toBe(true)
  })

  it('does not treat a watchdog notice as live just because the ticket is still open', async () => {
    const h = harness()
    h.store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } }))
    await h.watchdog.tick()
    await h.bridge.fold()
    // The delivery recovers before the next watchdog tick: the Bridge's own revalidation must retire the pointer.
    h.store.tickets.save(ticket('t-del'))
    await h.bridge.pump()
    const retired = watchdogNotice(h.store, 'delivery-error', 't-del')!
    expect(retired).toMatchObject({ state: 'resolved', must_wake: false })
    expect(retired.payload.invalidated_reason).toBe('delivery_recovered')
    expect(h.calls).toHaveLength(0)

    // Same for a ticket that ends without a terminal flow fact being folded first.
    const h2 = harness()
    h2.store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } }))
    await h2.watchdog.tick()
    await h2.bridge.fold()
    h2.store.tickets.save(ticket('t-del', { ended: { at: iso(BASE), by: 'human', outcome: 'stopped' } }))
    await h2.bridge.pump()
    expect(watchdogNotice(h2.store, 'delivery-error', 't-del')).toMatchObject({ state: 'resolved', must_wake: false, payload: expect.objectContaining({ invalidated_reason: 'ticket_ended' }) })
    expect(h2.calls).toHaveLength(0)
  })

  it('keeps one notice per (ticket, rule): a new delivery failure reopens the same row with a new revision', async () => {
    const h = harness()
    h.store.tickets.save(ticket('t-del', { delivery: { error: 'first failure', at: iso(BASE - 60_000) } }))
    await h.watchdog.tick()
    await h.bridge.fold()
    const first = watchdogNotice(h.store, 'delivery-error', 't-del')!
    h.store.tickets.save(ticket('t-del'))
    h.advance(60_000)
    await h.watchdog.tick()
    await h.bridge.fold()
    expect(watchdogNotice(h.store, 'delivery-error', 't-del')).toMatchObject({ state: 'resolved' })
    h.advance(60_000)
    h.store.tickets.save(ticket('t-del', { delivery: { error: 'second failure', at: iso(h.now()) } }))
    await h.watchdog.tick()
    await h.bridge.fold()
    const reopened = watchdogNotice(h.store, 'delivery-error', 't-del')!
    expect(reopened.notice_id).toBe(first.notice_id)
    expect(reopened).toMatchObject({ state: 'pending', must_wake: true })
    expect(reopened.revision).toBeGreaterThan(first.revision)
    expect(reopened.payload).toMatchObject({ rule: 'delivery-error', incident_key: `delivery-error:t-del:${iso(h.now())}` })
    expect(reopened.resolved_at).toBeUndefined()
    expect(raised(h.store)).toBe(2)
  })
})
