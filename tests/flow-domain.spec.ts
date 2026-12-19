/**
 * P1b domain flow: Engine reports/answers/retry/end write flow facts and Questions in the same Store transaction, and the
 * Runtime passes the Store repositories through. Uses a real SQLite Store; the old in-memory suites stay on no-flow fallbacks.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnswerError, Engine, key, runningAssignment, waitsForPerson,
  type Assessor, type Assignment, type Candidate, type EngineOptions, type Executor, type FlowFactInput, type FlowRepository,
  type OutboundMessage, type Outcome, type Policy, type QuestionRecord, type QuestionRepository, type Ticket, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { inputMessage } from '../src/executor/dsh.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let directory: string
let dbCounter = 0
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-flow-domain-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const member = { source: 'chat', id: 'alice' }
function trigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true, at: `2026-09-23T00:00:${id.padStart(2, '0')}Z`,
    text: `message ${id}`, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {}, ...overrides }
}

interface HarnessOptions {
  /** `null` leaves flow out of EngineOptions, as old tests do. */
  flow?: FlowRepository | null
  /** `null` leaves questions out of EngineOptions, as old tests do. */
  questions?: QuestionRepository | null
  /** Throws before appending a matching fact, to test rollback of the surrounding transaction. */
  failFlowOn?: (fact: FlowFactInput) => boolean
}

function harness(options: HarnessOptions = {}) {
  const store = new Store(join(directory, `db-${++dbCounter}.sqlite`))
  const outbox: OutboundMessage[] = []
  const withdrawn: string[] = []
  const requests: Candidate[] = []
  const assessor: Assessor = { request: vi.fn(candidate => { requests.push(candidate) }), release: vi.fn() }
  const launches: [Ticket, Assignment][] = []
  const deliveries = new Set<string>()
  const delivered: [string, string][] = []
  const executor: Executor = {
    start: vi.fn((ticket, assignment) => { launches.push([ticket, assignment]) }),
    deliver: vi.fn(ticket => { deliveries.add(ticket.id) }),
    stop: vi.fn(),
  }
  let version = 'v1', paused = false
  const policy: Policy = {
    get version() { return version }, get paused() { return paused }, evalTimeoutMs: 60_000,
    gate: (t, thread) => !t.human ? { admissible: false, reason: 'not human' } : t.actor.id === 'alice' ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } }
      : thread.subscriptions.length ? { admissible: true, strength: 'inferred', basis: { via: 'followup' } } : { admissible: false, reason: 'not a member' },
    revalidate: () => version !== 'revoked',
    admitsInferred: rules => rules.length > 0,
  }
  let clock = 0
  const scope: EngineOptions['scope'] = { scope: () => ({ listened: true, observed: false }) }
  const queued: EngineOptions['outbox'] = {
    send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
    status: id => outbox.some(item => item.id === id) ? 'pending' : undefined,
    withdraw: id => { withdrawn.push(id) },
  }
  const realFlow = store.flow
  const flow = options.flow === null ? undefined : options.flow ?? (options.failFlowOn ? {
    get: (eventId: string) => realFlow.get(eventId),
    listAfter: (afterSeq: number, limit?: number) => realFlow.listAfter(afterSeq, limit),
    append: (fact: FlowFactInput) => { if (options.failFlowOn!(fact)) throw new Error('flow write failed'); return realFlow.append(fact) },
  } satisfies FlowRepository : realFlow)
  const questions = options.questions === null ? undefined : options.questions ?? store.questions
  const engine = new Engine({ repo: store, scope, policy: () => policy, assessor, executor, outbox: queued,
    now: () => new Date(Date.UTC(2026, 8, 23, 0, 0, clock)).toISOString(),
    ...flow ? { flow } : {}, ...questions ? { questions } : {} })
  /** Simulate the executor starting queued assignments and delivering pending ticket inputs. */
  function settle({ launch = true } = {}) {
    for (;;) {
      const next = launch ? launches.shift() : undefined
      if (next) { engine.assignmentStarted(next[0].id, next[1].id); continue }
      const [ticketId] = deliveries
      if (ticketId === undefined) return
      deliveries.delete(ticketId)
      const ticket = store.tickets.get(ticketId)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || ticket.ended || !assignment) continue
      for (const inputId of [...ticket.undelivered]) { delivered.push([ticketId, inputId]); engine.inputsDelivered(ticketId, assignment.id, [inputId]) }
    }
  }
  const pump = () => { engine.evaluateDue(); settle() }
  const decide = (candidate: Candidate, outcome: Outcome) => engine.decide(candidate.triggers[0]!.id, { ...outcome, evalId: candidate.evalId })
  /** Accept a ticket from a member's Trigger on `thread` and return its id. */
  function accept(id = '1', thread = 't1'): string {
    engine.receive(trigger(id, { threads: [{ source: 'chat', id: thread }] })); pump()
    const decision = decide(requests.at(-1)!, { kind: 'accept', title: `Fix ${id}`, scope: 'small', reason: 'requested', acknowledgement: 'ok' })
    settle()
    return decision.ticketId!
  }
  /** Simulate the worker's Session taking the delivered Inputs into a step. */
  const read = (ticketId: string) => engine.inputsRead(ticketId, store.tickets.get(ticketId)!.inputs.flatMap(input =>
    (input.kind === 'trigger' || input.kind === 'answer') && input.readAt === null ? [input.id] : []))
  const facts = () => store.flow.listAfter(0, 1000)
  return { store, engine, outbox, withdrawn, requests, assessor, executor, launched: launches, delivered, settle, pump, read, accept, facts,
    tick: (seconds: number) => { clock += seconds },
    setPaused: (value: boolean) => { paused = value } }
}

