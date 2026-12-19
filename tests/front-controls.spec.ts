/**
 * Narrow Superagent controls for the conversation window: registered on the front Agent only, released on plugin stop,
 * and backed by the same engine/settings calls as the management routes. `superagent_status` reads real stages, reports,
 * Attention and load; stop and stop-all end tickets; pause only holds dispatch and never cancels a running worker turn;
 * superagent_answer appends an owner reply to a local-mailbox ticket's original thread.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { answerTicket, stopTicket } from '../src/app/front-controls.ts'
import { FRONT_ALLOWED_TOOLS } from '../src/app/front-policy.ts'
import type { Ticket } from '../src/core/index.ts'
import { localTrigger, mailboxFile } from '../src/sources/local.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const FRONT = 'session-front-controls'
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

type StatusTicket = { ticket_id: string; title: string; stage: string; started_at: string; elapsed_ms: number; outcome?: string; waiting_on?: string[];
  report: { state: string; summary: string; at: string } | null; attention: { question: string } | null }
type Status = { paused: boolean; load: { running: number; queued: number }; open: StatusTicket[]; ended: StatusTicket[] }
type StopResult = { ticket_id: string; title?: string; stopped: boolean; outcome?: string; error?: string }
type StopAllResult = { total: number; stopped: number; failed: number; results: StopResult[] }
type AnswerResult = { answered: boolean; ticket_id?: string; message_id?: string; root_message_id?: string; recipient?: string; error?: string }

/** A minimal open ticket in the store, used only to exercise the front answer tool against a seeded local Trigger. */
function seedTicket(id: string, triggerId: string, extra: Partial<Ticket> = {}): Ticket {
  const at = '2026-12-19T00:00:00.000Z'
  return { id, title: `工单 ${id}`, decisionId: 'decision', mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: at, updatedAt: at, origin: { triggerId, triggerIds: [triggerId] }, ...extra } as unknown as Ticket
}

