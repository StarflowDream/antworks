/**
 * Ticket recall v1: deterministic drafts for concluded tickets, the retrying Honeykeep writer effect (injected sink and
 * live sink on a temporary Honeykeep database), and the `recall/<query>` resource through a running Runtime.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Assignment, Decision, Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import {
  Recall, RECALL_DEFAULT_MODULE, RECALL_PROJECT, RECALL_SUMMARY_MAX, liveRecallSink, recallCard, searchTicketRecall,
  ticketRecallDraft, type TicketRecallDraft,
} from '../src/app/recall.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const BASE = Date.parse('2026-12-20T12:00:00.000Z')
const BASE_ISO = new Date(BASE).toISOString()
const REPORT_AT = '2026-12-20T11:00:00.000Z'
const ENDED_AT = '2026-12-20T12:00:00.000Z'
const SUMMARY = '修复了连接池泄漏的根因，补充回归测试并验证通过。'
const LONG_SUMMARY = '修复连接池泄漏的根因并补充回归测试。'.repeat(60)

let directory: string
let previousDb: string | undefined
let host: Host | undefined
let counter = 0
const stores: Store[] = []

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'orchestrator-recall-'))
  previousDb = process.env.HONEYKEEP_DB
  // Each test gets its own temporary Honeykeep database; the setup file already forces the test process off the live DB.
  process.env.HONEYKEEP_DB = join(directory, 'honeykeep.db')
})
afterEach(async () => {
  if (host) { await host.stop(); host = undefined }
  for (const store of stores.splice(0)) { try { store.close() } catch { /* already closed */ } }
  if (previousDb === undefined) delete process.env.HONEYKEEP_DB
  else process.env.HONEYKEEP_DB = previousDb
  rmSync(directory, { recursive: true, force: true })
})

function ticket(id = 't-1', fields: Partial<Ticket> = {}): Ticket {
  return {
    id, title: '修复连接池泄漏', decisionId: `d-${id}`, mandate: {} as Ticket['mandate'],
    channels: [{ source: 'feishu', thread: 'feishu:oc_team', address: {} }],
    assignments: [{ id: 'a-1', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: SUMMARY, at: REPORT_AT } }],
    inputs: [], undelivered: [], createdAt: BASE_ISO, updatedAt: ENDED_AT, origin: { triggerId: `trg-${id}`, triggerIds: [`trg-${id}`] },
    ended: { at: ENDED_AT, by: 'executor', outcome: 'completed' },
    execution: { name: 'fix-pool', directory: 'D:/work', assignment: 'Fix it', repository: 'acme/widgets' },
    follows: [{ thread: 'github:acme/widgets:42', own: true, closed: { at: ENDED_AT, outcome: 'merged' } }],
    ...fields,
  }
}

function decision(id = 'd-t-1', ticketId = 't-1'): Decision {
  return {
    id, evalId: 'e-1', threadKey: 'github:acme/widgets:42', triggerIds: ['trg-t-1'], policyVersion: 'p', at: BASE_ISO, kind: 'accept',
    reason: [{ code: 'said', values: { text: '根因明确，修复可以避免再次泄漏' } }], strength: 'explicit', ticketId,
  }
}

const factFor = (item: Ticket, eventId = `ticket:${item.id}:ended`) => ({
  event_id: eventId, kind: 'task.completed' as const, occurred_at: ENDED_AT, ticket_id: item.id, state: 'completed', outcome: 'completed',
  title: item.title, wake: 'must' as const, priority: 'normal' as const, payload: { outcome: 'completed' },
})

