/**
 * Host-level fault injection against real SQLite files:
 *  - a separate Node process is SIGKILLed in the middle of an open IMMEDIATE transaction; reopening through Store must
 *    show no half-written row, an intact committed row, PRAGMA integrity_check ok, and accept new writes;
 *  - a separate Node process commits a watchdog.raised flow_fact and exits before FrontBridge ever projects it; a fresh
 *    Store + FrontBridge on the same file recovers the pending notice/wake exactly once after the restart.
 * The deliberately crashing child uses only node:sqlite (no TypeScript transform), so it faithfully dies at OS level.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { FRONT_CONSUMER, FrontBridge, noticeLiveness, type FrontBridgeAdapter, type FrontTarget } from '../src/app/front-bridge.ts'

let directory: string
const openStores = new Set<Store>()
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-fault-injection-')) })
afterEach(() => {
  for (const store of openStores) { try { store.close() } catch { /* already closed */ } }
  openStores.clear()
  rmSync(directory, { recursive: true, force: true })
})
function openStore(file: string): Store {
  const store = new Store(file)
  openStores.add(store)
  return store
}
function closeStore(store: Store): void {
  openStores.delete(store)
  store.close()
}
function runChild(code: string): { status: number | null; signal: NodeJS.Signals | null; stderr: string; stdout: string } {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
  if (result.error) throw result.error
  return { status: result.status, signal: result.signal, stderr: result.stderr, stdout: result.stdout }
}

const BASE = Date.parse('2026-12-20T12:00:00.000Z')
const at = new Date(BASE - 60_000).toISOString()
const iso = (ms: number): string => new Date(ms).toISOString()
function ticket(id: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    id, title: `工单 ${id}`, decisionId: 'd1', mandate: {} as Ticket['mandate'], channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: iso(BASE - 120_000), updatedAt: iso(BASE - 120_000), origin: { triggerId: 'trg', triggerIds: ['trg'] }, ...fields,
  }
}