describe('front control tools', () => {
  it('whitelists the five narrow controls for the conversation window and registers them on the front Agent only', async () => {
    for (const name of ['superagent_status', 'superagent_stop', 'superagent_stop_all', 'superagent_pause', 'superagent_answer']) expect(FRONT_ALLOWED_TOOLS).toContain(name)
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const front = h.tools.get(FRONT)!
    for (const name of ['superagent_status', 'superagent_stop', 'superagent_stop_all', 'superagent_pause', 'superagent_answer']) expect(front.has(name), name).toBe(true)
    // The dispatcher, worker and any other Session do not receive the front controls.
    expect([...h.tools.get(h.runtime.masterId)!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
    const accepted = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    expect([...h.tools.get(accepted.sessionId)!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
    await h.controller.create({ sessionId: 'session-other', agentPreset: 'standard' })
    ;(h.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('agent/created', { agent: h.agents.get('session-other') })
    expect([...h.tools.get('session-other')!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
    // The pause tool description states that it does not cancel running worker turns.
    const pause = front.get('superagent_pause') as unknown as { description: string }
    expect(pause.description).toMatch(/does not cancel/i)
    expect(pause.description).toMatch(/already running/i)
    // Plugin unload releases every registered control from the front Agent.
    await h.runtime.stop()
    expect([...h.tools.get(FRONT)!.keys()].filter(name => name.startsWith('superagent_'))).toEqual([])
  })

  it('superagent_status reports open working/queued/attention tickets, recent ended tickets, reports, paused state and load from the live store', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('2', '@bot 修一下回归'))
    await h.runTool(first.sessionId, 'orchestrator_report', { state: 'progress', summary: '做到一半', human_action: '要保留旧接口吗？' })
    await h.runtime.effects.idle()
    const secondTrigger = feishu('3', '@bot 后续任务')
    h.runtime.receive(secondTrigger); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: secondTrigger.id, title: '后续工作', worktree_name: 'later-work',
      acknowledgement: '收到，等前置完成后做。', depends_on: [first.ticket.id] })
    await h.runtime.idle()
    const secondId = (routed.ticket as { ticket_id: string }).ticket_id
    const third = await h.acceptedTicket(feishu('4', '@bot 快任务'))
    await h.runTool(third.sessionId, 'orchestrator_report', { state: 'ready', summary: '快任务完成' })
    await h.runtime.effects.idle()

    const before = Date.now()
    const status = await h.runTool(FRONT, 'superagent_status', {}) as unknown as Status
    const after = Date.now()
    expect(status.paused).toBe(false)
    expect(status.load.queued).toBe(1)
    expect(status.load.running).toBeGreaterThanOrEqual(1)
    const firstStatus = status.open.find(ticket => ticket.ticket_id === first.ticket.id)!
    expect(firstStatus).toMatchObject({ title: first.ticket.title, stage: 'person/answer', attention: { question: '要保留旧接口吗？' },
      report: { state: 'progress', summary: '做到一半', at: expect.any(String) } })
    // Open tickets count from their current assignment's start (or creation when no assignment started).
    const firstStored = h.runtime.store.tickets.get(first.ticket.id)!
    const firstStarted = firstStored.assignments.at(-1)?.startedAt ?? firstStored.createdAt
    expect(firstStatus.started_at).toBe(firstStarted)
    expect(typeof firstStatus.elapsed_ms).toBe('number')
    expect(Number.isFinite(firstStatus.elapsed_ms)).toBe(true)
    expect(firstStatus.elapsed_ms).toBeGreaterThanOrEqual(Math.max(0, before - Date.parse(firstStarted)))
    expect(firstStatus.elapsed_ms).toBeLessThanOrEqual(Math.max(0, after - Date.parse(firstStarted)))
    const secondStatus = status.open.find(ticket => ticket.ticket_id === secondId)!
    expect(secondStatus).toMatchObject({ title: '后续工作', stage: 'working/queued', waiting_on: [first.ticket.id] })
    const secondStored = h.runtime.store.tickets.get(secondId)!
    expect(secondStatus.started_at).toBe(secondStored.createdAt)
    expect(secondStatus.elapsed_ms).toBeGreaterThanOrEqual(0)
    expect(Number.isFinite(secondStatus.elapsed_ms)).toBe(true)
    const ended = status.ended.find(ticket => ticket.ticket_id === third.ticket.id)!
    expect(ended).toMatchObject({ title: third.ticket.title, stage: 'ended', outcome: 'completed', attention: null,
      report: { state: 'ready', summary: '快任务完成', at: expect.any(String) } })
    // Ended tickets count their whole lifetime: createdAt -> ended.at.
    const thirdStored = h.runtime.store.tickets.get(third.ticket.id)!
    expect(ended.started_at).toBe(thirdStored.createdAt)
    expect(typeof ended.elapsed_ms).toBe('number')
    expect(ended.elapsed_ms).toBeGreaterThanOrEqual(0)
    expect(ended.elapsed_ms).toBe(Date.parse(thirdStored.ended!.at) - Date.parse(thirdStored.createdAt))
    expect(status.open.some(ticket => ticket.ticket_id === third.ticket.id)).toBe(false)
    // It is read-only: no pause or ticket state changed.
    expect(h.runtime.store.settings().paused).toBe(false)
  })

  it('superagent_stop stops one ticket, leaves the others open, and reports a refused stop without throwing', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('5', '@bot 修一下回归'))
    const second = await h.acceptedTicket(feishu('6', '@bot 再来一个'))
    const stopped = await h.runTool(FRONT, 'superagent_stop', { ticket_id: first.ticket.id }) as unknown as StopResult
    expect(stopped).toMatchObject({ ticket_id: first.ticket.id, title: first.ticket.title, stopped: true, outcome: 'stopped' })
    expect(h.runtime.store.tickets.get(first.ticket.id)?.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    expect(h.runtime.store.tickets.get(second.ticket.id)?.ended).toBeUndefined()
    const refused = await h.runTool(FRONT, 'superagent_stop', { ticket_id: 'no-such-ticket' }) as unknown as StopResult
    expect(refused).toMatchObject({ ticket_id: 'no-such-ticket', stopped: false, error: 'Unknown ticket' })
  })

  it('superagent_stop does not claim an already completed ticket and leaves other running tickets untouched', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const running = await h.acceptedTicket(feishu('13', '@bot 还在跑'))
    const completed = await h.acceptedTicket(feishu('14', '@bot 已完成'))
    await h.runTool(completed.sessionId, 'orchestrator_report', { state: 'ready', summary: '已经完成' })
    await h.runtime.effects.idle()
    expect(h.runtime.store.tickets.get(completed.ticket.id)?.ended).toMatchObject({ outcome: 'completed', by: 'executor' })

    const refused = await h.runTool(FRONT, 'superagent_stop', { ticket_id: completed.ticket.id }) as unknown as StopResult
    expect(refused).toMatchObject({ ticket_id: completed.ticket.id, title: completed.ticket.title, stopped: false })
    expect(refused.error).toMatch(/already ended/i)
    expect(refused.error).toContain('completed')
    // The completed ticket keeps its outcome and the unrelated running ticket is not ended or cancelled.
    expect(h.runtime.store.tickets.get(completed.ticket.id)?.ended).toMatchObject({ outcome: 'completed', by: 'executor' })
    expect(h.runtime.store.tickets.get(running.ticket.id)?.ended).toBeUndefined()
    expect(h.agents.get(running.sessionId)!.status).toBe('running')
    expect(h.agents.get(running.sessionId)!.cancel).not.toHaveBeenCalled()

    // A normal stop of the still-open ticket still reports stopped:true with the human-stop outcome.
    expect(await h.runTool(FRONT, 'superagent_stop', { ticket_id: running.ticket.id })).toMatchObject({
      ticket_id: running.ticket.id, title: running.ticket.title, stopped: true, outcome: 'stopped' })
    expect(h.runtime.store.tickets.get(running.ticket.id)?.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
  })

  it('superagent_stop reports stopped:false for a ticket that had already been stopped', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('15', '@bot 停两次'))
    expect(await h.runTool(FRONT, 'superagent_stop', { ticket_id: accepted.ticket.id })).toMatchObject({ stopped: true, outcome: 'stopped' })
    const again = await h.runTool(FRONT, 'superagent_stop', { ticket_id: accepted.ticket.id }) as unknown as StopResult
    expect(again).toMatchObject({ ticket_id: accepted.ticket.id, title: accepted.ticket.title, stopped: false })
    expect(again.error).toMatch(/already ended/i)
    expect(again.error).toContain('stopped')
    expect(h.runtime.store.tickets.get(accepted.ticket.id)?.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
  })

  it('stopTicket trusts only a human stop on a ticket that was open, even if the engine returns another outcome', () => {
    const live = { id: 't-live', title: '竞态票', assignments: [], inputs: [], undelivered: [], channels: [], createdAt: '', updatedAt: '' }
    const completed = { ...live, ended: { at: '2026-12-19T00:00:00.000Z', by: 'executor', outcome: 'completed' } }
    const already = stopTicket({
      store: { tickets: { get: (id: string) => id === 't-live' ? live : undefined } } as never,
      engine: { stopTicket: () => completed } as never,
    }, 't-live')
    expect(already).toMatchObject({ ticket_id: 't-live', title: '竞态票', stopped: false })
    expect(already.error).toMatch(/completed/)
    expect(already.error).toMatch(/not stopped/i)
    // A live ticket the engine leaves open is not reported as stopped either.
    const noop = stopTicket({
      store: { tickets: { get: () => live } } as never,
      engine: { stopTicket: () => live } as never,
    }, 't-live')
    expect(noop).toMatchObject({ ticket_id: 't-live', title: '竞态票', stopped: false, error: expect.stringMatching(/still open/i) })
  })

  it('superagent_stop_all stops every open ticket and returns one result per ticket', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('7', '@bot 修一下回归'))
    const second = await h.acceptedTicket(feishu('8', '@bot 再来一个'))
    // Ended tickets (one completed, one already stopped) are not passed to stopTicket again by stop-all.
    const completed = await h.acceptedTicket(feishu('16', '@bot 已经完成'))
    await h.runTool(completed.sessionId, 'orchestrator_report', { state: 'ready', summary: '已完成' })
    await h.runtime.effects.idle()
    const stoppedBefore = await h.acceptedTicket(feishu('17', '@bot 已经停止'))
    expect(await h.runTool(FRONT, 'superagent_stop', { ticket_id: stoppedBefore.ticket.id })).toMatchObject({ stopped: true })
    const all = await h.runTool(FRONT, 'superagent_stop_all', {}) as unknown as StopAllResult
    expect(all).toMatchObject({ total: 2, stopped: 2, failed: 0 })
    expect(all.results.map(result => result.ticket_id).sort()).toEqual([first.ticket.id, second.ticket.id].sort())
    for (const result of all.results) expect(result).toMatchObject({ stopped: true, outcome: 'stopped' })
    expect(h.runtime.store.tickets.open()).toEqual([])
    expect(h.runtime.store.tickets.get(completed.ticket.id)?.ended).toMatchObject({ outcome: 'completed' })
    expect(h.runtime.store.tickets.get(stoppedBefore.ticket.id)?.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    // With nothing open the call is a harmless no-op.
    expect(await h.runTool(FRONT, 'superagent_stop_all', {})).toEqual({ total: 0, stopped: 0, failed: 0, results: [] })
  })

  it('POST tickets/stop-all stops every open ticket through the same implementation as the front tool', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const first = await h.acceptedTicket(feishu('9', '@bot 修一下回归'))
    const second = await h.acceptedTicket(feishu('10', '@bot 再来一个'))
    const response = await h.api('POST', 'tickets/stop-all')
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ total: 2, stopped: 2, failed: 0 })
    const results = response.body.results as StopResult[]
    expect(results.map(result => result.ticket_id).sort()).toEqual([first.ticket.id, second.ticket.id].sort())
    for (const result of results) expect(result).toMatchObject({ stopped: true, outcome: 'stopped' })
    expect(h.runtime.store.tickets.open()).toEqual([])
    // The single-ticket stop route still works after the literal stop-all route.
    const third = await h.acceptedTicket(feishu('11', '@bot 单票停止'))
    expect(await h.api('POST', `tickets/${third.ticket.id}/stop`)).toEqual({ status: 200, body: { stopped: true } })
    expect(h.runtime.store.tickets.get(third.ticket.id)?.ended).toMatchObject({ outcome: 'stopped' })
  })

  it('superagent_pause pauses and resumes through settings.pause like the panel, without cancelling a running worker turn', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const accepted = await h.acceptedTicket(feishu('12', '@bot 修一下回归'))
    const worker = h.agents.get(accepted.sessionId)!
    expect(worker.status).toBe('running')
    expect(await h.runTool(FRONT, 'superagent_pause', { paused: true })).toEqual({ paused: true })
    expect(h.runtime.store.settings().paused).toBe(true)
    // The running worker turn is untouched; only new dispatch/evaluation is held.
    expect(worker.status).toBe('running')
    expect(worker.cancel).not.toHaveBeenCalled()
    expect((await h.runTool(FRONT, 'superagent_status', {}) as unknown as Status).paused).toBe(true)
    expect(await h.runTool(FRONT, 'superagent_pause', { paused: false })).toEqual({ paused: false })
    expect(h.runtime.store.settings().paused).toBe(false)
    expect(worker.status).toBe('running')
    // Invalid arguments are rejected by the tool schema rather than reaching settings.pause.
    await expect(h.runTool(FRONT, 'superagent_pause', {})).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_stop', {})).rejects.toThrow()
  })

  it('superagent_answer appends one owner reply to the local mailbox thread and returns its ids', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const dir = mkdtempSync(join(tmpdir(), 'front-answer-'))
    try {
      const root = { kind: 'msg' as const, id: 'msg-root-1', ts: '2026-12-19T00:00:00.000Z', from: '主人', to: '夜间窗口', text: '要蓝色吗？', re: null }
      const file = mailboxFile(dir, '夜间窗口')
      writeFileSync(file, `${JSON.stringify(root)}\n`, 'utf8')
      const origin = localTrigger(root, '夜间窗口', 'dsh-superagent', dir)!
      h.runtime.store.triggers.save(origin)
      const ticket = seedTicket('ticket-answer-1', origin.id, { attention: { id: 'attention-1', question: '要蓝色吗？' } })
      h.runtime.store.tickets.save(ticket)
      const before = readFileSync(file, 'utf8')

      const result = await h.runTool(FRONT, 'superagent_answer', { ticket_id: ticket.id, text: '蓝色' }) as unknown as AnswerResult
      expect(result).toMatchObject({ answered: true, ticket_id: ticket.id, root_message_id: 'msg-root-1', recipient: '夜间窗口' })
      expect(result.message_id).toMatch(/^msg-/)
      // Appended, not overwritten: the original line is byte-identical and the new line is the follow-up on the root.
      const after = readFileSync(file, 'utf8')
      expect(after.startsWith(before)).toBe(true)
      const lines = after.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toEqual(root)
      const reply = lines[1]!
      expect(reply).toEqual({ kind: 'msg', id: result.message_id, ts: expect.any(String), from: '主人', to: '夜间窗口', text: '蓝色', re: 'msg-root-1' })
      expect(new Date(String(reply.ts)).toISOString()).toBe(reply.ts)
      // local-watch rebuilds the line as a human follow-up on the ticket's original thread, not as its own outbound message.
      const follow = localTrigger({ kind: 'msg', id: String(reply.id), ts: String(reply.ts), from: String(reply.from), text: String(reply.text),
        re: String(reply.re) }, '夜间窗口', 'dsh-superagent', dir)
      expect(follow).toMatchObject({ source: 'local', human: true, actor: { source: 'local', id: '主人' }, text: '蓝色',
        threads: [{ source: 'local', id: '夜间窗口:msg-root-1' }], meta: { root: 'msg-root-1', recipient: '夜间窗口', from: '主人' } })
      expect(follow?.addressed).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('superagent_answer refuses unknown, no-attention, ended and non-local tickets without writing, and never creates a missing directory', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    const dir = mkdtempSync(join(tmpdir(), 'front-answer-refuse-'))
    try {
      const root = { kind: 'msg' as const, id: 'msg-root-2', ts: '2026-12-19T00:00:00.000Z', from: '主人', to: '夜间窗口', text: '在吗？', re: null }
      const file = mailboxFile(dir, '夜间窗口')
      writeFileSync(file, `${JSON.stringify(root)}\n`, 'utf8')
      const origin = localTrigger(root, '夜间窗口', 'dsh-superagent', dir)!
      h.runtime.store.triggers.save(origin)
      const before = readFileSync(file, 'utf8')
      const answer = (ticketId: string) => h!.runTool(FRONT, 'superagent_answer', { ticket_id: ticketId, text: '答复' }) as Promise<unknown> as Promise<AnswerResult>

      const unknown = await answer('missing-ticket')
      expect(unknown).toMatchObject({ answered: false })
      expect(unknown.error).toMatch(/unknown ticket/i)

      const noAttention = seedTicket('ticket-no-attention', origin.id)
      h.runtime.store.tickets.save(noAttention)
      const refusedAttention = await answer(noAttention.id)
      expect(refusedAttention).toMatchObject({ answered: false })
      expect(refusedAttention.error).toMatch(/attention/i)

      const ended = seedTicket('ticket-ended', origin.id, { attention: { id: 'a-ended', question: '还问吗？' },
        ended: { at: '2026-12-19T00:10:00.000Z', by: 'executor', outcome: 'completed' } })
      h.runtime.store.tickets.save(ended)
      const refusedEnded = await answer(ended.id)
      expect(refusedEnded).toMatchObject({ answered: false })
      expect(refusedEnded.error).toMatch(/already ended/i)
      expect(refusedEnded.error).toContain('completed')

      // A non-local trigger that still carries a writable local-looking Channel address must not be written to.
      const foreign = { ...origin, id: 'feishu-origin-1', source: 'feishu' }
      h.runtime.store.triggers.save(foreign)
      const foreignTicket = seedTicket('ticket-foreign', foreign.id, { attention: { id: 'a-foreign', question: '在B站答？' } })
      h.runtime.store.tickets.save(foreignTicket)
      const refusedForeign = await answer(foreignTicket.id)
      expect(refusedForeign).toMatchObject({ answered: false })
      expect(refusedForeign.error).toContain('只有本机信箱来源的工单可从对话窗答复')
      expect(refusedForeign.error).toContain('B站')

      const missing = join(dir, 'missing-subdir')
      const missingOrigin = localTrigger({ kind: 'msg', id: 'msg-missing-dir', ts: '2026-12-19T00:20:00.000Z', from: '主人', text: '目录呢？', re: null },
        '夜间窗口', 'dsh-superagent', missing)!
      h.runtime.store.triggers.save(missingOrigin)
      const missingTicket = seedTicket('ticket-missing-dir', missingOrigin.id, { attention: { id: 'a-missing', question: '目录呢？' } })
      h.runtime.store.tickets.save(missingTicket)
      const refusedMissing = await answer(missingTicket.id)
      expect(refusedMissing).toMatchObject({ answered: false })
      expect(refusedMissing.error).toMatch(/directory does not exist/i)
      expect(existsSync(missing)).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(before)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('superagent_answer enforces its strict schema and rejects malformed arguments before writing', async () => {
    h = await startRuntime(undefined, { frontSessionId: FRONT })
    await expect(h.runTool(FRONT, 'superagent_answer', { ticket_id: '', text: 'x' })).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_answer', { ticket_id: 't1', text: '' })).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_answer', { ticket_id: 't1' })).rejects.toThrow()
    await expect(h.runTool(FRONT, 'superagent_answer', { ticket_id: 't1', text: 'x', extra: true })).rejects.toThrow()
  })

  it('answerTicket falls back to the local thread id when meta.root is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'front-answer-fallback-'))
    try {
      const root = { kind: 'msg' as const, id: 'msg-fallback-1', ts: '2026-12-19T00:00:00.000Z', from: '主人', to: '夜间窗口', text: '问题', re: null }
      const file = mailboxFile(dir, '夜间窗口')
      writeFileSync(file, `${JSON.stringify(root)}\n`, 'utf8')
      const trigger = localTrigger(root, '夜间窗口', 'dsh-superagent', dir)!
      delete (trigger.meta as Record<string, unknown>).root
      const ticket = seedTicket('ticket-fallback', trigger.id, { attention: { id: 'a-fallback', question: '？' } })
      const result = answerTicket({
        store: {
          tickets: { get: (id: string) => id === ticket.id ? ticket : undefined } as never,
          triggers: { get: (id: string) => id === trigger.id ? trigger : undefined } as never,
        } as never,
      }, ticket.id, '回信')
      expect(result).toMatchObject({ answered: true, ticket_id: ticket.id, root_message_id: 'msg-fallback-1', recipient: '夜间窗口' })
      const reply = JSON.parse(readFileSync(file, 'utf8').trimEnd().split('\n')[1]!) as Record<string, unknown>
      expect(reply).toMatchObject({ kind: 'msg', from: '主人', to: '夜间窗口', text: '回信', re: 'msg-fallback-1', id: result.answered ? result.message_id : '' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
