import { describe, expect, it } from 'vitest'
import { scanWatchdog, summarizeWatchdog } from '../src/watchdog.ts'
import type { Thread, Ticket } from '../src/core/model.ts'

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
