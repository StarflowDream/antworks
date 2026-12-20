/**
 * Watchdog effect (src/app/watchdog.ts): periodic read-only tick with injectable clock/interval, idempotent
 * watchdog.raised / watchdog.resolved facts, error isolation (health error, no half-written facts), and the v1 red line:
 * nothing but flow facts is ever written — no TaskService command, outbox, retry, stop or setting.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Watchdog, type WatchdogHost } from '../src/app/watchdog.ts'
import type { QuiescenceView } from '../src/executor/dsh.ts'

let directory: string
let dbCounter = 0
const openStores = new Set<Store>()
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-watchdog-effect-')) })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const store of openStores) { try { store.close() } catch { /* already closed */ } }
  openStores.clear()
  rmSync(directory, { recursive: true, force: true })
})

const BASE = Date.parse('2026-12-20T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()

function openStore(): Store {
  const store = new Store(join(directory, `db-${++dbCounter}.sqlite`))
  openStores.add(store)
  return store
}
function ticket(id: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    id, title: `工单 ${id}`, decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: iso(BASE), updatedAt: iso(BASE), origin: { triggerId: 'trg', triggerIds: ['trg'] }, ...fields,
  }
}
function effect(store: Store, overrides: Partial<WatchdogHost> = {}) {
  const health = new HealthBoard().claim('watchdog', { state: 'starting', detail: '', at: iso(BASE) })
  let now = BASE
  const quiescence = vi.fn(async (): Promise<QuiescenceView> => ({ checked_at: iso(now), quiet: false, pending: 0, tickets: [], unknown: [] }))
  const watchdog = new Watchdog({ store, health, quiescence, configured: () => true, closing: () => false, now: () => now, intervalMs: 1000, ...overrides })
  return { watchdog, health, quiescence, advance(ms: number) { now += ms } }
}
const facts = (store: Store, kind: string) => store.flow.listAfter(0, 1000).filter(fact => fact.kind === kind)
const count = (store: Store, table: string): number => Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)

