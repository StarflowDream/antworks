/**
 * Bili Outbox — the single outbound queue for Bilibili (v1.5, 2026-12-20).
 *
 * It is a concrete collaborator of the existing `Outbox`/`Effects` engine, not a second engine:
 *   - Bili records live in the existing `outbox` table (extended `Receipt` fields) and are delivered by the existing
 *     ordered `reply` effect; `Outbox.send` delegates any `channel.source === 'bili'` message here, and
 *     `Outbox.deliver` calls `BiliOutbox.deliver` for them.
 *   - One queue covers comment replies, DM replies, source auto-replies, duty DMs and owner manual replies.
 *
 * Guarantees (audit §3.5):
 *   - idempotency: auto comment reply `sha256(ticket_id + inbound_event_id + reply_kind)`, auto DM reply
 *     `sha256(inbound_event_id + reply_kind)` (so a source auto-ack and an engine acknowledgement for the same inbound
 *     collapse to one record), owner manual reply `client_request_id`, duty DM one per day;
 *   - every outbound message id is aliased (`bili:out:alias:<message_id>`) to its record so `replyStatus` works;
 *   - quota is reserved at enqueue time per `(day, bucket)`; terminal failure releases it; over-quota records stay
 *     persisted in `backlog` (status pending, zero writes) and are promoted when quota/day allows;
 *   - timeout or ambiguous network failure → `unknown`, never retried automatically; terminal rejections → `gone`;
 *     only definite pre-send failures retry, capped by `maxSendAttempts`, then `failed`;
 *   - shared 412 cooldown (`bili:cooldown`) with a lightweight nav read probe before resuming; while cooling down
 *     this Outbox performs zero B站 requests;
 *   - shared rate limit (`bili:rate`): global and per-channel gaps, applied by rescheduling through `Later`.
 */
import { createHash } from 'node:crypto'
import type { OutboundMessage } from '../core/index.ts'
import { record } from '../kv.ts'
import { sendCommentReply } from '../sources/bili-comments.ts'
import { sendDmMessage } from '../sources/bili-dm.ts'
import { BiliOutboundError, biliProbe, isBiliRisk, loadCredential, resolveCredentialFile, type BiliCredential } from '../sources/bili-api.ts'
import {
  biliDayKey, biliRateAllowed, clearBiliCooldown, cooldownState, markBiliRate, releaseBiliQuota,
  reserveBiliQuota, tripBiliCooldown, type BiliKv,
} from '../sources/bili-control.ts'
import type { BiliConfig } from '../sources/bili.ts'
import { Later, type Effects } from './effects.ts'
import type { Receipt, Store } from './store.ts'

export type BiliPurpose = 'auto_comment_reply' | 'auto_dm_reply' | 'owner_reply' | 'duty_dm'
export type BiliTarget = { kind: 'comment'; bv: string; oid: string; rpid: string } | { kind: 'dm'; uid: string }

export interface BiliOutboxInput {
  purpose?: BiliPurpose
  channel: BiliTarget
  text: string
  ticketId?: string
  inboundEventId?: string
  replyKind?: string
  clientRequestId?: string
}

export interface BiliOutboxDeps {
  store: Store
  effects: Pick<Effects, 'enqueue' | 'cancel'>
  /** Current `bili` Source configuration; undefined while the Source is disabled/uninstalled (delivery holds). */
  config(): BiliConfig | undefined
  paused?: () => boolean
  fetch?: typeof fetch
  timeoutMs?: number
  credential?: () => BiliCredential
  now?: () => number
}

const ALIAS_PREFIX = 'bili:out:alias:'
const PURPOSE_LIST: readonly BiliPurpose[] = ['auto_comment_reply', 'auto_dm_reply', 'owner_reply', 'duty_dm']
const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

const isPurpose = (value: unknown): value is BiliPurpose => typeof value === 'string' && (PURPOSE_LIST as readonly string[]).includes(value)

/** Stable record id = idempotency key (see module comment and audit §3.5). */
export function biliOutboxRecordId(input: BiliOutboxInput, now = Date.now(), timeZone = 'Asia/Shanghai'): string {
  const purpose = input.purpose ?? (input.channel.kind === 'comment' ? 'auto_comment_reply' : 'auto_dm_reply')
  switch (purpose) {
    case 'owner_reply': return 'bili-out:o:' + sha256(String(input.clientRequestId ?? ''))
    case 'duty_dm': return 'bili-out:duty:' + sha256(biliDayKey(now, timeZone))
    case 'auto_comment_reply':
      return 'bili-out:c:' + sha256(`${input.ticketId ?? ''}|${input.inboundEventId ?? ''}|${input.replyKind ?? 'reply'}`)
    case 'auto_dm_reply':
      return 'bili-out:d:' + sha256(`${input.inboundEventId ?? ''}|${input.replyKind ?? 'reply'}`)
  }
}

