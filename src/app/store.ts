/** SQLite persistence for domain aggregates, key-value state, settings history, and the channel outbox. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { key, threadKey, type ChannelRef, type CommandRecord, type Decision, type FlowRepository, type OutboundMessage, type QuestionRepository, type ReplyStatus,
  type Repositories, type Thread, type ThreadFact, type ThreadFacts, type Ticket, type Trigger, type TriggerDisposition } from '../core/index.ts'
import { KV, record, type Family, type Key } from '../kv.ts'
import { SettingsSchema, type Settings, type SettingsOrigin, type SettingsSave } from '../policy.ts'
import { OLDEST_SCHEMA, SCHEMA_VERSION, migrateTo11, migrateTo12, tooOld } from './migration.ts'
import { createBridgeRepository, type FlowBridgeRepository } from './bridge-store.ts'
import { Versions } from './versions.ts'
import { storeReads } from './store-read.ts'
import {
  ANSWER_CHANNELS, FLOW_FACT_KINDS, FLOW_FACT_PRIORITIES, FLOW_FACT_SCHEMA_VERSION, FLOW_FACT_WAKES, FLOW_SUMMARY_MAX,
  QUESTION_STATUSES, isTerminalQuestionStatus, FlowConflictError, FlowValidationError,
  type FlowFact, type FlowFactInput, type FlowFactKind, type FlowFactPriority, type FlowFactWake,
  type QuestionRecord, type QuestionStatus,
} from '../core/index.ts'

/** A Trigger's position on its thread timeline, ordered by timestamp and then `id` as tie-breaker. */
export interface TimelinePlace { at: string; id: string }
/** Why a message was dropped: its conversation can never receive it (`channelGone`), or its Source no longer listens to it (`channelIgnored`). */
export type DropReason = 'channelGone' | 'channelIgnored'
/** Detailed delivery state of a Bili Outbox record; the generic `status` stays `pending | sent | dropped` for the core. */
export type ReceiptDelivery = 'queued' | 'sending' | 'backlog' | 'sent' | 'failed' | 'gone' | 'unknown'
/**
 * Outbound message receipt tracked in the outbox from the moment it is queued (`pending`, `sent`, or `dropped`);
 * delivery attempt counts live on its `reply` effect. Bili Outbox records live in the same table and add the
 * idempotency purpose / inbound identity / detailed delivery state / quota and remote receipt fields.
 */
export interface Receipt extends OutboundMessage {
  status: ReplyStatus
  dropped?: { at: string; reason: DropReason }
  purpose?: string
  inboundEventId?: string
  replyKind?: string
  clientRequestId?: string
  delivery?: ReceiptDelivery
  attempts?: number
  remoteReceipt?: { at: string; msgKey?: string; rpid?: string }
  lastError?: string
  quotaDay?: string
  quotaBucket?: string
  quotaReserved?: boolean
  backlog?: boolean
  backlogReason?: string
  updatedAt?: string
}
/** A dropped outbound message receipt, with the timestamp and reason it was dropped. */
export type Dropped = Receipt & { dropped: { at: string; reason: DropReason } }
/** Saved settings snapshot with the policy version and ticket notifications it produced (`internal` saves have no origin). */
export interface SettingsVersion {
  revision: number; savedAt: string; source: SettingsOrigin | 'internal'; block?: SettingsSave
  policyVersion: string; policyChanged: boolean; notified: string[]; settings: Settings
}
/**
 * Generated columns and partial indexes defining active working sets so passes scan only active rows.
 * Older databases missing a column get it added on open and populated by SQLite from stored JSON rows.
 */
const SETS: Record<string, Record<string, string>> = {
  ticket: {
    open: "INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END)",
    // Only the latest assignment can be pending or running because the Engine closes one before adding the next.
    active: `INTEGER AS (CASE WHEN json_array_length(value, '$.undelivered') > 0
      OR value ->> '$.assignments[#-1].state' IN ('pending', 'running') THEN 1 END)`,
  },
  thread: {
    active: "INTEGER AS (CASE WHEN json_array_length(value, '$.pending') > 0 OR value -> '$.evaluating' IS NOT NULL THEN 1 END)",
    subscribed: "TEXT AS (CASE WHEN json_array_length(value, '$.subscriptions') > 0 THEN value ->> '$.ref.source' END)",
  },
  // Composite key (ticketId + thread) used to preserve per-conversation reply order.
  outbox: { dropped: "TEXT AS (value ->> '$.dropped.at')", pending: `TEXT AS (CASE WHEN value ->> '$.status' = 'pending'
    AND value ->> '$.ticketId' IS NOT NULL THEN (value ->> '$.ticketId') || ' ' || (value ->> '$.channel.thread') END)` },
}
export { SCHEMA_VERSION }
/**
 * SQLite backing store implementing domain `Repositories`, view read queries, versioned settings, outbox receipts, and key-value state.
 * The Runtime opens it after locking the state directory and automatically migrates supported older schemas on startup.
 * The Engine mutates domain aggregates inside `atomic` transactions while Sources, views, and the Outbox read state or update their own records.
 */
