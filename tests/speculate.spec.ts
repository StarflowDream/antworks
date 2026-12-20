/**
 * rb-speculate v1 (src/app/speculate.ts): the pure trigger predicate, KV-only job lifecycle (launch/draft, TTL expiry,
 * useful-on-accept, restart recovery), daily quota, concurrency, timeout/cancel, failure health + breaker, paused /
 * unconfigured / closing skips, cursor seeding (no historical backfill), the deterministic read-only prefetch runner,
 * and the panel-only settings block + `superagent_status.speculate` visibility.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Decision, Thread, Ticket, Trigger } from '../src/core/index.ts'
import { threadKey, UserError } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, policyVersion, type Settings } from '../src/policy.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { Commands } from '../src/infra/commands.ts'
import {
  SPECULATE_DRAFT_MAX_BYTES, SPECULATE_MAX_FAILURES, Speculator, prefetchRunner, speculateCandidate,
  type SpeculateJob, type SpeculateJobInput, type SpeculatorHost, type SpeculatorRunner,
} from '../src/app/speculate.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'

const BASE = Date.parse('2026-12-20T04:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()
const DEFAULTS = { enabled: false, rules: [], sources: [], maxPerDay: 5, maxConcurrent: 1, timeoutSeconds: 90 }

let directory: string
let dbCounter = 0
let h: Host | undefined
const stores = new Set<Store>()
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-speculate-')) })
afterEach(async () => {
  await h?.stop(); h = undefined
  vi.useRealTimers(); vi.restoreAllMocks()
  for (const store of stores) { try { store.close() } catch { /* already closed */ } }
  stores.clear()
  rmSync(directory, { recursive: true, force: true })
})
function openStore(): Store {
  const store = new Store(join(directory, `db-${++dbCounter}.sqlite`))
  stores.add(store)
  return store
}
function configure(store: Store, patch: Partial<Settings['speculate']> = {}, mode: 'observe' | 'auto' | 'off' = 'observe'): void {
  const current = store.settings()
  store.saveSettings({ ...current, eval: { ...current.eval, mode },
    speculate: { ...current.speculate, enabled: true, rules: ['copy'], sources: ['local'], ...patch } })
}
function trigger(id: string, text = '把副标题改成“浏览网页”', at = iso(BASE), threadId = 't1'): Trigger {
  return { id, source: 'local', threads: [{ source: 'local', id: threadId }], actor: { source: 'local', id: 'u1' }, human: true, at, text, meta: {} }
}
function saveTrigger(store: Store, value: Trigger): void {
  store.triggers.save(value)
  const key = threadKey(value.threads[0]!)
  const thread: Thread = store.threads.get(key) ?? { key, ref: value.threads[0]!, createdAt: value.at, subscriptions: [], correlated: [], pending: [], meta: {} }
  store.threads.save(thread)
}
function wouldAccept(id: string, triggerId: string, overrides: Partial<Decision> = {}, thread = 'local:t1'): Decision {
  return { id, evalId: `eval-${id}`, threadKey: thread, triggerIds: [triggerId], policyVersion: 'policy-test', at: iso(BASE), kind: 'ignore',
    reason: [{ code: 'observed', values: { text: 'copy change' } }], strength: 'inferred',
    audit: { matches: [{ rule_id: 'copy', reason: 'copy fix' }],
      rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy fix' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
      direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'quoted' },
      intent_evidence: 'quoted', would_accept: true, proposal: { title: '改副标题', scope: '把副标题改成“浏览网页”' } }, ...overrides }
}
/** Saves a local trigger, its thread and a would-accept ignore Decision (all after the Speculator seeded its cursor). */
function record(store: Store, decisionId: string, triggerId: string, overrides: Partial<Decision> = {}, text?: string): Decision {
  const value = trigger(triggerId, text)
  saveTrigger(store, value)
  const decision = wouldAccept(decisionId, triggerId, overrides)
  store.decisions.save(decision)
  return decision
}
function setup(store: Store, runner: SpeculatorRunner = async () => ({ draft: '预备简报', files: [] }), overrides: Partial<SpeculatorHost> = {}) {
  const health = new HealthBoard().claim('speculate', { state: 'starting', detail: '', at: iso(BASE) })
  const clock = { now: BASE }
  const speculator = new Speculator({ store, health, runner, configured: () => true, closing: () => false, now: () => clock.now,
    intervalMs: 1000, ttlMs: 60_000, ...overrides })
  return { speculator, health, clock, advance(ms: number) { clock.now += ms } }
}
function controlledRunner() {
  const calls: { job: SpeculateJobInput; signal: AbortSignal; resolve: (value: { draft: string; files?: string[] }) => void
    reject: (error: unknown) => void }[] = []
  const runner: SpeculatorRunner = (job, { signal }) => new Promise((resolve, reject) => { calls.push({ job, signal, resolve, reject }) })
  return { runner, calls }
}
const count = (store: Store, table: string): number => Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
const job = (store: Store, decisionId: string): SpeculateJob | undefined => store.get(KV.speculate.job(decisionId))
const cfg = (speculate: Partial<Settings['speculate']> = {}, extra: Record<string, unknown> = {}) =>
  SettingsSchema.parse({ eval: { mode: 'observe' }, speculate: { enabled: true, rules: ['copy'], sources: ['local'], ...speculate }, ...extra })

