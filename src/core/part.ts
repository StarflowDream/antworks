/** Shared base class and configuration for Engine domain parts. */
import { UserError } from './errors.ts'
import { FLOW_SUMMARY_MAX, followupOwners, reached, threadKey } from './model.ts'
import type { Attention, FlowFactInput, FlowRepository, QuestionRecord, QuestionRepository, Thread, ThreadRef, Ticket, Trigger } from './model.ts'
import type { Assessor, AssessmentOutcome, DomainEvent, DomainEvents, Executor, Outbox, Policy, Repositories, SourceScope } from './ports.ts'

export interface EngineOptions {
  repo: Repositories
  policy: () => Policy
  /** Decides whether a Source listens to a trigger; one it does not listen to is stored with a `filtered` disposition. */
  scope: SourceScope
  assessor: Assessor
  executor: Executor
  outbox: Outbox
  /** Append-only domain facts written in the same transaction as the domain change; omitted by old in-memory tests. */
  flow?: FlowRepository
  /** Question state store updated in the same transaction as the domain change; omitted by old in-memory tests. */
  questions?: QuestionRepository
  prepareTicket?: (ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>) => Ticket
  now?: () => string
  emit?: (event: DomainEvent) => void
}

/**
 * Base class for Intake, Evals, Tickets, Assignments, and Replies providing shared access to repositories, policy, clock, and event emission.
 * Each subclass mutates its own domain aggregates and delegates cross-aggregate changes to sibling parts within the transaction opened by Engine.
 */
