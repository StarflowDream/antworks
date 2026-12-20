import { describe, expect, it } from 'vitest'
import { scanWatchdog, summarizeWatchdog } from '../src/watchdog.ts'
import type { QuestionRecord, Thread, Ticket } from '../src/core/model.ts'
import type { WatchdogQuiescence } from '../src/watchdog.ts'

const now = '2026-12-15T03:00:00.000Z'
const old = '2026-12-15T02:40:00.000Z'
const fresh = '2026-12-15T02:59:00.000Z'
const deadlinePast = '2026-12-15T02:55:00.000Z'

const thread = (patch: Partial<Thread>): Thread => ({
  key: 'github:repo:1', ref: { source: 'github', id: '1' }, createdAt: old, subscriptions: [], correlated: [], pending: [], meta: {}, ...patch,
})
const ticket = (patch: Partial<Ticket>): Ticket => ({
  id: 't1', title: '修复文案', decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
  createdAt: old, updatedAt: old, origin: { triggerId: 'g1', triggerIds: ['g1'] }, ...patch,
})
const assignment = (patch: Partial<Ticket['assignments'][number]>): Ticket['assignments'][number] => ({
  id: 'a1', state: 'pending', createdAt: fresh, ...patch,
})

describe('watchdog', () => {
  it('healthy state reports nothing', () => {
    expect(scanWatchdog({ threads: [thread({})], tickets: [ticket({})], now })).toEqual([])
    expect(summarizeWatchdog([])).toBe('')
  })

  it('reports an overdue Eval, but not a paused one or one with a future deadline', () => {
    const overdue = thread({ evaluating: { id: 'e1', threadKey: 'github:repo:1', triggerIds: ['g1'], strength: 'inferred', actor: { source: 'github', id: 'u' }, basis: { via: 'admission', cell: 'unlistedUnaddressed' }, policyVersion: 'p1', startedAt: old, deadline: deadlinePast } })
    expect(scanWatchdog({ threads: [overdue], tickets: [], now }).map(f => f.kind)).toEqual(['eval-overdue'])
    const paused = thread({ evaluating: { id: 'e2', threadKey: 'github:repo:1', triggerIds: ['g1'], strength: 'inferred', actor: { source: 'github', id: 'u' }, basis: { via: 'admission', cell: 'unlistedUnaddressed' }, policyVersion: 'p1', startedAt: old, deadline: deadlinePast, pausedAt: fresh } })
    expect(scanWatchdog({ threads: [paused], tickets: [], now })).toEqual([])
    const future = thread({ evaluating: { id: 'e3', threadKey: 'github:repo:1', triggerIds: ['g1'], strength: 'inferred', actor: { source: 'github', id: 'u' }, basis: { via: 'admission', cell: 'unlistedUnaddressed' }, policyVersion: 'p1', startedAt: old, deadline: '2026-12-15T03:05:00.000Z' } })
    expect(scanWatchdog({ threads: [future], tickets: [], now })).toEqual([])
  })

  it('reports a pending assignment older than staleMs, not a fresh one or a running one', () => {
    const stuck = ticket({ id: 't-stuck', assignments: [assignment({ id: 'a-old', createdAt: old })] })
    const newOne = ticket({ id: 't-new', assignments: [assignment({ id: 'a-new', createdAt: fresh })] })
    const running = ticket({ id: 't-run', assignments: [assignment({ id: 'a-run', state: 'running', createdAt: old })] })
    const got = scanWatchdog({ threads: [], tickets: [stuck, newOne, running], now })
    expect(got.map(f => [f.kind, f.id])).toEqual([['assignment-not-started', 't-stuck']])
    expect(got[0]!.summary).toContain('20 分钟')
  })

  it('reports failed/blocked reports, open questions, and delivery errors; ignores ended tickets', () => {
    const failed = ticket({ id: 't-fail', assignments: [assignment({ state: 'running', report: { state: 'failed', summary: 'worker crashed', at: fresh } })] })
    const blocked = ticket({ id: 't-block', assignments: [assignment({ state: 'running', report: { state: 'blocked', summary: 'needs permission', at: fresh } })] })
    const waiting = ticket({ id: 't-q', attention: { id: 'q1', question: '要改名吗？' } })
    const badDelivery = ticket({ id: 't-del', delivery: { error: 'no such session', at: fresh } })
    const ended = ticket({ id: 't-ended', ended: { at: fresh, by: 'executor', outcome: 'completed' }, assignments: [assignment({ report: { state: 'failed', summary: 'x', at: fresh } })] })
    const got = scanWatchdog({ threads: [], tickets: [failed, blocked, waiting, badDelivery, ended], now })
    expect(got.map(f => [f.kind, f.id])).toEqual([
      ['delivery-error', 't-del'],
      ['question-waiting', 't-q'],
      ['worker-stuck', 't-block'],
      ['worker-stuck', 't-fail'],
    ])
    expect(summarizeWatchdog(got)).toBe('delivery-error×1，question-waiting×1，worker-stuck×2')
  })

  it('staleMs is configurable and result ordering is deterministic', () => {
    const a = ticket({ id: 't-b', assignments: [assignment({ createdAt: old })] })
    const b = ticket({ id: 't-a', assignments: [assignment({ createdAt: old })] })
    const got = scanWatchdog({ threads: [], tickets: [a, b], now, staleMs: 60 * 60_000 })
    expect(got).toEqual([])
    expect(scanWatchdog({ threads: [], tickets: [a, b], now }).map(f => f.id)).toEqual(['t-a', 't-b'])
  })
})