function targetFromAddress(address: Record<string, string>): BiliTarget {
  if (address.kind === 'comment' || (address.kind === undefined && (address.rpid !== undefined || address.oid !== undefined))) {
    return { kind: 'comment', bv: String(address.bv ?? ''), oid: String(address.oid ?? ''), rpid: String(address.rpid ?? '') }
  }
  return { kind: 'dm', uid: String(address.uid ?? '') }
}

function purposeFromAddress(address: Record<string, string>, channel: BiliTarget): BiliPurpose {
  return isPurpose(address.purpose) ? address.purpose : channel.kind === 'comment' ? 'auto_comment_reply' : 'auto_dm_reply'
}

/** Derive the inbound event id from an engine-built OutboundMessage id or its channel thread. */
export function deriveBiliInbound(message: Pick<OutboundMessage, 'id' | 'channel'>): string {
  const explicit = message.channel.address.inbound_event_id
  if (explicit) return explicit
  const id = message.id
  let triggerId: string | undefined
  if (id.startsWith('ack:')) triggerId = id.slice('ack:'.length)
  const reply = /^reply:(bili:(?:dm|comment):[^:]+:[^:]+):/.exec(id)
  if (!triggerId && reply) triggerId = reply[1]
  if (triggerId?.startsWith('bili:')) return triggerId.slice('bili:'.length)
  // Engine ids are hashed trigger ids (`ack:<hex>`) or ticket/text based (`reply:<ticket>:<hash>`), so the readable
  // branches above miss them. Never fall back to the thread-level `dm:<uid>`: every later DM from the same user would
  // collide with the first outbox record. The message id itself is unique per acknowledgement / reply.
  return message.id
}

function threadFor(channel: BiliTarget): string {
  return channel.kind === 'comment' ? `bili:comment:${channel.bv}:${channel.rpid}` : `bili:dm:${channel.uid}`
}

function addressFor(channel: BiliTarget, input: BiliOutboxInput, purpose: BiliPurpose, replyKind: string): Record<string, string> {
  const base: Record<string, string> = channel.kind === 'comment'
    ? { kind: 'comment', bv: channel.bv, oid: channel.oid, rpid: channel.rpid }
    : { kind: 'dm', uid: channel.uid }
  return {
    ...base, purpose, reply_kind: replyKind,
    ...(input.inboundEventId ? { inbound_event_id: input.inboundEventId } : {}),
    ...(input.clientRequestId ? { client_request_id: input.clientRequestId } : {}),
  }
}

function quotaSpec(purpose: BiliPurpose, config: BiliConfig | undefined): { bucket: string; limit: number } | undefined {
  switch (purpose) {
    case 'auto_comment_reply': return { bucket: 'comment', limit: config?.commentReplyPerDay ?? 10 }
    case 'auto_dm_reply': return { bucket: 'dm', limit: config?.dmReplyPerDay ?? 50 }
    case 'duty_dm': return { bucket: 'duty_dm', limit: config?.dutyDmPerDay ?? 0 }
    default: return undefined
  }
}

function validationError(input: BiliOutboxInput, purpose: BiliPurpose): string | undefined {
  if (!String(input.text ?? '').trim()) return 'empty outbound text'
  if (purpose === 'owner_reply' && !String(input.clientRequestId ?? '').trim()) return 'owner_reply requires client_request_id'
  if (input.channel.kind === 'comment') {
    if (!/^\d+$/.test(input.channel.oid) || !/^\d+$/.test(input.channel.rpid)) return 'comment reply needs numeric oid and rpid'
    return undefined
  }
  if (!/^[1-9]\d*$/.test(input.channel.uid)) return 'DM target uid is invalid'
  return undefined
}

/**
 * Unified Bilibili outbox (v1.5): records, idempotency, quota/backlog, shared 412 cooldown probe, rate limit and
 * classified delivery (sent / gone / unknown / failed) for every B站 outbound message, inside the existing queue.
 */
