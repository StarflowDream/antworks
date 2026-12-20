/**
 * Watchdog v2 pure rules: progress-stalled (idle worker with nothing in flight), repeated-failure (a pattern of failed
 * reports inside a window) and question-reminder (one reminder for a still-open Question). Also checks the conservative
 * non-triggers: running agents, live jobs/subagents/pending effects, fresh deliveries, parked reports, answered
 * questions, legacy attention without a Question record, and the one-reminder cap.
 */
import { describe, expect, it } from 'vitest'
import { scanWatchdog, summarizeWatchdog, watchdogProgressActivityAt, type WatchdogQuiescence } from '../src/watchdog.ts'
import type { Assignment, QuestionRecord, Ticket } from '../src/core/model.ts'

const NOW = Date.parse('2026-12-20T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()
const now = iso(NOW)
const minutes = (n: number): number => n * 60_000

const assignment = (patch: Partial<Assignment>): Assignment => ({ id: 'a1', state: 'running', createdAt: iso(NOW - minutes(60)), ...patch })
const ticket = (patch: Partial<Ticket>): Ticket => ({
  id: 't1', title: '长任务', decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
  createdAt: iso(NOW - minutes(120)), updatedAt: iso(NOW - minutes(60)), origin: { triggerId: 'g1', triggerIds: ['g1'] }, ...patch,
})
const question = (patch: Partial<QuestionRecord> = {}): QuestionRecord => ({
  question_id: 'q1', ticket_id: 't1', text: '要改名吗？', version: 1, status: 'open', asked_at: iso(NOW - minutes(45)), ...patch,
})
const entry = (ticketId: string, patch: Partial<WatchdogQuiescence['tickets'][number]> = {}): WatchdogQuiescence['tickets'][number] => ({
  ticket_id: ticketId, exists: true, ended: false, agent: 'idle', stopping: false, settling: false, starting: false, resuming: false,
  pending_effects: [], jobs: [], subagents: [], unknown: [], ...patch,
})

describe('watchdogProgressActivityAt', () => {
  it('uses the newest timestamp among report, delivery, idle turn end, start and creation', () => {
    const base = { id: 'a1', state: 'running' as const, createdAt: iso(NOW - minutes(50)) }
    expect(watchdogProgressActivityAt({ ...base })).toBe(base.createdAt)
    expect(watchdogProgressActivityAt({ ...base, startedAt: iso(NOW - minutes(40)), report: { state: 'progress', summary: 'x', at: iso(NOW - minutes(30)) } })).toBe(iso(NOW - minutes(30)))
    expect(watchdogProgressActivityAt({ ...base, report: { state: 'progress', summary: 'x', at: iso(NOW - minutes(30)) }, deliveredAt: iso(NOW - minutes(20)) })).toBe(iso(NOW - minutes(20)))
    expect(watchdogProgressActivityAt({ ...base, idleAt: iso(NOW - minutes(5)), deliveredAt: iso(NOW - minutes(20)) })).toBe(iso(NOW - minutes(5)))
  })
})

describe('watchdog v2 progress-stalled', () => {
  const stalled = (patch: Partial<Assignment> = {}) => ticket({
    id: 't-stall', assignments: [assignment({ id: 'a-run', report: { state: 'progress', summary: '做到一半', at: iso(NOW - minutes(20)) }, ...patch })],
  })
  const quiescence = (patch: Partial<WatchdogQuiescence['tickets'][number]> = {}): WatchdogQuiescence => ({ checked_at: now, tickets: [entry('t-stall', patch)] })

  it('reports a running Assignment whose idle agent has been quiet past the window, with the activity time as evidence', () => {
    const t = stalled()
    const got = scanWatchdog({ threads: [], tickets: [t], now, quiescence: quiescence() })
    expect(got.map(f => [f.kind, f.id, f.wake])).toEqual([['progress-stalled', 't-stall', true]])
    const finding = got[0]!
    expect(finding.key).toBe(`progress-stalled:t-stall:a-run:${iso(NOW - minutes(20))}`)
    expect(finding.evidence).toEqual({
      state: 'progress', at: iso(NOW - minutes(20)), elapsedMs: minutes(20), assignmentId: 'a-run', agent: 'idle', reportState: 'progress', checkedAt: now,
    })
    expect(finding.summary).toContain('已空闲 20 分钟')
    expect(finding.suggestion).toContain('需确认')
    expect(finding.suggestion).toContain('superagent_status')
    // A finding without a progress report uses the start/delivery time and state running.
    const quiet = ticket({ id: 't-stall', assignments: [assignment({ id: 'a-run', createdAt: iso(NOW - minutes(30)), startedAt: iso(NOW - minutes(25)) })] })
    const noReport = scanWatchdog({ threads: [], tickets: [quiet], now, quiescence: quiescence() })
    expect(noReport[0]).toMatchObject({ kind: 'progress-stalled', evidence: { state: 'running', at: iso(NOW - minutes(25)), elapsedMs: minutes(25), assignmentId: 'a-run', agent: 'idle' } })
    expect(noReport[0]!.evidence!.reportState).toBeUndefined()
  })

  it('never reports a busy worker, live jobs, pending effects, a changed snapshot or a fresh activity', () => {
    const t = stalled()
    // Normal long-running work: agent running or any job/subagent/pending effect present.
    const busy: Partial<WatchdogQuiescence['tickets'][number]>[] = [
      { agent: 'running' }, { jobs: [{ id: 'j1', name: 'build' }] }, { subagents: [{ id: 's1' }] }, { pending_effects: ['delivery'] },
      { stopping: true }, { settling: true }, { starting: true }, { resuming: true }, { unknown: ['jobs'] }, { error: 'boom' },
      { exists: false }, { ended: true },
    ]
    for (const patch of busy) expect(scanWatchdog({ threads: [], tickets: [t], now, quiescence: quiescence(patch) })).toEqual([])
    // No snapshot at all: fail-conservative, never guess.
    expect(scanWatchdog({ threads: [], tickets: [t], now })).toEqual([])
    // Fresh input delivery or idle end after the report is activity, not silence.
    expect(scanWatchdog({ threads: [], tickets: [stalled({ deliveredAt: iso(NOW - minutes(5)) })], now, quiescence: quiescence() })).toEqual([])
    expect(scanWatchdog({ threads: [], tickets: [stalled({ idleAt: iso(NOW - minutes(5)) })], now, quiescence: quiescence() })).toEqual([])
    // Exactly at the threshold is not yet past it; an injectable window is honored.
    expect(scanWatchdog({ threads: [], tickets: [stalled()], now, quiescence: quiescence(), progressStaleMs: minutes(20) })).toEqual([])
    expect(scanWatchdog({ threads: [], tickets: [stalled()], now, quiescence: quiescence(), progressStaleMs: minutes(19) })).toHaveLength(1)
    expect(scanWatchdog({ threads: [], tickets: [stalled({ report: { state: 'progress', summary: 'x', at: iso(NOW - minutes(20)) } })], now, quiescence: quiescence(), progressStaleMs: minutes(5) })).toHaveLength(1)
  })

  it('does not report legally parked work', () => {
    const patchQuiescence = quiescence()
    for (const state of ['waiting', 'blocked', 'failed', 'ready', 'dropped'] as const) {
      const parked = ticket({ id: 't-stall', assignments: [assignment({ id: 'a-run', report: { state, summary: 'x', at: iso(NOW - minutes(20)) } })] })
      const kinds = scanWatchdog({ threads: [], tickets: [parked], now, quiescence: patchQuiescence }).map(f => f.kind)
      expect(kinds).not.toContain('progress-stalled')
      if (state === 'waiting' || state === 'ready' || state === 'dropped') expect(kinds).toEqual([])
    }
    // Undelivered inputs or an open question mean someone/something else owns the next step.
    const undelivered = ticket({ id: 't-stall', undelivered: ['in-1'], assignments: [assignment({ id: 'a-run', report: { state: 'progress', summary: 'x', at: iso(NOW - minutes(20)) } })] })
    expect(scanWatchdog({ threads: [], tickets: [undelivered], now, quiescence: patchQuiescence })).toEqual([])
    const asking = ticket({ id: 't-stall', attention: { id: 'q1', question: '要改名吗？' }, assignments: [assignment({ id: 'a-run', report: { state: 'progress', summary: 'x', at: iso(NOW - minutes(20)) } })] })
    expect(scanWatchdog({ threads: [], tickets: [asking], now, quiescence: patchQuiescence, questions: [question()] }).map(f => f.kind)).not.toContain('progress-stalled')
    // A pending Assignment is the existing assignment-not-started rule's job, not progress-stalled.
    const pending = ticket({ id: 't-stall', assignments: [assignment({ id: 'a-run', state: 'pending', createdAt: iso(NOW - minutes(20)) })] })
    expect(scanWatchdog({ threads: [], tickets: [pending], now, quiescence: patchQuiescence }).map(f => f.kind)).toEqual(['assignment-not-started'])
  })

  it('does not overlap worker-lost: a missing agent stays worker-lost, an idle agent is progress-stalled', () => {
    const t = stalled()
    const missing = scanWatchdog({ threads: [], tickets: [t], now, quiescence: quiescence({ agent: 'missing' }) })
    expect(missing.map(f => f.kind)).toEqual(['worker-lost'])
    expect(scanWatchdog({ threads: [], tickets: [t], now, quiescence: quiescence({ agent: 'idle' }) }).map(f => f.kind)).toEqual(['progress-stalled'])
  })
})

describe('watchdog v2 repeated-failure', () => {
  const failed = (id: string, at: number, summary = '测试失败') => assignment({ id, state: 'ended', createdAt: iso(at - minutes(5)), endedAt: iso(at), report: { state: 'failed', summary, at: iso(at) } })

  it('wakes only when the latest report is still failed and enough failures fall in the window', () => {
    const three = ticket({ id: 't-rep', title: '反复失败', assignments: [failed('a1', NOW - minutes(30)), failed('a2', NOW - minutes(20)), failed('a3', NOW - minutes(2), '第三次失败')] })
    const got = scanWatchdog({ threads: [], tickets: [three], now })
    expect(got.map(f => [f.kind, f.id, f.wake])).toEqual([['repeated-failure', 't-rep', true], ['worker-stuck', 't-rep', false]])
    const finding = got[0]!
    expect(finding.key).toBe(`repeated-failure:t-rep:a3:${iso(NOW - minutes(2))}:3`)
    expect(finding.evidence).toEqual({
      state: 'failed', at: iso(NOW - minutes(2)), elapsedMs: minutes(2), assignmentId: 'a3', reportState: 'failed', failureCount: 3, failureAssignmentIds: ['a1', 'a2', 'a3'],
    })
    expect(finding.summary).toContain('连续 3 次报 failed')
    expect(finding.suggestion).toContain('Watchdog 不会自动重试或停止')
    // A single failed report is still worker-stuck (covered by task.failed) and never repeated-failure.
    const one = ticket({ id: 't-one', assignments: [failed('a1', NOW - minutes(2))] })
    expect(scanWatchdog({ threads: [], tickets: [one], now }).map(f => f.kind)).toEqual(['worker-stuck'])
    // Threshold is configurable.
    expect(scanWatchdog({ threads: [], tickets: [three], now, failureThreshold: 4 }).map(f => f.kind)).toEqual(['worker-stuck'])
    expect(scanWatchdog({ threads: [], tickets: [ticket({ id: 't-two', assignments: [failed('a1', NOW - minutes(8)), failed('a2', NOW - minutes(2))] })], now, failureThreshold: 2 }).map(f => f.kind)).toEqual(['repeated-failure', 'worker-stuck'])
  })

  it('ignores failures outside the window, a recovered latest report and ended tickets', () => {
    const outside = ticket({ id: 't-old', assignments: [failed('a1', NOW - minutes(500)), failed('a2', NOW - minutes(400)), failed('a3', NOW - minutes(2))] })
    expect(scanWatchdog({ threads: [], tickets: [outside], now }).map(f => f.kind)).toEqual(['worker-stuck'])
    expect(scanWatchdog({ threads: [], tickets: [outside], now, failureWindowMs: minutes(600) }).map(f => f.kind)).toEqual(['repeated-failure', 'worker-stuck'])
    const recovered = ticket({ id: 't-rec', assignments: [failed('a1', NOW - minutes(30)), failed('a2', NOW - minutes(20)), failed('a3', NOW - minutes(10)), assignment({ id: 'a4', report: { state: 'progress', summary: '重试中', at: iso(NOW - minutes(1)) } })] })
    expect(scanWatchdog({ threads: [], tickets: [recovered], now }).map(f => f.kind)).toEqual([])
    const ended = ticket({ id: 't-end', ended: { at: iso(NOW - minutes(1)), by: 'human', outcome: 'stopped' }, assignments: [failed('a1', NOW - minutes(30)), failed('a2', NOW - minutes(20)), failed('a3', NOW - minutes(2))] })
    expect(scanWatchdog({ threads: [], tickets: [ended], now })).toEqual([])
  })

  it('a fourth failure produces a new incident key while the old one can be resolved', () => {
    const first = ticket({ id: 't-rep', assignments: [failed('a1', NOW - minutes(30)), failed('a2', NOW - minutes(20)), failed('a3', NOW - minutes(2))] })
    const k3 = scanWatchdog({ threads: [], tickets: [first], now }).find(f => f.kind === 'repeated-failure')!.key
    const second = ticket({ id: 't-rep', assignments: [...first.assignments, failed('a4', NOW - minutes(1))] })
    const k4 = scanWatchdog({ threads: [], tickets: [second], now }).find(f => f.kind === 'repeated-failure')!.key
    expect(k4).not.toBe(k3)
    expect(k4).toContain(':4')
    expect(scanWatchdog({ threads: [], tickets: [second], now: iso(NOW + minutes(1)) }).find(f => f.kind === 'repeated-failure')!.key).toBe(k4)
  })
})

describe('watchdog v2 question-reminder', () => {
  const q = (patch: Partial<QuestionRecord> = {}): QuestionRecord => question({ ticket_id: 't-q', ...patch })
  it('sends one reminder for a Question still open past the threshold, with its ask time as evidence', () => {
    const t = ticket({ id: 't-q', attention: { id: 'q1', question: '要改名吗？' } })
    const got = scanWatchdog({ threads: [], tickets: [t], questions: [q()], now })
    expect(got.map(f => [f.kind, f.id, f.wake])).toEqual([['question-reminder', 't-q', true], ['question-waiting', 't-q', false]])
    const reminder = got[0]!
    expect(reminder.key).toBe('question-reminder:t-q:q1')
    expect(reminder.evidence).toEqual({ state: 'open', at: iso(NOW - minutes(45)), elapsedMs: minutes(45), questionId: 'q1' })
    expect(reminder.summary).toContain('已等待 45 分钟')
    expect(reminder.severity).toBe('warning')
    expect(reminder.suggestion).toContain('只提醒一次')
    // One reminder per question: elapsed grows but the key never changes, so the effect raises only once.
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q()], now: iso(NOW + minutes(120)) })[0]!.key).toBe(reminder.key)
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q()], now: iso(NOW + minutes(120)) })[0]!.evidence!.elapsedMs).toBe(minutes(165))
  })

  it('does not remind a fresh, answered, failed-delivery, legacy or cleared question', () => {
    const t = ticket({ id: 't-q', attention: { id: 'q1', question: '要改名吗？' } })
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q({ asked_at: iso(NOW - minutes(5)) })], now }).map(f => f.kind)).toEqual(['question-waiting'])
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q({ asked_at: iso(NOW - minutes(30)) })], now }).map(f => f.kind)).toEqual(['question-waiting'])
    for (const status of ['answered_pending_delivery', 'delivered_to_worker', 'read_by_worker', 'delivery_failed', 'resolved', 'cancelled', 'superseded'] as const) {
      expect(scanWatchdog({ threads: [], tickets: [t], questions: [q({ status })], now }).map(f => f.kind)).toEqual(['question-waiting'])
    }
    // Legacy attention with no Question record, another ticket's Question, or a cleared attention never reminds.
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [], now }).map(f => f.kind)).toEqual(['question-waiting'])
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q({ ticket_id: 'other' })], now }).map(f => f.kind)).toEqual(['question-waiting'])
    expect(scanWatchdog({ threads: [], tickets: [ticket({ id: 't-q' })], questions: [q()], now })).toEqual([])
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q()], now, questionRemindMs: minutes(60) }).map(f => f.kind)).toEqual(['question-waiting'])
  })

  it('paused suppresses all v2 findings too and summarizeWatchdog counts the new kinds deterministically', () => {
    const t = ticket({ id: 't-q', attention: { id: 'q1', question: '要改名吗？' } })
    expect(scanWatchdog({ threads: [], tickets: [t], questions: [q()], now, paused: true })).toEqual([])
    const got = scanWatchdog({ threads: [], tickets: [t], questions: [q()], now })
    expect(summarizeWatchdog(got)).toBe('question-reminder×1，question-waiting×1')
  })
})