const question = (patch: Partial<QuestionRecord>): QuestionRecord => ({
  question_id: 'q1', ticket_id: 't1', text: '要改名吗？', version: 1, status: 'delivery_failed', asked_at: old, ...patch,
})
const clearQuiescence = (ticketId: string, patch: Partial<WatchdogQuiescence['tickets'][number]> = {}): WatchdogQuiescence['tickets'][number] => ({
  ticket_id: ticketId, exists: true, ended: false, agent: 'missing', stopping: false, settling: false, starting: false, resuming: false,
  pending_effects: [], jobs: [], subagents: [], unknown: [], ...patch,
})

describe('watchdog v1 coverage, pause and evidence', () => {
  it('reports nothing at all while globally paused, even with every kind of trouble present', () => {
    const overdue = thread({ evaluating: { id: 'e1', threadKey: 'github:repo:1', triggerIds: ['g1'], strength: 'inferred', actor: { source: 'github', id: 'u' }, basis: { via: 'admission', cell: 'unlistedUnaddressed' }, policyVersion: 'p1', startedAt: old, deadline: deadlinePast } })
    const failed = ticket({ id: 't-fail', assignments: [assignment({ state: 'running', report: { state: 'failed', summary: 'worker crashed', at: fresh } })] })
    const badDelivery = ticket({ id: 't-del', delivery: { error: 'no delivery', at: fresh } })
    const stuck = ticket({ id: 't-stuck', assignments: [assignment({ id: 'a-old', createdAt: old })] })
    const lost = ticket({ id: 't-lost', assignments: [assignment({ id: 'a-run', state: 'running', startedAt: old })] })
    const quiescence: WatchdogQuiescence = { checked_at: now, tickets: [clearQuiescence('t-lost')] }
    const input = { threads: [overdue], tickets: [failed, badDelivery, stuck, lost], now, quiescence }
    expect(scanWatchdog(input).length).toBeGreaterThan(0)
    expect(scanWatchdog({ ...input, paused: true })).toEqual([])
  })

  it('does not report a pending Assignment that is legally waiting for prerequisite tickets', () => {
    const waiting = ticket({ id: 't-wait', waitingOn: ['t-prereq'], assignments: [assignment({ id: 'a-wait', createdAt: old })] })
    const stuck = ticket({ id: 't-stuck', assignments: [assignment({ id: 'a-old', createdAt: old })] })
    const got = scanWatchdog({ threads: [], tickets: [waiting, stuck], now })
    expect(got.map(f => [f.kind, f.id])).toEqual([['assignment-not-started', 't-stuck']])
  })

  it('only wakes for a delivery error that no delivery_failed Question already reports', () => {
    const badDelivery = ticket({ id: 't-del', delivery: { error: 'no such session', at: fresh } })
    const uncovered = scanWatchdog({ threads: [], tickets: [badDelivery], questions: [], now })
    expect(uncovered.map(f => [f.kind, f.wake])).toEqual([['delivery-error', true]])
    expect(uncovered[0]).toMatchObject({
      key: `delivery-error:t-del:${fresh}`,
      evidence: { state: 'delivery_failed', at: fresh, elapsedMs: 60_000, deliveryError: 'no such session' },
      suggestion: expect.stringContaining('superagent_retry'),
    })
    // A failed answer delivery is already covered by the answer.delivery_failed must notice.
    const covered = scanWatchdog({ threads: [], tickets: [badDelivery], questions: [question({ ticket_id: 't-del' })], now })
    expect(covered.map(f => [f.kind, f.wake, f.coveredBy])).toEqual([['delivery-error', false, 'answer.delivery_failed']])
    // Another ticket's failed Question, or a Question in a non-failed state, does not cover this ticket's delivery.
    expect(scanWatchdog({ threads: [], tickets: [badDelivery], questions: [question({ ticket_id: 't-other' })], now })[0]!.wake).toBe(true)
    expect(scanWatchdog({ threads: [], tickets: [badDelivery], questions: [question({ ticket_id: 't-del', status: 'open' })], now })[0]!.wake).toBe(true)
  })

  it('marks stuck workers and open questions as covered by their existing must notices, with evidence', () => {
    const failed = ticket({ id: 't-fail', assignments: [assignment({ state: 'running', report: { state: 'failed', summary: 'worker crashed', at: fresh } })] })
    const blocked = ticket({ id: 't-block', assignments: [assignment({ state: 'running', report: { state: 'blocked', summary: 'needs permission', at: fresh } })] })
    const waiting = ticket({ id: 't-q', attention: { id: 'q1', question: '要改名吗？' } })
    const got = scanWatchdog({ threads: [], tickets: [failed, blocked, waiting], now })
    expect(got.map(f => [f.kind, f.id, f.wake, f.coveredBy])).toEqual([
      ['question-waiting', 't-q', false, 'attention.raised'],
      ['worker-stuck', 't-block', false, 'task.blocked'],
      ['worker-stuck', 't-fail', false, 'task.failed'],
    ])
    expect(got.find(f => f.id === 't-fail')!.evidence).toMatchObject({ state: 'failed', at: fresh, elapsedMs: 60_000, assignmentId: 'a1', reportState: 'failed' })
    expect(got.find(f => f.id === 't-block')!.key).toBe(`worker-stuck:t-block:a1:blocked:${fresh}`)
  })

  it('reports worker-lost only while the latest running Assignment has a missing agent and nothing pending', () => {
    const lost = ticket({ id: 't-lost', assignments: [assignment({ id: 'a-lost', state: 'running', createdAt: old, startedAt: fresh })] })
    const quiescence: WatchdogQuiescence = { checked_at: now, tickets: [clearQuiescence('t-lost')] }
    const got = scanWatchdog({ threads: [], tickets: [lost], now, quiescence })
    expect(got.map(f => [f.kind, f.id, f.wake])).toEqual([['worker-lost', 't-lost', true]])
    expect(got[0]).toMatchObject({
      key: `worker-lost:t-lost:a-lost:${fresh}`,
      evidence: { state: 'running', at: fresh, elapsedMs: 60_000, assignmentId: 'a-lost', agent: 'missing', checkedAt: now },
      suggestion: expect.stringContaining('需确认'),
    })

    // Any pending effect, stopping/settling/starting/resuming, a live job/subagent, an unaskable host service, a
    // background-stop error, an idle/unknown agent or a missing snapshot keeps worker-lost quiet (conservative).
    const quietVariants: Partial<WatchdogQuiescence['tickets'][number]>[] = [
      { agent: 'idle' }, { agent: 'running' }, { exists: false }, { ended: true }, { stopping: true }, { settling: true }, { starting: true }, { resuming: true },
      { pending_effects: ['launch:a-other'] }, { pending_effects: ['delivery'] }, { jobs: [{ id: 'j1', name: 'sleep' }] }, { subagents: [{ id: 's1' }] },
      { unknown: ['subagents'] }, { error: 'kill failed' },
    ]
    for (const patch of quietVariants) {
      expect(scanWatchdog({ threads: [], tickets: [lost], now, quiescence: { checked_at: now, tickets: [clearQuiescence('t-lost', patch)] } })).toEqual([])
    }
    expect(scanWatchdog({ threads: [], tickets: [lost], now })).toEqual([])

    // A waiting/blocked/failed report, an open question, a pending Assignment or an ended ticket is never worker-lost.
    const waitingReport = ticket({ id: 't-lost', assignments: [assignment({ id: 'a-lost', state: 'running', startedAt: old, report: { state: 'waiting', summary: '等人触发', at: fresh } })] })
    expect(scanWatchdog({ threads: [], tickets: [waitingReport], now, quiescence })).toEqual([])
    const asked = ticket({ id: 't-lost', attention: { id: 'q1', question: '要改名吗？' }, assignments: [assignment({ id: 'a-lost', state: 'running', startedAt: old })] })
    expect(scanWatchdog({ threads: [], tickets: [asked], now, quiescence }).map(f => f.kind)).toEqual(['question-waiting'])
    const pending = ticket({ id: 't-lost', assignments: [assignment({ id: 'a-lost', state: 'pending', createdAt: old })] })
    expect(scanWatchdog({ threads: [], tickets: [pending], now, quiescence }).map(f => f.kind)).toEqual(['assignment-not-started'])
    const ended = ticket({ id: 't-lost', ended: { at: fresh, by: 'human', outcome: 'stopped' }, assignments: [assignment({ id: 'a-lost', state: 'running', startedAt: old })] })
    expect(scanWatchdog({ threads: [], tickets: [ended], now, quiescence })).toEqual([])
  })

  it('keeps evidence deterministic and sorted, and changes the incident key only when the evidence timestamp changes', () => {
    const b = ticket({ id: 't-b', delivery: { error: 'B failed', at: fresh } })
    const a = ticket({ id: 't-a', delivery: { error: 'A failed', at: fresh } })
    const first = scanWatchdog({ threads: [], tickets: [b, a], now })
    const second = scanWatchdog({ threads: [], tickets: [a, b], now })
    expect(first).toEqual(second)
    expect(first.map(f => [f.kind, f.id, f.key])).toEqual([
      ['delivery-error', 't-a', `delivery-error:t-a:${fresh}`],
      ['delivery-error', 't-b', `delivery-error:t-b:${fresh}`],
    ])
    // Same evidence one tick later: the key is unchanged, only elapsedMs grows.
    const later = scanWatchdog({ threads: [], tickets: [a, b], now: '2026-12-15T03:00:30.000Z' })
    expect(later.map(f => f.key)).toEqual(first.map(f => f.key))
    expect(later[0]!.evidence!.elapsedMs).toBe(90_000)
    // New evidence timestamp: a new incident key.
    const retried = ticket({ id: 't-a', delivery: { error: 'A failed again', at: '2026-12-15T03:00:20.000Z' } })
    expect(scanWatchdog({ threads: [], tickets: [retried], now })[0]!.key).toBe('delivery-error:t-a:2026-12-15T03:00:20.000Z')
    expect(summarizeWatchdog(later)).toBe('delivery-error×2')
  })
})