describe('Watchdog effect', () => {
  it('starts a periodic tick, stops it cleanly, and never starts again once stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const store = openStore()
    // A running Assignment is the only case that asks quiescence; without it a tick does not touch the Executor at all.
    store.tickets.save(ticket('t-run', { assignments: [{ id: 'a1', state: 'running', createdAt: iso(BASE - 60_000) }] }))
    const { watchdog, quiescence } = effect(store)
    watchdog.start()
    watchdog.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(quiescence).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(quiescence).toHaveBeenCalledTimes(3)
    await watchdog.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(quiescence).toHaveBeenCalledTimes(3)
    watchdog.start()
    await vi.advanceTimersByTimeAsync(5000)
    expect(quiescence).toHaveBeenCalledTimes(3)
  })

  it('raises once per incident, resolves when it clears, and ignores repeated ticks on unchanged evidence', async () => {
    const store = openStore()
    const { watchdog, health } = effect(store)
    const at = iso(BASE - 60_000)
    store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at } }))
    expect(await watchdog.tick()).toMatchObject({ findings: 1, raised: 1, resolved: 0, active: 1 })
    expect(health.get()).toMatchObject({ state: 'ready', detail: expect.stringContaining('last tick') })
    const raised = facts(store, 'watchdog.raised')
    expect(raised).toHaveLength(1)
    expect(raised[0]).toMatchObject({
      event_id: `watchdog:raised:delivery-error:t-del:${at}`, kind: 'watchdog.raised', ticket_id: 't-del', wake: 'must', priority: 'normal',
      coalesce_key: 'watchdog:delivery-error:t-del', state: 'delivery_failed', title: '工单 t-del',
      payload: { rule: 'delivery-error', evidence: { state: 'delivery_failed', at, elapsedMs: 60_000, deliveryError: 'no such session' },
        suggestion: expect.stringContaining('superagent_retry') },
    })
    expect(raised[0]!.summary).toContain('[watchdog/delivery-error]')
    expect(raised[0]!.summary).toContain('证据')
    expect(raised[0]!.summary).toContain('superagent_retry(ticket_id=t-del, expected_version=…)')
    expect(raised[0]!.summary!.length).toBeLessThanOrEqual(1000)

    // The same evidence one tick later: no new fact and no new event.
    expect(await watchdog.tick()).toMatchObject({ findings: 1, raised: 0, resolved: 0, active: 1 })
    expect(facts(store, 'watchdog.raised')).toHaveLength(1)

    // The delivery recovers: one quiet resolved fact superseding the raised one; a third tick writes nothing.
    store.tickets.save(ticket('t-del'))
    expect(await watchdog.tick()).toMatchObject({ findings: 0, raised: 0, resolved: 1, active: 0 })
    const resolved = facts(store, 'watchdog.resolved')
    expect(resolved).toHaveLength(1)
    expect(resolved[0]).toMatchObject({
      event_id: `watchdog:resolved:delivery-error:t-del:${at}`, kind: 'watchdog.resolved', ticket_id: 't-del', wake: 'quiet', priority: 'normal',
      coalesce_key: 'watchdog:delivery-error:t-del', supersedes: [`watchdog:raised:delivery-error:t-del:${at}`],
      payload: { rule: 'delivery-error', incident_key: `delivery-error:t-del:${at}` },
    })
    expect(await watchdog.tick()).toMatchObject({ findings: 0, raised: 0, resolved: 0, active: 0 })
    expect(facts(store, 'watchdog.resolved')).toHaveLength(1)
  })

  it('reports worker-lost through the read-only quiescence snapshot only when nothing is pending', async () => {
    const store = openStore()
    const running = { id: 'a1', state: 'running' as const, createdAt: iso(BASE - 600_000), startedAt: iso(BASE - 300_000) }
    store.tickets.save(ticket('t-lost', { assignments: [running] }))
    const health = new HealthBoard().claim('watchdog', { state: 'ready', detail: '', at: iso(BASE) })
    const view = (patch: Record<string, unknown> = {}): QuiescenceView => ({
      checked_at: iso(BASE), quiet: false, pending: 0, unknown: [],
      tickets: [{ ticket_id: 't-lost', exists: true, ended: false, agent: 'missing', stopping: false, settling: false, starting: false, resuming: false,
        pending_effects: [], jobs: [], subagents: [], unknown: [], quiet: false, pending: ['not_ended'], ...patch }],
    } as QuiescenceView)
    const pending = effect(store, { quiescence: vi.fn(async () => view({ pending_effects: ['launch:a1'] })) })
    await pending.watchdog.tick()
    expect(facts(store, 'watchdog.raised')).toHaveLength(0)
    const missing = effect(store, { health, quiescence: vi.fn(async () => view()) })
    expect(await missing.watchdog.tick()).toMatchObject({ raised: 1, active: 1 })
    expect(facts(store, 'watchdog.raised')[0]).toMatchObject({
      event_id: `watchdog:raised:worker-lost:t-lost:a1:${iso(BASE - 300_000)}`, kind: 'watchdog.raised', wake: 'must', priority: 'normal',
      assignment_id: 'a1', state: 'running', coalesce_key: 'watchdog:worker-lost:t-lost',
      payload: { rule: 'worker-lost', evidence: { state: 'running', at: iso(BASE - 300_000), elapsedMs: 300_000, assignmentId: 'a1', agent: 'missing', checkedAt: iso(BASE) } },
    })
    // Only the two raised/resolved kinds and no other domain or bridge table was written.
    expect(store.flow.listAfter(0, 1000).map(fact => fact.kind)).toEqual(['watchdog.raised'])
    for (const table of ['command', 'outbox', 'effect', 'notice', 'wake']) expect(count(store, table)).toBe(0)
    expect(store.tickets.get('t-lost')!.assignments).toEqual([running])
  })

  it('on a failing tick records only health=error and rolls back every fact of that tick (no half-written state)', async () => {
    const store = openStore()
    const { watchdog, health } = effect(store)
    store.tickets.save(ticket('t-a', { delivery: { error: 'A failed', at: iso(BASE - 60_000) } }))
    store.tickets.save(ticket('t-b', { delivery: { error: 'B failed', at: iso(BASE - 60_000) } }))
    const original = store.flow.append.bind(store.flow)
    let calls = 0
    const spy = vi.spyOn(store.flow, 'append').mockImplementation(input => {
      calls++
      if (calls === 2) throw new Error('disk full while writing flow')
      return original(input)
    })
    const failed = await watchdog.tick()
    expect(failed).toMatchObject({ raised: 0, resolved: 0, active: 0, error: 'disk full while writing flow' })
    expect(health.get()).toMatchObject({ state: 'error', detail: expect.stringContaining('Watchdog tick failed: disk full while writing flow') })
    expect(health.get()!.detail).toContain('last tick')
    expect(facts(store, 'watchdog.raised')).toHaveLength(0)
    spy.mockRestore()

    // The next tick retries from clean state and raises both incidents; a success clears the health error.
    const recovered = await watchdog.tick()
    expect(recovered).toMatchObject({ findings: 2, raised: 2, active: 2 })
    expect(recovered.error).toBeUndefined()
    expect(facts(store, 'watchdog.raised')).toHaveLength(2)
    expect(health.get()).toMatchObject({ state: 'ready', detail: expect.stringContaining('last tick') })
  })

  it('keeps the previous active incidents and health untouched when the quiescence snapshot itself rejects', async () => {
    const store = openStore()
    const deliveries = { delivery: { error: 'A failed', at: iso(BASE - 60_000) } }
    const running = [{ id: 'a1', state: 'running' as const, createdAt: iso(BASE - 600_000) }]
    store.tickets.save(ticket('t-a', { ...deliveries, assignments: running }))
    let fail = false
    const h = effect(store, { quiescence: vi.fn(async (): Promise<QuiescenceView> => {
      if (fail) throw new Error('snapshot unavailable')
      return { checked_at: iso(BASE), quiet: false, pending: 0, tickets: [], unknown: [] }
    }) })
    await h.watchdog.tick()
    expect(facts(store, 'watchdog.raised')).toHaveLength(1)
    store.tickets.save(ticket('t-a', { assignments: running }))
    fail = true
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 0, active: 1, error: 'snapshot unavailable' })
    expect(h.health.get()!.state).toBe('error')
    expect(facts(store, 'watchdog.resolved')).toHaveLength(0)
    // The incident was still active on the failed tick, so the next successful tick resolves it once.
    fail = false
    expect(await h.watchdog.tick()).toMatchObject({ resolved: 1, active: 0 })
    expect(facts(store, 'watchdog.resolved')).toHaveLength(1)
  })

  it('skips quietly when unconfigured or closing, and neither raises nor resolves while paused', async () => {
    const store = openStore()
    store.tickets.save(ticket('t-del', { delivery: { error: 'no such session', at: iso(BASE - 60_000) } }))
    let configured = false
    let closing = false
    const h = effect(store, { configured: () => configured, closing: () => closing })
    expect(await h.watchdog.tick()).toMatchObject({ skipped: 'not_configured', raised: 0, resolved: 0, active: 0 })
    expect(h.quiescence).not.toHaveBeenCalled()
    configured = true
    closing = true
    expect(await h.watchdog.tick()).toMatchObject({ skipped: 'closing', raised: 0, resolved: 0, active: 0 })
    expect(h.quiescence).not.toHaveBeenCalled()
    closing = false
    expect(await h.watchdog.tick()).toMatchObject({ raised: 1, active: 1 })

    // Global pause: no finding, but the active incident is kept (not resolved) so resuming does not lose it.
    store.saveSettings({ ...store.settings(), paused: true })
    expect(await h.watchdog.tick()).toMatchObject({ skipped: 'paused', raised: 0, resolved: 0, active: 1 })
    expect(h.health.get()).toMatchObject({ state: 'paused', detail: expect.stringContaining('last tick') })
    expect(facts(store, 'watchdog.resolved')).toHaveLength(0)
    store.saveSettings({ ...store.settings(), paused: false })
    expect(await h.watchdog.tick()).toMatchObject({ raised: 0, resolved: 0, active: 1 })
    expect(h.health.get()!.state).toBe('ready')
    expect(facts(store, 'watchdog.raised')).toHaveLength(1)
  })
})