describe('speculateCandidate predicate (strict v1)', () => {
  it('fires for a single-trigger observed would-accept whose matched rule and source are whitelisted and enabled', () => {
    const settings = cfg()
    expect(speculateCandidate(wouldAccept('dec-1', 'trg-1'), trigger('trg-1'), settings)).toMatchObject({
      decisionId: 'dec-1', triggerId: 'trg-1', threadKey: 'local:t1', ruleId: 'copy', source: 'local', title: '改副标题',
      proposal: { title: '改副标题', scope: '把副标题改成“浏览网页”' },
    })
  })
  it('does not fire for non-ignore, missing would_accept, multiple triggers, unmatched rules, non-whitelisted/disabled rules, other sources, non-observe modes or disabled settings', () => {
    const settings = cfg(), t = trigger('trg-1'), d = wouldAccept('dec-1', 'trg-1')
    expect(speculateCandidate({ ...d, kind: 'accept' }, t, settings)).toBeUndefined()
    expect(speculateCandidate({ ...d, kind: 'unavailable' }, t, settings)).toBeUndefined()
    expect(speculateCandidate({ ...d, audit: { ...d.audit, would_accept: false } }, t, settings)).toBeUndefined()
    expect(speculateCandidate({ ...d, audit: undefined }, t, settings)).toBeUndefined()
    expect(speculateCandidate({ ...d, triggerIds: ['trg-1', 'trg-2'] }, t, settings)).toBeUndefined()
    expect(speculateCandidate({ ...d, audit: { ...d.audit, matches: [] } }, t, settings)).toBeUndefined()
    // A matched rule outside the whitelist (even when another matched rule is whitelisted).
    expect(speculateCandidate({ ...d, audit: { ...d.audit, matches: [{ rule_id: 'copy', reason: 'x' }, { rule_id: 'visual', reason: 'y' }] } }, t, settings))
      .toBeUndefined()
    expect(speculateCandidate(d, t, cfg({ rules: ['visual'] }))).toBeUndefined()
    // Whitelisted but currently disabled in policy.rules.
    const disabled = SettingsSchema.parse({ ...settings, policy: { rules: [{ id: 'copy', name: 'Copy', enabled: false, instruction: 'copy' }] } })
    expect(speculateCandidate(d, t, disabled)).toBeUndefined()
    // Source outside the whitelist.
    expect(speculateCandidate(d, t, cfg({ sources: ['feishu'] }))).toBeUndefined()
    // eval.mode must be observe.
    expect(speculateCandidate(d, t, cfg({}, { eval: { mode: 'auto' } }))).toBeUndefined()
    expect(speculateCandidate(d, t, cfg({}, { eval: { mode: 'off' } }))).toBeUndefined()
    // Speculation disabled.
    expect(speculateCandidate(d, t, cfg({ enabled: false }))).toBeUndefined()
    // Trigger missing or not the single trigger of the Decision.
    expect(speculateCandidate(d, undefined, settings)).toBeUndefined()
    expect(speculateCandidate(d, trigger('trg-other'), settings)).toBeUndefined()
  })
})

