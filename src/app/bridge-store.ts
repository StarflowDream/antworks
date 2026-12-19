/**
 * FrontBridge-owned persistence: `notice` current entries per `(consumer_id, coalesce_key)`, `wake` delivery attempts,
 * and the monotonic `bridge_cursor`. Only `FrontBridge` writes these tables; domain transactions write `flow_fact` only.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { BridgeCursorRecord, NoticeRecord, WakeRecord } from '../core/index.ts'

/** The subset of `Store` needed by the bridge repository. */
export interface BridgeDatabase {
  readonly db: DatabaseSync
  atomic<T>(operation: () => T): T
}

/** Read/write access to FrontBridge's notice, wake and cursor rows. */
export interface FlowBridgeRepository {
  /** The consumer's fold cursor, or undefined before any fact has been folded. */
  cursor(consumerId: string): BridgeCursorRecord | undefined
  saveCursor(record: BridgeCursorRecord): void
  /** One current notice by its stable notice id. */
  getNotice(noticeId: string): NoticeRecord | undefined
  /** The current notice for a consumer's coalesce key, if any. */
  noticeByKey(consumerId: string, coalesceKey: string): NoticeRecord | undefined
  listNotices(consumerId: string): NoticeRecord[]
  saveNotice(record: NoticeRecord): void
  getWake(wakeId: string): WakeRecord | undefined
  listWakes(consumerId: string): WakeRecord[]
  saveWake(record: WakeRecord): void
}

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T

/** Builds the FrontBridge repository over an open Store database. */
export function createBridgeRepository(store: BridgeDatabase): FlowBridgeRepository {
  const { db } = store
  return {
    cursor(consumerId) {
      const row = db.prepare('SELECT value FROM bridge_cursor WHERE consumer_id = ?').get(consumerId)
      return row ? parse<BridgeCursorRecord>(row.value) : undefined
    },
    saveCursor(record) {
      db.prepare(`INSERT INTO bridge_cursor (consumer_id, last_seq, updated_at, value) VALUES (?, ?, ?, ?)
        ON CONFLICT(consumer_id) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at, value = excluded.value`)
        .run(record.consumer_id, record.last_seq, record.updated_at, JSON.stringify(record))
    },
    getNotice(noticeId) {
      const row = db.prepare('SELECT value FROM notice WHERE notice_id = ?').get(noticeId)
      return row ? parse<NoticeRecord>(row.value) : undefined
    },
    noticeByKey(consumerId, coalesceKey) {
      const row = db.prepare('SELECT value FROM notice WHERE consumer_id = ? AND coalesce_key = ?').get(consumerId, coalesceKey)
      return row ? parse<NoticeRecord>(row.value) : undefined
    },
    listNotices(consumerId) {
      return db.prepare('SELECT value FROM notice WHERE consumer_id = ? ORDER BY rowid ASC').all(consumerId)
        .map(row => parse<NoticeRecord>(row.value))
    },
    saveNotice(record) {
      db.prepare(`INSERT INTO notice (notice_id, consumer_id, coalesce_key, state, revision, value) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(notice_id) DO UPDATE SET consumer_id = excluded.consumer_id, coalesce_key = excluded.coalesce_key,
          state = excluded.state, revision = excluded.revision, value = excluded.value`)
        .run(record.notice_id, record.consumer_id, record.coalesce_key, record.state, record.revision, JSON.stringify(record))
    },
    getWake(wakeId) {
      const row = db.prepare('SELECT value FROM wake WHERE wake_id = ?').get(wakeId)
      return row ? parse<WakeRecord>(row.value) : undefined
    },
    listWakes(consumerId) {
      return db.prepare('SELECT value FROM wake WHERE consumer_id = ? ORDER BY rowid ASC').all(consumerId)
        .map(row => parse<WakeRecord>(row.value))
    },
    saveWake(record) {
      db.prepare(`INSERT INTO wake (wake_id, consumer_id, status, value) VALUES (?, ?, ?, ?)
        ON CONFLICT(wake_id) DO UPDATE SET consumer_id = excluded.consumer_id, status = excluded.status, value = excluded.value`)
        .run(record.wake_id, record.consumer_id, record.status, JSON.stringify(record))
    },
  }
}