describe('ticketRecallDraft', () => {
  it('drafts completed and merged tickets with a substantive ready report, and nothing else', () => {
    const completed = ticketRecallDraft(ticket(), decision())
    expect(completed).toBeDefined()
    expect(completed).toMatchObject({ ticketId: 't-1', outcome: 'completed', title: '工单结论：修复连接池泄漏' })
    const merged = ticketRecallDraft(ticket('t-merged', { ended: { at: ENDED_AT, by: 'executor', outcome: 'merged', reason: 'merged with PR' } }), decision('d-t-merged', 't-merged'))
    expect(merged).toMatchObject({ ticketId: 't-merged', outcome: 'merged' })
    expect(merged?.content).toContain('outcome=merged')
    expect(merged?.content).toContain('reason=merged with PR')
    for (const outcome of ['dropped', 'stopped', 'closed'] as const) {
      expect(ticketRecallDraft(ticket(`t-${outcome}`, { ended: { at: ENDED_AT, by: 'human', outcome } }))).toBeUndefined()
    }
    // Open tickets and tickets whose latest report is not a ready result are not conclusions.
    expect(ticketRecallDraft(ticket('t-open', { ended: undefined }))).toBeUndefined()
    expect(ticketRecallDraft(ticket('t-progress', { assignments: [{ id: 'a-1', state: 'running', createdAt: BASE_ISO, report: { state: 'progress', summary: SUMMARY, at: REPORT_AT } }] }))).toBeUndefined()
    expect(ticketRecallDraft(ticket('t-blocked', { assignments: [{ id: 'a-1', state: 'running', createdAt: BASE_ISO, report: { state: 'blocked', summary: SUMMARY, at: REPORT_AT } }] }))).toBeUndefined()
    expect(ticketRecallDraft(ticket('t-failed', { assignments: [{ id: 'a-1', state: 'running', createdAt: BASE_ISO, report: { state: 'failed', summary: SUMMARY, at: REPORT_AT } }] }))).toBeUndefined()
    expect(ticketRecallDraft(ticket('t-none', { assignments: [{ id: 'a-1', state: 'ended', createdAt: BASE_ISO }] }))).toBeUndefined()
    // Acknowledgements and empty or punctuation-only summaries are not substantive.
    for (const trivial of ['', '   ', 'ok', '完成了', '……', 'done.']) {
      const item = ticket('t-trivial', { assignments: [{ id: 'a-1', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: trivial, at: REPORT_AT } }] })
      expect(ticketRecallDraft(item), JSON.stringify(trivial)).toBeUndefined()
    }
  })

  it('is deterministic and carries the ticket id, outcome, summary, decision reason and pointers', () => {
    const item = ticket()
    const first = ticketRecallDraft(item, decision())!
    const second = ticketRecallDraft(structuredClone(item), decision())!
    expect(second).toEqual(first)
    expect(first.content).toBe(second.content)
    expect(first.content).toContain('工单结论：completed · ticket t-1')
    expect(first.content).toContain('标题：修复连接池泄漏')
    expect(first.content).toContain(`结果摘要：${SUMMARY}`)
    expect(first.content).toContain('决定理由：accept — 根因明确，修复可以避免再次泄漏（decision/d-t-1）')
    expect(first.content).toContain('仓库：acme/widgets')
    expect(first.content).toContain('PR：acme/widgets#42')
    expect(first.content).toContain('关注：github:acme/widgets:42（merged）')
    expect(first.content).toContain('ticket/t-1')
    expect(first.content).toContain('ticket/t-1/result')
    expect(first.content).toContain('ticket/t-1/transcript')
    expect(first.content).toContain('ticket/t-1/report/a-1')
    expect(first.content).toContain('trigger/trg-t-1')
    expect(first.content).toContain('decision/d-t-1')
    expect(first.content).toContain('superagent:ticket/t-1')
    expect(first.content).toContain(`report_id：${first.reportId}`)
    expect(first.reportId).toBe(`report:t-1:a-1:${REPORT_AT}:ready`)
    expect(first.evidence).toEqual({ kind: 'session', pointer: 'superagent:ticket/t-1', excerpt: SUMMARY })
    expect(first.sourceSession).toBe('worker-t-1')
    // Without a readable acceptance Decision the draft still exists and names no invented reason.
    const bare = ticketRecallDraft(item)!
    expect(bare.content).not.toContain('决定理由')
    // A Decision supplied for another ticket never lends its reason to this one.
    expect(ticketRecallDraft(item, decision('d-other', 't-other'))?.content).not.toContain('根因明确')
    // Keywords stay within 13 unique entries and include the stable and queryable terms.
    expect(first.keywords.length).toBeLessThanOrEqual(13)
    expect(new Set(first.keywords.map(keyword => keyword.toLowerCase())).size).toBe(first.keywords.length)
    expect(first.keywords).toEqual(expect.arrayContaining(['t-1', 'completed', 'acme/widgets', '修复连接池泄漏', 'feishu', 'acme/widgets#42']))
    // Long titles are clipped; the memory title keeps its prefix.
    const longTitle = ticket('t-title', { title: '很长的工单标题'.repeat(40) })
    const titled = ticketRecallDraft(longTitle)!
    expect([...titled.title].length).toBeLessThanOrEqual('工单结论：'.length + 80)
    expect(titled.title.startsWith('工单结论：')).toBe(true)
    expect(titled.title.endsWith('…')).toBe(true)
  })

  it('clips a long result summary to the memory budget and adds no keyword overflow', () => {
    const item = ticket('t-long', { title: '修复 连接池 泄漏 并补充 回归测试 文档 说明 与 监控 告警 规则', assignments: [{ id: 'a-9', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: LONG_SUMMARY, at: REPORT_AT } }] })
    const draft = ticketRecallDraft(item, decision('d-t-long', 't-long'))!
    const summaryLine = /^结果摘要：(.*)$/m.exec(draft.content)![1]!
    expect([...summaryLine].length).toBe(RECALL_SUMMARY_MAX)
    expect(summaryLine.endsWith('…')).toBe(true)
    expect(summaryLine.slice(0, -1)).toBe([...LONG_SUMMARY].slice(0, RECALL_SUMMARY_MAX - 1).join(''))
    expect(draft.content).not.toContain(LONG_SUMMARY)
    expect([...draft.evidence.excerpt].length).toBeLessThanOrEqual(240)
    expect(draft.keywords.length).toBeLessThanOrEqual(13)
  })

  it('parses a stored message into a compact card and falls back for a row of another shape', () => {
    const draft = ticketRecallDraft(ticket(), decision())!
    const card = recallCard({ id: 'own-1', title: draft.title, content: draft.content, keywords: draft.keywords, updated_at: 123, freshness: 'current' })
    expect(card).toMatchObject({ memory_id: 'own-1', ticket_id: 't-1', title: '修复连接池泄漏', outcome: 'completed', summary: SUMMARY,
      report_id: draft.reportId, updated_at: 123, freshness: 'current' })
    expect(card.decision).toContain('accept')
    expect(card.pointers).toEqual(expect.arrayContaining(['ticket/t-1', 'ticket/t-1/result', 'ticket/t-1/transcript', 'superagent:ticket/t-1']))
    expect(recallCard({ id: 'own-2', title: '工单结论：别的形状', content: '另一段内容' })).toMatchObject({
      memory_id: 'own-2', ticket_id: null, title: '别的形状', outcome: null, summary: '另一段内容', pointers: [], report_id: null,
    })
  })
})