describe('Speculator effect', () => {
  it('launches once per decision, clips the draft, records KV job + stats and writes no domain rows', async () => {
    const store = openStore()
    configure(store)
    const { speculator, health } = setup(store, async () => ({ draft: '备'.repeat(5000), files: ['docs/subtitle.md'] }))
    record(store, 'dec-a', 'trg-a')
    const before = Object.fromEntries(['trigger', 'thread', 'decision', 'ticket', 'flow_fact', 'notice', 'wake', 'outbox', 'command', 'effect']
      .map(table => [table, count(store, table)]))
    const summary = await speculator.tick()
    expect(summary).toMatchObject({ launched: 1, useful: 0, expired: 0 })
    await speculator.idle()
    const stored = job(store, 'dec-a')!
    expect(stored).toMatchObject({ decision_id: 'dec-a', trigger_id: 'trg-a', thread_key: 'local:t1', rule_id: 'copy', source: 'local',
      status: 'active', title: '改副标题', files: ['docs/subtitle.md'] })
    expect(stored.draft.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(stored.draft, 'utf8')).toBeLessThanOrEqual(SPECULATE_DRAFT_MAX_BYTES)
    expect(Date.parse(stored.expires_at)).toBe(Date.parse(stored.created_at) + 60_000)
    expect(stored.run_ms).toEqual(expect.any(Number))
    expect(stored.running).toBeUndefined()
    expect(store.get(KV.speculate.stats)).toMatchObject({ launched: 1, useful: 0, discarded: 0, failed: 0 })
    expect(speculator.status()).toMatchObject({ enabled: true, launched: 1, useful: 0, discarded: 0, active: 1, discarded_rate: null })
    expect(health.get()).toMatchObject({ state: 'ready', detail: expect.stringContaining('Speculator') })
    // Another tick does not relaunch or duplicate the job.
    expect(await speculator.tick()).toMatchObject({ launched: 0 })
    expect(await speculator.tick()).toMatchObject({ launched: 0 })
    expect(store.keys(KV.speculate.job)).toEqual(['speculate:job:dec-a'])
    const after = Object.fromEntries(Object.keys(before).map(table => [table, count(store, table)]))
    expect(after).toEqual(before)
    // The only KV written besides the job/counters is the cursor (plus quota/circuit bookkeeping).
    for (const key of store.keys('speculate:')) expect(['speculate:job:dec-a', 'speculate:stats', 'speculate:cursor', 'speculate:quota', 'speculate:circuit']).toContain(key)
    await speculator.stop()
  })

  it('caps launches at maxPerDay per local day, and skips decisions beyond the daily budget', async () => {
    const store = openStore()
    configure(store, { maxPerDay: 2, maxConcurrent: 5 })
    const { speculator, advance } = setup(store)
    record(store, 'dec-a', 'trg-a'); record(store, 'dec-b', 'trg-b'); record(store, 'dec-c', 'trg-c')
    expect(await speculator.tick()).toMatchObject({ launched: 2 })
    await speculator.idle()
    expect(job(store, 'dec-a')?.status).toBe('active')
    expect(job(store, 'dec-b')?.status).toBe('active')
    expect(job(store, 'dec-c')).toBeUndefined()
    expect(store.get(KV.speculate.stats)!.launched).toBe(2)
    // Same local day: a new eligible decision is skipped, the cursor still advances past it.
    record(store, 'dec-d', 'trg-d')
    expect(await speculator.tick()).toMatchObject({ launched: 0 })
    expect(job(store, 'dec-d')).toBeUndefined()
    // Next local day: the quota resets and another decision launches.
    advance(24 * 60 * 60 * 1000)
    record(store, 'dec-e', 'trg-e')
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    await speculator.idle()
    expect(job(store, 'dec-e')?.status).toBe('active')
    expect(store.get(KV.speculate.stats)!.launched).toBe(3)
    await speculator.stop()
  })

  it('holds maxConcurrent (1): a second eligible decision waits for the next tick after the runner finishes', async () => {
    const store = openStore()
    configure(store, { maxPerDay: 10, maxConcurrent: 1 })
    const { runner, calls } = controlledRunner()
    const { speculator } = setup(store, runner)
    record(store, 'dec-a', 'trg-a'); record(store, 'dec-b', 'trg-b')
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    expect(calls.map(call => call.job.decision_id)).toEqual(['dec-a'])
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    // While A is in flight, another tick must not start B (its cursor stays before B).
    expect(await speculator.tick()).toMatchObject({ launched: 0 })
    expect(calls).toHaveLength(1)
    // A still needs its Decision processed? B is after A in rowid; when A finishes, the next tick launches B.
    calls[0]!.resolve({ draft: 'A 的草稿' })
    await speculator.idle()
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]!.job.decision_id).toBe('dec-b')
    calls[1]!.resolve({ draft: 'B 的草稿' })
    await speculator.idle()
    expect(job(store, 'dec-a')?.status).toBe('active')
    expect(job(store, 'dec-b')?.status).toBe('active')
    expect(store.get(KV.speculate.stats)!.launched).toBe(2)
    await speculator.stop()
  })

  it('marks a draft useful when a later accept Decision appears on the same thread, and counts discarded_rate from useful+discarded only', async () => {
    const store = openStore()
    configure(store)
    const { speculator } = setup(store)
    record(store, 'dec-a', 'trg-a')
    await speculator.tick(); await speculator.idle()
    // An accept on another thread does not count.
    record(store, 'dec-other', 'trg-other', { kind: 'accept', ticketId: 'ticket-x', strength: 'explicit' }, '另一线程')
    store.decisions.save(wouldAccept('dec-other', 'trg-other', { kind: 'accept', ticketId: 'ticket-x', strength: 'explicit', threadKey: 'local:t2' }, 'local:t2'))
    expect(await speculator.tick()).toMatchObject({ useful: 0 })
    expect(job(store, 'dec-a')?.status).toBe('active')
    // An accept recorded later on the same thread turns the live draft into useful.
    store.decisions.save(wouldAccept('dec-accept', 'trg-a', { kind: 'accept', ticketId: 'ticket-1', strength: 'inferred' }))
    const summary = await speculator.tick()
    expect(summary).toMatchObject({ useful: 1 })
    expect(job(store, 'dec-a')).toMatchObject({ status: 'useful' })
    expect(store.get(KV.speculate.stats)).toMatchObject({ launched: 1, useful: 1, discarded: 0 })
    expect(speculator.status()).toMatchObject({ useful: 1, discarded: 0, discarded_rate: 0 })
    // Useful is terminal and not counted again.
    expect(await speculator.tick()).toMatchObject({ useful: 0 })
    expect(store.get(KV.speculate.stats)!.useful).toBe(1)
    await speculator.stop()
  })

  it('expires an unreferenced draft at its TTL as discarded(expired) and reports it in discarded_rate', async () => {
    const store = openStore()
    configure(store)
    const { speculator, advance } = setup(store, async () => ({ draft: '草稿' }), { ttlMs: 1000 })
    record(store, 'dec-a', 'trg-a')
    await speculator.tick(); await speculator.idle()
    expect(job(store, 'dec-a')?.status).toBe('active')
    advance(999)
    expect(await speculator.tick()).toMatchObject({ expired: 0 })
    expect(job(store, 'dec-a')?.status).toBe('active')
    advance(2)
    expect(await speculator.tick()).toMatchObject({ expired: 1 })
    expect(job(store, 'dec-a')).toMatchObject({ status: 'discarded', discard_reason: 'expired' })
    expect(store.get(KV.speculate.stats)).toMatchObject({ launched: 1, useful: 0, discarded: 1 })
    expect(store.get(KV.speculate.stats)!.discarded_by_reason.expired).toBe(1)
    expect(speculator.status()).toMatchObject({ discarded: 1, discarded_rate: 1 })
    // Expiry is terminal: a later accept does not revive it, and it is counted only once.
    store.decisions.save(wouldAccept('dec-accept', 'trg-a', { kind: 'accept', ticketId: 'ticket-1' }))
    expect(await speculator.tick()).toMatchObject({ useful: 0, expired: 0 })
    expect(job(store, 'dec-a')).toMatchObject({ status: 'discarded', discard_reason: 'expired' })
    expect(store.get(KV.speculate.stats)!.discarded).toBe(1)
    await speculator.stop()
  })

  it('turns a leftover active job into discarded(restart) when a new Speculator starts and does not relaunch it', async () => {
    const store = openStore()
    configure(store)
    const first = setup(store)
    record(store, 'dec-a', 'trg-a')
    await first.speculator.tick(); await first.speculator.idle()
    expect(job(store, 'dec-a')?.status).toBe('active')
    await first.speculator.stop()
    // Simulated process restart: same store, a fresh Speculator with the saved cursor.
    const second = setup(store)
    expect(job(store, 'dec-a')).toMatchObject({ status: 'discarded', discard_reason: 'restart' })
    expect(store.get(KV.speculate.stats)).toMatchObject({ launched: 1, useful: 0, discarded: 1 })
    expect(store.get(KV.speculate.stats)!.discarded_by_reason.restart).toBe(1)
    expect(await second.speculator.tick()).toMatchObject({ launched: 0 })
    expect(store.get(KV.speculate.stats)!.launched).toBe(1)
    expect(second.speculator.status()).toMatchObject({ discarded: 1, discarded_rate: 1 })
    // A decision recorded after the restart still launches.
    record(store, 'dec-b', 'trg-b')
    expect(await second.speculator.tick()).toMatchObject({ launched: 1 })
    await second.speculator.idle()
    expect(job(store, 'dec-b')?.status).toBe('active')
    await second.speculator.stop()
  })

  it('records a failed run as failed + health error, counts it apart from discarded, and trips the breaker after 3 consecutive failures', async () => {
    const store = openStore()
    configure(store, { maxPerDay: 10 })
    let fail = true
    const runner: SpeculatorRunner = async () => { if (fail) throw new Error('runner exploded'); return { draft: '恢复后的草稿' } }
    const { speculator, health } = setup(store, runner)
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      record(store, `dec-${id}`, `trg-${id}`)
      expect(await speculator.tick()).toMatchObject({ launched: 1 })
      await speculator.idle()
      expect(job(store, `dec-${id}`)).toMatchObject({ status: 'failed', error: expect.stringContaining('runner exploded') })
      expect(store.get(KV.speculate.circuit)).toMatchObject({ consecutive_failures: index + 1, tripped: index + 1 >= SPECULATE_MAX_FAILURES })
      expect(health.get()).toMatchObject({ state: 'error' })
    }
    expect(store.get(KV.speculate.stats)).toMatchObject({ launched: 3, useful: 0, discarded: 0, failed: 3 })
    expect(speculator.status()).toMatchObject({ failed: 3, discarded: 0, discarded_rate: null })
    expect(speculator.status().circuit).toMatchObject({ consecutive_failures: 3, tripped: true })
    // Open breaker: an eligible decision is not launched and health stays error.
    record(store, 'dec-d', 'trg-d')
    expect(await speculator.tick()).toMatchObject({ skipped: 'circuit_open', launched: 0 })
    expect(job(store, 'dec-d')).toBeUndefined()
    expect(health.get()).toMatchObject({ state: 'error', detail: expect.stringContaining('circuit') })
    // Recovery: disabling then re-enabling resets the breaker; the next run succeeds and health returns ready.
    const disabled = store.settings()
    store.saveSettings({ ...disabled, speculate: { ...disabled.speculate, enabled: false } })
    expect(await speculator.tick()).toMatchObject({ skipped: 'disabled' })
    expect(store.get(KV.speculate.circuit)).toMatchObject({ consecutive_failures: 0, tripped: false })
    store.saveSettings({ ...disabled, speculate: { ...disabled.speculate, enabled: true } })
    fail = false
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    await speculator.idle()
    expect(job(store, 'dec-d')?.status).toBe('active')
    expect(store.get(KV.speculate.circuit)).toMatchObject({ consecutive_failures: 0, tripped: false })
    expect(health.get()).toMatchObject({ state: 'ready' })
    await speculator.stop()
  })

  it('lets a manual resetCircuit() clear an open breaker', async () => {
    const store = openStore()
    configure(store, { maxPerDay: 10 })
    const { speculator, health } = setup(store, async () => { throw new Error('nope') })
    for (const id of ['a', 'b', 'c']) { record(store, `dec-${id}`, `trg-${id}`); await speculator.tick(); await speculator.idle() }
    expect(speculator.status().circuit.tripped).toBe(true)
    speculator.resetCircuit()
    expect(store.get(KV.speculate.circuit)).toMatchObject({ consecutive_failures: 0, tripped: false })
    expect(speculator.status().circuit.tripped).toBe(false)
    record(store, 'dec-d', 'trg-d')
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    await speculator.idle()
    expect(health.get()!.state).toBe('error') // the new run failed too, so health truthful again
    await speculator.stop()
  })

  it('aborts a run that exceeds timeoutSeconds and records timeout as discarded(timeout) with health error', async () => {
    const store = openStore()
    configure(store, { timeoutSeconds: 5 })
    const timeouts: AbortController[] = []
    const started = vi.fn()
    const runner: SpeculatorRunner = (_job, { signal }) => {
      started()
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }) })
    }
    const { speculator, health, clock } = setup(store, runner, { timeoutSignal: () => { const c = new AbortController(); timeouts.push(c); return c.signal } })
    record(store, 'dec-a', 'trg-a')
    await speculator.tick()
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1))
    expect(timeouts).toHaveLength(1)
    timeouts[0]!.abort(new Error('timeout'))
    await speculator.idle()
    expect(job(store, 'dec-a')).toMatchObject({ status: 'timeout', error: expect.stringContaining('timed out') })
    expect(store.get(KV.speculate.stats)).toMatchObject({ launched: 1, useful: 0, discarded: 1 })
    expect(store.get(KV.speculate.stats)!.discarded_by_reason.timeout).toBe(1)
    expect(store.get(KV.speculate.circuit)!.consecutive_failures).toBe(1)
    expect(health.get()).toMatchObject({ state: 'error' })
    expect(speculator.status()).toMatchObject({ discarded: 1, discarded_rate: 1 })
    void clock
    await speculator.stop()
  })

  it('stop() aborts in-flight runners and records them as discarded(aborted); a stopped Speculator never ticks again', async () => {
    const store = openStore()
    configure(store)
    const started = vi.fn()
    const runner: SpeculatorRunner = (_job, { signal }) => {
      started()
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }) })
    }
    const { speculator } = setup(store, runner)
    record(store, 'dec-a', 'trg-a')
    await speculator.tick()
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1))
    await speculator.stop()
    expect(job(store, 'dec-a')).toMatchObject({ status: 'discarded', discard_reason: 'aborted' })
    expect(store.get(KV.speculate.stats)!.discarded_by_reason.aborted).toBe(1)
    record(store, 'dec-b', 'trg-b')
    expect(await speculator.tick()).toMatchObject({ skipped: 'closing', launched: 0 })
    expect(job(store, 'dec-b')).toBeUndefined()
  })

  it('never runs while paused, unconfigured, closing or disabled, and reports paused/disabled health', async () => {
    const store = openStore()
    configure(store)
    const runner = vi.fn<SpeculatorRunner>(async () => ({ draft: '草稿' }))
    let configured = true, closing = false
    const { speculator, health } = setup(store, runner, { configured: () => configured, closing: () => closing })
    record(store, 'dec-a', 'trg-a')
    const paused = store.settings()
    store.saveSettings({ ...paused, paused: true })
    expect(await speculator.tick()).toMatchObject({ skipped: 'paused', launched: 0 })
    expect(runner).not.toHaveBeenCalled()
    expect(health.get()).toMatchObject({ state: 'paused' })
    store.saveSettings({ ...paused, paused: false })
    configured = false
    expect(await speculator.tick()).toMatchObject({ skipped: 'not_configured', launched: 0 })
    configured = true; closing = true
    expect(await speculator.tick()).toMatchObject({ skipped: 'closing', launched: 0 })
    closing = false
    const off = store.settings()
    store.saveSettings({ ...off, speculate: { ...off.speculate, enabled: false } })
    expect(await speculator.tick()).toMatchObject({ skipped: 'disabled', launched: 0 })
    expect(runner).not.toHaveBeenCalled()
    expect(health.get()).toMatchObject({ state: 'ready', detail: expect.stringContaining('disabled') })
    store.saveSettings({ ...off, speculate: { ...off.speculate, enabled: true } })
    // The Decision recorded before speculation was first enabled is history and stays skipped; a newer one launches.
    record(store, 'dec-b', 'trg-b')
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    await speculator.idle()
    expect(runner).toHaveBeenCalledTimes(1)
    expect(job(store, 'dec-b')?.status).toBe('active')
    expect(job(store, 'dec-a')).toBeUndefined()
    await speculator.stop()
  })

  it('seeds the cursor at the current max decision rowid on first start, so historical decisions are never backfilled', async () => {
    const store = openStore()
    configure(store)
    // Historical would-accept decisions recorded before this Speculator exists.
    record(store, 'dec-old-1', 'trg-old-1'); record(store, 'dec-old-2', 'trg-old-2')
    const historicalMax = store.decisions.maxRowid()
    expect(store.get(KV.speculate.cursor)).toBeUndefined()
    const { speculator } = setup(store)
    // Nothing is written to KV before speculation is enabled/first ticked.
    expect(store.get(KV.speculate.cursor)).toBeUndefined()
    expect(await speculator.tick()).toMatchObject({ launched: 0 })
    expect(store.get(KV.speculate.cursor)).toBe(historicalMax)
    expect(job(store, 'dec-old-1')).toBeUndefined()
    expect(job(store, 'dec-old-2')).toBeUndefined()
    record(store, 'dec-new', 'trg-new')
    expect(await speculator.tick()).toMatchObject({ launched: 1 })
    await speculator.idle()
    expect(job(store, 'dec-new')?.status).toBe('active')
    expect(job(store, 'dec-old-1')).toBeUndefined()
    expect(store.get(KV.speculate.cursor)).toBe(store.decisions.maxRowid())
    await speculator.stop()
  })

  it('writes zero KV records while speculation stays disabled (fresh store, no launch, cursor not yet seeded)', async () => {
    const store = openStore()
    record(store, 'dec-a', 'trg-a') // eligible shape, but the default settings keep speculation off
    const { speculator } = setup(store)
    expect(store.keys('speculate:')).toEqual([])
    expect(await speculator.tick()).toMatchObject({ skipped: 'disabled', launched: 0 })
    expect(store.keys('speculate:')).toEqual([])
    expect(job(store, 'dec-a')).toBeUndefined()
    await speculator.stop()
  })
})

