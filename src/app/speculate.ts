/**
 * rb-speculate v1: speculative, discardable read-only preparation after a would-accept Decision.
 *
 * The Speculator is an effect beside Watchdog/Recall. Each tick sweeps expired drafts, marks drafts referenced by a later
 * accept Decision on the same thread as useful, and scans new `decision` rows from a persisted rowid cursor (seeded at the
 * current maximum so history is never backfilled). An eligible decision — `kind==='ignore'`, `audit.would_accept===true`,
 * exactly one trigger, every matched rule whitelisted and still enabled, Source whitelisted, `eval.mode==='observe'`,
 * speculation enabled — launches the injected read-only `runner` within the per-local-day quota and `maxConcurrent`.
 *
 * Everything it writes is KV (the job/stats/cursor/quota/circuit families declared in `KV.speculate`): no Ticket,
 * flow_fact, notice, wake, outbox, command, Session prompt or TaskService call. A draft
 * lives for the TTL (`expires_at`); an accept Decision on the same thread while it is live marks it `useful`, otherwise
 * the TTL sweep marks it `discarded(expired)`. Leftover `active` jobs become `discarded(restart)` when a new Speculator
 * opens the store. Runner failures/timeouts are `failed`/`timeout`; three consecutive failures open a breaker that
 * clears when speculation is disabled and re-enabled, or through `resetCircuit()`.
 *
 * v1's default runner (`prefetchRunner`) is a deterministic read-only context prefetch over the existing Store
 * (thread messages, related tickets, resource pointers) and never starts a Session or calls a model.
 */
import type { Decision, Thread, Ticket, Trigger } from '../core/index.ts'
import type { HealthEntry } from '../infra/health.ts'
import { KV, type Key } from '../kv.ts'
import type { Settings as SettingsValue } from '../policy.ts'
import type { Store } from './store.ts'

/** Maximum UTF-8 bytes of a stored draft (the "≤2KB" preparation brief). */
export const SPECULATE_DRAFT_MAX_BYTES = 2048
/** How long a finished draft stays referenceable before the TTL sweep discards it (v1: 24 hours). */
export const SPECULATE_TTL_MS = 24 * 60 * 60 * 1000
/** Consecutive runner failures (or timeouts) that open the circuit breaker. */
export const SPECULATE_MAX_FAILURES = 3
/** Default tick period; the first tick happens one interval after `start()`. */
export const SPECULATE_INTERVAL_MS = 15_000
const TITLE_MAX = 200
const FILES_MAX = 20
const FILE_CHARS_MAX = 300
const ERROR_MAX = 500
const ELLIPSIS = '…'

/** Lifecycle of one KV job. `discarded` carries `discard_reason`; `useful`, `timeout` and `failed` are terminal. */
export type SpeculateJobStatus = 'active' | 'useful' | 'discarded' | 'expired' | 'timeout' | 'failed'
export type SpeculateDiscardReason = 'expired' | 'restart' | 'superseded' | 'aborted'
/** One speculative preparation stored under its decision's KV job key; never a domain record. */
export interface SpeculateJob {
  decision_id: string
  /** SQLite rowid of the ignored Decision, used to recognize a later accept on the same thread. */
  decision_rowid: number
  trigger_id: string
  thread_key: string
  rule_id: string
  source: string
  status: SpeculateJobStatus
  title: string
  draft: string
  files: string[]
  created_at: string
  expires_at: string
  /** Present while the runner is in flight; removed when it settles. */
  running?: true
  finished_at?: string
  run_ms?: number
  discard_reason?: SpeculateDiscardReason
  accepted_decision_id?: string
  error?: string
  proposal?: Record<string, unknown>
}
/** The read-only input handed to a runner for one launched job. */
export type SpeculateJobInput = Pick<SpeculateJob, 'decision_id' | 'trigger_id' | 'thread_key' | 'rule_id' | 'source' | 'title' | 'proposal'>
/** What a runner may return: a draft (clipped to the byte budget when stored) and optional file pointers. */
export interface SpeculateRunnerResult { draft: string; files?: string[] }
/** Injected runner: read-only work for one job, cancellable through `signal` (timeout, stop or TTL expiry). */
export type SpeculatorRunner = (job: SpeculateJobInput, options: { signal: AbortSignal }) => Promise<SpeculateRunnerResult>
/** Launch counters; `discarded` is the sum of the five terminal non-useful buckets (not `failed`, not `active`). */
export interface SpeculateStats {
  launched: number
  useful: number
  discarded: number
  failed: number
  discarded_by_reason: { expired: number; timeout: number; superseded: number; aborted: number; restart: number }
}
/** Per-local-day launch quota; a new local day resets the counter. */
export interface SpeculateQuota { day: string; used: number }
/** Consecutive-failure breaker state persisted in KV. */
export interface SpeculateCircuit { consecutive_failures: number; tripped: boolean; last_error?: string }
/** Structured view for `superagent_status.speculate` and health details. */
export interface SpeculateStatus {
  enabled: boolean
  launched: number
  useful: number
  discarded: number
  failed: number
  active: number
  discarded_by_reason: SpeculateStats['discarded_by_reason']
  /** `discarded / (useful + discarded)`, or null while no job has reached a denominator bucket yet. */
  discarded_rate: number | null
  circuit: SpeculateCircuit
}