export abstract class EnginePart {
  protected readonly repo: Repositories
  constructor(protected readonly options: EngineOptions) { this.repo = options.repo }
  protected now(): string { return this.options.now?.() ?? new Date().toISOString() }
  protected policy(): Policy { return this.options.policy() }
  /** The tickets whose worker decides a person's follow-up: see `followupOwners`. */
  protected owners(trigger: Trigger): string[] { return followupOwners(trigger, this.repo) }
  /** Refuse a main-Session routing of a follow-up a ticket's worker still decides. */
  protected leftToWorkers(trigger: Trigger): void {
    const owners = this.owners(trigger)
    if (owners.length) throw new UserError('workerDecides', { tickets: owners.join(', ') })
  }
  /**
   * Record that a ticket's worker hands back a Trigger that reached the ticket, with why, and queue it for Eval when the
   * ticket decided it and no other ticket still does. One the ticket did not decide, such as a bot's, one a person sent to
   * Eval or one on a Thread it follows for context, went to Eval without it.
   * @returns whether it was queued.
   */
  protected handBack(ticketId: string, trigger: Trigger, reason: string): boolean {
    const decided = this.owners(trigger).includes(ticketId)
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const handbacks = [...disposition.handbacks ?? [], { ticketId, reason, at: this.now() }]
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, handbacks })
    return decided && !this.owners(trigger).length && this.queueForEval(trigger)
  }
  /** Record that a ticket's worker took a person's message up as within the ticket, by acknowledging or answering it. */
  protected takeUp(ticketId: string, triggerId: string): void {
    const disposition = this.repo.triggers.disposition(triggerId)
    if (disposition && !disposition.acked?.includes(ticketId)) {
      this.repo.triggers.saveDisposition(triggerId, { ...disposition, acked: [...disposition.acked ?? [], ticketId] })
    }
  }
  /** Queue a Trigger on its primary Thread for the next Eval, unless it waits there already or an Eval holds it. */
  protected queueForEval(trigger: Trigger): boolean {
    const primary = this.thread(trigger.threads[0]!)
    if (primary.pending.includes(trigger.id) || primary.evaluating?.triggerIds.includes(trigger.id)) return false
    primary.pending.push(trigger.id)
    this.repo.threads.save(primary)
    return true
  }
  protected emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void {
    this.options.emit?.({ type, at: this.now(), data } as DomainEvent)
  }
  /** Appends a flow fact when a FlowRepository is wired in; old tests without one keep their behaviour. */
  protected appendFact(fact: FlowFactInput): void { this.options.flow?.append(fact) }
  /** Plain-text fact summary capped at FLOW_SUMMARY_MAX, with whether it was truncated. */
  protected summarize(text: string): { summary: string; summary_truncated: boolean } {
    return text.length <= FLOW_SUMMARY_MAX ? { summary: text, summary_truncated: false }
      : { summary: text.slice(0, FLOW_SUMMARY_MAX), summary_truncated: true }
  }
  /** The ticket's single non-terminal Question, when a QuestionRepository is wired in. */
  protected liveQuestion(ticketId: string): QuestionRecord | undefined { return this.options.questions?.openByTicket(ticketId) }
  /** Removes the ticket's not-yet-delivered answer Inputs for a closed Question from its delivery queue. */
  protected dropPendingAnswers(ticket: Ticket, questionId: string): void {
    if (!ticket.undelivered.length) return
    const pending = new Set(ticket.inputs.filter(input => input.kind === 'answer' && input.questionId === questionId).map(input => input.id))
    if (pending.size) ticket.undelivered = ticket.undelivered.filter(id => !pending.has(id))
  }
  /**
   * Moves a live Question to a terminal status in place and appends a quiet `attention.resolved` fact carrying the status,
   * reason and superseded question id. A zero-write no-op when no QuestionRepository is wired in.
   */
  protected closeQuestion(question: QuestionRecord, status: Extract<QuestionRecord['status'], 'resolved' | 'superseded' | 'cancelled' | 'expired'>,
    at: string, resolvedBy: string, reasonCode: string, details: Record<string, unknown> = {}): void {
    const questions = this.options.questions
    if (!questions) return
    questions.save({ ...question, status, resolved_at: at, resolved_by: resolvedBy })
    this.appendFact({
      event_id: `attention:${question.question_id}:resolved`, kind: 'attention.resolved', occurred_at: at, ticket_id: question.ticket_id,
      question_id: question.question_id, state: status, reason_code: reasonCode, wake: 'quiet', priority: 'normal',
      coalesce_key: `ticket:${question.ticket_id}:attention`, supersedes: [question.question_id],
      payload: { question_version: question.version, status, ...details },
    })
  }
  /**
   * Saves a new open Question for a report's attention and appends the must-wake, urgent `attention.raised` fact with its
   * text and version. A zero-write no-op when no QuestionRepository is wired in.
   */
  protected raiseQuestion(ticket: Ticket, assignmentId: string | undefined, attention: Attention, at: string): QuestionRecord | undefined {
    const questions = this.options.questions
    if (!questions) return undefined
    const question: QuestionRecord = { question_id: attention.id, ticket_id: ticket.id, ...assignmentId ? { assignment_id: assignmentId } : {},
      text: attention.question, version: 1, status: 'open', asked_at: at, ...attention.triggerId ? { trigger_id: attention.triggerId } : {} }
    questions.save(question)
    const { summary, summary_truncated } = this.summarize(attention.question)
    this.appendFact({
      event_id: `attention:${question.question_id}:raised`, kind: 'attention.raised', occurred_at: at, ticket_id: ticket.id,
      ...assignmentId ? { assignment_id: assignmentId } : {}, question_id: question.question_id, state: 'open', title: ticket.title,
      summary, summary_truncated, wake: 'must', priority: 'urgent', coalesce_key: `ticket:${ticket.id}:attention`,
      payload: { question: summary, version: question.version, ...summary_truncated ? { question_truncated: true } : {} },
    })
    return question
  }
  protected require(ticketId: string): Ticket { const ticket = this.repo.tickets.get(ticketId); if (!ticket) throw new UserError('unknownTicket'); return ticket }
  /** Returns the stored Thread or an unsaved empty Thread aggregate. */
  protected thread(ref: ThreadRef): Thread {
    const k = threadKey(ref)
    return this.repo.threads.get(k) ?? { key: k, ref: { source: ref.source, id: ref.id }, createdAt: this.now(), subscriptions: [], correlated: [], pending: [], meta: {} }
  }
  protected ticketsOnThread(thread: Thread): Ticket[] {
    return thread.subscriptions.flatMap(id => { const ticket = this.repo.tickets.get(id); return ticket ? [ticket] : [] })
  }
  protected source(ticket: Ticket): Trigger | undefined { return this.repo.triggers.get(ticket.origin.triggerId) }
  protected reaches(ticket: Ticket, trigger: Trigger, context = true): boolean {
    return reached(ticket, trigger, k => this.repo.threads.get(k), context)
  }
}