describe('host-level fault injection', () => {
  it('a process SIGKILLed inside an open write transaction leaves no partial row and the next Store connection recovers', () => {
    const file = join(directory, 'crash-write.sqlite')
    const first = openStore(file)
    first.set('fault:committed', 'before-crash')
    closeStore(first)

    const code = [
      "import { DatabaseSync } from 'node:sqlite'",
      `const db = new DatabaseSync(${JSON.stringify(file)})`,
      "db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')",
      "db.exec('BEGIN IMMEDIATE')",
      "db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('fault:uncommitted', 'half-written')",
      "process.kill(process.pid, 'SIGKILL')",
    ].join('\n')
    const child = runChild(code)
    // The child never reached its own commit: the OS killed it while the write transaction was still open.
    // POSIX reports SIGKILL with status null; Windows terminates the child with a non-zero exit code and no stack.
    expect(child.stderr).toBe('')
    if (child.status === null) expect(child.signal).toBe('SIGKILL')
    else expect(child.status).not.toBe(0)

    const second = openStore(file)
    expect(second.get('fault:committed')).toBe('before-crash')
    expect(second.get('fault:uncommitted')).toBeUndefined()
    expect(second.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key = 'fault:uncommitted'").get()).toEqual({ n: 0 })
    expect(second.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    // The recovered file accepts new writes immediately and sees them afterwards.
    second.set('fault:after-recovery', 'ok')
    expect(second.get('fault:after-recovery')).toBe('ok')
  })

  it('a flow fact committed just before the projecting process dies is folded and delivered once by the restarted FrontBridge', async () => {
    const file = join(directory, 'crash-projection.sqlite')
    const eventId = `watchdog:raised:delivery-error:t-crash:${at}`
    const first = openStore(file)
    first.tickets.save(ticket('t-crash', { title: '工单 t-crash', delivery: { error: 'fault-injected', at } }))
    closeStore(first)

    const fact = {
      event_id: eventId, kind: 'watchdog.raised', occurred_at: at, ticket_id: 't-crash', state: 'delivery_failed', title: '工单 t-crash',
      summary: '[watchdog/delivery-error] 工单「工单 t-crash」输入投递失败（fault-injected）', wake: 'must', priority: 'normal',
      coalesce_key: 'watchdog:delivery-error:t-crash', reason_code: 'delivery-error',
      payload: {
        rule: 'delivery-error', incident_key: `delivery-error:t-crash:${at}`, severity: 'warning',
        evidence: { state: 'delivery_failed', at, elapsedMs: 60_000, deliveryError: 'fault-injected' },
        suggestion: '建议调用 superagent_retry(ticket_id=t-crash, expected_version=…) 重新投递（需确认）。',
      },
      schema_version: 1,
    }
    const code = [
      "import { DatabaseSync } from 'node:sqlite'",
      `const db = new DatabaseSync(${JSON.stringify(file)})`,
      `const fact = ${JSON.stringify(fact)}`,
      "const info = db.prepare('INSERT INTO flow_fact (event_id, kind, ticket_id, question_id, occurred_at, value) VALUES (?, ?, ?, ?, ?, ?)')",
      "  .run(fact.event_id, fact.kind, fact.ticket_id, null, fact.occurred_at, JSON.stringify({ ...fact, seq: 0 }))",
      "const seq = Number(info.lastInsertRowid)",
      "db.prepare('UPDATE flow_fact SET value = ? WHERE seq = ?').run(JSON.stringify({ ...fact, seq }), seq)",
      'db.close()',
      // The workflow process dies right here, before any FrontBridge fold or wake exists.
      'process.exit(0)',
    ].join('\n')
    const child = runChild(code)
    expect(child.status).toBe(0)

    // Fresh process-equivalent: a new Store on the same file, no FrontBridge state from the dead child.
    const second = openStore(file)
    expect(second.flow.listAfter(0, 10).map(item => item.event_id)).toEqual([eventId])
    expect(second.bridge.listNotices(FRONT_CONSUMER)).toHaveLength(0)
    expect(second.bridge.listWakes(FRONT_CONSUMER)).toHaveLength(0)

    let now = BASE
    const calls: { requestId: string; text: string }[] = []
    const states = new Map<string, 'pending' | 'consumed'>()
    const target: FrontTarget = { sessionId: 'front-1', status: 'idle' }
    const adapter: FrontBridgeAdapter = {
      target: () => target,
      async send(to, input) {
        calls.push({ requestId: input.requestId, text: input.text })
        const key = `${to.sessionId}:${input.requestId}`
        if (!states.has(key)) states.set(key, 'pending')
        return 'accepted'
      },
      async messageState(to, requestId) { return states.get(`${to.sessionId}:${requestId}`) ?? 'absent' },
    }
    const bridge = new FrontBridge({ store: second, adapter, health: new HealthBoard().claim('front', { state: 'ready', detail: '', at: iso(BASE) }), now: () => now, pollIntervalMs: 100_000 })
    await bridge.fold()
    const notice = second.bridge.noticeByKey(FRONT_CONSUMER, 'watchdog:delivery-error:t-crash')!
    expect(notice).toMatchObject({ state: 'pending', revision: 1, must_wake: true, topic_kind: 'watchdog', payload: { rule: 'delivery-error', kind: 'watchdog.raised' } })
    expect(noticeLiveness(second, notice)).toMatchObject({ live: true })
    await bridge.pump()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.text).toContain('Watchdog/delivery-error')
    // Consume the pointer, then fold/pump repeatedly across ticks and a simulated second restart cycle.
    states.set(`front-1:${calls[0]!.requestId}`, 'consumed')
    await bridge.fold(); await bridge.pump()
    await bridge.fold(); await bridge.pump()
    expect(calls).toHaveLength(1)
    expect(second.flow.listAfter(0, 10)).toHaveLength(1)
    expect(second.bridge.listNotices(FRONT_CONSUMER)).toHaveLength(1)
    expect(second.bridge.noticeByKey(FRONT_CONSUMER, 'watchdog:delivery-error:t-crash')!.revision).toBe(1)

    // A second real restart (new Store + new Bridge over the same file) neither re-folds nor re-wakes the consumed notice.
    closeStore(second)
    const third = openStore(file)
    const thirdBridge = new FrontBridge({ store: third, adapter, health: new HealthBoard().claim('front', { state: 'ready', detail: '', at: iso(BASE) }), now: () => now, pollIntervalMs: 100_000 })
    await thirdBridge.fold(); await thirdBridge.pump()
    expect(calls).toHaveLength(1)
    expect(third.flow.listAfter(0, 10)).toHaveLength(1)
    expect(third.bridge.listNotices(FRONT_CONSUMER)).toHaveLength(1)
  })
})