export class Store implements Repositories {
  readonly db: DatabaseSync
  /** Append-only local flow facts (`flow_fact`), created with the schema 12 tables. */
  readonly flow: FlowRepository
  /** Question records (`question`); at most one per ticket may have a non-terminal status. */
  readonly questions: QuestionRepository
  /** FrontBridge-owned notice, wake and cursor rows; written by FrontBridge only. */
  readonly bridge: FlowBridgeRepository
  /**
   * Audit and idempotency records of control commands (`command` table). Only TaskService writes these rows; the stored
   * JSON value is the full `CommandRecord` (decision, snapshot, status, result, timestamps).
   */
  readonly commands = {
    get: (id: string): CommandRecord | undefined => { const row = this.db.prepare('SELECT value FROM command WHERE command_id=?').get(id); return row ? JSON.parse(String(row.value)) as CommandRecord : undefined },
    save: (record: CommandRecord): void => {
      this.db.prepare(`INSERT INTO command (command_id, tool, actor, ticket_id, question_id, status, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(command_id) DO UPDATE SET tool=excluded.tool, actor=excluded.actor, ticket_id=excluded.ticket_id, question_id=excluded.question_id,
          status=excluded.status, created_at=excluded.created_at, value=excluded.value`)
        .run(record.command_id, record.tool, record.actor, record.ticket_id ?? null, record.question_id ?? null, record.status, record.created_at, JSON.stringify(record))
    },
    /** Newest first. */
    list: (limit = 50): CommandRecord[] => this.values<CommandRecord>('SELECT value FROM command ORDER BY created_at DESC, rowid DESC LIMIT ?', limit),
    /** Oldest first. */
    byTicket: (ticketId: string): CommandRecord[] => this.values<CommandRecord>('SELECT value FROM command WHERE ticket_id = ? ORDER BY rowid ASC', ticketId),
  }
  /**
   * Opens or creates the SQLite database at `path`, migrating schema 10 (through 11) and schema 11 to schema 12 in a
   * single transaction, and creating the local flow tables when absent.
   * @param report - Receives errors thrown by `afterCommit` callbacks without failing the committed transaction.
   * @throws When the database schema is older than `OLDEST_SCHEMA` (10), newer than `SCHEMA_VERSION` (12), or when migration fails; in every case the database file is left unchanged and the SQLite handle is closed so a later attempt in the same process can open it.
   */
  constructor(path: string, private readonly report: (error: unknown) => void = () => {}) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    // Two Store connections (tests or an overlapping reload) may contend for the same state database: wait for the writer.
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.read = storeReads(this.db)
    this.flow = createFlowRepository(this)
    this.questions = createQuestionRepository(this)
    this.bridge = createBridgeRepository(this)
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const version = this.get(KV.store.schema)
      if (version !== undefined && version > SCHEMA_VERSION) throw new Error(`Unsupported orchestrator database version ${version}`)
      if (version !== undefined && version < OLDEST_SCHEMA) throw new Error(tooOld(version))
      const migrating = version !== undefined && version < SCHEMA_VERSION
      try {
        this.atomic(() => {
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS trigger_thread (thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, human INTEGER NOT NULL,
              PRIMARY KEY (thread, id));
            CREATE TABLE IF NOT EXISTS effect (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL,
              generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', due INTEGER NOT NULL,
              since TEXT NOT NULL, PRIMARY KEY (kind, key));
            CREATE INDEX IF NOT EXISTS trigger_at ON trigger(at);
            CREATE INDEX IF NOT EXISTS trigger_thread_at ON trigger_thread(thread, at);
            CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread);
            CREATE INDEX IF NOT EXISTS effect_due ON effect(kind, due, seq);
          `)
          this.db.exec(FLOW_SCHEMA)
          this.addColumns()
          if (version !== undefined && version < SCHEMA_VERSION) {
            if (version < 11) migrateTo11(this)
            migrateTo12(this)
          }
          if (version !== SCHEMA_VERSION) this.set(KV.store.schema, SCHEMA_VERSION)
          // Retired legacy `front` wake effects never replay: FrontBridge is the only front-window delivery exit.
          this.db.exec("DELETE FROM effect WHERE kind = 'front'")
        })
      } catch (error) {
        if (!migrating) throw error
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`The orchestrator database is unchanged at schema ${version}: its migration to schema ${SCHEMA_VERSION} failed: ${reason}`, { cause: error })
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  /** Reconciles generated working-set columns and indexes when opening databases created by earlier versions. */
  private addColumns(): void {
    const columns = (table: string) => new Set(this.db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(row => String(row.name)))
    for (const [table, definitions] of Object.entries(SETS)) {
      // Drop generated columns whose definition changed or that were removed, along with their index, before adding current ones.
      const sql = String(this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ?? '')
      const generated = this.db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)').all(table).map(row => String(row.name))
      for (const name of generated) {
        if (definitions[name] && sql.includes(`${name} ${definitions[name]}`)) continue
        this.db.exec(`DROP INDEX IF EXISTS ${table}_${name}; ALTER TABLE ${table} DROP COLUMN ${name}`)
      }
      const existing = columns(table)
      for (const [name, definition] of Object.entries(definitions)) {
        if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${name} ON ${table}(${name}) WHERE ${name} IS NOT NULL`)
      }
    }
    if (!columns('effect').has('generation')) this.db.exec('ALTER TABLE effect ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
  }
  /** Closes the underlying SQLite database connection. */
  close(): void { this.db.close() }
  /** Parses JSON `value` columns returned by `sql`. */
  private values<T>(sql: string, ...parameters: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...parameters).map(row => JSON.parse(String(row.value)) as T)
  }
  /** Re-indexes which threads a Trigger belongs to, replacing any rows from an earlier save of the same Trigger. */
  private indexThreads(trigger: Trigger): void {
    this.db.prepare('DELETE FROM trigger_thread WHERE id=?').run(trigger.id)
    const insert = this.db.prepare('INSERT OR IGNORE INTO trigger_thread VALUES (?,?,?,?)')
    for (const ref of trigger.threads) insert.run(threadKey(ref), trigger.id, trigger.at, trigger.human ? 1 : 0)
  }
  private depth = 0
  /** Callbacks queued to run once the outermost transaction commits, indexed by savepoint level; rolling back a level discards its callbacks. */
  private readonly committed: (() => void)[][] = []
  /**
   * Executes `operation` in a savepoint transaction (nested inside the current transaction if any); a failure rolls back its changes.
   * Post-commit callbacks run only after the outermost transaction commits, and callback errors are reported without failing the committed transaction.
   */
  atomic<T>(operation: () => T): T {
    const level = this.depth++
    const name = `orchestrator_atomic_${level}`
    this.committed[level] = []
    this.db.exec(`SAVEPOINT ${name}`)
    let value: T
    try { value = operation(); this.db.exec(`RELEASE ${name}`) }
    catch (error) { this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`); throw error }
    finally { this.depth-- }
    const actions = this.committed.splice(level)[0]!
    if (level) this.committed[level - 1]!.push(...actions)
    else for (const action of actions) { try { action() } catch (error) { this.report(error) } }
    return value
  }
  /**
   * Runs `operation` under an immediate write transaction when not already inside one, so two connections cannot both
   * read a lease as free and then write it. Nested calls reuse the caller's savepoint. Post-commit callbacks run after
   * the outermost commit, as with `atomic`.
   */
  exclusive<T>(operation: () => T): T {
    if (this.depth) return this.atomic(operation)
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    this.committed[0] = []
    let value: T
    try {
      value = operation()
      this.depth = 0
      this.db.exec('COMMIT')
    } catch (error) {
      this.depth = 0
      this.committed.length = 0
      try { this.db.exec('ROLLBACK') } catch { /* the failed statement may already have rolled the transaction back */ }
      throw error
    }
    const actions = this.committed[0]!.splice(0)
    this.committed.length = 0
    for (const action of actions) { try { action() } catch (error) { this.report(error) } }
    return value
  }
  /**
   * Schedules `action` to run once the outermost transaction commits, or immediately if outside a transaction;
   * callbacks queued inside a transaction that rolls back are discarded and never run.
   * Use `afterCommit` for immediate in-memory follow-ups to a committed write (such as refreshing health or cancelling an in-memory turn) that cannot wait for the effect queue and need not survive a restart; use `Effects` for durable side effects that must survive a crash.
   */
  afterCommit(action: () => void): void {
    if (this.depth) this.committed[this.depth - 1]!.push(action)
    else action()
  }
  private readonly flowListeners = new Set<() => void>()
  /** Subscribes to committed new `flow_fact` rows (FrontBridge scheduling signal); returns an unsubscribe function. */
  onFlowChanged(listener: () => void): () => void {
    this.flowListeners.add(listener)
    return () => { this.flowListeners.delete(listener) }
  }
  /** Wakes flow-fact watchers after a fact committed. */
  flowChanged(): void {
    for (const listener of [...this.flowListeners]) {
      try { listener() } catch (error) { this.report(error) }
    }
  }
  /** Reads a typed KV record by its key in `KV`. */
  get<V>(name: Key<V>): V | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(name)
    return row === undefined ? undefined : JSON.parse(String(row.value)) as V
  }
  /** Writes a typed KV record under `name`. */
  set<V>(name: Key<V>, value: V): void {
    this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value))
  }
  /** Deletes the KV record at `name`. */
  delete(name: string): void { this.db.prepare('DELETE FROM kv WHERE key=?').run(name) }
  /** Returns all KV keys belonging to `family` or starting with `prefix`. */
  keys<V>(family: Family<V, never>): Key<V>[]
  keys(prefix: string): string[]
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    const pattern = `${prefix.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return this.db.prepare("SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\'").all(pattern).map(row => String(row.key))
  }

  /** Versioned settings snapshots; the current settings are the snapshot of the latest revision. */
  private readonly settingsVersions = new Versions<SettingsVersion>(this, KV.settings.revision, KV.settings.version)
  /** Current validated settings. */
  settings(): Settings { return SettingsSchema.parse(this.settingsVersions.current()?.settings ?? {}) }
  /** Revision of one settings block; each configuration page saves against its own block for optimistic concurrency. */
  blockRevision(block: SettingsSave): number { return this.get(KV.settings.block(block)) ?? 0 }
  /** Saves settings as the next revision (making it current) and increments `record.block`'s revision counter when present. */
  saveSettings(value: unknown, record: Omit<SettingsVersion, 'revision' | 'savedAt' | 'settings'> = { source: 'internal', policyVersion: '', policyChanged: false, notified: [] }): Settings {
    const settings = SettingsSchema.parse(value)
    return this.atomic(() => {
      this.settingsVersions.save(revision => ({ ...record, revision, savedAt: new Date().toISOString(), settings }))
      if (record.block) this.set(KV.settings.block(record.block), this.blockRevision(record.block) + 1)
      return settings
    })
  }
  /** Saved settings revisions, newest first; revisions predating settings history are absent. */
  settingsHistory(limit = 20): SettingsVersion[] { return this.settingsVersions.list(limit) }

  readonly triggers = {
    get: (id: string): Trigger | undefined => { const row = this.db.prepare('SELECT value FROM trigger WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Trigger : undefined },
    save: (trigger: Trigger): void => this.atomic(() => {
      this.db.prepare('INSERT INTO trigger VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, at=excluded.at').run(trigger.id, JSON.stringify(trigger), trigger.at)
      this.indexThreads(trigger)
    }),
    disposition: (id: string): TriggerDisposition | undefined => { const row = this.db.prepare('SELECT value FROM disposition WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as TriggerDisposition : undefined },
    saveDisposition: (id: string, value: TriggerDisposition): void => { this.db.prepare('INSERT INTO disposition VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(id, JSON.stringify(value)) },
  }
  readonly threads = {
    get: (keyValue: string): Thread | undefined => { const row = this.db.prepare('SELECT value FROM thread WHERE key=?').get(keyValue); return row ? JSON.parse(String(row.value)) as Thread : undefined },
    save: (thread: Thread): void => { this.db.prepare('INSERT INTO thread VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(thread.key, JSON.stringify(thread)) },
    list: (): Thread[] => this.db.prepare('SELECT value FROM thread ORDER BY rowid').all().map(row => JSON.parse(String(row.value)) as Thread),
    active: (): Thread[] => this.values('SELECT value FROM thread WHERE active = 1 ORDER BY rowid'),
    /** Updates human-facing thread metadata (`label`, `url`, and `facts`, where `null` removes a fact by ID); no-op if the thread does not exist. */
    describe: (keyValue: string, patch: { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }): void => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const facts: ThreadFacts = { ...(thread.meta.facts as ThreadFacts | undefined) }
      for (const [id, fact] of Object.entries(patch.facts ?? {})) { if (fact) facts[id] = fact; else delete facts[id] }
      const meta = { ...thread.meta, ...(patch.label === undefined ? {} : { label: patch.label }), ...(patch.url === undefined ? {} : { url: patch.url }), facts }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    },
    /** Atomically sets or removes (`undefined`) source-specific metadata keys on a thread after re-reading it; no-op if the thread does not exist. */
    patchMeta: (keyValue: string, patch: Record<string, unknown>): void => this.atomic(() => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const meta = { ...thread.meta }
      for (const [name, value] of Object.entries(patch)) { if (value === undefined) delete meta[name]; else meta[name] = value }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    }),
  }
  readonly tickets = {
    get: (id: string): Ticket | undefined => { const row = this.db.prepare('SELECT value FROM ticket WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Ticket : undefined },
    save: (ticket: Ticket): void => { this.db.prepare('INSERT INTO ticket VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(ticket.id, JSON.stringify(ticket)) },
    /** Newest first. */
    list: (): Ticket[] => this.values('SELECT value FROM ticket ORDER BY rowid DESC'),
    /** Newest first. */
    open: (): Ticket[] => this.values('SELECT value FROM ticket WHERE open = 1 ORDER BY rowid DESC'),
    /** Newest first. */
    active: (): Ticket[] => this.values('SELECT value FROM ticket WHERE active = 1 ORDER BY rowid DESC'),
  }
  readonly decisions = {
    get: (id: string): Decision | undefined => { const row = this.db.prepare('SELECT value FROM decision WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Decision : undefined },
    save: (decision: Decision): void => { this.db.prepare('INSERT INTO decision VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, thread=excluded.thread').run(decision.id, decision.threadKey, JSON.stringify(decision)) },
    byThread: (threadKeyValue: string): Decision[] => this.db.prepare('SELECT value FROM decision WHERE thread=? ORDER BY rowid').all(threadKeyValue).map(row => JSON.parse(String(row.value)) as Decision),
    /** Decisions recorded after SQLite rowid `rowid`, oldest first, for a durable incremental cursor (Speculator only reads). */
    after: (rowid: number, limit = 200): { rowid: number; decision: Decision }[] => this.db.prepare('SELECT rowid AS rowid, value FROM decision WHERE rowid > ? ORDER BY rowid ASC LIMIT ?')
      .all(rowid, limit).map(row => ({ rowid: Number(row.rowid), decision: JSON.parse(String(row.value)) as Decision })),
    /** Highest decision rowid, or 0 when none exist. */
    maxRowid: (): number => Number((this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM decision').get() as { m?: number } | undefined)?.m ?? 0),
    /** The first accept Decision on a thread recorded after `rowid`, if any (Speculator's useful-draft check). */
    acceptedAfter: (threadKeyValue: string, rowid: number): Decision | undefined => {
      const row = this.db.prepare("SELECT value FROM decision WHERE thread=? AND rowid > ? AND value ->> '$.kind' = 'accept' ORDER BY rowid LIMIT 1").get(threadKeyValue, rowid)
      return row ? JSON.parse(String(row.value)) as Decision : undefined
    },
  }
  /** Read-only queries for management views, orchestrator tools, and source polling (see `storeReads`). */
  readonly read: ReturnType<typeof storeReads>

  /**
   * Delivery status of a queued message; receipts are retained permanently so message IDs are idempotent.
   * Bili Outbox records use a derived idempotency id, so outbound message ids resolve through the alias KV record.
   */
  replyStatus(id: string): ReplyStatus | undefined {
    const direct = this.receipts.get(id)?.status
    if (direct) return direct
    const alias = this.get<string>(record('bili:out:alias:' + id))
    return alias ? this.receipts.get(alias)?.status : undefined
  }
  /** Outbox message receipts for channel delivery; only `Outbox` writes to `receipts`. */
  readonly receipts = {
    get: (id: string): Receipt | undefined => this.values<Receipt>('SELECT value FROM outbox WHERE id = ?', id)[0],
    /** Pending message receipts, oldest first. */
    waiting: (): Receipt[] => this.values("SELECT value FROM outbox WHERE value ->> '$.status' = 'pending' ORDER BY rowid"),
    /** True if an earlier message for the same ticket and conversation is still pending with fewer than `failures` consecutive failed `reply` effect attempts. */
    behind: (id: string, failures: number): boolean => !!this.db.prepare(`SELECT 1 FROM outbox earlier
      JOIN outbox message ON message.id = ? LEFT JOIN effect ON effect.kind = 'reply' AND effect.key = earlier.id
      WHERE earlier.pending = message.pending AND earlier.rowid < message.rowid AND IFNULL(effect.attempts, 0) < ? LIMIT 1`).get(id, failures),
    /**
     * Records a new pending message receipt; an already-recorded message ID keeps its original receipt.
     * @returns Whether the message ID was newly recorded.
     */
    add: (message: OutboundMessage): boolean => {
      const receipt: Receipt = { ...message, status: 'pending' }
      return Number(this.db.prepare('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)').run(message.id, JSON.stringify(receipt)).changes) > 0
    },
    /** Inserts or replaces one full receipt record (used by the Bili Outbox for its extended fields). */
    put: (receipt: Receipt): void => {
      this.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(receipt.id, JSON.stringify(receipt))
    },
    /**
     * Marks a pending receipt as sent or dropped (with drop reason and timestamp), recreating the receipt if the message
     * was withdrawn while being sent so its ID cannot be queued again.
     */
    settle: (message: OutboundMessage, outcome: 'sent' | DropReason): void => {
      const settled = outcome === 'sent' ? { status: 'sent' } : { status: 'dropped', dropped: { at: new Date().toISOString(), reason: outcome } }
      const { id, channel, text, kind, ticketId } = message
      const updated = this.db.prepare("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND value ->> '$.status' = 'pending'")
        .run(JSON.stringify(settled), id)
      if (!Number(updated.changes)) this.db.prepare('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)')
        .run(id, JSON.stringify({ id, channel, text, kind, ...ticketId ? { ticketId } : {}, ...settled }))
    },
    /**
     * Withdraws a pending message that has not yet been sent.
     * @returns Whether a pending message with `id` was waiting and removed.
     */
    withdraw: (id: string): boolean =>
      Number(this.db.prepare("DELETE FROM outbox WHERE id = ? AND value ->> '$.status' = 'pending'").run(id).changes) > 0,
  }
}
export { key, threadKey }
export type { ChannelRef }

/** The subset of `Store` the flow repositories need. */
export interface FlowDatabase {
  readonly db: DatabaseSync
  atomic<T>(operation: () => T): T
  /** Optional post-commit hook; Store supplies it so FrontBridge can be kicked right after a fact commits. */
  afterCommit?(action: () => void): void
  flowChanged?(): void
}

/**
 * Schema 12 tables for the local flow layer, created in the Store's opening transaction.
 * `question.live_ticket` is the ticket id for any non-terminal status and NULL for a terminal one; its unique index
 * allows at most one non-terminal Question per ticket while keeping every terminal Question for history.
 */
export const FLOW_SCHEMA = `
  CREATE TABLE IF NOT EXISTS flow_fact (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    ticket_id TEXT,
    question_id TEXT,
    occurred_at TEXT NOT NULL,
    value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS flow_fact_ticket ON flow_fact(ticket_id, seq);
  CREATE INDEX IF NOT EXISTS flow_fact_kind ON flow_fact(kind, seq);
  CREATE INDEX IF NOT EXISTS flow_fact_question ON flow_fact(question_id, seq);
  CREATE TABLE IF NOT EXISTS question (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL,
    value TEXT NOT NULL,
    live_ticket TEXT GENERATED ALWAYS AS (CASE WHEN value ->> '$.status' IN ('resolved', 'cancelled', 'superseded', 'expired') THEN NULL ELSE ticket_id END) VIRTUAL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS question_one_live_per_ticket ON question(live_ticket);
  CREATE INDEX IF NOT EXISTS question_ticket ON question(ticket_id);
  CREATE TABLE IF NOT EXISTS notice (
    notice_id TEXT PRIMARY KEY,
    consumer_id TEXT NOT NULL,
    coalesce_key TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    value TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS notice_consumer_coalesce ON notice(consumer_id, coalesce_key);
  CREATE INDEX IF NOT EXISTS notice_consumer_state ON notice(consumer_id, state);
  CREATE TABLE IF NOT EXISTS wake (
    wake_id TEXT PRIMARY KEY,
    consumer_id TEXT NOT NULL,
    status TEXT NOT NULL,
    value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS wake_consumer_status ON wake(consumer_id, status);
  CREATE TABLE IF NOT EXISTS bridge_cursor (
    consumer_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS command (
    command_id TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    actor TEXT NOT NULL,
    ticket_id TEXT,
    question_id TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS command_ticket ON command(ticket_id);
  CREATE INDEX IF NOT EXISTS command_question ON command(question_id);
  CREATE INDEX IF NOT EXISTS command_status ON command(status, created_at);
`

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const fail = (message: string): never => { throw new FlowValidationError(message) }
const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value === '') fail(`${field} must be a non-empty string`)
  return value as string
}
const optionalString = (record: Record<string, unknown>, field: string): void => {
  if (record[field] !== undefined && typeof record[field] !== 'string') fail(`${field} must be a string when present`)
}
const json = (value: unknown, subject: string): string => {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return fail(`${subject} must be JSON-serializable`)
    return serialized
  } catch (error) {
    return fail(`${subject} must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`)
  }
}
const isUniqueViolation = (error: unknown, target: string): boolean =>
  error instanceof Error && error.message.includes('UNIQUE constraint failed') && error.message.includes(target)

function validateSourceRef(value: unknown): void {
  if (!isObject(value)) fail('source_ref must be an object when present')
  const ref = value as Record<string, unknown>
  if (ref.channel !== undefined && !isObject(ref.channel)) fail('source_ref.channel must be an object when present')
  if (ref.trigger_id !== undefined && typeof ref.trigger_id !== 'string') fail('source_ref.trigger_id must be a string when present')
  if (ref.actor !== undefined && typeof ref.actor !== 'string') fail('source_ref.actor must be a string when present')
}
function validateCausedBy(value: unknown): void {
  if (!isObject(value)) fail('caused_by must be an object when present')
  const by = value as Record<string, unknown>
  for (const field of ['command_id', 'event_id', 'trigger_id']) {
    if (by[field] !== undefined && typeof by[field] !== 'string') fail(`caused_by.${field} must be a string when present`)
  }
}

/** Validates an append input, fills the defaults for `recorded_at`/`schema_version`, and returns the fact without `seq`. */
function normalizeFlowFactInput(input: FlowFactInput): Omit<FlowFact, 'seq'> {
  if (!isObject(input)) fail('a FlowFact must be an object')
  const record = input as unknown as Record<string, unknown>
  const eventId = requireText(record.event_id, 'event_id')
  if (!(FLOW_FACT_KINDS as readonly unknown[]).includes(record.kind)) fail(`kind must be one of ${FLOW_FACT_KINDS.join(', ')}`)
  const occurredAt = requireText(record.occurred_at, 'occurred_at')
  const recordedAt = record.recorded_at === undefined ? new Date().toISOString() : requireText(record.recorded_at, 'recorded_at')
  const schemaVersion = record.schema_version === undefined ? FLOW_FACT_SCHEMA_VERSION : record.schema_version
  if (!Number.isInteger(schemaVersion) || (schemaVersion as number) < 1) fail('schema_version must be a positive integer')
  if (!(FLOW_FACT_WAKES as readonly unknown[]).includes(record.wake)) fail(`wake must be one of ${FLOW_FACT_WAKES.join(', ')}`)
  if (!(FLOW_FACT_PRIORITIES as readonly unknown[]).includes(record.priority)) fail(`priority must be one of ${FLOW_FACT_PRIORITIES.join(', ')}`)
  for (const field of ['ticket_id', 'assignment_id', 'report_id', 'question_id', 'submission_id', 'state', 'outcome', 'title', 'reason_code', 'coalesce_key']) {
    optionalString(record, field)
  }
  if (record.ticket_version !== undefined && (!Number.isInteger(record.ticket_version) || (record.ticket_version as number) < 1)) {
    fail('ticket_version must be a positive integer')
  }
  if (record.summary !== undefined) {
    if (typeof record.summary !== 'string') fail('summary must be a string when present')
    if ((record.summary as string).length > FLOW_SUMMARY_MAX) {
      fail(`summary must be at most ${FLOW_SUMMARY_MAX} characters; truncate it and set summary_truncated`)
    }
  }
  if (record.summary_truncated !== undefined && typeof record.summary_truncated !== 'boolean') fail('summary_truncated must be a boolean when present')
  if (record.source_ref !== undefined) validateSourceRef(record.source_ref)
  if (record.caused_by !== undefined) validateCausedBy(record.caused_by)
  if (record.supersedes !== undefined) {
    if (!Array.isArray(record.supersedes) || !record.supersedes.every(item => typeof item === 'string' && item !== '')) {
      fail('supersedes must be an array of non-empty strings when present')
    }
  }
  if (record.payload !== undefined && !isObject(record.payload)) fail('payload must be an object when present')
  const { seq: _seq, ...rest } = record
  const fact = {
    ...rest, event_id: eventId, kind: record.kind as FlowFactKind, occurred_at: occurredAt, recorded_at: recordedAt,
    schema_version: schemaVersion as number, wake: record.wake as FlowFactWake, priority: record.priority as FlowFactPriority,
  } as unknown as Omit<FlowFact, 'seq'>
  json(fact, 'a FlowFact')
  return fact
}

/** Validates a Question record and returns it ready to store; unknown extra fields are preserved. */
function normalizeQuestionRecord(record: QuestionRecord): QuestionRecord {
  if (!isObject(record)) fail('a QuestionRecord must be an object')
  const input = record as unknown as Record<string, unknown>
  const questionId = requireText(input.question_id, 'question_id')
  const ticketId = requireText(input.ticket_id, 'ticket_id')
  if (typeof input.text !== 'string') fail('text must be a string')
  if (!QUESTION_STATUSES.includes(input.status as QuestionStatus)) fail(`status must be one of ${QUESTION_STATUSES.join(', ')}`)
  if (!Number.isInteger(input.version) || (input.version as number) < 1) fail('version must be a positive integer')
  const askedAt = requireText(input.asked_at, 'asked_at')
  for (const field of ['assignment_id', 'answered_at', 'answer_input_id', 'delivered_at', 'read_at', 'resolved_at', 'resolved_by', 'respond_via', 'trigger_id']) {
    optionalString(input, field)
  }
  if (input.respond_via !== undefined && !(ANSWER_CHANNELS as readonly unknown[]).includes(input.respond_via)) {
    fail(`respond_via must be one of ${ANSWER_CHANNELS.join(', ')}`)
  }
  const question = {
    ...input, question_id: questionId, ticket_id: ticketId, text: input.text, version: input.version, status: input.status, asked_at: askedAt,
  } as unknown as QuestionRecord
  json(question, 'a QuestionRecord')
  return question
}

const flowFactFromRow = (row: Record<string, unknown>): FlowFact => {
  const fact = JSON.parse(String(row.value)) as FlowFact
  const seq = Number(row.seq)
  return fact.seq === seq ? fact : { ...fact, seq }
}

/** Builds the append-only flow fact repository over an open Store database. */
export function createFlowRepository(store: FlowDatabase): FlowRepository {
  const { db } = store
  const byEvent = (eventId: string): FlowFact | undefined => {
    const row = db.prepare('SELECT seq, value FROM flow_fact WHERE event_id = ?').get(eventId)
    return row ? flowFactFromRow(row as Record<string, unknown>) : undefined
  }
  const write = (fact: Omit<FlowFact, 'seq'>): FlowFact => store.atomic(() => {
    // event_id is the idempotency key: an earlier fact is returned untouched, never replaced.
    const existing = byEvent(fact.event_id)
    if (existing) return existing
    const info = db.prepare('INSERT INTO flow_fact (event_id, kind, ticket_id, question_id, occurred_at, value) VALUES (?, ?, ?, ?, ?, ?)')
      .run(fact.event_id, fact.kind, fact.ticket_id ?? null, fact.question_id ?? null, fact.occurred_at, JSON.stringify({ ...fact, seq: 0 }))
    const seq = Number(info.lastInsertRowid)
    const saved: FlowFact = { ...fact, seq }
    db.prepare('UPDATE flow_fact SET value = ? WHERE seq = ?').run(JSON.stringify(saved), seq)
    store.afterCommit?.(() => store.flowChanged?.())
    return saved
  })
  return {
    append(input) {
      const fact = normalizeFlowFactInput(input)
      try { return write(fact) } catch (error) {
        // Another connection may have appended the same event_id between our lookup and insert.
        if (isUniqueViolation(error, 'flow_fact.event_id')) {
          const existing = byEvent(fact.event_id)
          if (existing) return existing
        }
        throw error
      }
    },
    get(eventId) { return byEvent(eventId) },
    listAfter(afterSeq, limit = 100) {
      if (!Number.isInteger(afterSeq) || afterSeq < 0) fail('afterSeq must be a non-negative integer')
      if (!Number.isInteger(limit) || limit < 1) fail('limit must be a positive integer')
      const rows = db.prepare('SELECT seq, value FROM flow_fact WHERE seq > ? ORDER BY seq ASC LIMIT ?').all(afterSeq, limit)
      return rows.map(row => flowFactFromRow(row as Record<string, unknown>))
    },
  }
}

/** Builds the Question repository over an open Store database. */
export function createQuestionRepository(store: FlowDatabase): QuestionRepository {
  const { db } = store
  const byId = (questionId: string): QuestionRecord | undefined => {
    const row = db.prepare('SELECT value FROM question WHERE id = ?').get(questionId)
    return row ? JSON.parse(String(row.value)) as QuestionRecord : undefined
  }
  return {
    save(record) {
      const question = normalizeQuestionRecord(record)
      if (!isTerminalQuestionStatus(question.status)) {
        const other = db.prepare('SELECT id FROM question WHERE live_ticket = ? AND id <> ?').get(question.ticket_id, question.question_id)
        if (other) {
          throw new FlowConflictError(`ticket ${question.ticket_id} already has non-terminal question ${String(other.id)}; cannot save ${question.question_id} as ${question.status}`)
        }
      }
      try {
        db.prepare(`INSERT INTO question (id, ticket_id, value) VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET ticket_id = excluded.ticket_id, value = excluded.value`)
          .run(question.question_id, question.ticket_id, JSON.stringify(question))
      } catch (error) {
        // The unique index on the generated `live_ticket` column is the final authority for the one live Question rule.
        if (isUniqueViolation(error, 'question.live_ticket')) {
          throw new FlowConflictError(`ticket ${question.ticket_id} already has a non-terminal question; cannot save ${question.question_id} as ${question.status}`, { cause: error })
        }
        throw error
      }
    },
    get(questionId) { return byId(questionId) },
    listByTicket(ticketId) {
      return db.prepare('SELECT value FROM question WHERE ticket_id = ? ORDER BY rowid ASC').all(ticketId)
        .map(row => JSON.parse(String(row.value)) as QuestionRecord)
    },
    openByTicket(ticketId) {
      const row = db.prepare('SELECT value FROM question WHERE live_ticket = ?').get(ticketId)
      return row ? JSON.parse(String(row.value)) as QuestionRecord : undefined
    },
  }
}
