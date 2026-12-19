/** Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { dependencyMet, latestAssignment, latestReport, liveTicket, readUntil, runningAssignment, settled, threadKey, waitsForPerson, workerKindOf } from './model.ts'
import type { Assignment, ChannelRef, Evaluation, FlowFactKind, Follow, Mandate, PolicyEffect, QuestionRecord, ThreadRef, Ticket, TicketEndBy,
  TicketInput, TicketOutcome, Trigger, TriggerDisposition } from './model.ts'
import type { AssessmentOutcome } from './ports.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { canRetry } from './stage.ts'

const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b)
/** Whether an Input is a message no person wrote, such as CI's, a bot's, or the main Session's note. */
export const automatic = (input: TicketInput | undefined): boolean => input?.kind === 'note' || (input?.kind === 'trigger' && !input.human)
/**
 * Whether a ticket's worker read a Trigger Input before `until`, its latest report or turn end: its Session took the message
 * into a step before then. One delivered before reads were recorded counts as read once it reached the worker by then.
 */
const readBefore = (input: Extract<TicketInput, { kind: 'trigger' }>, until: string): boolean => input.readAt === undefined
  ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until : !!input.readAt && input.readAt < until
const STATUS_REQUEST = 'Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.'

/** Why the domain refused to accept an answer for a Question. */
export type AnswerErrorCode = 'unknownTicket' | 'ticketEnded' | 'questionNotFound' | 'questionNotOpen' | 'versionMismatch' | 'emptyAnswer'
/** A refused answer command, with the Question as it currently stands when one was found. */
export class AnswerError extends Error {
  constructor(readonly code: AnswerErrorCode, message: string, readonly current?: QuestionRecord) {
    super(message)
    this.name = 'AnswerError'
  }
}
/** The domain input of an answer command (TaskService checks paused before calling it). */
export interface AnswerRequest {
  ticketId: string
  questionId: string
  /** The Question version/revision the caller saw; must match the live Question. */
  version: number
  text: string
  /** Optional command id used for the answer/input ids and the accepted fact payload. */
  commandId?: string
}
/** The accepted answer: the updated ticket, the Question now answered_pending_delivery, and the queued answer Input. */
export interface AnswerResult {
  ticket: Ticket
  question: QuestionRecord
  input: Extract<TicketInput, { kind: 'answer' }>
}

/**
 * Manages each ticket's lifecycle: creates the ticket for an accept decision with its Mandate, Subscriptions, and first
 * Assignment, binds and attaches Threads, adds Inputs, resumes, retries, restarts, and ends tickets, and drops Subscriptions.
 * Coordinates with Replies for the acknowledgement an accept carries and with Executor to start, deliver to, and stop assignments.
 * Intake, Evals, Assignments, and Engine delegate ticket and subscription mutations here.
 */
export class Tickets extends EnginePart {
  constructor(options: EngineOptions, private readonly replies: Replies) { super(options) }