export interface SpeculatorHost {
  readonly store: Store
  /** The `speculate` health entry; Runtime claims it and this effect reports ready/paused/error with the last tick time. */
  readonly health?: Pick<HealthEntry, 'set'>
  /** Injected read-only runner. Runtime passes `prefetchRunner(store)`; tests pass a fake. */
  readonly runner: SpeculatorRunner
  configured(): boolean
  closing(): boolean
  now?: () => number
  /** Tick period in milliseconds (default 15s). */
  intervalMs?: number
  /** Lifetime of a finished draft before it expires (default 24h). */
  ttlMs?: number
  /** Test seam for the per-run timeout signal; defaults to `AbortSignal.timeout(ms)`. */
  timeoutSignal?: (ms: number) => AbortSignal
  logger?: (message: string, error?: unknown) => void
}

export interface SpeculateTickSummary {
  skipped?: 'closing' | 'not_configured' | 'paused' | 'disabled' | 'circuit_open'
  /** Jobs launched by this tick. */
  launched: number
  /** Live drafts marked useful by this tick (a later accept Decision on the same thread). */
  useful: number
  /** Drafts expired by this tick. */
  expired: number
  /** Runners currently in flight. */
  active: number
  error?: string
}

/** The pure v1 predicate result: everything a runner receives for one eligible Decision. */
export interface SpeculateCandidate {
  decisionId: string
  triggerId: string
  threadKey: string
  ruleId: string
  source: string
  title: string
  proposal: Record<string, unknown>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX)
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()
/** Clip to `max` characters (code points); a clipped value ends with an ellipsis inside that budget. */
function clipChars(value: string, max: number): string {
  const chars = [...value]
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}${ELLIPSIS}` : value
}
/** Clip to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function clipDraft(value: string, maxBytes = SPECULATE_DRAFT_MAX_BYTES): string {
  let out = '', bytes = 0
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

/**
 * Strict v1 eligibility: enabled + observe mode; a single-trigger ignored Decision carrying `audit.would_accept===true`;
 * a trigger on a whitelisted Source; and every rule it matched (`audit.matches`) whitelisted in `speculate.rules` AND
 * currently enabled in `policy.rules`. Budget, concurrency and dedupe are checked by the Speculator, not here.
 */
export function speculateCandidate(decision: Decision, trigger: Trigger | undefined,
  settings: Pick<SettingsValue, 'eval' | 'policy' | 'speculate'>): SpeculateCandidate | undefined {
  const speculate = settings.speculate
  if (!speculate.enabled || settings.eval.mode !== 'observe') return undefined
  if (decision.kind !== 'ignore' || decision.audit?.would_accept !== true) return undefined
  if (decision.triggerIds.length !== 1) return undefined
  if (!trigger || trigger.id !== decision.triggerIds[0]) return undefined
  if (!speculate.sources.includes(trigger.source)) return undefined
  const audit = decision.audit as Record<string, unknown>
  const rawMatches = Array.isArray(audit.matches) ? audit.matches : []
  const ruleIds: string[] = []
  for (const item of rawMatches) {
    if (item && typeof item === 'object' && typeof (item as { rule_id?: unknown }).rule_id === 'string') {
      const id = (item as { rule_id: string }).rule_id
      if (!ruleIds.includes(id)) ruleIds.push(id)
    }
  }
  if (!ruleIds.length) return undefined
  for (const id of ruleIds) {
    if (!speculate.rules.includes(id)) return undefined
    if (!settings.policy.rules.some(rule => rule.id === id && rule.enabled)) return undefined
  }
  const rawProposal = audit.proposal
  const proposal = rawProposal && typeof rawProposal === 'object' && !Array.isArray(rawProposal) ? rawProposal as Record<string, unknown> : {}
  const proposalTitle = typeof proposal.title === 'string' ? proposal.title.trim() : ''
  const title = clipChars(oneLine(proposalTitle || trigger.text || decision.id), TITLE_MAX)
  return { decisionId: decision.id, triggerId: trigger.id, threadKey: decision.threadKey, ruleId: ruleIds[0]!, source: trigger.source, title, proposal }
}

/** Local calendar day `YYYY-MM-DD` used for the per-day quota (the host's local time zone, not UTC). */
export function localDay(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * One periodic Speculator. `tick()` is serialized and never rejects; launched runners run in the background (bounded by
 * `maxConcurrent`) and settle into KV on their own. `stop()` aborts and awaits every in-flight runner.
 */
export class Speculator {
  private readonly store: Store
  private readonly health?: Pick<HealthEntry, 'set'>
  private readonly runner: SpeculatorRunner
  private readonly isConfigured: () => boolean
  private readonly isClosing: () => boolean
  private readonly nowMs: () => number
  private readonly intervalMs: number
  private readonly ttlMs: number
  private readonly timeoutSignal: (ms: number) => AbortSignal
  private readonly log: (message: string, error?: unknown) => void
  private readonly running = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  /** Persisted rowid cursor; undefined until the first enabled tick seeds it from `seedRowid`. */
  private cursor?: number
  /** Highest decision rowid seen while speculation has never been enabled (or while disabled before first enable). */
  private seedRowid: number
  private timer?: ReturnType<typeof setInterval>
  private started = false
  private stopped = false
  private current?: Promise<SpeculateTickSummary>

  constructor(host: SpeculatorHost) {
    this.store = host.store
    this.health = host.health
    this.runner = host.runner
    this.isConfigured = host.configured
    this.isClosing = host.closing
    this.nowMs = host.now ?? (() => Date.now())
    this.intervalMs = host.intervalMs ?? SPECULATE_INTERVAL_MS
    this.ttlMs = host.ttlMs ?? SPECULATE_TTL_MS
    this.timeoutSignal = host.timeoutSignal ?? (ms => AbortSignal.timeout(ms))
    this.log = host.logger ?? (() => {})
    // A saved cursor resumes where the last enabled run stopped. Otherwise the cursor is seeded lazily on the first
    // enabled tick from the rowid observed at construction (or while disabled): nothing is written to KV before that,
    // and historical Decisions are never backfilled.
    const saved = this.store.get(KV.speculate.cursor)
    if (typeof saved === 'number' && Number.isInteger(saved) && saved >= 0) this.cursor = saved
    this.seedRowid = this.store.decisions.maxRowid()
    // A job still `active` in KV cannot have a live runner in this new instance: it belonged to a previous process.
    this.recover()
  }

  private iso(): string { return new Date(this.nowMs()).toISOString() }

  /** Starts the periodic tick; the first tick happens after one interval. */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.timer = setInterval(() => { void this.tick() }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Aborts and awaits in-flight runners, stops the timer and waits for an in-flight tick; a stopped Speculator never ticks again. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    for (const { controller } of this.running.values()) controller.abort()
    await this.current?.catch(() => undefined)
    await this.idle()
  }

  /** Waits for every runner currently in flight to settle (test/shutdown helper). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()].map(item => item.promise))
  }

  /** Runs one tick, coalescing concurrent callers into the tick already in flight. Never rejects. */
  tick(): Promise<SpeculateTickSummary> {
    if (this.current) return this.current
    const run = this.runTick().finally(() => { if (this.current === run) this.current = undefined })
    this.current = run
    return run
  }

  // ---- KV bookkeeping ---------------------------------------------------------------------------------------------

  private jobs(): SpeculateJob[] {
    return this.store.keys(KV.speculate.job.prefix).map(name => this.store.get(name as Key<SpeculateJob>))
      .filter((job): job is SpeculateJob => job !== undefined)
  }

  private stats(): SpeculateStats {
    const saved = this.store.get(KV.speculate.stats)
    return {
      launched: saved?.launched ?? 0, useful: saved?.useful ?? 0, discarded: saved?.discarded ?? 0, failed: saved?.failed ?? 0,
      discarded_by_reason: { expired: 0, timeout: 0, superseded: 0, aborted: 0, restart: 0, ...saved?.discarded_by_reason },
    }
  }

  private loadCircuit(): SpeculateCircuit {
    const saved = this.store.get(KV.speculate.circuit)
    return { consecutive_failures: saved?.consecutive_failures ?? 0, tripped: saved?.tripped ?? false,
      ...(saved?.last_error !== undefined ? { last_error: saved.last_error } : {}) }
  }

  /** Manual breaker clear (for a host action or a test); the next tick may launch again. */
  resetCircuit(): void {
    this.store.set(KV.speculate.circuit, { consecutive_failures: 0, tripped: false })
  }

  private resetFailures(): void {
    const circuit = this.loadCircuit()
    if (!circuit.consecutive_failures && !circuit.tripped) return
    this.resetCircuit()
    const at = this.iso()
    this.health?.set({ state: 'ready', detail: `Speculator: runner recovered (${this.statusLine()}); last tick ${at}`, at })
  }

  private recordFailure(message: string): void {
    const circuit = this.loadCircuit()
    circuit.consecutive_failures += 1
    circuit.last_error = message.slice(0, ERROR_MAX)
    if (circuit.consecutive_failures >= SPECULATE_MAX_FAILURES) circuit.tripped = true
    this.store.set(KV.speculate.circuit, circuit)
    const at = this.iso()
    this.health?.set({ state: 'error', detail: circuit.tripped
      ? `Speculator circuit open after ${circuit.consecutive_failures} consecutive failure(s): ${circuit.last_error} (last tick ${at})`
      : `Speculator runner failed (${circuit.consecutive_failures} consecutive): ${circuit.last_error} (last tick ${at})`, at })
  }

  /** Marks every `active` job of a previous process as `discarded(restart)` and counts them. */
  private recover(): void {
    const stale = this.jobs().filter(job => job.status === 'active')
    if (!stale.length) return
    this.store.exclusive(() => {
      const stats = this.stats()
      for (const job of stale) {
        const fresh = this.store.get(KV.speculate.job(job.decision_id))
        if (!fresh || fresh.status !== 'active') continue
        fresh.status = 'discarded'
        fresh.discard_reason = 'restart'
        fresh.finished_at = this.iso()
        delete fresh.running
        this.store.set(KV.speculate.job(fresh.decision_id), fresh)
        stats.discarded += 1
        stats.discarded_by_reason.restart += 1
      }
      this.store.set(KV.speculate.stats, stats)
    })
  }

  private sweepExpired(nowMs: number): number {
    let expired = 0
    for (const job of this.jobs()) {
      if (job.status !== 'active' || Date.parse(job.expires_at) > nowMs) continue
      this.store.exclusive(() => {
        const fresh = this.store.get(KV.speculate.job(job.decision_id))
        if (!fresh || fresh.status !== 'active' || Date.parse(fresh.expires_at) > nowMs) return
        fresh.status = 'discarded'
        fresh.discard_reason = 'expired'
        fresh.finished_at = this.iso()
        delete fresh.running
        this.store.set(KV.speculate.job(fresh.decision_id), fresh)
        const stats = this.stats()
        stats.discarded += 1
        stats.discarded_by_reason.expired += 1
        this.store.set(KV.speculate.stats, stats)
        expired += 1
        // A runner that outlived its draft's TTL is cancelled; its late settlement sees a terminal job and does nothing.
        this.running.get(fresh.decision_id)?.controller.abort()
      })
    }
    return expired
  }

  /** A finished draft on a thread that later accepted work (rowid after its Decision) becomes `useful`. */
  private markUseful(): number {
    let useful = 0
    for (const job of this.jobs()) {
      if (job.status !== 'active' || job.running === true) continue
      const accepted = this.store.decisions.acceptedAfter(job.thread_key, job.decision_rowid)
      if (!accepted) continue
      this.store.exclusive(() => {
        const fresh = this.store.get(KV.speculate.job(job.decision_id))
        if (!fresh || fresh.status !== 'active') return
        fresh.status = 'useful'
        fresh.accepted_decision_id = accepted.id
        this.store.set(KV.speculate.job(fresh.decision_id), fresh)
        const stats = this.stats()
        stats.useful += 1
        this.store.set(KV.speculate.stats, stats)
        useful += 1
      })
    }
    return useful
  }

  /** Reserve one launch from the local-day quota inside the caller's transaction. */
  private reserveQuota(nowMs: number, maxPerDay: number): boolean {
    const day = localDay(nowMs)
    const current = this.store.get(KV.speculate.quota)
    const used = current && current.day === day ? current.used : 0
    if (used >= maxPerDay) {
      if (!current || current.day !== day) this.store.set(KV.speculate.quota, { day, used: 0 })
      return false
    }
    this.store.set(KV.speculate.quota, { day, used: used + 1 })
    return true
  }

  /** Atomically checks dedupe/concurrency/quota, writes the `active` job and increments `launched`, then starts the runner. */
  private tryLaunch(candidate: SpeculateCandidate, rowid: number, nowMs: number): 'launched' | 'budget' | 'busy' | 'exists' {
    const config = this.store.settings().speculate
    const result: { outcome: 'launched' | 'budget' | 'busy' | 'exists' } = { outcome: 'exists' }
    this.store.exclusive(() => {
      if (this.store.get(KV.speculate.job(candidate.decisionId))) { result.outcome = 'exists'; return }
      if (this.running.size >= config.maxConcurrent) { result.outcome = 'busy'; return }
      if (!this.reserveQuota(nowMs, config.maxPerDay)) { result.outcome = 'budget'; return }
      const stats = this.stats()
      stats.launched += 1
      this.store.set(KV.speculate.stats, stats)
      const job: SpeculateJob = {
        decision_id: candidate.decisionId, decision_rowid: rowid, trigger_id: candidate.triggerId, thread_key: candidate.threadKey,
        rule_id: candidate.ruleId, source: candidate.source, status: 'active', title: candidate.title, draft: '', files: [],
        created_at: new Date(nowMs).toISOString(), expires_at: new Date(nowMs + this.ttlMs).toISOString(), running: true,
        proposal: candidate.proposal,
      }
      this.store.set(KV.speculate.job(candidate.decisionId), job)
      result.outcome = 'launched'
    })
    if (result.outcome === 'launched') this.startRunner(candidate, config.timeoutSeconds)
    return result.outcome
  }

  /** Applies `patch` only while the job is still `active`; optionally bumps stats in the same transaction. */
  private finalize(decisionId: string, patch: (job: SpeculateJob) => void, bump?: (stats: SpeculateStats) => void): boolean {
    let applied = false
    this.store.exclusive(() => {
      const job = this.store.get(KV.speculate.job(decisionId))
      if (!job || job.status !== 'active') return
      patch(job)
      delete job.running
      this.store.set(KV.speculate.job(decisionId), job)
      if (bump) {
        const stats = this.stats()
        bump(stats)
        this.store.set(KV.speculate.stats, stats)
      }
      applied = true
    })
    return applied
  }

  private startRunner(candidate: SpeculateCandidate, timeoutSeconds: number): void {
    const controller = new AbortController()
    const timeout = this.timeoutSignal(timeoutSeconds * 1000)
    let timedOut = false
    const onTimeout = (): void => { timedOut = true; controller.abort(timeout.reason ?? new Error(`timeout after ${timeoutSeconds}s`)) }
    if (timeout.aborted) onTimeout()
    else timeout.addEventListener('abort', onTimeout, { once: true })
    const input: SpeculateJobInput = { decision_id: candidate.decisionId, trigger_id: candidate.triggerId, thread_key: candidate.threadKey,
      rule_id: candidate.ruleId, source: candidate.source, title: candidate.title, proposal: candidate.proposal }
    const startedMs = this.nowMs()
    const run = (async (): Promise<void> => {
      let result: SpeculateRunnerResult | undefined
      let failed = false
      let failure: unknown
      try { result = await this.runner(input, { signal: controller.signal }) }
      catch (error) { failed = true; failure = error }
      finally { timeout.removeEventListener('abort', onTimeout) }
      const runMs = Math.max(0, this.nowMs() - startedMs)
      const finishedAt = this.iso()
      if (!failed && result) {
        const draft = clipDraft(typeof result.draft === 'string' ? result.draft : '')
        const files = Array.isArray(result.files) ? result.files.filter((file): file is string => typeof file === 'string')
          .slice(0, FILES_MAX).map(file => clipChars(file, FILE_CHARS_MAX)) : []
        const applied = this.finalize(candidate.decisionId, job => { job.draft = draft; job.files = files; job.run_ms = runMs; job.finished_at = finishedAt })
        if (applied) this.resetFailures()
        return
      }
      if (controller.signal.aborted && timedOut) {
        const message = `runner timed out after ${timeoutSeconds}s`
        const applied = this.finalize(candidate.decisionId,
          job => { job.status = 'timeout'; job.error = message; job.run_ms = runMs; job.finished_at = finishedAt },
          stats => { stats.discarded += 1; stats.discarded_by_reason.timeout += 1 })
        if (applied) this.recordFailure(message)
        return
      }
      if (controller.signal.aborted) {
        // Cancelled by stop() or by the TTL sweep (which already marked the job terminal); late settlements are no-ops.
        this.finalize(candidate.decisionId,
          job => { job.status = 'discarded'; job.discard_reason = 'aborted'; job.run_ms = runMs; job.finished_at = finishedAt },
          stats => { stats.discarded += 1; stats.discarded_by_reason.aborted += 1 })
        return
      }
      const message = errorText(failure)
      const applied = this.finalize(candidate.decisionId,
        job => { job.status = 'failed'; job.error = message; job.run_ms = runMs; job.finished_at = finishedAt },
        stats => { stats.failed += 1 })
      if (applied) this.recordFailure(message)
    })().catch(error => { this.log('speculator runner settlement failed', error) })
    const tracked = run.finally(() => {
      const current = this.running.get(candidate.decisionId)
      if (current?.controller === controller) this.running.delete(candidate.decisionId)
    })
    this.running.set(candidate.decisionId, { controller, promise: tracked })
  }

  private statusLine(): string {
    const status = this.status()
    const rate = status.discarded_rate === null ? 'n/a' : status.discarded_rate.toFixed(3)
    return `${status.launched} launched, ${status.active} active, ${status.useful} useful, ${status.discarded} discarded, ${status.failed} failed, discarded_rate ${rate}`
  }

  /** Structured counters for `superagent_status.speculate` (reads KV only). */
  status(): SpeculateStatus {
    const stats = this.stats()
    const jobs = this.jobs()
    const denominator = stats.useful + stats.discarded
    return {
      enabled: this.store.settings().speculate.enabled,
      launched: stats.launched, useful: stats.useful, discarded: stats.discarded, failed: stats.failed,
      active: jobs.filter(job => job.status === 'active').length,
      discarded_by_reason: { ...stats.discarded_by_reason },
      discarded_rate: denominator > 0 ? stats.discarded / denominator : null,
      circuit: this.loadCircuit(),
    }
  }

  private async runTick(): Promise<SpeculateTickSummary> {
    const base = (skipped?: SpeculateTickSummary['skipped']): SpeculateTickSummary =>
      ({ ...(skipped !== undefined ? { skipped } : {}), launched: 0, useful: 0, expired: 0, active: this.running.size })
    if (this.stopped || this.isClosing()) return base('closing')
    if (!this.isConfigured()) return base('not_configured')
    try {
      const settings = this.store.settings()
      const config = settings.speculate
      if (settings.paused) {
        const at = this.iso()
        this.health?.set({ state: 'paused', detail: `Speculator paused; nothing launched (last tick ${at})`, at })
        return base('paused')
      }
      const nowMs = this.nowMs()
      const expired = this.sweepExpired(nowMs)
      const useful = this.markUseful()
      if (!config.enabled) {
        // While speculation has never been enabled, keep the future seed at the end of the log: disabling is not backfilled.
        if (this.cursor === undefined) this.seedRowid = this.store.decisions.maxRowid()
        // Disabling clears a previous failure streak; re-enabling therefore recovers from an open breaker.
        const circuit = this.loadCircuit()
        if (circuit.consecutive_failures || circuit.tripped) this.resetCircuit()
        const at = this.iso()
        this.health?.set({ state: 'ready', detail: `Speculator: disabled (${this.statusLine()}); last tick ${at}`, at })
        return { ...base('disabled'), expired, useful }
      }
      const circuit = this.loadCircuit()
      if (circuit.tripped) {
        const at = this.iso()
        this.health?.set({ state: 'error', detail: `Speculator circuit open after ${circuit.consecutive_failures} consecutive failure(s)`
          + `${circuit.last_error ? `: ${circuit.last_error}` : ''}; disable and re-enable or reset to recover (last tick ${at})`, at })
        return { ...base('circuit_open'), expired, useful }
      }
      let launched = 0
      if (this.cursor === undefined) {
        this.cursor = this.seedRowid
        this.store.set(KV.speculate.cursor, this.cursor)
      }
      let cursor = this.cursor
      const saveCursor = (): void => { if (this.cursor !== cursor) { this.cursor = cursor; this.store.set(KV.speculate.cursor, cursor) } }
      let stopScan = false
      while (!stopScan) {
        const batch = this.store.decisions.after(cursor, 200)
        if (!batch.length) break
        for (const entry of batch) {
          if (this.stopped || this.isClosing()) { saveCursor(); return { skipped: 'closing', launched, useful, expired, active: this.running.size } }
          const decision = entry.decision
          if (decision.kind === 'accept') { cursor = entry.rowid; saveCursor(); continue }
          const trigger = decision.triggerIds.length === 1 ? this.store.triggers.get(decision.triggerIds[0]!) : undefined
          // Re-read settings: a concurrent save may have changed speculation while this tick runs.
          const candidate = speculateCandidate(decision, trigger, this.store.settings())
          if (candidate && !this.store.get(KV.speculate.job(candidate.decisionId))) {
            const outcome = this.tryLaunch(candidate, entry.rowid, nowMs)
            if (outcome === 'launched') launched += 1
            else if (outcome === 'busy') { stopScan = true; break }
            // 'budget' and 'exists' skip this Decision and keep its position behind the cursor.
          }
          cursor = entry.rowid
          saveCursor()
        }
        if (batch.length < 200) break
      }
      saveCursor()
      const at = this.iso()
      const currentCircuit = this.loadCircuit()
      if (currentCircuit.consecutive_failures > 0) {
        this.health?.set({ state: 'error', detail: `Speculator: ${currentCircuit.consecutive_failures} consecutive runner failure(s)`
          + `${currentCircuit.last_error ? `: ${currentCircuit.last_error}` : ''} (${this.statusLine()}); last tick ${at}`, at })
      } else {
        this.health?.set({ state: 'ready', detail: `Speculator: ${this.statusLine()}; last tick ${at}`, at })
      }
      return { launched, useful, expired, active: this.running.size }
    } catch (error) {
      const at = this.iso()
      const message = errorText(error)
      this.log('speculator tick failed', error)
      this.health?.set({ state: 'error', detail: `Speculator tick failed: ${message} (last tick ${at})`, at })
      return { ...base(), error: message }
    }
  }
}

/**
 * The default v1 runner: a deterministic, read-only context prefetch from data already in the Store. It never creates a
 * Session, never calls a model and never runs a command; it renders a bounded brief (thread's recent messages, related
 * tickets' state/latest report, resolvable pointers) into ≤2KB. A true read-only LLM session is future work.
 */
export function prefetchRunner(store: Store): SpeculatorRunner {
  return async job => {
    const thread: Thread | undefined = store.threads.get(job.thread_key)
    const decisions = store.decisions.byThread(job.thread_key)
    const triggers: Trigger[] = []
    const seen = new Set<string>()
    const addTrigger = (id: string | undefined): void => {
      if (!id || seen.has(id)) return
      seen.add(id)
      const item = store.triggers.get(id)
      if (item) triggers.push(item)
    }
    for (const item of decisions.slice(-20)) for (const id of item.triggerIds) addTrigger(id)
    if (thread) {
      for (const id of thread.pending) addTrigger(id)
      for (const id of thread.evaluating?.triggerIds ?? []) addTrigger(id)
    }
    addTrigger(job.trigger_id)
    triggers.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id.localeCompare(b.id)))
    const ticketIds = new Set<string>()
    if (thread) for (const id of thread.subscriptions) ticketIds.add(id)
    for (const item of decisions) if (item.ticketId) ticketIds.add(item.ticketId)
    const triggerIds = new Set(triggers.map(item => item.id))
    for (const ticket of store.tickets.list()) {
      if (ticket.origin.triggerIds.some(id => triggerIds.has(id))) ticketIds.add(ticket.id)
    }
    const tickets = [...ticketIds].map(id => store.tickets.get(id)).filter((ticket): ticket is Ticket => ticket !== undefined).slice(0, 8)
    const lines: string[] = []
    lines.push(`【预备简报 · 只读预取，未经模型核实】decision/${job.decision_id}`)
    lines.push(`拟题：${job.title}（would_accept · 规则 ${job.rule_id} · 来源 ${job.source}）`)
    const scope = typeof job.proposal?.scope === 'string' ? oneLine(job.proposal.scope) : ''
    if (scope) lines.push(`建议范围：${clipChars(scope, 240)}`)
    const own = triggers.find(item => item.id === job.trigger_id)
    if (own) lines.push(`触发消息：${clipChars(oneLine(own.text), 240)}`)
    const recent = triggers.slice(-5)
    if (recent.length) {
      lines.push('线程最近消息：')
      for (const item of recent) lines.push(`- [${item.at}] ${oneLine(item.actor?.id || item.source)}: ${clipChars(oneLine(item.text), 160)}`)
    } else lines.push('线程最近消息：（无）')
    if (tickets.length) {
      lines.push('相关工单：')
      for (const ticket of tickets) {
        const state = ticket.ended ? `已结束(${ticket.ended.outcome})` : '进行中'
        const report = ticket.assignments.findLast(item => item.report !== undefined)?.report
        const summary = report ? ` · 最新报告(${report.state})：${clipChars(oneLine(report.summary), 180)}` : ''
        lines.push(`- ticket/${ticket.id}《${clipChars(oneLine(ticket.title), 80)}》${state}${summary}`)
      }
    } else lines.push('相关工单：（无）')
    const pointers = [`decision/${job.decision_id}`, `trigger/${job.trigger_id}`, ...tickets.map(ticket => `ticket/${ticket.id}`),
      ...tickets.slice(0, 3).map(ticket => `ticket/${ticket.id}/result`)]
    lines.push(`可查资源：${pointers.join(' · ')}`)
    lines.push('（只读预取：线程消息、既有工单结论与资源指针；未执行命令、未调用模型。）')
    return { draft: clipDraft(lines.join('\n')), files: [] }
  }
}