describe('flow facts and Questions in the domain', () => {
  it('writes task.accepted in the accept transaction and rolls the accept back when that fact cannot be written', () => {
    const h = harness()
    const ticketId = h.accept()
    expect(h.facts()).toEqual([expect.objectContaining({ seq: 1, event_id: `ticket:${ticketId}:accepted`, kind: 'task.accepted', ticket_id: ticketId,
      title: 'Fix 1', occurred_at: '2026-09-23T00:00:00.000Z', wake: 'quiet', priority: 'normal', state: 'accepted',
      coalesce_key: `ticket:${ticketId}:status`, payload: { decision_id: expect.any(String), trigger_id: '1' } })])
    expect(h.facts()[0]).not.toHaveProperty('outcome')
    h.store.close()

    const failed = harness({ failFlowOn: fact => fact.kind === 'task.accepted' })
    expect(() => failed.accept()).toThrow('flow write failed')
    expect(failed.store.tickets.list()).toEqual([])
    expect(failed.facts()).toEqual([])
    expect(failed.store.decisions.byThread('chat:t1')).toEqual([])
    expect(failed.store.threads.get('chat:t1')?.subscriptions).toEqual([])
    expect(failed.outbox).toEqual([])
    failed.store.close()
  })

  it('records report facts by state (quiet progress/waiting, must conclusions), truncates long summaries, and writes one terminal fact per ending transaction', () => {
    const h = harness()
    const ticketId = h.accept()
    h.tick(1)
    h.engine.report(ticketId, { state: 'progress', summary: 'working' })
    let last = h.facts().at(-1)!
    expect(last).toMatchObject({ kind: 'task.progress', wake: 'quiet', priority: 'normal', ticket_id: ticketId, state: 'progress',
      summary: 'working', summary_truncated: false, coalesce_key: `ticket:${ticketId}:status` })
    expect(last.occurred_at).toBe('2026-09-23T00:00:01.000Z')
    expect(last.event_id).toMatch(/^report:/)
    expect(last.event_id).toContain(runningAssignment(h.store.tickets.get(ticketId)!)!.id)
    const assignmentId = runningAssignment(h.store.tickets.get(ticketId)!)!.id

    h.tick(1)
    h.engine.report(ticketId, { state: 'waiting', summary: 'idle' })
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.waiting', wake: 'quiet', priority: 'normal', state: 'waiting', summary: 'idle' })
    h.tick(1)
    h.engine.report(ticketId, { state: 'progress', summary: 'x'.repeat(1001) })
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.progress', wake: 'quiet', summary: 'x'.repeat(1000), summary_truncated: true })
    h.tick(1)
    h.engine.report(ticketId, { state: 'blocked', summary: 'need a call' })
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.blocked', wake: 'must', priority: 'normal', state: 'blocked', summary: 'need a call' })
    h.tick(1)
    h.engine.report(ticketId, { state: 'failed', summary: 'broke' })
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.failed', wake: 'must', state: 'failed', summary: 'broke' })
    // The same assignment, time and state derive the same event_id; appending it again returns the original fact.
    expect(h.store.flow.append({ event_id: `report:${ticketId}:${assignmentId}:2026-09-23T00:00:05.000Z:failed`, kind: 'task.failed',
      occurred_at: '2026-09-23T00:00:05.000Z', wake: 'must', priority: 'normal' })).toMatchObject({ event_id: h.facts().at(-1)!.event_id })

    // A ready report that ends the ticket writes only the terminal fact: no task.ready in the same transaction.
    const beforeReady = h.facts().length
    h.tick(1)
    h.engine.report(ticketId, { state: 'ready', summary: 'done' })
    const added = h.facts().slice(beforeReady)
    expect(added.map(fact => fact.kind)).toEqual(['task.completed'])
    expect(added[0]).toMatchObject({ event_id: `ticket:${ticketId}:ended`, kind: 'task.completed', wake: 'must', priority: 'normal',
      ticket_id: ticketId, state: 'completed', outcome: 'completed', title: 'Fix 1', payload: { by: 'executor', outcome: 'completed' } })
    expect(h.facts().filter(fact => fact.kind === 'task.ready')).toEqual([])

    // A dropped report ends through the same single terminal fact, with outcome dropped.
    const dropped = h.accept('2', 't2')
    h.tick(1)
    const beforeDrop = h.facts().length
    h.engine.report(dropped, { state: 'dropped', summary: 'nothing to do' })
    expect(h.facts().slice(beforeDrop).map(fact => fact.kind)).toEqual(['task.dropped'])
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.dropped', wake: 'must', outcome: 'dropped', state: 'dropped', ticket_id: dropped })

    // A ready report on a ticket whose PR is still open is its own must fact; the later close writes one terminal fact.
    const waiting = h.accept('3', 't3')
    h.engine.bindThread(waiting, { source: 'gh', id: 'pr-30' }, true)
    h.tick(1)
    h.engine.report(waiting, { state: 'ready', summary: 'waiting for PR' })
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.ready', wake: 'must', state: 'ready' })
    expect(h.store.tickets.get(waiting)!.ended).toBeUndefined()
    const beforeMerge = h.facts().length
    h.tick(1)
    h.engine.threadClosed({ source: 'gh', id: 'pr-30' }, 'merged', '2026-09-23T00:00:20.000Z')
    expect(h.facts().slice(beforeMerge).map(fact => fact.kind)).toEqual(['task.merged'])
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.merged', wake: 'must', outcome: 'merged', state: 'merged',
      occurred_at: '2026-09-23T00:00:20.000Z' })

    // A PR closed without merging ends as cancelled with outcome closed (the terminal kind with no dedicated task.closed).
    const closed = h.accept('4', 't4')
    h.engine.bindThread(closed, { source: 'gh', id: 'pr-40' }, true)
    h.tick(1)
    h.engine.report(closed, { state: 'ready', summary: 'waiting for PR' })
    const beforeClose = h.facts().length
    h.tick(1)
    h.engine.threadClosed({ source: 'gh', id: 'pr-40' }, 'closed', '2026-09-23T00:00:30.000Z')
    expect(h.facts().slice(beforeClose).map(fact => fact.kind)).toEqual(['task.cancelled'])
    expect(h.facts().at(-1)).toMatchObject({ kind: 'task.cancelled', wake: 'must', outcome: 'closed', state: 'closed' })
    h.store.close()
  })

  it('keeps Questions and facts aligned while reports ask, keep, replace and clear attention', () => {
    const h = harness()
    const ticketId = h.accept()
    const assignmentId = runningAssignment(h.store.tickets.get(ticketId)!)!.id
    h.tick(1)
    const asked = h.engine.report(ticketId, { state: 'progress', summary: 'need a call', question: 'Which color?', askedBy: '1' })
    expect(asked.attention).toMatchObject({ question: 'Which color?', triggerId: '1' })
    const q1 = h.store.questions.openByTicket(ticketId)!
    expect(q1).toEqual({ question_id: asked.attention!.id, ticket_id: ticketId, assignment_id: assignmentId, text: 'Which color?', version: 1,
      status: 'open', asked_at: '2026-09-23T00:00:01.000Z', trigger_id: '1' })
    expect(h.store.tickets.get(ticketId)!.attention).toEqual(asked.attention)
    const raised = h.facts().filter(fact => fact.kind === 'attention.raised')
    expect(raised).toEqual([expect.objectContaining({ event_id: `attention:${q1.question_id}:raised`, kind: 'attention.raised', wake: 'must', priority: 'urgent',
      ticket_id: ticketId, assignment_id: assignmentId, question_id: q1.question_id, state: 'open', title: 'Fix 1', summary: 'Which color?',
      summary_truncated: false, coalesce_key: `ticket:${ticketId}:attention`, payload: { question: 'Which color?', version: 1 } })])

    // Keeping the same question on a blocked report leaves one open Question and raises nothing new.
    h.tick(1)
    const kept = h.engine.report(ticketId, { state: 'blocked', summary: 'still waiting' })
    expect(kept.attention).toEqual(asked.attention)
    expect(h.store.questions.listByTicket(ticketId)).toEqual([q1])
    expect(h.facts().filter(fact => fact.kind === 'attention.raised')).toHaveLength(1)
    expect(h.facts().filter(fact => fact.kind === 'task.blocked').at(-1)).toMatchObject({ wake: 'must', question_id: q1.question_id })

    // A new question supersedes the old one: quiet attention.resolved, then must/urgent attention.raised.
    h.tick(1)
    const replaced = h.engine.report(ticketId, { state: 'progress', summary: 'other question', question: 'Which size?' })
    expect(replaced.attention).toMatchObject({ question: 'Which size?' })
    const [oldQ, newQ] = h.store.questions.listByTicket(ticketId) as [QuestionRecord, QuestionRecord]
    expect(oldQ).toMatchObject({ question_id: q1.question_id, status: 'superseded', resolved_at: '2026-09-23T00:00:03.000Z', resolved_by: 'report' })
    expect(newQ).toMatchObject({ ticket_id: ticketId, text: 'Which size?', version: 1, status: 'open', asked_at: '2026-09-23T00:00:03.000Z' })
    expect(newQ).not.toHaveProperty('trigger_id')
    expect(h.store.questions.openByTicket(ticketId)).toEqual(newQ)
    expect(h.store.tickets.get(ticketId)!.attention).toEqual(replaced.attention)
    expect(h.withdrawn).toEqual([key('attention-reply', q1.question_id)])
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved').at(-1)).toMatchObject({ event_id: `attention:${q1.question_id}:resolved`,
      wake: 'quiet', priority: 'normal', ticket_id: ticketId, question_id: q1.question_id, supersedes: [q1.question_id], state: 'superseded',
      reason_code: 'replaced', coalesce_key: `ticket:${ticketId}:attention` })
    expect(h.facts().filter(fact => fact.kind === 'attention.raised').at(-1)).toMatchObject({ event_id: `attention:${newQ.question_id}:raised`,
      question_id: newQ.question_id, wake: 'must', priority: 'urgent', payload: { question: 'Which size?', version: 1 } })
    expect(h.withdrawn).toEqual([key('attention-reply', q1.question_id)])

    // Clearing through question:null resolves the live Question and removes the compatibility projection.
    h.tick(1)
    const cleared = h.engine.report(ticketId, { state: 'progress', summary: 'answered', question: null })
    expect(cleared).not.toHaveProperty('attention')
    expect(h.store.tickets.get(ticketId)!.attention).toBeUndefined()
    expect(h.store.questions.listByTicket(ticketId).at(-1)).toMatchObject({ question_id: newQ.question_id, status: 'resolved',
      resolved_at: '2026-09-23T00:00:04.000Z', resolved_by: 'report' })
    expect(h.store.questions.openByTicket(ticketId)).toBeUndefined()
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved').at(-1)).toMatchObject({ question_id: newQ.question_id,
      supersedes: [newQ.question_id], state: 'resolved', reason_code: 'cleared', wake: 'quiet' })

    // Long questions stay complete in the Question and truncate only the fact text.
    h.tick(1)
    const long = 'q'.repeat(1005)
    const longAsked = h.engine.report(ticketId, { state: 'progress', summary: 'long question', question: long })
    expect(longAsked.attention!.question).toBe(long)
    expect(h.store.questions.openByTicket(ticketId)!.text).toBe(long)
    const longRaised = h.facts().filter(fact => fact.kind === 'attention.raised').at(-1)!
    expect(longRaised.summary).toBe('q'.repeat(1000))
    expect(longRaised.summary_truncated).toBe(true)
    expect(longRaised.payload).toMatchObject({ question: 'q'.repeat(1000), question_truncated: true, version: 1 })
    h.store.close()
  })

  it('clears a live open Question when a ready report ends the ticket, writing resolved before the terminal fact', () => {
    const h = harness()
    const ticketId = h.accept()
    h.tick(1)
    h.engine.report(ticketId, { state: 'progress', summary: 'need a call', question: 'Ready?' })
    const question = h.store.questions.openByTicket(ticketId)!
    h.tick(1)
    const before = h.facts().length
    h.engine.report(ticketId, { state: 'ready', summary: 'done' })
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'resolved', resolved_at: '2026-09-23T00:00:02.000Z', resolved_by: 'report' })
    expect(h.store.questions.openByTicket(ticketId)).toBeUndefined()
    expect(h.store.tickets.get(ticketId)).not.toHaveProperty('attention')
    const added = h.facts().slice(before)
    expect(added.map(fact => fact.kind)).toEqual(['attention.resolved', 'task.completed'])
    expect(added[0]).toMatchObject({ question_id: question.question_id, supersedes: [question.question_id], reason_code: 'cleared', wake: 'quiet' })
    expect(added[1]).toMatchObject({ kind: 'task.completed', wake: 'must', outcome: 'completed' })
    h.store.close()
  })

  it('accepts an answer atomically, delivers and reads it, resolves after the next report, and replaces on a new question', () => {
    const h = harness()
    const ticketId = h.accept()
    const assignmentId = runningAssignment(h.store.tickets.get(ticketId)!)!.id
    h.tick(1)
    h.engine.report(ticketId, { state: 'blocked', summary: 'need color', question: 'Which color?', askedBy: '1' })
    const question = h.store.questions.openByTicket(ticketId)!
    expect(waitsForPerson(h.store.tickets.get(ticketId)!)).toBe(true)
    const candidatesBefore = h.requests.length
    const decisionsBefore = h.store.decisions.byThread('chat:t1').length
    const outboxBefore = [...h.outbox]
    h.tick(1)
    const factsBefore = h.facts().length
    const result = h.engine.answerQuestion({ ticketId, questionId: question.question_id, version: 1, text: 'Blue', commandId: 'cmd-1' })
    expect(result.question).toMatchObject({ question_id: question.question_id, status: 'answered_pending_delivery', answered_at: '2026-09-23T00:00:02.000Z' })
    expect(result.input).toMatchObject({ id: key('input', ticketId, 'answer', 'cmd-1'), kind: 'answer', questionId: question.question_id,
      answerId: 'cmd-1', commandId: 'cmd-1', text: 'Blue', at: '2026-09-23T00:00:02.000Z' })
    expect(result.question.answer_input_id).toBe(result.input.id)
    const answeredTicket = h.store.tickets.get(ticketId)!
    expect(answeredTicket).not.toHaveProperty('attention')
    expect(answeredTicket.undelivered).toContain(result.input.id)
    expect(answeredTicket.inputs.find(input => input.id === result.input.id)).toEqual(result.input)
    expect(h.store.questions.get(question.question_id)).toEqual(result.question)
    expect(h.store.questions.openByTicket(ticketId)).toEqual(result.question)
    expect(waitsForPerson(answeredTicket)).toBe(false)
    expect(h.facts().slice(factsBefore).map(fact => fact.kind)).toEqual(['answer.accepted'])
    expect(h.facts().at(-1)).toMatchObject({ event_id: `answer:${result.input.id}:accepted`, kind: 'answer.accepted', wake: 'quiet', priority: 'normal',
      ticket_id: ticketId, question_id: question.question_id, state: 'answered_pending_delivery', coalesce_key: `ticket:${ticketId}:attention`,
      payload: { question_version: 1, answer_input_id: result.input.id, answer_id: 'cmd-1', command_id: 'cmd-1' } })
    // No mailbox, no outbox reply and no new Eval or decision.
    expect(h.outbox).toEqual(outboxBefore)
    expect(h.withdrawn).toEqual([])
    expect(h.requests).toHaveLength(candidatesBefore)
    expect(h.store.decisions.byThread('chat:t1')).toHaveLength(decisionsBefore)

    // A second answer for the same question conflicts and writes nothing.
    const factsAfterAccept = h.facts().length
    let duplicate: unknown
    try { h.engine.answerQuestion({ ticketId, questionId: question.question_id, version: 1, text: 'Red', commandId: 'cmd-2' }) } catch (error) { duplicate = error }
    expect(duplicate).toBeInstanceOf(AnswerError)
    expect((duplicate as AnswerError).code).toBe('questionNotOpen')
    expect(h.store.questions.get(question.question_id)).toEqual(result.question)
    expect(h.store.tickets.get(ticketId)!.inputs.filter(input => input.kind === 'answer')).toHaveLength(1)
    expect(h.facts()).toHaveLength(factsAfterAccept)

    // Delivery marks the Input and Question delivered and records answer.delivered.
    h.settle()
    expect(h.store.tickets.get(ticketId)!.inputs.find(input => input.id === result.input.id)).toMatchObject({
      kind: 'answer', deliveredTo: assignmentId, deliveredAt: '2026-09-23T00:00:02.000Z', readAt: null })
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'delivered_to_worker', delivered_at: '2026-09-23T00:00:02.000Z' })
    expect(h.store.questions.get(question.question_id)).not.toHaveProperty('read_at')
    expect(h.facts().at(-1)).toMatchObject({ event_id: `answer:${result.input.id}:delivered`, kind: 'answer.delivered', wake: 'quiet', priority: 'normal',
      ticket_id: ticketId, assignment_id: assignmentId, question_id: question.question_id, state: 'delivered_to_worker' })

    // A report before the answer was read leaves the Question live.
    h.tick(1)
    h.engine.report(ticketId, { state: 'progress', summary: 'still working' })
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'delivered_to_worker' })
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved')).toEqual([])

    // Reading the message marks it read by the worker and records answer.read.
    h.read(ticketId)
    expect(h.store.tickets.get(ticketId)!.inputs.find(input => input.id === result.input.id)).toMatchObject({ readAt: '2026-09-23T00:00:03.000Z' })
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'read_by_worker', read_at: '2026-09-23T00:00:03.000Z' })
    expect(h.facts().at(-1)).toMatchObject({ event_id: `answer:${result.input.id}:read`, kind: 'answer.read', wake: 'quiet', priority: 'normal',
      question_id: question.question_id, state: 'read_by_worker' })

    // The first report after the read resolves the Question quietly; it is not cleared by the read event itself.
    h.tick(1)
    h.engine.report(ticketId, { state: 'progress', summary: 'done with that answer' })
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'resolved', resolved_at: '2026-09-23T00:00:04.000Z', resolved_by: 'report' })
    expect(h.store.questions.openByTicket(ticketId)).toBeUndefined()
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved').at(-1)).toMatchObject({ event_id: `attention:${question.question_id}:resolved`,
      wake: 'quiet', question_id: question.question_id, supersedes: [question.question_id], state: 'resolved', reason_code: 'report_after_read' })

    // After an answered question is read, a report with a new question supersedes it and raises the new one.
    h.tick(1)
    h.engine.report(ticketId, { state: 'progress', summary: 'new question', question: 'Which font?' })
    const q2 = h.store.questions.openByTicket(ticketId)!
    h.tick(1)
    h.engine.answerQuestion({ ticketId, questionId: q2.question_id, version: 1, text: 'Serif', commandId: 'cmd-3' })
    h.settle()
    h.tick(1)
    h.read(ticketId)
    expect(h.store.questions.get(q2.question_id)).toMatchObject({ status: 'read_by_worker' })
    h.tick(1)
    const replaced = h.engine.report(ticketId, { state: 'progress', summary: 'next question', question: 'Any last?' })
    const all = h.store.questions.listByTicket(ticketId)
    expect(all.map(item => item.status)).toEqual(['resolved', 'superseded', 'open'])
    const q3 = all.at(-1)!
    expect(replaced.attention).toEqual({ id: q3.question_id, question: 'Any last?' })
    expect(h.store.tickets.get(ticketId)!.attention).toEqual(replaced.attention)
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved').at(-1)).toMatchObject({ question_id: q2.question_id,
      supersedes: [q2.question_id], state: 'superseded', reason_code: 'replaced', wake: 'quiet' })
    expect(h.facts().filter(fact => fact.kind === 'attention.raised').at(-1)).toMatchObject({ question_id: q3.question_id, wake: 'must', priority: 'urgent' })
    h.store.close()
  })

  it('never delivers an accepted answer after its Question is superseded by retry, by a new question, or the ticket ends', () => {
    const h = harness()
    const ticketId = h.accept()
    const assignmentId = runningAssignment(h.store.tickets.get(ticketId)!)!.id
    h.tick(1)
    h.engine.report(ticketId, { state: 'failed', summary: 'need', question: 'First?' })
    const question = h.store.questions.openByTicket(ticketId)!
    h.tick(1)
    const answer = h.engine.answerQuestion({ ticketId, questionId: question.question_id, version: 1, text: 'Answer one', commandId: 'cmd-retry' })
    expect(h.store.tickets.get(ticketId)!.undelivered).toContain(answer.input.id)
    // A failed delivery lets the stalled ticket be retried while the answer is still waiting.
    h.engine.deliveryFailed(ticketId, assignmentId, 'session busy')
    h.tick(1)
    h.engine.retryTicket(ticketId)
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'superseded', resolved_by: 'retry' })
    expect(h.store.tickets.get(ticketId)!.undelivered).not.toContain(answer.input.id)
    h.settle()
    expect(h.delivered).not.toContainEqual([ticketId, answer.input.id])
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'superseded' })
    expect(h.facts().some(fact => fact.kind === 'answer.delivered')).toBe(false)

    // A new question from a report supersedes the old one and drops its waiting answer too.
    const other = h.accept('2', 't2')
    h.tick(1)
    h.engine.report(other, { state: 'blocked', summary: 'need', question: 'Old question?' })
    const oldQuestion = h.store.questions.openByTicket(other)!
    h.tick(1)
    const oldAnswer = h.engine.answerQuestion({ ticketId: other, questionId: oldQuestion.question_id, version: 1, text: 'Old answer', commandId: 'cmd-old' })
    expect(h.store.tickets.get(other)!.undelivered).toContain(oldAnswer.input.id)
    h.tick(1)
    h.engine.report(other, { state: 'progress', summary: 'new question', question: 'New question?' })
    expect(h.store.questions.get(oldQuestion.question_id)).toMatchObject({ status: 'superseded' })
    expect(h.store.tickets.get(other)!.undelivered).not.toContain(oldAnswer.input.id)
    h.settle()
    expect(h.delivered).not.toContainEqual([other, oldAnswer.input.id])

    // Ending the ticket drops its waiting answer; nothing is delivered or marked read afterwards.
    const ended = h.accept('3', 't3')
    h.tick(1)
    h.engine.report(ended, { state: 'progress', summary: 'need', question: 'Still there?' })
    const endQuestion = h.store.questions.openByTicket(ended)!
    h.tick(1)
    const endAnswer = h.engine.answerQuestion({ ticketId: ended, questionId: endQuestion.question_id, version: 1, text: 'Too late', commandId: 'cmd-end' })
    expect(h.store.tickets.get(ended)!.undelivered).toContain(endAnswer.input.id)
    h.tick(1)
    h.engine.stopTicket(ended, 'done')
    expect(h.store.tickets.get(ended)!.undelivered).toEqual([])
    expect(h.store.questions.get(endQuestion.question_id)).toMatchObject({ status: 'cancelled' })
    h.settle()
    expect(h.delivered).not.toContainEqual([ended, endAnswer.input.id])
    expect(h.store.questions.get(endQuestion.question_id)).not.toHaveProperty('read_at')
    expect(h.facts().filter(fact => fact.kind === 'answer.delivered' && fact.ticket_id === ended)).toEqual([])
    h.store.close()
  })

  it('refuses invalid, stale or duplicate answers without side effects and rolls back when the answer fact cannot be written', () => {
    const h = harness({ failFlowOn: fact => fact.kind === 'answer.accepted' })
    const ticketId = h.accept()
    h.tick(1)
    h.engine.report(ticketId, { state: 'blocked', summary: 'need', question: 'Which color?' })
    const question = h.store.questions.openByTicket(ticketId)!
    const factsBefore = h.facts().length
    const expectCode = (request: Parameters<Engine['answerQuestion']>[0], code: string) => {
      let caught: unknown
      try { h.engine.answerQuestion(request) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(AnswerError)
      expect((caught as AnswerError).code).toBe(code)
      return caught as AnswerError
    }
    expectCode({ ticketId, questionId: 'missing', version: 1, text: 'Blue' }, 'questionNotFound')
    expectCode({ ticketId, questionId: question.question_id, version: 2, text: 'Blue' }, 'versionMismatch')
    expectCode({ ticketId, questionId: question.question_id, version: 1, text: '   ' }, 'emptyAnswer')
    expectCode({ ticketId: 'missing-ticket', questionId: question.question_id, version: 1, text: 'Blue' }, 'unknownTicket')
    expect(h.store.questions.get(question.question_id)!.status).toBe('open')
    expect(h.store.tickets.get(ticketId)!.attention).toEqual({ id: question.question_id, question: 'Which color?' })
    expect(h.store.tickets.get(ticketId)!.inputs.filter(input => input.kind === 'answer')).toEqual([])
    expect(h.facts()).toHaveLength(factsBefore)
    // A valid answer whose answer.accepted fact cannot be appended rolls the whole command back.
    expect(() => h.engine.answerQuestion({ ticketId, questionId: question.question_id, version: 1, text: 'Blue', commandId: 'cmd-1' }))
      .toThrow('flow write failed')
    expect(h.store.questions.get(question.question_id)!.status).toBe('open')
    expect(h.store.questions.get(question.question_id)!.answer_input_id).toBeUndefined()
    expect(h.store.tickets.get(ticketId)!.attention).toEqual({ id: question.question_id, question: 'Which color?' })
    expect(h.store.tickets.get(ticketId)!.inputs.filter(input => input.kind === 'answer')).toEqual([])
    expect(h.store.tickets.get(ticketId)!.undelivered).toEqual([])
    expect(h.facts()).toHaveLength(factsBefore)
    h.store.close()

    // An ended ticket and a resolved Question are refused; old answers do not come back.
    const other = harness()
    const otherTicket = other.accept('2', 't2')
    other.tick(1)
    other.engine.report(otherTicket, { state: 'progress', summary: 'need', question: 'Still want it?' })
    const otherQuestion = other.store.questions.openByTicket(otherTicket)!
    other.tick(1)
    other.engine.stopTicket(otherTicket, 'not needed')
    let ended: unknown
    try { other.engine.answerQuestion({ ticketId: otherTicket, questionId: otherQuestion.question_id, version: 1, text: 'Too late' }) } catch (error) { ended = error }
    expect(ended).toBeInstanceOf(AnswerError)
    expect((ended as AnswerError).code).toBe('ticketEnded')
    expect(other.store.questions.get(otherQuestion.question_id)).toMatchObject({ status: 'cancelled' })
    const stillOpen = other.accept('3', 't3')
    other.tick(1)
    other.engine.report(stillOpen, { state: 'progress', summary: 'ask', question: 'First?' })
    const q1 = other.store.questions.openByTicket(stillOpen)!
    other.tick(1)
    other.engine.report(stillOpen, { state: 'progress', summary: 'replace', question: 'Second?' })
    const q2 = other.store.questions.openByTicket(stillOpen)!
    let stale: unknown
    try { other.engine.answerQuestion({ ticketId: stillOpen, questionId: q1.question_id, version: 1, text: 'Too old' }) } catch (error) { stale = error }
    expect(stale).toBeInstanceOf(AnswerError)
    expect((stale as AnswerError).code).toBe('questionNotOpen')
    expect((stale as AnswerError).current).toMatchObject({ question_id: q1.question_id, status: 'superseded' })
    expect(other.store.questions.openByTicket(stillOpen)).toEqual(q2)
    // The paused policy is the caller's concern; the domain command itself only checks live tickets and open Questions.
    other.setPaused(true)
    const paused = other.engine.answerQuestion({ ticketId: stillOpen, questionId: q2.question_id, version: 1, text: 'Accepted by domain' })
    expect(paused.question.status).toBe('answered_pending_delivery')
    other.store.close()
  })

  it('supersedes a live Question and writes task.resumed on retry; ending cancels or expires a live Question and writes its terminal fact once', () => {
    const h = harness()
    const ticketId = h.accept()
    h.tick(1)
    h.engine.report(ticketId, { state: 'failed', summary: 'need help', question: 'Should I continue?' })
    const question = h.store.questions.openByTicket(ticketId)!
    expect(h.store.tickets.get(ticketId)!.attention).toEqual({ id: question.question_id, question: 'Should I continue?' })
    h.tick(1)
    const beforeRetry = h.facts().length
    const retried = h.engine.retryTicket(ticketId)
    const newAssignment = retried.assignments.at(-1)!
    expect(newAssignment).toMatchObject({ state: 'pending' })
    expect(retried).not.toHaveProperty('attention')
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'superseded', resolved_at: '2026-09-23T00:00:02.000Z', resolved_by: 'retry' })
    expect(h.store.questions.openByTicket(ticketId)).toBeUndefined()
    expect(h.withdrawn).toEqual([key('attention-reply', question.question_id)])
    expect(h.facts().slice(beforeRetry).map(fact => fact.kind)).toEqual(['attention.resolved', 'task.resumed'])
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved').at(-1)).toMatchObject({ wake: 'quiet', question_id: question.question_id,
      supersedes: [question.question_id], state: 'superseded', reason_code: 'retried' })
    expect(h.facts().at(-1)).toMatchObject({ event_id: `ticket:${ticketId}:resumed:${newAssignment.id}`, kind: 'task.resumed', wake: 'quiet',
      priority: 'normal', ticket_id: ticketId, assignment_id: newAssignment.id, state: 'pending',
      payload: { assignment_id: newAssignment.id, reason: 'retry' } })
    h.store.close()

    const e = harness()
    const stopped = e.accept('2', 't2')
    e.tick(1)
    e.engine.report(stopped, { state: 'progress', summary: 'need', question: 'Still want it?' })
    const stopQuestion = e.store.questions.openByTicket(stopped)!
    e.tick(1)
    const beforeStop = e.facts().length
    e.engine.stopTicket(stopped, 'human stop')
    const stopFacts = e.facts().slice(beforeStop)
    expect(stopFacts.map(fact => fact.kind)).toEqual(['attention.resolved', 'task.stopped'])
    expect(e.store.questions.get(stopQuestion.question_id)).toMatchObject({ status: 'cancelled', resolved_at: '2026-09-23T00:00:02.000Z', resolved_by: 'ticket_end' })
    expect(e.store.questions.openByTicket(stopped)).toBeUndefined()
    expect(e.store.tickets.get(stopped)).not.toHaveProperty('attention')
    expect(stopFacts[0]).toMatchObject({ event_id: `attention:${stopQuestion.question_id}:resolved`, kind: 'attention.resolved', wake: 'quiet',
      question_id: stopQuestion.question_id, supersedes: [stopQuestion.question_id], state: 'cancelled', reason_code: 'ended',
      payload: { question_version: 1, status: 'cancelled', outcome: 'stopped' } })
    expect(stopFacts[1]).toMatchObject({ event_id: `ticket:${stopped}:ended`, kind: 'task.stopped', wake: 'must', priority: 'normal', ticket_id: stopped,
      state: 'stopped', outcome: 'stopped', title: 'Fix 2', payload: { by: 'human', outcome: 'stopped', reason: 'human stop' } })
    // Ending once: a later report on the ended ticket is refused and writes no fact.
    const countAfterStop = e.facts().length
    expect(() => e.engine.report(stopped, { state: 'ready', summary: 'too late' })).toThrow(/ended/i)
    expect(e.facts()).toHaveLength(countAfterStop)

    const dropped = e.accept('3', 't3')
    e.tick(1)
    e.engine.report(dropped, { state: 'progress', summary: 'need', question: 'Drop it?' })
    const dropQuestion = e.store.questions.openByTicket(dropped)!
    e.tick(1)
    const beforeDrop = e.facts().length
    e.engine.report(dropped, { state: 'dropped', summary: 'not needed' })
    expect(e.facts().slice(beforeDrop).map(fact => fact.kind)).toEqual(['attention.resolved', 'task.dropped'])
    expect(e.store.questions.get(dropQuestion.question_id)).toMatchObject({ status: 'expired', resolved_by: 'ticket_end' })
    expect(e.store.questions.openByTicket(dropped)).toBeUndefined()
    expect(e.store.tickets.get(dropped)).not.toHaveProperty('attention')
    expect(e.facts().at(-1)).toMatchObject({ event_id: `ticket:${dropped}:ended`, kind: 'task.dropped', wake: 'must', outcome: 'dropped', state: 'dropped' })
    e.store.close()
  })

  it('rolls back a report and its Question writes when the report fact cannot be appended; a failed ending rolls back the ending too', () => {
    const h = harness({ failFlowOn: fact => fact.kind === 'task.blocked' || fact.kind === 'task.completed' })
    const ticketId = h.accept()
    h.tick(1)
    const beforeBlocked = h.facts().length
    expect(() => h.engine.report(ticketId, { state: 'blocked', summary: 'need', question: 'Which way?' })).toThrow('flow write failed')
    expect(h.store.tickets.get(ticketId)!.attention).toBeUndefined()
    expect(runningAssignment(h.store.tickets.get(ticketId)!)!.report).toBeUndefined()
    expect(h.store.questions.listByTicket(ticketId)).toEqual([])
    expect(h.facts()).toHaveLength(beforeBlocked)

    // A successful report with an open question, then a ready report whose terminal fact fails must roll back both the
    // report's Question resolution and the ticket ending.
    const reported = h.engine.report(ticketId, { state: 'progress', summary: 'ask', question: 'Which way?' })
    const question = h.store.questions.openByTicket(ticketId)!
    expect(question.question_id).toBe(reported.attention!.id)
    h.tick(1)
    const beforeReady = h.facts().length
    expect(() => h.engine.report(ticketId, { state: 'ready', summary: 'done' })).toThrow('flow write failed')
    const ticket = h.store.tickets.get(ticketId)!
    expect(ticket.ended).toBeUndefined()
    expect(ticket.attention).toEqual(reported.attention)
    expect(runningAssignment(ticket)!.report).toMatchObject({ state: 'progress', summary: 'ask' })
    expect(h.store.questions.get(question.question_id)).toMatchObject({ status: 'open' })
    expect(h.store.questions.get(question.question_id)!.resolved_at).toBeUndefined()
    expect(h.store.questions.openByTicket(ticketId)).toEqual(question)
    expect(h.facts()).toHaveLength(beforeReady)
    expect(h.facts().filter(fact => fact.kind === 'attention.resolved')).toEqual([])
    expect(h.facts().filter(fact => fact.kind === 'task.completed')).toEqual([])
    h.store.close()
  })

  it('keeps the old Engine behaviour when flow and questions are not supplied, including the answer command fallback', () => {
    const h = harness({ flow: null, questions: null })
    const ticketId = h.accept()
    expect(h.facts()).toEqual([])
    h.tick(1)
    const asked = h.engine.report(ticketId, { state: 'progress', summary: 'need', question: 'Which color?' })
    expect(asked.attention).toMatchObject({ question: 'Which color?' })
    const answer = h.engine.answerQuestion({ ticketId, questionId: asked.attention!.id, version: 1, text: 'Blue' })
    expect(answer.input).toMatchObject({ kind: 'answer', text: 'Blue', questionId: asked.attention!.id })
    expect(h.store.tickets.get(ticketId)).not.toHaveProperty('attention')
    expect(h.store.tickets.get(ticketId)!.undelivered).toContain(answer.input.id)
    h.settle()
    expect(h.store.tickets.get(ticketId)!.inputs.find(input => input.id === answer.input.id)).toMatchObject({ deliveredTo: expect.any(String), readAt: null })
    h.read(ticketId)
    expect(h.store.tickets.get(ticketId)!.inputs.find(input => input.id === answer.input.id)).toMatchObject({ readAt: expect.any(String) })
    const replaced = h.engine.report(ticketId, { state: 'progress', summary: 'next', question: 'Which size?' })
    expect(replaced.attention).toMatchObject({ question: 'Which size?' })
    const retried = h.engine.report(ticketId, { state: 'failed', summary: 'failed again' })
    expect(retried.attention).toMatchObject({ question: 'Which size?' })
    h.engine.retryTicket(ticketId)
    expect(h.store.tickets.get(ticketId)).not.toHaveProperty('attention')
    h.engine.report(ticketId, { state: 'ready', summary: 'done' })
    expect(h.store.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'completed' })
    expect(h.facts()).toEqual([])
    h.store.close()
  })

  it('renders answer inputs with their Question and answer references and their text', () => {
    const text = inputMessage({ id: 'in-answer', kind: 'answer', questionId: 'q-1', answerId: 'ans-1', commandId: 'cmd-1', text: 'Use the blue button', at: '2026-09-23T00:00:00.000Z' })!
    expect(text).toContain('q-1')
    expect(text).toContain('ans-1')
    expect(text).toContain('Use the blue button')
    const fallback = inputMessage({ id: 'in-answer', kind: 'answer', questionId: 'q-2', text: 'No ids here', at: '2026-09-23T00:00:00.000Z' })!
    expect(fallback).toContain('q-2')
    expect(fallback).toContain('in-answer')
    expect(fallback).toContain('No ids here')
    // Existing renderings are unchanged.
    expect(inputMessage({ id: 'i2', kind: 'text', at: '', text: 'Please also update the docs' })).toBe('Please also update the docs')
    expect(inputMessage({ id: 'r', kind: 'resumed', triggerId: 't', at: '' })).toContain('hand it back with orchestrator_trigger_handback')
  })
})

