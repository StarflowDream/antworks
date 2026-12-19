/**
 * The front window's human-confirmation helper: `ctx.userQuestions.ask` with a server-built approval item, strict
 * verification of the structured answer, and fail-closed handling of refusals, aborts, timeouts, missing services and
 * malformed or forged answers. Nothing here calls `ctx.approval`.
 */
import { describe, expect, it, vi } from 'vitest'
import { askOwnerApproval, verifyApprovalAnswer, type ApprovalPrompt, type UserQuestionsService } from '../src/app/front-confirm.ts'

const prompt: ApprovalPrompt = {
  question: '停止这一张 Superagent 工单？', detail: '工单：示例\n后果：结束工单并取消 worker。',
  approveLabel: '确认停止该工单', rejectLabel: '取消',
}
const frontAgent = { id: 'session-front' } as never
const agent = () => frontAgent
const okService = (answers: unknown) => {
  const ask = vi.fn(async () => answers as never)
  return { ask, service: { ask } as unknown as UserQuestionsService }
}

describe('askOwnerApproval', () => {
  it('asks one approval item built from server constants and accepts exactly the approve label', async () => {
    let seen: Record<string, unknown> | undefined
    const service: UserQuestionsService = { ask: async request => {
      seen = request as unknown as Record<string, unknown>
      const item = request.questions[0]!
      return { answers: [{ id: item.id, selected: [prompt.approveLabel] }] }
    } }
    const controller = new AbortController()
    const outcome = await askOwnerApproval(service, agent(), prompt, { signal: controller.signal, timeoutMs: 1500 })
    expect(outcome.decision).toBe('approved')
    expect(typeof outcome.decided_at).toBe('string')
    expect(seen).toBeDefined()
    expect(seen!.agent).toBeDefined()
    expect(seen!.signal).toBe(controller.signal)
    expect(seen!.timeoutMs).toBe(1500)
    expect(seen).not.toHaveProperty('wait')
    expect(seen).not.toHaveProperty('callId')
    const questions = seen!.questions as Record<string, unknown>[]
    expect(questions).toHaveLength(1)
    const item = questions[0]!
    expect(item.question).toBe(prompt.question)
    expect(item.detail).toBe(prompt.detail)
    expect(item.multiSelect).not.toBe(true)
    expect(item.options).toEqual([{ label: prompt.approveLabel }, { label: prompt.rejectLabel }])
    const intent = item.intent as Record<string, unknown>
    expect(intent).toMatchObject({ kind: 'approval', approve: prompt.approveLabel, reject: prompt.rejectLabel })
    expect(intent).not.toHaveProperty('remember')
  })

  it('fails closed when the service or the front agent is missing, without calling anything', async () => {
    const { ask, service } = okService({ answers: [] })
    expect((await askOwnerApproval(undefined, agent(), prompt)).decision).toBe('unavailable')
    expect((await askOwnerApproval(service, undefined, prompt)).decision).toBe('unavailable')
    expect(ask).not.toHaveBeenCalled()
  })

  it('maps reject, malformed answers and cancellation/timeout/service errors to non-approved decisions', async () => {
    const item = (service: UserQuestionsService, answers: unknown) => {
      const ask = vi.fn(async (request: { questions: readonly { id: string }[] }) => {
        void request
        return answers as never
      })
      return { ...askOwnerApproval({ ask } as never, agent(), prompt), ask }
    }
    const reject = { ask: vi.fn(async (request: { questions: readonly { id: string }[] }) => ({ answers: [{ id: request.questions[0]!.id, selected: [prompt.rejectLabel] }] })) }
    expect((await askOwnerApproval(reject as never, agent(), prompt)).decision).toBe('rejected')
    const cancelled = { ask: vi.fn(async () => { const error = new Error('cancelled') as Error & { code: string }; error.code = 'ASK_CANCELLED'; throw error }) }
    expect((await askOwnerApproval(cancelled as never, agent(), prompt)).decision).toBe('cancelled')
    const timedOut = { ask: vi.fn(async () => { const error = new Error('timed out') as Error & { code: string }; error.code = 'ASK_TIMED_OUT'; throw error }) }
    expect((await askOwnerApproval(timedOut as never, agent(), prompt)).decision).toBe('timeout')
    const noProvider = { ask: vi.fn(async () => { const error = new Error('no answerer') as Error & { code: string }; error.code = 'NO_PROVIDER'; throw error }) }
    expect((await askOwnerApproval(noProvider as never, agent(), prompt)).decision).toBe('unavailable')
    const providerError = { ask: vi.fn(async () => { throw new Error('boom') }) }
    expect((await askOwnerApproval(providerError as never, agent(), prompt)).decision).toBe('unavailable')
    const aborted = new AbortController(); aborted.abort()
    const { ask } = okService({ answers: [{ id: 'x', selected: [prompt.approveLabel] }] })
    expect((await askOwnerApproval({ ask } as never, agent(), prompt, { signal: aborted.signal })).decision).toBe('cancelled')
    expect(ask).not.toHaveBeenCalled()
    void item
  })

  it('verifies the answer strictly: exactly one answer with the matching id and one approve label and no custom text', () => {
    const id = 'superagent-confirm:1'
    expect(verifyApprovalAnswer({ answers: [{ id, selected: [prompt.approveLabel] }] }, id, prompt)).toBe('approved')
    expect(verifyApprovalAnswer({ answers: [{ id, selected: [prompt.approveLabel], custom: '  ' }] }, id, prompt)).toBe('approved')
    const bad = [
      undefined, null, {}, { answers: [] },
      { answers: [{ id, selected: [] }] },
      { answers: [{ id, selected: [prompt.approveLabel, prompt.rejectLabel] }] },
      { answers: [{ id: 'other', selected: [prompt.approveLabel] }] },
      { answers: [{ id, selected: [prompt.approveLabel], custom: 'yes please' }] },
      { answers: [{ id, selected: [prompt.approveLabel] }, { id, selected: [prompt.approveLabel] }] },
      { answers: [{ id, selected: [prompt.approveLabel] }], extra: true },
      { answers: [{ id, selected: 'approve' }] },
    ]
    for (const value of bad) expect(verifyApprovalAnswer(value, id, prompt), JSON.stringify(value)).toBe('bad_answer')
    expect(verifyApprovalAnswer({ answers: [{ id, selected: ['approved'] }] }, id, prompt)).toBe('bad_answer')
  })

  it('allows one pending confirmation per agent and refuses a second without asking the host', async () => {
    const resolvers: ((value: unknown) => void)[] = []
    const ask = vi.fn((_request: { questions: readonly { id: string }[] }) => new Promise(resolve_ => { resolvers.push(resolve_) }))
    const first = askOwnerApproval({ ask } as never, agent(), prompt)
    await Promise.resolve()
    const second = await askOwnerApproval({ ask } as never, agent(), prompt)
    expect(second.decision).toBe('unavailable')
    expect(second.pending).toBe(true)
    expect(ask).toHaveBeenCalledTimes(1)
    // A different agent is independent.
    const third = askOwnerApproval({ ask } as never, { id: 'session-other-front' } as never, prompt)
    expect(ask).toHaveBeenCalledTimes(2)
    resolvers[0]!({ answers: [{ id: (ask.mock.calls[0] as unknown as [{ questions: { id: string }[] }])[0].questions[0]!.id, selected: [prompt.approveLabel] }] })
    expect((await first).decision).toBe('approved')
    void third
    // After it settles the same agent can ask again.
    ask.mockImplementationOnce(async (request: { questions: readonly { id: string }[] }) => ({ answers: [{ id: request.questions[0]!.id, selected: [prompt.rejectLabel] }] }))
    expect((await askOwnerApproval({ ask } as never, agent(), prompt)).decision).toBe('rejected')
  })
})