describe('prefetchRunner (default deterministic read-only runner)', () => {
  it('builds a ≤2KB brief from existing threads/triggers/tickets/decisions with pointers, deterministically and without any Session', async () => {
    const store = openStore()
    saveTrigger(store, trigger('trg-brief', '请把副标题改成“浏览网页”，现在看起来很奇怪。'))
    const key = 'local:t1'
    const thread = store.threads.get(key)!
    store.threads.save({ ...thread, subscriptions: ['ticket-1'] })
    store.tickets.save({
      id: 'ticket-1', title: '修正副标题文案', decisionId: 'decision-old', mandate: {} as Ticket['mandate'], channels: [],
      assignments: [{ id: 'a1', state: 'ended', createdAt: iso(BASE - 1000),
        report: { state: 'ready', summary: '已定位 docs/subtitle.md:12 的副标题并改为浏览网页，测试通过。', at: iso(BASE) } }],
      inputs: [], undelivered: [], createdAt: iso(BASE - 1000), updatedAt: iso(BASE),
      origin: { triggerId: 'trg-old', triggerIds: ['trg-old'] }, ended: { at: iso(BASE), by: 'executor', reason: 'completed', outcome: 'completed' },
    })
    store.decisions.save(wouldAccept('dec-brief', 'trg-brief'))
    const runner = prefetchRunner(store)
    const input: SpeculateJobInput = { decision_id: 'dec-brief', trigger_id: 'trg-brief', thread_key: key, rule_id: 'copy', source: 'local',
      title: '改副标题', proposal: { title: '改副标题', scope: '把副标题改成“浏览网页”' } }
    const brief = await runner(input, { signal: new AbortController().signal })
    expect(brief.draft).toContain('请把副标题改成')
    expect(brief.draft).toContain('修正副标题文案')
    expect(brief.draft).toContain('completed')
    expect(brief.draft).toContain('已定位 docs/subtitle.md:12')
    expect(brief.draft).toContain('ticket/ticket-1')
    expect(brief.draft).toContain('decision/dec-brief')
    expect(brief.draft).toContain('trigger/trg-brief')
    expect(brief.draft).toContain('只读')
    expect(Buffer.byteLength(brief.draft, 'utf8')).toBeLessThanOrEqual(SPECULATE_DRAFT_MAX_BYTES)
    expect(brief.files).toEqual([])
    // Deterministic: the same stored data yields the identical brief.
    expect(await runner(input, { signal: new AbortController().signal })).toEqual(brief)
  })

  it('keeps the brief within 2KB even with long texts and many related tickets', async () => {
    const store = openStore()
    saveTrigger(store, trigger('trg-long', '很长的消息'.repeat(400)))
    const key = 'local:t1'
    const thread = store.threads.get(key)!
    const ids = Array.from({ length: 12 }, (_, index) => `ticket-${index}`)
    store.threads.save({ ...thread, subscriptions: ids })
    for (const id of ids) {
      store.tickets.save({
        id, title: `很长的工单标题 ${id} `.repeat(8), decisionId: 'd-old', mandate: {} as Ticket['mandate'], channels: [], assignments: [],
        inputs: [], undelivered: [], createdAt: iso(BASE - 1000), updatedAt: iso(BASE), origin: { triggerId: 'trg-old', triggerIds: ['trg-old'] },
      })
    }
    store.decisions.save(wouldAccept('dec-long', 'trg-long'))
    const brief = await prefetchRunner(store)({ decision_id: 'dec-long', trigger_id: 'trg-long', thread_key: key, rule_id: 'copy', source: 'local',
      title: '长标题'.repeat(50), proposal: {} }, { signal: new AbortController().signal })
    expect(Buffer.byteLength(brief.draft, 'utf8')).toBeLessThanOrEqual(SPECULATE_DRAFT_MAX_BYTES)
    expect(brief.draft.length).toBeGreaterThan(0)
  })
})

