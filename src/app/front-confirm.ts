/**
 * Human confirmation for the front window's destructive control tools. The question goes to the host's owner-only
 * `userQuestions` service as an approval item (`intent.kind = 'approval'`), built entirely from server constants and
 * trusted snapshots; the structured answer is verified strictly here before any business command runs. This never uses
 * `ctx.approval`, so it works while the front Agent keeps its `approval: never` permission policy. Every failure mode
 * (missing service, missing front agent, rejection, cancellation, timeout, malformed or forged answer) fails closed.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDecision } from '../core/index.ts'

/** One answer the host user-questions service returned for an item. */
export interface UserQuestionsAnswer {
  id?: string
  selected?: readonly string[]
  custom?: string
}
/** The subset of the host `userQuestions` service this helper reads; the real service validates the same shape. */
export interface UserQuestionsService {
  ask(request: { agent?: unknown; signal?: AbortSignal; timeoutMs?: number; questions: readonly UserQuestionsItem[] }): Promise<{ answers?: readonly UserQuestionsAnswer[] } | null | undefined>
}
export interface UserQuestionsOption { label: string; description?: string }
export interface UserQuestionsIntent {
  kind: 'approval'
  approve: string
  reject: string
  display?: { question?: string; detail?: string; approve?: string }
}
export interface UserQuestionsItem {
  id: string
  question: string
  detail: string
  options: UserQuestionsOption[]
  multiSelect?: boolean
  intent: UserQuestionsIntent
}
/** The server-built card: a fixed title, a trusted detail body, and two fixed labels. */
export interface ApprovalPrompt {
  question: string
  detail: string
  approveLabel: string
  rejectLabel: string
}
/** The outcome of one confirmation attempt: only `approved` lets the command proceed. */
export interface ConfirmationOutcome {
  decision: CommandDecision
  decided_at: string
  /** True when another confirmation is already pending for the same front agent (code CONFIRM_PENDING). */
  pending?: true
  /** The underlying host error or a short reason, for auditing only. */
  error?: string
}

/** Per-Agent pending confirmation marker, shared across overlapping plugin copies. */
const PENDING = Symbol.for('dsh-superagent.front-confirm.pending')
type PendingMap = WeakMap<object, string>
function pendingMap(): PendingMap {
  const global = globalThis as unknown as Record<symbol, PendingMap | undefined>
  return global[PENDING] ??= new WeakMap()
}

const nowIso = (): string => new Date().toISOString()
const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' ? code : ''
}
const errorMessage = (error: unknown): string => error instanceof Error ? `${(error as Error & { code?: unknown }).code ?? ''} ${error.message}`.trim() : String(error)

/**
 * Verifies a host answer against the approval item this helper generated: exactly one answer, its id equal to the
 * item id, exactly one selected label equal to the server's approve label, and no custom text. Selecting the reject
 * label is a rejection; anything else that is not a clean approval is `bad_answer` (also fail-closed).
 */
export function verifyApprovalAnswer(answer: unknown, itemId: string, prompt: Pick<ApprovalPrompt, 'approveLabel' | 'rejectLabel'>): 'approved' | 'rejected' | 'bad_answer' {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return 'bad_answer'
  // The host answer is exactly `{ answers }`: any other top-level field is not part of a verified approval.
  if (!Object.keys(answer as Record<string, unknown>).every(name => name === 'answers')) return 'bad_answer'
  const answers = (answer as { answers?: unknown }).answers
  if (!Array.isArray(answers) || answers.length !== 1) return 'bad_answer'
  const one = answers[0] as UserQuestionsAnswer | null | undefined
  if (!one || typeof one !== 'object' || Array.isArray(one)) return 'bad_answer'
  if (!Object.keys(one as unknown as Record<string, unknown>).every(name => name === 'id' || name === 'selected' || name === 'custom')) return 'bad_answer'
  if (one.id !== itemId) return 'bad_answer'
  if (typeof one.custom === 'string' && one.custom.trim() !== '') return 'bad_answer'
  if (one.custom !== undefined && typeof one.custom !== 'string') return 'bad_answer'
  if (!Array.isArray(one.selected) || one.selected.length !== 1) return 'bad_answer'
  const selected = one.selected[0]
  if (selected === prompt.approveLabel) return 'approved'
  if (selected === prompt.rejectLabel) return 'rejected'
  return 'bad_answer'
}

/**
 * Asks the owner for an approval card and waits for the structured answer. Only the exact front Agent passed as
 * `agent` is here (callers pass `exec.agent`); missing service/agent, an already aborted signal, a second concurrent
 * confirmation for the same agent, refusals, cancellations, timeouts and service errors all return a non-approved
 * decision and never throw. The timeout is passed to the host `ask`; the host ends the wait with ASK_TIMED_OUT.
 */
export async function askOwnerApproval(service: UserQuestionsService | undefined, agent: Agent | undefined,
  prompt: ApprovalPrompt, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ConfirmationOutcome> {
  const decided_at = (): string => nowIso()
  if (!service || typeof service.ask !== 'function') return { decision: 'unavailable', decided_at: decided_at(), error: 'userQuestions service unavailable' }
  if (!agent || typeof (agent as { id?: unknown }).id !== 'string') return { decision: 'unavailable', decided_at: decided_at(), error: 'front agent unavailable' }
  if (options.signal?.aborted) return { decision: 'cancelled', decided_at: decided_at(), error: 'signal already aborted' }
  const pending = pendingMap()
  if (pending.has(agent)) return { decision: 'unavailable', decided_at: decided_at(), pending: true, error: 'another confirmation is pending' }
  const itemId = `superagent-confirm:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const item: UserQuestionsItem = {
    id: itemId, question: prompt.question, detail: prompt.detail,
    options: [{ label: prompt.approveLabel }, { label: prompt.rejectLabel }],
    intent: { kind: 'approval', approve: prompt.approveLabel, reject: prompt.rejectLabel },
  }
  pending.set(agent, itemId)
  try {
    const answer = await service.ask({ agent, signal: options.signal, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}), questions: [item] })
    const decision = verifyApprovalAnswer(answer, itemId, prompt)
    return { decision, decided_at: decided_at(), ...(decision === 'bad_answer' ? { error: 'invalid confirmation answer' } : {}) }
  } catch (error) {
    const code = errorCode(error)
    const message = errorMessage(error)
    const decided_at_value = decided_at()
    if (options.signal?.aborted || /ASK_CANCELLED|ASK_ABORTED/i.test(code) || /\bASK_CANCELLED\b|aborted|cancelled|canceled/i.test(message)) {
      return { decision: 'cancelled', decided_at: decided_at_value, error: message }
    }
    if (/TIMED[_\s-]?OUT/i.test(code) || /timed out|time ?out/i.test(message)) {
      return { decision: 'timeout', decided_at: decided_at_value, error: message }
    }
    return { decision: 'unavailable', decided_at: decided_at_value, error: message || 'confirmation unavailable' }
  } finally {
    if (pending.get(agent) === itemId) pending.delete(agent)
  }
}
