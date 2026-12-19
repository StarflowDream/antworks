/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, runningAssignment } from './model.ts'
import type { FlowFactKind, QuestionRecord, ReportState, Ticket, TicketInput } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

type AnswerInput = Extract<TicketInput, { kind: 'answer' }>

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const at = this.now()
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = at
    runningAssignment(ticket)!.deliveredAt = at
    for (const input of ticket.inputs) {
      if (!inputIds.includes(input.id)) continue
      if (input.kind === 'trigger') { input.readAt ??= null; input.deliveredTo = assignmentId }
      else if (input.kind === 'answer') {
        input.readAt ??= null
        input.deliveredTo = assignmentId
        input.deliveredAt = at
        const questions = this.options.questions
        const question = questions?.get(input.questionId)
        if (questions && question && question.ticket_id === ticketId && (question.status === 'answered_pending_delivery' || question.status === 'read_by_worker')) {
          const next: QuestionRecord = question.status === 'answered_pending_delivery'
            ? { ...question, status: 'delivered_to_worker', delivered_at: at }
            : { ...question, delivered_at: question.delivered_at ?? at }
          questions.save(next)
          this.answerFact('answer.delivered', ticket, next, input, assignmentId, at)
        }
      }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const at = this.now()
    for (const input of ticket.inputs) {
      if (!inputIds.includes(input.id)) continue
      if (input.kind === 'trigger') input.readAt ||= at
      else if (input.kind === 'answer') {
        input.readAt ||= at
        const questions = this.options.questions
        const question = questions?.get(input.questionId)
        if (questions && question && question.ticket_id === ticketId && (question.status === 'delivered_to_worker' || question.status === 'answered_pending_delivery')) {
          const next: QuestionRecord = { ...question, status: 'read_by_worker', delivered_at: question.delivered_at ?? at, read_at: at }
          questions.save(next)
          this.answerFact('answer.read', ticket, next, input, input.deliveredTo ?? runningAssignment(ticket)?.id, at)
        }
      }
    }
    this.repo.tickets.save(ticket)
  }
  /** Appends a quiet answer delivery/read fact carrying the Question and Input identities. */
  private answerFact(kind: 'answer.delivered' | 'answer.read', ticket: Ticket, question: QuestionRecord, input: AnswerInput, assignmentId: string | undefined, at: string): void {
    this.appendFact({
      event_id: `answer:${input.id}:${kind === 'answer.delivered' ? 'delivered' : 'read'}`, kind, occurred_at: at, ticket_id: ticket.id,
      question_id: question.question_id, ...assignmentId ? { assignment_id: assignmentId } : {}, state: question.status, wake: 'quiet',
      priority: 'normal', coalesce_key: `ticket:${ticket.id}:attention`,
      payload: { question_version: question.version, answer_input_id: input.id,
        ...input.answerId ? { answer_id: input.answerId } : {}, ...input.commandId ? { command_id: input.commandId } : {} },
    })
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    runningAssignment(ticket)!.idleAt = this.now()
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string, inputId?: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const at = this.now()
    ticket.delivery = { error: error.slice(0, 300), at }
    // A failed answer Input leaves the delivery queue: the Question becomes delivery_failed (still live and answerable
    // with a new command) and a must-wake fact lets the front window show it. Other Inputs stay queued as before.
    const input = inputId ? ticket.inputs.find(item => item.id === inputId) : undefined
    if (input?.kind === 'answer') {
      ticket.undelivered = ticket.undelivered.filter(id => id !== inputId)
      const questions = this.options.questions
      const question = questions?.get(input.questionId)
      if (questions && question && question.ticket_id === ticketId && (question.status === 'answered_pending_delivery' || question.status === 'delivered_to_worker')) {
        const next: QuestionRecord = { ...question, status: 'delivery_failed' }
        questions.save(next)
        this.appendFact({
          event_id: `answer:${input.id}:delivery_failed`, kind: 'answer.delivery_failed', occurred_at: at, ticket_id: ticketId,
          question_id: question.question_id, assignment_id: assignmentId, state: 'delivery_failed', reason_code: 'delivery_failed',
          summary: error.slice(0, 300), wake: 'must', priority: 'urgent', coalesce_key: `ticket:${ticketId}:attention`,
          payload: { question_version: question.version, answer_input_id: input.id, error: error.slice(0, 300),
            ...input.answerId ? { answer_id: input.answerId } : {}, ...input.commandId ? { command_id: input.commandId } : {} },
        })
      }
    }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
   * session and flushes any waiting undelivered inputs.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const report = running.report
    const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at
    const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now()
    const previous = ticket.attention
    const current = this.liveQuestion(ticketId)
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) })
    const asked = report.question && report.question !== previous?.question ? ask(report.question) : previous
    const attention = report.question === null || report.state === 'ready' ? undefined : asked
    const created = attention !== undefined && attention !== previous ? attention : undefined
    const readReport = (question: QuestionRecord): boolean => question.status === 'read_by_worker' && (question.read_at === undefined || at >= question.read_at)
    if (current) {
      if (created && created.id !== current.question_id) {
        // A new question replaces the live one, whether or not its answer was already read.
        this.dropPendingAnswers(ticket, current.question_id)
        this.closeQuestion(current, 'superseded', at, 'report', 'replaced', { replaced_by: created.id })
      } else if (!created && (report.question === null || report.state === 'ready')) {
        // Explicit clear (question:null) or a ready report clears the old question.
        this.dropPendingAnswers(ticket, current.question_id)
        this.closeQuestion(current, 'resolved', at, 'report', readReport(current) ? 'report_after_read' : 'cleared')
      } else if (!created && readReport(current)) {
        // The first report after the worker read the answer resolves the old question, unless it asks a new one.
        this.dropPendingAnswers(ticket, current.question_id)
        this.closeQuestion(current, 'resolved', at, 'report', 'report_after_read')
      }
    }
    if (attention) ticket.attention = attention
    else delete ticket.attention
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
    if (created) this.raiseQuestion(ticket, assignment.id, created, at)
    assignment.report = { state: report.state, summary: report.summary, at }
    ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (report.state === 'blocked' || report.state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    this.repo.tickets.save(ticket)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    // A report that ends the ticket in this transaction leaves the single must-wake terminal fact to Tickets.end.
    else this.reportFact(ticket, assignment, report, at)
    return this.require(ticketId)
  }
  /** Appends the fact for a report that does not end its ticket in the same transaction. */
  private reportFact(ticket: Ticket, assignment: { id: string }, report: WorkerReport, at: string): void {
    const kinds: Record<ReportState, FlowFactKind> = { progress: 'task.progress', waiting: 'task.waiting', ready: 'task.ready',
      blocked: 'task.blocked', failed: 'task.failed', dropped: 'task.dropped' }
    const quiet = report.state === 'progress' || report.state === 'waiting'
    const { summary, summary_truncated } = this.summarize(report.summary)
    this.appendFact({
      event_id: `report:${ticket.id}:${assignment.id}:${at}:${report.state}`, kind: kinds[report.state], occurred_at: at, ticket_id: ticket.id,
      assignment_id: assignment.id, ...ticket.attention ? { question_id: ticket.attention.id } : {}, state: report.state, title: ticket.title,
      summary, summary_truncated, wake: quiet ? 'quiet' : 'must', priority: 'normal', coalesce_key: `ticket:${ticket.id}:status`,
      payload: { state: report.state },
    })
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