describe('live Honeykeep sink on a temporary database', () => {
  it('writes one observed project memory, merges the same draft on repetition, and is found by searchTicketRecall', async () => {
    const draft = ticketRecallDraft(ticket(), decision())!
    const sink = liveRecallSink()
    const first = await sink(draft) as { id: string; deduped?: boolean }
    const second = await sink(draft) as { id: string; deduped?: boolean }
    expect(second.id).toBe(first.id)
    expect(second.deduped).toBe(true)

    const db = new DatabaseSync(process.env.HONEYKEEP_DB!)
    try {
      const rows = db.prepare('SELECT id, level, project, subcategory, title, content, keywords, status, provenance, source_session, importance FROM memories').all() as Record<string, unknown>[]
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: first.id, level: 'project', project: RECALL_PROJECT, subcategory: 'overview', title: draft.title,
        content: draft.content, status: 'active', provenance: 'observed', source_session: 'worker-t-1', importance: 2 })
      expect(JSON.parse(String(rows[0]!.keywords))).toEqual(draft.keywords)
      const evidence = db.prepare('SELECT kind, pointer, excerpt FROM memory_evidence WHERE memory_id = ?').all(first.id)
      expect(evidence).toEqual([{ kind: 'session', pointer: 'superagent:ticket/t-1', excerpt: draft.evidence.excerpt }])
      expect((db.prepare("SELECT COUNT(*) AS n FROM memory_events WHERE op = 'upsert' AND id = ?").get(first.id) as { n: number }).n).toBe(1)
    } finally { db.close() }
    // A replay with the same content but a different evidence excerpt still merges into the same memory by content.
    expect((await sink({ ...draft, evidence: { ...draft.evidence, excerpt: '另一段证据摘录' } }) as { id: string }).id).toBe(first.id)
    const afterReplay = new DatabaseSync(process.env.HONEYKEEP_DB!)
    try {
      expect((afterReplay.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n).toBe(1)
    } finally { afterReplay.close() }

    const cards = await searchTicketRecall('连接池泄漏')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ memory_id: first.id, ticket_id: 't-1', title: '修复连接池泄漏', outcome: 'completed', summary: SUMMARY,
      report_id: draft.reportId, freshness: 'current' })
    expect(cards[0]!.pointers).toEqual(expect.arrayContaining(['ticket/t-1', 'ticket/t-1/transcript', 'superagent:ticket/t-1']))
    expect(await searchTicketRecall('   ')).toEqual([])
    expect(await searchTicketRecall('zzz-no-such-ticket-zzz')).toEqual([])
    // Another project's memory with the same words is never recalled by this project-scoped search.
    const other = await import(pathToFileURL(RECALL_DEFAULT_MODULE).href) as {
      rememberMemory(input: Record<string, unknown>): { id: string }
      updateMemory(id: string, patch: Record<string, unknown>, dbFile?: string): unknown
    }
    other.rememberMemory({ level: 'project', project: 'another-project', title: '工单结论：另一个项目', content: '连接池泄漏 只属于别的项目',
      keywords: ['连接池泄漏'], dbFile: process.env.HONEYKEEP_DB })
    const hits = await searchTicketRecall('连接池泄漏')
    expect(hits.map(card => card.memory_id)).toEqual([first.id])
    expect(hits.map(card => card.title)).not.toContain('另一个项目')
    // Marking a conclusion invalid in Honeykeep removes it from recall; an archived memory is no longer returned.
    other.updateMemory(first.id, { status: 'archived' }, process.env.HONEYKEEP_DB)
    expect(await searchTicketRecall('连接池泄漏')).toEqual([])
  })

  it('rejects when DSH_HONEYKEEP_MEMORY_MODULE points at nothing, so the effect can report the failure and retry', async () => {
    const draft = ticketRecallDraft(ticket())!
    const sink = liveRecallSink({ env: { ...process.env, DSH_HONEYKEEP_MEMORY_MODULE: join(directory, 'no-such-memory.mjs') } })
    await expect(Promise.resolve(sink(draft))).rejects.toThrow()
  })
})