  /**
   * Create the ticket an accept decided, under `mandate`, with the Channels and Threads of the Eval's Triggers, its first
   * Assignment, and the acknowledgement the accept carries, and queue its launch. Its origin is the admissible Trigger that
   * gave the Eval its strength, or the Eval's last Trigger for an Eval recorded before `primary` existed.
   *
   * An accept may name other tickets in `dependsOn`: each must exist and, if already ended, must have succeeded
   * (`completed` or `merged`, see `dependencyMet`). While any named ticket is still open, the first Assignment stays
   * pending and is not handed to the Executor; `waitingOn` lists those open prerequisites until each ends.
   * @throws UserError for an unknown dependency, or one that already ended without success.
   */
  create(id: string, decisionId: string, mandate: Mandate, evaluation: Pick<Evaluation, 'triggerIds' | 'primary'>,
    outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, at: string): void {
    const { triggerIds } = evaluation
    const dependsOn = [...new Set(outcome.dependsOn ?? [])]
    for (const dependency of dependsOn) {
      const other = this.repo.tickets.get(dependency)
      if (!other) throw new UserError('unknownDependency', { ticket: dependency })
      if (other.ended && !dependencyMet(other)) throw new UserError('dependencyUnmet', { ticket: dependency, outcome: other.ended.outcome })
    }
    const waitingOn = dependsOn.filter(dependency => !this.repo.tickets.get(dependency)!.ended)
    // Fall back to the last trigger for Evals recorded before `primary` existed.
    const primary = this.repo.triggers.get(evaluation.primary ?? triggerIds.at(-1)!)
    const origin = { triggerId: primary?.id ?? triggerIds[0]!, triggerIds }
    let ticket: Ticket = { id, title: outcome.title, decisionId, mandate, channels: [], assignments: [], inputs: [], undelivered: [],
      workerKind: workerKindOf(outcome),
      ...(dependsOn.length ? { dependsOn } : {}), ...(waitingOn.length ? { waitingOn } : {}),
      createdAt: at, updatedAt: at, origin }
    for (const triggerId of triggerIds) {
      const channel = this.repo.triggers.get(triggerId)?.channel
      if (channel && !ticket.channels.some(item => sameChannel(item, channel))) ticket.channels.push(channel)
    }
    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket
    const assignment = this.newAssignment(ticket)
    this.repo.tickets.save(ticket)
    this.appendFact({
      event_id: `ticket:${id}:accepted`, kind: 'task.accepted', occurred_at: at, ticket_id: id, state: 'accepted', title: ticket.title,
      wake: 'quiet', priority: 'normal', coalesce_key: `ticket:${id}:status`, payload: { decision_id: decisionId, trigger_id: ticket.origin.triggerId },
    })
    for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
    if (outcome.acknowledgement && primary) this.replies.acknowledgeAccepted(id, primary, outcome.acknowledgement)
    // A ticket waiting on open prerequisites stays queued; Tickets.end releases it as its prerequisites finish.
    if (!waitingOn.length) this.options.executor.start(this.require(id), assignment)
    this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
  }
  /**
   * Subscribes an open ticket to `thread` and records it in `ticket.follows` (`own` when opened by the ticket).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bind(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    this.subscribe(ticketId, thread)
    const ticket = this.require(ticketId)
    const followed = threadKey(thread)
    const follow = ticket.follows?.find(item => item.thread === followed)
    // Re-binding a thread reopens it if previously closed; `own` remains true once set.
    if (follow) { follow.own ||= own; delete follow.closed } else ticket.follows = [...ticket.follows ?? [], { thread: followed, own }]
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return ticket
  }
  /**
   * Record that a Thread open tickets follow closed, and end each one done with its Threads (see `followsDone`), unless its
   * work has not finished (see `unfinished`); such work ends the ticket once it reports ready.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    const closed = threadKey(thread)
    for (const ticket of this.repo.tickets.open()) {
      const follow = ticket.follows?.find(item => item.thread === closed && !item.closed)
      if (!follow) continue
      follow.closed = { at, outcome }
      this.repo.tickets.save(ticket)
      const done = this.followsDone(ticket)
      if (!done || this.unfinished(ticket, at)) continue
      // Work resumed after the close and finished ends now.
      const resumed = Date.parse(latestAssignment(ticket)?.createdAt ?? '') > Date.parse(at)
      this.end(ticket.id, 'executor', done.outcome, resumed ? this.now() : done.at)
    }
  }
  /**
   * How a ticket that follows Threads is done with them: once no Thread it opened (`own`) is still open, or, when it opened none,
   * once every one it follows closed. It ends as the latest close among those Threads did; undefined while it is not done.
   */
  followsDone(ticket: Ticket): Follow['closed'] {
    const follows = ticket.follows ?? []
    const own = follows.filter(item => item.own)
    const counted = own.length ? own : follows
    if (!counted.length || counted.some(item => !item.closed)) return undefined
    return counted.map(item => item.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  }
  /**
   * The Trigger to attach to a ticket, once the ticket may take it.
   * @throws UserError when the trigger or ticket is unknown, a ticket's worker still decides the trigger, a person stopped the ticket, or an ended ticket's Mandate no longer revalidates.
   */
  attachable(ticketId: string, triggerId: string): Trigger {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // A follow-up that reached a ticket goes elsewhere only once the workers that decide it hand it back.
    this.leftToWorkers(trigger)
    const current = this.require(ticketId)
    if (current.ended?.by === 'human') throw new UserError('ticketStopped')
    if (!liveTicket(current) && !this.policy().revalidate(current.mandate)) throw new UserError('mandateRevoked')
    return trigger
  }
  /**
   * Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input, with its note. The ticket's worker
   * then decides it, as it decides a message that reached the ticket on its own Thread; a worker that does not hold the
   * message as its ticket's takes it as a new Input, which wakes an ended ticket as any attached message does.
   */
  attach(ticketId: string, trigger: Trigger, note?: string): void {
    for (const ref of trigger.threads) this.subscribe(ticketId, ref)
    // A person's sending it to Eval, which routed it here, is over, and so is the ticket's reading it for context only.
    const current: TriggerDisposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const { context, requeued, ...disposition } = current
    const followed = context?.filter(id => id !== ticketId)
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: [...new Set([...disposition.fanout, ticketId])],
      ...followed?.length ? { context: followed } : {} })
    const ticket = this.require(ticketId)
    const id = key('input', ticketId, 'trigger', trigger.id)
    const existing = ticket.inputs.find(input => input.id === id)
    const at = this.now()
    const input = (inputId: string): TicketInput => ({ id: inputId, kind: 'trigger', triggerId: trigger.id, at, ...(note ? { note } : {}),
      ...trigger.human ? { human: true } : {} })
    if (existing?.kind !== 'trigger') this.addInput(ticket, input(id))
    else if (note && ticket.undelivered.includes(id)) { existing.note = note; ticket.updatedAt = at; this.repo.tickets.save(ticket) }
    // A person sent it to Eval, or the ticket let it go before its worker took it up, read it for context only, or ended after
    // its worker had it, so the worker gets it again.
    else if (requeued || !current.fanout.includes(ticketId) || context?.includes(ticketId) || !liveTicket(ticket)) {
      this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'attached', at)))
    }
    // The worker has the message already, so the note comes with it again.
    else if (note) this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'note', note)))
  }
  /**
   * Ask a running worker whose latest report is `waiting` for a status report; leaves any other ticket alone.
   * @returns whether the status request input was queued.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket) || runningAssignment(ticket)?.report?.state !== 'waiting') return false
    this.addInput(ticket, { id: `status:${ticketId}:${ticket.updatedAt}`, kind: 'text', text: STATUS_REQUEST, at: this.now() })
    return true
  }
  /**
   * Stops a ticket on behalf of a human, ending any active assignments.
   * @throws UserError when the ticket is unknown.
   */
  stop(ticketId: string, reason?: string): Ticket {
    this.end(ticketId, 'human', 'stopped', this.now(), reason)
    return this.require(ticketId)
  }
  /**
   * Ends the stalled assignment of a retryable open ticket (`failed`, `blocked`, or failed input delivery) and starts a new one.
   * @throws UserError when the ticket is unknown or not retryable.
   */
  retry(ticketId: string): Ticket {
    const ticket = this.require(ticketId)
    const latest = latestAssignment(ticket)
    if (!canRetry(ticket) || !latest) throw new UserError('notRetryable')
    this.endAssignment(ticket, latest, 'retried')
    this.requeueUntaken(ticket, latest)
    const assignment = this.newAssignment(ticket)
    const at = this.now()
    ticket.updatedAt = at
    const live = this.liveQuestion(ticketId)
    if (live) {
      this.dropPendingAnswers(ticket, live.question_id)
      this.closeQuestion(live, 'superseded', at, 'retry', 'retried')
    }
    if (ticket.attention) {
      this.replies.withdrawAttention(ticket.attention.id)
      delete ticket.attention
    }
    this.repo.tickets.save(ticket)
    this.appendFact({
      event_id: `ticket:${ticketId}:resumed:${assignment.id}`, kind: 'task.resumed', occurred_at: at, ticket_id: ticketId,
      assignment_id: assignment.id, state: 'pending', title: ticket.title, wake: 'quiet', priority: 'normal',
      coalesce_key: `ticket:${ticketId}:status`, payload: { assignment_id: assignment.id, reason: 'retry' },
    })
    this.options.executor.stop(ticket, latest, 'retried')
    this.options.executor.start(ticket, assignment)
    return ticket
  }
  /**
   * Accepts a person's answer to the ticket's single live Question in this transaction: validates the ticket is live and
   * the Question is open at `version`, saves it as `answered_pending_delivery`, clears the ticket's `attention`
   * projection, queues the answer Input (which asks the Executor to deliver it), and appends `answer.accepted` (quiet).
   * It writes no mailbox, outbox message, Eval or decision; TaskService checks whether processing is paused. Without a
   * QuestionRepository it falls back to the legacy `ticket.attention` with version 1 and writes no Question/fact state.
   * Idempotency by `commandId` and concurrent callers are left to the caller's transaction/command ledger.
   * @throws AnswerError for an unknown or ended ticket, a missing/not-open Question, a version mismatch, or empty text.
   */
  answerQuestion(request: AnswerRequest): AnswerResult {
    const ticket = this.repo.tickets.get(request.ticketId)
    if (!ticket) throw new AnswerError('unknownTicket', `Unknown ticket ${request.ticketId}`)
    if (!liveTicket(ticket)) throw new AnswerError('ticketEnded', `Ticket ${ticket.id} has ended`)
    if (typeof request.text !== 'string' || request.text.trim() === '') throw new AnswerError('emptyAnswer', 'An answer needs non-empty text')
    const questions = this.options.questions
    let question: QuestionRecord
    if (questions) {
      const found = questions.get(request.questionId)
      if (!found || found.ticket_id !== ticket.id) throw new AnswerError('questionNotFound', `Question ${request.questionId} was not found for ticket ${ticket.id}`)
      // A question whose answer delivery failed stays live and answerable again with a new command (design §3.2).
      if (found.status !== 'open' && found.status !== 'delivery_failed') {
        throw new AnswerError('questionNotOpen', `Question ${request.questionId} is ${found.status}, not open`, found)
      }
      if (found.version !== request.version) throw new AnswerError('versionMismatch', `Question ${request.questionId} version ${found.version} does not match ${request.version}`, found)
      question = found
    } else {
      const attention = ticket.attention
      if (!attention || attention.id !== request.questionId) throw new AnswerError('questionNotFound', `Question ${request.questionId} was not found for ticket ${ticket.id}`)
      if (request.version !== 1) throw new AnswerError('versionMismatch', `Question ${request.questionId} version 1 does not match ${request.version}`)
      question = { question_id: attention.id, ticket_id: ticket.id, text: attention.question, version: 1, status: 'open', asked_at: this.now() }
    }
    const at = this.now()
    const answerId = request.commandId ?? key('answer', ticket.id, question.question_id, at)
    const input: Extract<TicketInput, { kind: 'answer' }> = { id: key('input', ticket.id, 'answer', answerId), kind: 'answer',
      questionId: question.question_id, answerId, ...request.commandId ? { commandId: request.commandId } : {}, text: request.text, at }
    const { delivered_at: _deliveredAt, read_at: _readAt, ...base } = question
    const answered: QuestionRecord = { ...base, status: 'answered_pending_delivery', answered_at: at, answer_input_id: input.id }
    if (questions) questions.save(answered)
    this.appendFact({
      event_id: `answer:${input.id}:accepted`, kind: 'answer.accepted', occurred_at: at, ticket_id: ticket.id, question_id: question.question_id,
      ...runningAssignment(ticket) ? { assignment_id: runningAssignment(ticket)!.id } : {}, state: 'answered_pending_delivery', wake: 'quiet',
      priority: 'normal', coalesce_key: `ticket:${ticket.id}:attention`,
      payload: { question_version: question.version, answer_input_id: input.id, ...input.answerId ? { answer_id: input.answerId } : {},
        ...request.commandId ? { command_id: request.commandId } : {} },
    })
    delete ticket.attention
    this.addInput(ticket, input)
    return { ticket: this.require(ticket.id), question: answered, input }
  }
  /**
   * Drops a ticket's Subscription to a Thread its worker found unrelated, and hands back, with `reason`, the person's messages there that the ticket decides.
   * @throws UserError when the ticket is unknown, or `thread` is an origin thread, a bound `follows` thread, or not subscribed.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    const ticket = this.require(ticketId)
    if (this.source(ticket)?.threads.some(ref => threadKey(ref) === thread)) throw new UserError('sourceThread')
    if (ticket.follows?.some(item => item.thread === thread)) throw new UserError('followedThread')
    if (!this.repo.threads.get(thread)?.subscriptions.includes(ticketId)) throw new UserError('notFollowing')
    this.dropSubscriptions(thread, 'executor', ticketId, reason)
    // Its worker found the Thread is not its ticket's: it hands back, with its reason, the person's messages there it decides.
    for (const trigger of this.triggersOf(ticket)) {
      if (trigger.threads.some(ref => threadKey(ref) === thread) && this.owners(trigger).includes(ticketId)) this.handBack(ticketId, trigger, reason)
    }
  }
  /**
   * Tell each open ticket a Policy change bears on how it does, oldest first, so their deliveries queue in the order they
   * were accepted; the others are left alone.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect>): void {
    const at = this.now()
    // Iterate tickets oldest first so deliveries queue in acceptance order.
    for (const ticket of this.repo.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const effect = effects.get(ticket.id)
      // Include `at` in the input key so repeated transitions between the same policy versions still record a new input.
      if (effect) this.addInput(ticket, { id: key('input', ticket.id, 'policy', from, to, at), kind: 'policy-changed', from, to, at, effect })
    }
  }
  /**
   * Drop a Thread's Subscriptions, every ticket's or only `ticketId`'s, and say so; false when none dropped. A ticket that
   * followed the Thread follows it no more, so its close no longer ends the ticket. Each ticket keeps deciding the messages
   * it received from the Thread.
   */
  dropSubscriptions(thread: string, by: 'person' | 'executor', ticketId?: string, reason?: string): boolean {
    const current = this.repo.threads.get(thread)
    const tickets = current?.subscriptions.filter(id => ticketId === undefined || id === ticketId) ?? []
    if (!current || !tickets.length) return false
    current.subscriptions = current.subscriptions.filter(id => !tickets.includes(id))
    this.repo.threads.save(current)
    for (const id of tickets) {
      const ticket = this.repo.tickets.get(id)
      if (!ticket?.follows?.some(item => item.thread === thread)) continue
      const { follows: before, ...rest } = ticket
      const follows = before.filter(item => item.thread !== thread)
      this.repo.tickets.save(follows.length ? { ...rest, follows } : rest)
    }
    for (const id of tickets) this.emit('thread.unsubscribed', { threadKey: current.key, ticketId: id, by, ...(reason ? { reason } : {}) })
    return true
  }
  /**
   * Add an Input once (idempotently) and ask the Executor to deliver it, or to launch again a pending Assignment whose launch
   * failed once no person is waited for: a Policy change alone does not launch it again.
   */
  addInput(ticket: Ticket, input: TicketInput): void {
    if (ticket.inputs.some(existing => existing.id === input.id)) return
    ticket.inputs.push(input); ticket.updatedAt = this.now()
    // Hold back automated inputs while the worker is waiting on a person.
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket)
    if (!held) ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    if (!liveTicket(ticket) || held) return
    const running = runningAssignment(ticket), latest = latestAssignment(ticket)
    if (running) this.options.executor.deliver(ticket, running)
    // New Inputs do not release a ticket that still waits for prerequisite tickets.
    else if (latest?.state === 'pending' && !waitsForPerson(ticket) && !ticket.waitingOn?.length) this.options.executor.start(ticket, latest)
  }
  /**
   * Resume an ended ticket under its unchanged Mandate when a person's message on one of its Threads waits for it: no Eval
   * and no Decision, since nothing new is authorized. One whose Mandate the current Policy no longer holds stays ended and
   * takes nothing (see `refuse`). While processing is paused the message waits, and the first pass after the pause resumes
   * the ticket under the Policy then. Reads the ticket afresh, so it is idempotent and leaves an already-resumed ticket alone.
   */
  wake(ticketId: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket) || ticket.ended?.by === 'human' || !ticket.undelivered.length) return
    const policy = this.policy()
    if (policy.paused) return
    if (!policy.revalidate(ticket.mandate)) { this.refuse(ticket); return }
    // Only a human's message resumes an ended ticket; bot/CI triggers wait alongside inputs from before the ticket ended.
    const first = ticket.undelivered.map(id => ticket.inputs.find(input => input.id === id)).find(input => input?.kind === 'trigger' && input.human)
    if (first?.kind !== 'trigger') return
    const at = this.now()
    delete ticket.ended; ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // Prepend the resumed marker so it is delivered ahead of the waiting messages.
    const resumed: TicketInput = { id: key('input', ticket.id, 'resumed', first.triggerId), kind: 'resumed', triggerId: first.triggerId, at }
    ticket.inputs.push(resumed); ticket.undelivered.unshift(resumed.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    this.emit('ticket.resumed', { ticketId, triggerId: first.triggerId })
  }
  /** The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are `ids`. */
  private triggersOf(ticket: Ticket, ids?: readonly string[]): Trigger[] {
    return ticket.inputs.flatMap(input => input.kind === 'trigger' && (!ids || ids.includes(input.id))
      ? this.repo.triggers.get(input.triggerId) ?? [] : [])
  }
  /**
   * Whether a ticket's worker took a person's message up, by acknowledging or answering it. A message acknowledged before
   * acknowledgements were recorded on it has only the acknowledgement's message in the outbox.
   */
  private takenUp(ticket: Ticket, trigger: Trigger): boolean {
    const acked = this.repo.triggers.disposition(trigger.id)?.acked
    return acked ? acked.includes(ticket.id) : this.options.outbox.status(key('ack', trigger.id)) !== undefined
  }
  /** The person's messages among a ticket's Inputs `ids` that it decides and its worker did not take up. */
  private untaken(ticket: Ticket, ids: readonly string[]): Trigger[] {
    return this.triggersOf(ticket, ids).filter(trigger => this.owners(trigger).includes(ticket.id) && !this.takenUp(ticket, trigger))
  }
  /**
   * A ticket that ended, or cannot resume, lets go of the messages its worker never received, `waiting`, and of the person's
   * messages it decided but may not have taken up, `left`: it no longer counts as having reached them, and each of `left`
   * that no other ticket decides goes to Eval, as a person's message that reached no ticket does, unless a ticket took it
   * up, a Decision settled it, or it is the message a stop ended this ticket on.
   */
  private letGo(ticketId: string, waiting: readonly Trigger[], left: readonly Trigger[]): void {
    for (const trigger of [...waiting, ...left]) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      if (disposition?.fanout.includes(ticketId)) {
        this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: disposition.fanout.filter(id => id !== ticketId) })
      }
    }
    for (const trigger of left) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      const decision = disposition?.decisionId ? this.repo.decisions.get(disposition.decisionId) : undefined
      // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
      const stopped = decision?.kind === 'stop' && decision.ticketId === ticketId && !disposition?.handbacks?.length
      const decided = !!decision && (settled(decision) || stopped)
      if (!this.owners(trigger).length && !disposition?.acked?.length && !decided) this.queueForEval(trigger)
    }
  }
  /** An ended ticket that cannot resume takes none of the messages that waited for it (see `letGo`). */
  private refuse(ticket: Ticket): void {
    const waiting = this.triggersOf(ticket, ticket.undelivered), left = this.untaken(ticket, ticket.undelivered)
    ticket.undelivered = []
    this.repo.tickets.save(ticket)
    this.letGo(ticket.id, waiting, left)
  }
  /** Replace a ticket's running Assignment with a new one that receives `note` first, and queue it for launch. */
  restart(ticket: Ticket, running: Assignment, reason: string, note: string): void {
    this.endAssignment(ticket, running, reason)
    this.requeueUntaken(ticket, running)
    const assignment = this.newAssignment(ticket)
    const at = this.now()
    const input: TicketInput = { id: key('input', ticket.id, 'restart', assignment.id), kind: 'text', text: note, at }
    ticket.inputs.push(input); ticket.undelivered.push(input.id); ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
  }
  /**
   * Put back, ahead of what waits, the Trigger Inputs delivered to `replaced` that no step of its worker took: a cancel may
   * have dropped them, or a step that claimed them was cut off, and the new Assignment's launch takes a copy still waiting
   * in the Session out, so its delivery is the only one. An earlier end let go of what earlier Assignments left.
   */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const questions = this.options.questions
    const untaken = ticket.inputs.filter(input => {
      if (input.kind !== 'trigger' && input.kind !== 'answer') return false
      if (input.readAt !== null || input.deliveredTo !== replaced.id || ticket.undelivered.includes(input.id)) return false
      if (input.kind === 'trigger') return true
      // An answer still waiting for a live Question after the host interrupted the Assignment goes to the new one.
      const question = questions?.get(input.questionId)
      return !questions || question?.status === 'delivered_to_worker' || question?.status === 'answered_pending_delivery'
    })
    ticket.undelivered.unshift(...untaken.map(input => input.id))
  }
  /**
   * End a ticket with its outcome. `at` records when the ending fact happened, such as a PR merge, and `reason` says
   * why in words, by default the outcome. The ticket lets go (see `letGo`) of the messages its worker never received, and of
   * the person's messages it decides that its worker did not read before its latest report or turn end, the report that
   * ends the ticket included (see `readBefore`), and neither acknowledged, answered nor handed back: one may have come while
   * the worker wrote the report that ends the ticket, or after its turn ended, and either way it can no longer hand it back.
   */
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at = this.now(), reason?: string): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const live = this.liveQuestion(ticketId)
    const stopping = ticket.assignments.filter(assignment => assignment.state !== 'ended')
    const why = reason && reason !== outcome ? { reason } : {}
    const until = readUntil(ticket)
    const waiting = this.triggersOf(ticket, ticket.undelivered)
    const left = this.untaken(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger'
      && (!readBefore(input, until) || ticket.undelivered.includes(input.id)) ? [input.id] : []))
    // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
    ticket.ended = { at, by, outcome, ...why }; ticket.undelivered = []; ticket.updatedAt = this.now()
    delete ticket.attention; delete ticket.delivery; delete ticket.waitingOn
    // The Assignments the end stops end with it; the ticket's end says why.
    for (const assignment of stopping) { assignment.state = 'ended'; assignment.endedAt = at }
    this.repo.tickets.save(ticket)
    if (live) this.closeQuestion(live, outcome === 'stopped' ? 'cancelled' : 'expired', at, 'ticket_end', 'ended', { outcome })
    this.appendTerminalFact(ticket, outcome, at, by, reason)
    this.letGo(ticketId, waiting, left)
    this.emit('ticket.ended', { ticketId, by, outcome, ...why })
    for (const assignment of stopping) this.options.executor.stop(ticket, assignment, reason ?? outcome)
    this.releaseDependents(ticketId, outcome)
  }
  /**
   * Writes the single terminal fact for a ticket's end: `task.completed`, `task.merged`, `task.stopped`, `task.dropped`,
   * or `task.cancelled` for a `closed` PR (there is no task.closed kind; `outcome` always carries the TicketOutcome).
   * The first end uses `ticket:<id>:ended`; a ticket resumed and ended again gets a dated suffix. One must-wake fact.
   */
  private appendTerminalFact(ticket: Ticket, outcome: TicketOutcome, at: string, by: TicketEndBy, reason?: string): void {
    const flow = this.options.flow
    if (!flow) return
    const kinds: Record<TicketOutcome, FlowFactKind> = { completed: 'task.completed', merged: 'task.merged', closed: 'task.cancelled',
      dropped: 'task.dropped', stopped: 'task.stopped' }
    const base = `ticket:${ticket.id}:ended`
    let eventId = base
    if (flow.get(eventId) !== undefined) {
      const dated = `${base}:${at}`
      eventId = dated
      for (let suffix = 2; flow.get(eventId) !== undefined; suffix++) eventId = `${dated}:${suffix}`
    }
    this.appendFact({
      event_id: eventId, kind: kinds[outcome], occurred_at: at, ticket_id: ticket.id, state: outcome, outcome, title: ticket.title,
      wake: 'must', priority: 'normal', coalesce_key: `ticket:${ticket.id}:status`,
      payload: { by, outcome, ...reason ? { reason } : {} },
    })
  }
  /**
   * A ticket ended with `outcome`: open tickets waiting on it are released. On success (`completed` or `merged`) the
   * dependency clears from each one's `waitingOn`; when none remain its pending first Assignment starts. On any other
   * outcome the dependency cannot be met, so the waiting ticket ends as `dropped` with a dependency reason (which
   * releases tickets waiting on that one in turn). A later human follow-up can resume a ticket that ended as dropped.
   */
  private releaseDependents(ticketId: string, outcome: TicketOutcome): void {
    const succeeded = outcome === 'completed' || outcome === 'merged'
    for (const waiting of this.repo.tickets.open()) {
      if (!waiting.waitingOn?.includes(ticketId)) continue
      if (!succeeded) { this.end(waiting.id, 'executor', 'dropped', this.now(), `dependency ${ticketId} ended ${outcome}`); continue }
      const remaining = waiting.waitingOn.filter(id => id !== ticketId)
      waiting.waitingOn = remaining
      waiting.updatedAt = this.now()
      if (remaining.length) { this.repo.tickets.save(waiting); continue }
      delete waiting.waitingOn
      this.repo.tickets.save(waiting)
      const pending = latestAssignment(waiting)
      if (pending?.state === 'pending' && !waitsForPerson(waiting)) this.options.executor.start(this.require(waiting.id), pending)
    }
  }
  /**
   * Whether a ticket's work has not finished at a close at `at`: its worker took up a person's message the ticket decides and
   * has not reported other than progress, or ended a turn, since its Session took that message into a step, or work resumed
   * after the close, whose Assignment started after it, has no ready report or Input arrived after that report; a Policy
   * change asks for no work.
   */
  private unfinished(ticket: Ticket, at: string): boolean {
    const until = readUntil(ticket, false)
    const taken = this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && !readBefore(input, until) ? [input.id] : []))
      .some(trigger => this.owners(trigger).includes(ticket.id) && this.takenUp(ticket, trigger))
    const latest = latestAssignment(ticket)
    if (taken || !(Date.parse(latest?.createdAt ?? '') > Date.parse(at))) return taken
    const report = latest?.report
    const later = ticket.inputs.some(input => input.kind !== 'policy-changed' && Date.parse(input.at) > Date.parse(report?.at ?? ''))
    return report?.state !== 'ready' || ticket.undelivered.length > 0 || later
  }
  /** Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket. */
  private newAssignment(ticket: Ticket): Assignment {
    const assignment: Assignment = { id: key('assignment', ticket.id, String(ticket.assignments.length)), state: 'pending', createdAt: this.now() }
    ticket.assignments.push(assignment)
    delete ticket.delivery
    return assignment
  }
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string): void {
    assignment.state = 'ended'; assignment.endedAt = this.now(); assignment.endedReason = reason
    this.emit('assignment.ended', { ticketId: ticket.id, assignmentId: assignment.id, reason })
  }
  /**
   * Give an open ticket's Executor a fact as a note Input, such as what another ticket found; it grants nothing (see `TicketInput`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const at = this.now()
    this.addInput(ticket, { id: key('input', ticketId, 'note', at, text), kind: 'note', text, at })
    return this.require(ticketId)
  }
  /**
   * Subscribe an open ticket to a Thread its Executor found related, for context: see `Thread.context`.
   * @returns false when the ticket follows the Thread already.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, ref: ThreadRef): boolean {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    if (this.thread(ref).subscriptions.includes(ticketId)) return false
    this.subscribe(ticketId, ref)
    const thread = this.thread(ref)
    thread.context = [...thread.context ?? [], ticketId]
    this.repo.threads.save(thread)
    return true
  }
  /** Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs, as the ticket's own once it was for context. */
  private subscribe(ticketId: string, ref: ThreadRef): void {
    const thread = this.thread(ref)
    if (!thread.subscriptions.includes(ticketId)) { thread.subscriptions.push(ticketId); this.emit('thread.subscribed', { threadKey: thread.key, ticketId }) }
    if (thread.context?.includes(ticketId)) thread.context = thread.context.filter(id => id !== ticketId)
    this.repo.threads.save(thread)
  }
}