describe('settings block, history and superagent_status wiring', () => {
  it('defaults speculate off, accepts old settings without the block, and keeps policyVersion unchanged when speculate changes', () => {
    expect(SettingsSchema.parse({}).speculate).toEqual(DEFAULTS)
    // A settings snapshot saved before the block existed parses with defaults filled in.
    const old = { paused: false, sources: {}, policy: SettingsSchema.parse({}).policy, eval: { mode: 'observe', timeoutSeconds: 120, model: null },
      executor: { model: null, maxWorkers: 3, directory: '', prepare: '', blockedCommands: [] } }
    expect(SettingsSchema.parse(old).speculate).toEqual(DEFAULTS)
    const base = SettingsSchema.parse(old)
    const changed = SettingsSchema.parse({ ...base, speculate: { enabled: true, rules: ['copy'], sources: ['local'], maxPerDay: 9, maxConcurrent: 2, timeoutSeconds: 30 } })
    expect(policyVersion(changed)).toBe(policyVersion(base))
  })

  it('saves the speculate block only from the panel, shows it in view/block/history and exposes stats in superagent_status', async () => {
    const FRONT = 'session-front-speculate'
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { settings, store, sources } = h.runtime
    expect(store.settings().speculate).toEqual(DEFAULTS)
    expect(settings.block('speculate')).toMatchObject({ block: 'speculate', revision: 0, value: DEFAULTS })
    expect(settings.view().speculate).toMatchObject({ revision: 0, value: DEFAULTS })
    const before = policyVersion(store.settings())
    const value = { enabled: true, rules: ['copy'], sources: ['feishu'], maxPerDay: 2, maxConcurrent: 1, timeoutSeconds: 30 }
    await expect(settings.save('speculate', value, 0, 'tool')).rejects.toThrow(UserError)
    expect(store.settings().speculate).toEqual(DEFAULTS)
    await settings.save('speculate', value, 0, 'panel')
    expect(store.settings().speculate).toEqual(value)
    expect(policyVersion(store.settings())).toBe(before)
    expect(settings.block('speculate').value).toEqual(value)
    expect(settings.view().speculate).toMatchObject({ revision: 1, value })
    const history = policyHistory(store, sources, policyVersion(store.settings()))
    expect(history.items[0]!.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'speculateEnabled', from: false, to: true }),
      expect.objectContaining({ code: 'speculateRules', from: '', to: 'copy' }),
      expect.objectContaining({ code: 'speculateSources', from: '', to: 'feishu' }),
      expect.objectContaining({ code: 'speculateMaxPerDay', from: 5, to: 2 }),
      expect.objectContaining({ code: 'speculateTimeout', from: 90, to: 30 }),
    ]))
    const status = await h.runTool(FRONT, 'superagent_status', {}) as { speculate?: Record<string, unknown>; health: Record<string, unknown> }
    expect(status.speculate).toMatchObject({ enabled: true, launched: 0, useful: 0, discarded: 0, failed: 0, active: 0, discarded_rate: null })
    expect(status.health['speculate']).toBeDefined()
    expect(h.runtime.health['speculate']).toMatchObject({ state: expect.stringMatching(/starting|ready|paused/) })
  })

  it('picks up a real observe-mode would_accept Decision end to end, writing only KV and never waking the front window', async () => {
    const FRONT = 'session-front-speculate-e2e'
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const { runtime } = h
    const { settings, store } = runtime
    await settings.save('eval', { ...store.settings().eval, mode: 'observe' }, store.blockRevision('eval'), 'panel')
    await settings.save('speculate', { enabled: true, rules: ['copy'], sources: ['feishu'], maxPerDay: 5, maxConcurrent: 1, timeoutSeconds: 90 },
      store.blockRevision('speculate'), 'panel')
    const trigger = feishu('3', '这个文案好奇怪，改成“浏览网页”吧', { mentions: [] })
    runtime.receive(trigger); await runtime.idle()
    vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ items: [{ message_id: 'om_3', chat_id: CHAT }] })
    expect(await h.runTool(runtime.orchestratorSessionId, 'orchestrator_eval', { trigger_id: trigger.id }))
      .toMatchObject({ trigger_id: trigger.id, strength: 'inferred' })
    const payload = { trigger_id: trigger.id, decision: 'accept', title: '文案修订', worktree_name: 'copy-fix', scope: '改副标题', reason: 'explicit copy change',
      intent_evidence: 'quoted', acknowledgement: '收到，把副标题改成“浏览网页”。',
      rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
      direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the message names the replacement' } }
    expect(await h.runTool(runtime.orchestratorSessionId, 'orchestrator_eval_decide', payload)).toMatchObject({ decision: 'ignore' })
    const thread = threadKey(trigger.threads[0]!)
    const decided = store.decisions.byThread(thread).find(item => item.audit?.would_accept === true)!
    expect(decided).toBeDefined()
    const tables = ['ticket', 'flow_fact', 'notice', 'wake', 'outbox', 'command', 'effect']
    const before = Object.fromEntries(tables.map(table => [table, count(store, table)]))
    const frontDeliveries = h.deliveries.mock.calls.filter(([call]) => call.sessionId === FRONT).length
    expect(await runtime.speculate.tick()).toMatchObject({ launched: 1 })
    await runtime.speculate.idle()
    const stored = job(store, decided.id)!
    expect(stored).toMatchObject({ status: 'active', trigger_id: trigger.id, rule_id: 'copy', source: 'feishu', title: '文案修订' })
    expect(stored.draft).toContain('这个文案好奇怪')
    expect(stored.draft).toContain('只读')
    expect(Buffer.byteLength(stored.draft, 'utf8')).toBeLessThanOrEqual(SPECULATE_DRAFT_MAX_BYTES)
    expect(Object.fromEntries(tables.map(table => [table, count(store, table)]))).toEqual(before)
    expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === FRONT).length).toBe(frontDeliveries)
    expect(store.tickets.list()).toEqual([])
    const status = await h.runTool(FRONT, 'superagent_status', {}) as { speculate?: Record<string, unknown>; open: unknown[] }
    expect(status.speculate).toMatchObject({ enabled: true, launched: 1, active: 1, useful: 0, discarded: 0, discarded_rate: null })
    expect(status.open).toEqual([])
  })
})