interface EffectHarness {
  store: Store
  board: HealthBoard
  sink: ReturnType<typeof vi.fn<(draft: TicketRecallDraft) => Promise<void>>>
  recall: Recall
  state: { configured: boolean; closing: boolean }
  advance(ms: number): void
}
function effectHarness(): EffectHarness {
  const store = new Store(join(directory, `store-${++counter}.sqlite`))
  stores.push(store)
  const board = new HealthBoard()
  const health = board.claim('recall', { state: 'starting', detail: '', at: BASE_ISO })
  let now = BASE
  const sink = vi.fn<(draft: TicketRecallDraft) => Promise<void>>(async () => {})
  const state = { configured: true, closing: false }
  const recall = new Recall({ store, health, sink, configured: () => state.configured, closing: () => state.closing, now: () => now, intervalMs: 100_000 })
  return { store, board, sink, recall, state, advance(ms) { now += ms } }
}
function conclude(store: Store, item: Ticket, choice?: Decision): void {
  store.tickets.save(item)
  if (choice) store.decisions.save(choice)
  store.flow.append(factFor(item))
}

describe('Recall effect', () => {
  it('writes a concluded ticket once and does not repeat on later ticks or a replayed terminal fact', async () => {
    const h = effectHarness()
    const item = ticket()
    const choice = decision()
    conclude(h.store, item, choice)
    expect(await h.recall.tick()).toMatchObject({ written: 1, failed: 0, remembered: 1 })
    expect(h.sink).toHaveBeenCalledTimes(1)
    expect(h.sink.mock.calls[0]![0]).toEqual(ticketRecallDraft(item, choice))
    expect(h.board.all.recall).toMatchObject({ state: 'ready' })
    expect(h.board.all.recall!.detail).toContain('1 ticket conclusion(s) remembered')
    expect(h.board.all.recall!.detail).toContain('last write')
    expect(h.board.all.recall!.detail).toContain('last tick')
    expect(h.store.get(KV.runtime.recallDone)).toEqual(['t-1'])
    expect(h.store.get(KV.runtime.recallLastWriteAt)).toBe(BASE_ISO)
    const cursor = h.store.get(KV.runtime.recallCursor)
    expect(cursor).toBeGreaterThan(0)

    h.advance(20_000)
    expect(await h.recall.tick()).toMatchObject({ written: 0, failed: 0, remembered: 1 })
    expect(h.sink).toHaveBeenCalledTimes(1)
    // The same ticket ending again (a new terminal fact with its own event id) does not write a second memory.
    h.store.flow.append(factFor(item, 'ticket:t-1:ended:replay'))
    expect(await h.recall.tick()).toMatchObject({ written: 0, remembered: 1 })
    expect(h.sink).toHaveBeenCalledTimes(1)
    expect(h.store.get(KV.runtime.recallCursor)).toBeGreaterThan(cursor!)

    // A second concluded ticket is written by the next tick.
    const other = ticket('t-2', { assignments: [{ id: 'a-2', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: '第二个工单的结论摘要。', at: REPORT_AT } }] })
    conclude(h.store, other, decision('d-t-2', 't-2'))
    expect(await h.recall.tick()).toMatchObject({ written: 1, remembered: 2 })
    expect(h.sink.mock.calls.map(call => call[0].ticketId)).toEqual(['t-1', 't-2'])
  })

  it('starts from the end of the fact log on first run and does not backfill historical tickets', async () => {
    const store = new Store(join(directory, `store-${++counter}.sqlite`))
    stores.push(store)
    const old = ticket()
    store.tickets.save(old)
    store.decisions.save(decision())
    store.flow.append(factFor(old))
    const board = new HealthBoard()
    const sink = vi.fn<(draft: TicketRecallDraft) => Promise<void>>(async () => {})
    const recall = new Recall({ store, health: board.claim('recall', { state: 'starting', detail: '', at: BASE_ISO }),
      sink, configured: () => true, closing: () => false, now: () => BASE, intervalMs: 100_000 })
    expect(await recall.tick()).toMatchObject({ written: 0, failed: 0, remembered: 0 })
    expect(sink).not.toHaveBeenCalled()
    expect(store.get(KV.runtime.recallCursor)).toBe(1)
    expect(board.all.recall).toMatchObject({ state: 'ready' })

    // A ticket that concludes after the effect exists is remembered on the next tick.
    const fresh = ticket('t-fresh')
    store.tickets.save(fresh)
    store.decisions.save(decision('d-t-fresh', 't-fresh'))
    store.flow.append(factFor(fresh))
    expect(await recall.tick()).toMatchObject({ written: 1, failed: 0, remembered: 1 })
    expect(sink).toHaveBeenCalledTimes(1)
  })

  it('skips dropped, stopped and cancelled outcomes, non-ready reports and trivial summaries without calling the sink', async () => {
    const h = effectHarness()
    for (const [outcome, kind] of [['dropped', 'task.dropped'], ['stopped', 'task.stopped'], ['closed', 'task.cancelled']] as const) {
      const item = ticket(`t-${outcome}`, { ended: { at: ENDED_AT, by: 'human', outcome } })
      h.store.tickets.save(item)
      h.store.flow.append({ ...factFor(item), kind, event_id: `ticket:${item.id}:ended`, state: outcome, outcome })
    }
    const progress = ticket('t-progress', { assignments: [{ id: 'a-1', state: 'running', createdAt: BASE_ISO, report: { state: 'progress', summary: SUMMARY, at: REPORT_AT } }] })
    const blocked = ticket('t-blocked', { assignments: [{ id: 'a-1', state: 'running', createdAt: BASE_ISO, report: { state: 'blocked', summary: SUMMARY, at: REPORT_AT } }] })
    const trivial = ticket('t-trivial', { assignments: [{ id: 'a-1', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: 'ok', at: REPORT_AT } }] })
    for (const item of [progress, blocked, trivial]) conclude(h.store, item)
    expect(await h.recall.tick()).toMatchObject({ written: 0, failed: 0, remembered: 0 })
    expect(h.sink).not.toHaveBeenCalled()
    expect(h.board.all.recall).toMatchObject({ state: 'ready' })
    expect(h.board.all.recall!.detail).toContain('0 ticket conclusion(s) remembered')
    expect(h.board.all.recall!.detail).toContain('last write never')
    const cursor = h.store.get(KV.runtime.recallCursor)
    expect(await h.recall.tick()).toMatchObject({ written: 0 })
    expect(h.sink).not.toHaveBeenCalled()
    expect(h.store.get(KV.runtime.recallCursor)).toBe(cursor)

    // A qualifying ticket that ends later is still picked up after the skipped facts.
    const good = ticket('t-good')
    conclude(h.store, good, decision('d-t-good', 't-good'))
    expect(await h.recall.tick()).toMatchObject({ written: 1, remembered: 1 })
    expect(h.sink.mock.calls.map(call => call[0].ticketId)).toEqual(['t-good'])
  })

  it('sets health=error when the sink fails, keeps the fact pending and retries it on the next tick without rewriting earlier successes', async () => {
    const h = effectHarness()
    const first = ticket('t-a')
    const second = ticket('t-b', { assignments: [{ id: 'a-2', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: '第二个工单的结论摘要。', at: REPORT_AT } }] })
    conclude(h.store, first, decision('d-t-a', 't-a'))
    conclude(h.store, second, decision('d-t-b', 't-b'))
    let failOnce = true
    h.sink.mockImplementation(async draft => {
      if (draft.ticketId === 't-b' && failOnce) { failOnce = false; throw new Error('honeykeep unavailable') }
    })
    const failed = await h.recall.tick()
    expect(failed).toMatchObject({ written: 1, failed: 1, remembered: 1, error: 'honeykeep unavailable' })
    expect(h.sink.mock.calls.map(call => call[0].ticketId)).toEqual(['t-a', 't-b'])
    expect(h.board.all.recall).toMatchObject({ state: 'error' })
    expect(h.board.all.recall!.detail).toContain('honeykeep unavailable')
    expect(h.board.all.recall!.detail).toContain('t-b')
    expect(h.store.get(KV.runtime.recallDone)).toEqual(['t-a'])

    h.advance(15_000)
    expect(await h.recall.tick()).toMatchObject({ written: 1, failed: 0, remembered: 2 })
    expect(h.sink.mock.calls.map(call => call[0].ticketId)).toEqual(['t-a', 't-b', 't-b'])
    expect(h.board.all.recall).toMatchObject({ state: 'ready' })
    expect(h.board.all.recall!.detail).toContain('2 ticket conclusion(s) remembered')
    expect(h.board.all.recall!.detail).not.toContain('last write never')
    expect(h.store.get(KV.runtime.recallDone)).toEqual(['t-a', 't-b'])
    expect(h.store.get(KV.runtime.recallLastWriteAt)).toBe(new Date(BASE + 15_000).toISOString())
    expect(await h.recall.tick()).toMatchObject({ written: 0, remembered: 2 })
    expect(h.sink).toHaveBeenCalledTimes(3)
  })

  it('persists markers so a restarted effect does not write the same ticket again', async () => {
    const first = effectHarness()
    conclude(first.store, ticket(), decision())
    expect(await first.recall.tick()).toMatchObject({ written: 1, remembered: 1 })
    expect(first.sink).toHaveBeenCalledTimes(1)

    const restartedSink = vi.fn<(draft: TicketRecallDraft) => Promise<void>>(async () => {})
    const board = new HealthBoard()
    const restarted = new Recall({ store: first.store, health: board.claim('recall', { state: 'starting', detail: '', at: BASE_ISO }),
      sink: restartedSink, configured: () => true, closing: () => false, now: () => BASE + 60_000 })
    expect(await restarted.tick()).toMatchObject({ written: 0, failed: 0, remembered: 1 })
    expect(restartedSink).not.toHaveBeenCalled()
    expect(board.all.recall).toMatchObject({ state: 'ready' })
    expect(board.all.recall!.detail).toContain('1 ticket conclusion(s) remembered')
    expect(board.all.recall!.detail).not.toContain('last write never')
  })

  it('writes nothing while unconfigured, closing, paused or stopped, and resumes after unpausing', async () => {
    const h = effectHarness()
    conclude(h.store, ticket(), decision())
    h.state.configured = false
    expect(await h.recall.tick()).toMatchObject({ skipped: 'not_configured', written: 0 })
    expect(h.sink).not.toHaveBeenCalled()
    h.state.configured = true
    h.state.closing = true
    expect(await h.recall.tick()).toMatchObject({ skipped: 'closing', written: 0 })
    expect(h.sink).not.toHaveBeenCalled()
    h.state.closing = false
    h.store.saveSettings({ ...h.store.settings(), paused: true })
    expect(await h.recall.tick()).toMatchObject({ skipped: 'paused', written: 0 })
    expect(h.sink).not.toHaveBeenCalled()
    expect(h.board.all.recall).toMatchObject({ state: 'paused' })
    h.store.saveSettings({ ...h.store.settings(), paused: false })
    expect(await h.recall.tick()).toMatchObject({ written: 1, remembered: 1 })
    expect(h.sink).toHaveBeenCalledTimes(1)

    const stopped = effectHarness()
    conclude(stopped.store, ticket(), decision())
    stopped.recall.start()
    await stopped.recall.stop()
    expect(await stopped.recall.tick()).toMatchObject({ skipped: 'closing', written: 0 })
    expect(stopped.sink).not.toHaveBeenCalled()
    // stop() is idempotent and start() after stop() never installs another timer.
    await stopped.recall.stop()
  })
})