export class BiliOutbox {
  private readonly store: Store
  private readonly effects: Pick<Effects, 'enqueue' | 'cancel'>
  private readonly fetchImpl: typeof fetch | undefined
  private readonly timeoutMs: number

  constructor(private readonly deps: BiliOutboxDeps) {
    this.store = deps.store
    this.effects = deps.effects
    this.fetchImpl = deps.fetch
    this.timeoutMs = deps.timeoutMs ?? 20000
  }

  private now(): number { return this.deps.now ? this.deps.now() : Date.now() }
  private kv(): BiliKv { return this.store as unknown as BiliKv }
  private iso(ms = this.now()): string { return new Date(ms).toISOString() }

  /** Resolve a receipt by record id or by any outbound message id aliased to it. */
  receipt(idOrMessageId: string): Receipt | undefined {
    const direct = this.store.receipts.get(idOrMessageId)
    if (direct) return direct
    const alias = this.store.get<string>(record(ALIAS_PREFIX + idOrMessageId))
    return alias ? this.store.receipts.get(alias) : undefined
  }

  /** Delegate target of `Outbox.send` for `channel.source === 'bili'` messages. Never throws for duplicates. */
  enqueueFromOutbound(message: OutboundMessage): Receipt {
    const target = targetFromAddress(message.channel.address)
    const purpose = purposeFromAddress(message.channel.address, target)
    const inboundEventId = deriveBiliInbound(message)
    const replyKind = String(message.channel.address.reply_kind ?? message.kind)
    const receipt = this.enqueue({
      purpose, channel: target, text: message.text, ticketId: message.ticketId, inboundEventId, replyKind,
      clientRequestId: message.channel.address.client_request_id,
    })
    this.store.set(record(ALIAS_PREFIX + message.id), receipt.id)
    return receipt
  }

  /** Owner manual reply seam (main window / future TaskService reply command): idempotent by client_request_id. */
  enqueueOwnerReply(input: { clientRequestId: string; uid: string; text: string; inboundEventId?: string }): Receipt {
    const receipt = this.enqueue({
      purpose: 'owner_reply', channel: { kind: 'dm', uid: String(input.uid) }, text: input.text,
      clientRequestId: input.clientRequestId, inboundEventId: input.inboundEventId ?? `owner:${input.clientRequestId}`, replyKind: 'owner_reply',
    })
    return receipt
  }

  /** Insert a record idempotently and reserve quota; duplicate idempotency keys return the existing record unchanged. */
  enqueue(input: BiliOutboxInput): Receipt {
    const config = this.deps.config()
    const timeZone = config?.timeZone ?? 'Asia/Shanghai'
    const channel: BiliTarget = input.channel.kind === 'comment'
      ? { kind: 'comment', bv: String(input.channel.bv ?? ''), oid: String(input.channel.oid ?? ''), rpid: String(input.channel.rpid ?? '') }
      : { kind: 'dm', uid: String(input.channel.uid ?? '') }
    const purpose: BiliPurpose = input.purpose ?? (channel.kind === 'comment' ? 'auto_comment_reply' : 'auto_dm_reply')
    const normalized: BiliOutboxInput = { ...input, purpose, channel, text: String(input.text ?? '') }
    const id = biliOutboxRecordId(normalized, this.now(), timeZone)
    const existing = this.store.receipts.get(id)
    if (existing) {
      this.promoteBacklog()
      return existing
    }
    const nowMs = this.now()
    const nowIso = this.iso(nowMs)
    const replyKind = normalized.replyKind ?? (purpose === 'owner_reply' ? 'owner_reply' : 'reply')
    const kind: OutboundMessage['kind'] = replyKind === 'acknowledgement' ? 'acknowledgement' : replyKind === 'notice' ? 'notice' : 'reply'
    const base: Receipt = {
      id, channel: { source: 'bili', thread: threadFor(channel), address: addressFor(channel, normalized, purpose, replyKind) },
      text: normalized.text, kind, ...(normalized.ticketId ? { ticketId: normalized.ticketId } : {}),
      status: 'pending', purpose, ...(normalized.inboundEventId ? { inboundEventId: normalized.inboundEventId } : {}),
      replyKind, ...(normalized.clientRequestId ? { clientRequestId: normalized.clientRequestId } : {}),
      attempts: 0, updatedAt: nowIso,
    }
    const invalid = validationError(normalized, purpose)
    const quota = quotaSpec(purpose, config)
    this.store.atomic(() => {
      if (this.store.receipts.get(id)) return
      if (invalid) {
        this.store.receipts.put({ ...base, status: 'dropped', delivery: 'gone', dropped: { at: nowIso, reason: 'channelGone' }, lastError: invalid })
        return
      }
      if (quota) {
        const reserved = reserveBiliQuota(this.kv(), nowMs, quota.bucket, quota.limit, id, timeZone)
        if (!reserved.ok) {
          this.store.receipts.put({
            ...base, status: 'pending', delivery: 'backlog', backlog: true, backlogReason: 'quota',
            quotaDay: reserved.day, quotaBucket: quota.bucket, quotaReserved: false, updatedAt: nowIso,
          })
          return
        }
        this.store.receipts.put({ ...base, status: 'pending', delivery: 'queued', quotaDay: reserved.day, quotaBucket: quota.bucket, quotaReserved: true, updatedAt: nowIso })
      } else {
        this.store.receipts.put({ ...base, status: 'pending', delivery: 'queued', updatedAt: nowIso })
      }
      this.effects.enqueue('reply', id, {})
    })
    // Promote any earlier backlog rows as well; a newly queued row must not hide them and a new backlog row
    // must not stop other buckets that already have room.
    this.promoteBacklog()
    return this.store.receipts.get(id)!
  }