describe('Runtime wiring of flow and Questions', () => {
  let host: Host | undefined
  afterEach(async () => { await host?.stop(); host = undefined })

  it('passes Store.flow and Store.questions to the Engine, and DshExecutor delivers, marks delivered and marks read an answer input', async () => {
    host = await startRuntime()
    const { ticket, sessionId } = await host.acceptedTicket(feishu('9', '@bot 修一下回归'))
    expect(host.runtime.store.flow.listAfter(0).some(fact => fact.kind === 'task.accepted' && fact.ticket_id === ticket.id)).toBe(true)
    await host.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'need a decision', human_action: 'Which color?' })
    const question = host.runtime.store.questions.openByTicket(ticket.id)!
    expect(question).toMatchObject({ ticket_id: ticket.id, text: 'Which color?', version: 1, status: 'open' })
    expect(host.runtime.store.flow.listAfter(0).some(fact => fact.kind === 'attention.raised' && fact.question_id === question.question_id)).toBe(true)
    host.deliveries.mockClear()
    const result = host.runtime.engine.answerQuestion({ ticketId: ticket.id, questionId: question.question_id, version: 1, text: 'Blue', commandId: 'cmd-runtime' })
    expect(result.input).toMatchObject({ kind: 'answer', questionId: question.question_id, text: 'Blue' })
    expect(host.runtime.store.tickets.get(ticket.id)).not.toHaveProperty('attention')
    await host.runtime.idle()
    expect(host.runtime.store.questions.get(question.question_id)).toMatchObject({ status: 'delivered_to_worker' })
    const delivered = host.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
    expect(delivered.some(call => call.text.includes('Blue') && call.text.includes(question.question_id))).toBe(true)
    host.step(sessionId)
    await vi.waitFor(() => expect(host!.runtime.store.questions.get(question.question_id)?.status).toBe('read_by_worker'))
    await host.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'got the answer' })
    expect(host.runtime.store.questions.get(question.question_id)).toMatchObject({ status: 'resolved', resolved_by: 'report' })
    const kinds = host.runtime.store.flow.listAfter(0).map(fact => fact.kind)
    expect(kinds).toEqual(expect.arrayContaining(['task.accepted', 'attention.raised', 'answer.accepted', 'answer.delivered', 'answer.read',
      'attention.resolved', 'task.progress']))
  })
})