describe('recall/<query> resource in Runtime', () => {
  it('writes through the live sink on runtime.recall.tick and serves compact cards, empty hits, encoding and pagination', async () => {
    host = await startRuntime()
    const runtime = host.runtime
    const item = ticket('t-rt')
    runtime.store.tickets.save(item)
    runtime.store.decisions.save(decision('d-t-rt', 't-rt'))
    runtime.store.flow.append(factFor(item))
    expect(await runtime.recall.tick()).toMatchObject({ written: 1, failed: 0, remembered: 1 })
    expect(runtime.health.recall).toMatchObject({ state: 'ready' })
    expect(runtime.health.recall!.detail).toContain('1 ticket conclusion(s) remembered')
    expect(runtime.health.recall!.detail).toContain('last write')

    const read = (resource: string, page: { offset?: number; limit?: number } = {}) =>
      host!.runTool(runtime.orchestratorSessionId, 'orchestrator_read', { resource, ...page })
    const page = await read('recall/连接池泄漏') as { query: string; hits: number; items: Record<string, unknown>[]; next_offset: number | null }
    expect(page).toMatchObject({ query: '连接池泄漏', hits: 1, next_offset: null })
    expect(page.items[0]).toMatchObject({ ticket_id: 't-rt', title: '修复连接池泄漏', outcome: 'completed', summary: SUMMARY })
    expect(page.items[0]!.memory_id).toEqual(expect.stringMatching(/^own-/))
    expect(page.items[0]!.pointers).toEqual(expect.arrayContaining(['ticket/t-rt', 'ticket/t-rt/result', 'ticket/t-rt/transcript', 'superagent:ticket/t-rt']))
    expect(page.items[0]!.report_id).toBe(`report:t-rt:a-1:${REPORT_AT}:ready`)
    // A repeated tick never duplicates the memory.
    expect(await runtime.recall.tick()).toMatchObject({ written: 0, remembered: 1 })

    // No match, empty query and malformed percent-encoding are safe and empty.
    expect(await read('recall/不存在的关键词zzz')).toMatchObject({ hits: 0, items: [], next_offset: null })
    expect(await read('recall/')).toMatchObject({ query: '', hits: 0, items: [], next_offset: null })
    expect(await read('recall/zzz%no%such')).toMatchObject({ hits: 0, items: [] })
    // A percent-encoded query decodes to the same search.
    expect(await read('recall/%E8%BF%9E%E6%8E%A5%E6%B1%A0%E6%B3%84%E6%BC%8F')).toMatchObject({ query: '连接池泄漏', hits: 1 })
    // Slashes inside a query are ordinary characters, not another resource.
    expect(await read('recall/acme/widgets')).toMatchObject({ query: 'acme/widgets', hits: 1 })
    // An unreasonably long query is refused explicitly instead of reaching Honeykeep.
    await expect(read(`recall/${'长'.repeat(501)}`)).rejects.toThrow('Recall query is too long')

    // A second matching conclusion paginates with the list helper's limit and next_offset.
    const second = ticket('t-rt2', { title: '再次修复连接池泄漏', assignments: [{ id: 'a-2', state: 'ended', createdAt: BASE_ISO, report: { state: 'ready', summary: '连接池泄漏 的第二个结论摘要，验证分页。', at: REPORT_AT } }] })
    runtime.store.tickets.save(second)
    runtime.store.decisions.save(decision('d-t-rt2', 't-rt2'))
    runtime.store.flow.append(factFor(second))
    expect(await runtime.recall.tick()).toMatchObject({ written: 1, remembered: 2 })
    const firstPage = await read('recall/连接池泄漏', { limit: 1 }) as { hits: number; items: { ticket_id: string }[]; next_offset: number | null }
    expect(firstPage.hits).toBe(2)
    expect(firstPage.items).toHaveLength(1)
    expect(firstPage.next_offset).toBe(1)
    const secondPage = await read('recall/连接池泄漏', { offset: 1, limit: 1 }) as { hits: number; items: { ticket_id: string }[]; next_offset: number | null }
    expect(secondPage.hits).toBe(2)
    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.next_offset).toBeNull()
    expect([firstPage.items[0]!.ticket_id, secondPage.items[0]!.ticket_id].sort()).toEqual(['t-rt', 't-rt2'])
    // The resource is main-Session-only: a worker's `orchestrator_read` neither offers nor reads `recall/…`.
    const worker = await host.acceptedTicket(feishu('9', '@bot 再修一个问题'))
    expect(JSON.stringify(host.tools.get(worker.sessionId)!.get('orchestrator_read'))).not.toContain('recall')
    await expect(host.runTool(worker.sessionId, 'orchestrator_read', { resource: 'recall/连接池泄漏' }))
      .rejects.toThrow('belongs to the main Session')
  })

  it('does not write from an unconfigured or closing Runtime', async () => {
    host = await startRuntime()
    const runtime = host.runtime
    const item = ticket('t-off')
    runtime.store.tickets.save(item)
    runtime.store.flow.append(factFor(item))
    const configured = vi.spyOn(runtime.setup, 'configured').mockReturnValue(false)
    expect(await runtime.recall.tick()).toMatchObject({ skipped: 'not_configured', written: 0 })
    configured.mockRestore()
    // After shutdown a tick is closing and never reaches the sink; nothing was written to the temporary database yet.
    await runtime.stop()
    expect(await runtime.recall.tick()).toMatchObject({ skipped: 'closing', written: 0 })
    const db = new DatabaseSync(process.env.HONEYKEEP_DB!)
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get()
      if (table) expect((db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n).toBe(0)
    } finally { db.close() }
    // Host cleanup is already done; avoid stopping twice.
    host = undefined
  })
})