  /** Promote persisted backlog records when today's quota (or a released unit) allows. Returns how many were promoted. */
  promoteBacklog(): number {
    const config = this.deps.config()
    if (!config) return 0
    const nowMs = this.now()
    const nowIso = this.iso(nowMs)
    let promoted = 0
    const rows = this.store.db.prepare("SELECT id, value FROM outbox WHERE value ->> '$.status' = 'pending' ORDER BY rowid").all() as Array<{ id: string; value: string }>
    for (const row of rows) {
      let receipt: Receipt
      try { receipt = JSON.parse(row.value) as Receipt } catch { continue }
      if (!receipt.backlog) continue
      const purpose = isPurpose(receipt.purpose) ? receipt.purpose : undefined
      if (!purpose) continue
      const quota = quotaSpec(purpose, config)
      let updated: Receipt | undefined
      this.store.atomic(() => {
        const current = this.store.receipts.get(receipt.id)
        if (!current?.backlog || current.status !== 'pending') return
        if (quota) {
          const reserved = reserveBiliQuota(this.kv(), nowMs, quota.bucket, quota.limit, current.id, config.timeZone)
          if (!reserved.ok) return
          const { backlog: _backlog, backlogReason: _reason, ...rest } = current
          updated = { ...rest, delivery: 'queued', quotaDay: reserved.day, quotaBucket: quota.bucket, quotaReserved: true, updatedAt: nowIso }
        } else {
          const { backlog: _backlog, backlogReason: _reason, ...rest } = current
          updated = { ...rest, delivery: 'queued', updatedAt: nowIso }
        }
        this.store.receipts.put(updated)
        this.effects.enqueue('reply', current.id, {})
      })
      if (updated) promoted += 1
      // One blocked row (e.g. a permanently-zero bucket or today's exhausted quota) must not hide later
      // backlog rows belonging to another bucket/day that can be promoted.
      else continue
    }
    return promoted
  }

  /** Called by `Outbox.withdraw` before the generic pending-row deletion: releases a reserved quota unit. */
  withdraw(receipt: Receipt): boolean {
    if (receipt.status !== 'pending') return false
    this.releaseQuota(receipt)
    return true
  }

  private releaseQuota(receipt: Receipt): void {
    if (receipt.quotaReserved && receipt.quotaDay && receipt.quotaBucket) {
      releaseBiliQuota(this.kv(), receipt.quotaDay, receipt.quotaBucket, receipt.id)
      receipt.quotaReserved = false
    }
  }

  private settle(receipt: Receipt, patch: Partial<Receipt>): void {
    const next: Receipt = { ...receipt, ...patch, updatedAt: this.iso() }
    this.store.receipts.put(next)
  }

  private graphError(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  private failBeforeSend(receipt: Receipt, config: BiliConfig, error: unknown, nowMs: number): void {
    const attempts = (receipt.attempts ?? 0) + 1
    const message = this.graphError(error)
    const at = this.iso(nowMs)
    if (attempts >= config.maxSendAttempts) {
      this.releaseQuota(receipt)
      this.settle(receipt, { attempts, status: 'dropped', delivery: 'failed', dropped: { at, reason: 'channelGone' }, lastError: message })
      this.promoteBacklog()
      return
    }
    this.settle(receipt, { attempts, status: 'pending', delivery: 'queued', lastError: message })
    throw error
  }

  /**
   * Delivery attempt driven by the existing `reply` effect. Returning normally settles the record; throwing `Later`
   * reschedules it without counting a failure; throwing other errors lets `Effects` back off (bounded by
   * `maxSendAttempts` in the record, after which the record settles as failed and the effect is removed).
   */
  async deliver(receipt: Receipt): Promise<void> {
    const config = this.deps.config()
    if (!config) throw new Later('The bili Source is off or not installed')
    const current = this.store.receipts.get(receipt.id) ?? receipt
    if (current.status !== 'pending' || current.backlog) return
    const nowMs = this.now()
    const kv = this.kv()
    const cd = cooldownState(kv, nowMs)
    if (cd.active) throw new Later('Bilibili is in 412 cooldown')
    let cred: BiliCredential
    try {
      cred = this.deps.credential ? this.deps.credential() : loadCredential(resolveCredentialFile(config.credentialFile))
    } catch (error) {
      this.failBeforeSend(current, config, error, nowMs)
      return
    }
    if (cd.streak > 0) {
      try {
        await biliProbe(cred, this.fetchImpl ?? globalThis.fetch, this.timeoutMs)
      } catch (error) {
        if (isBiliRisk(error)) {
          tripBiliCooldown(kv, this.now(), config.cooldownBaseSeconds)
          throw new Later('Bilibili 412 during read probe')
        }
        throw error
      }
      clearBiliCooldown(kv, this.now())
    }
    const kind = current.channel.address.kind === 'dm' ? 'dm' : 'comment'
    if (!biliRateAllowed(kv, this.now(), kind, config)) throw new Later('Bilibili send rate limit')
    const target = targetFromAddress(current.channel.address)
    const attempts = (current.attempts ?? 0) + 1
    const sending: Receipt = { ...current, delivery: 'sending', attempts, updatedAt: this.iso() }
    this.store.receipts.put(sending)
    try {
      if (target.kind === 'dm') await sendDmMessage(cred, target.uid, current.text, { fetch: this.fetchImpl, timeoutMs: this.timeoutMs })
      else await sendCommentReply(cred, { oid: target.oid, rpid: target.rpid }, current.text, { fetch: this.fetchImpl, timeoutMs: this.timeoutMs })
      markBiliRate(kv, this.now(), kind)
      const { lastError: _lastError, ...sentBase } = sending
      this.settle(sentBase, { status: 'sent', delivery: 'sent', remoteReceipt: { at: this.iso() } })
    } catch (error) {
      markBiliRate(kv, this.now(), kind)
      const message = this.graphError(error)
      const at = this.iso()
      const risk = isBiliRisk(error)
      if (risk) tripBiliCooldown(kv, this.now(), config.cooldownBaseSeconds)
      const outcome = error instanceof BiliOutboundError ? error.outcome : 'retryable'
      if (outcome === 'unknown') {
        // The request may have reached B站: keep the quota reserved and never resend automatically.
        this.settle(sending, { status: 'dropped', delivery: 'unknown', dropped: { at, reason: 'channelGone' }, lastError: message })
        return
      }
      if (risk) {
        // HTTP 412 is risk-control rejecting the request before it was sent ("未发出"). Cooldown is temporary:
        // keep the record pending with its quota still reserved; the reply effect retries only after cooldown
        // expiry and a successful nav probe, so it never settles as a terminal dropped/gone outcome.
        this.settle(sending, { status: 'pending', delivery: 'queued', lastError: message })
        throw new Later('Bilibili 412 risk-control cooldown; record kept pending')
      }
      if (outcome === 'terminal') {
        this.releaseQuota(sending)
        this.settle(sending, { status: 'dropped', delivery: 'gone', dropped: { at, reason: 'channelGone' }, lastError: message })
        this.promoteBacklog()
        return
      }
      // Definite pre-send failure: limited retries, then terminal failed (quota released).
      if ((sending.attempts ?? 0) >= config.maxSendAttempts) {
        this.releaseQuota(sending)
        this.settle(sending, { status: 'dropped', delivery: 'failed', dropped: { at, reason: 'channelGone' }, lastError: message })
        this.promoteBacklog()
        return
      }
      this.settle(sending, { status: 'pending', delivery: 'queued', lastError: message })
      throw error
    }
  }
}
