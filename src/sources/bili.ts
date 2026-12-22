/**
 * Unified Bilibili Source (`bili`, v1.5, 2026-12-20) — one SourceKind for both channels:
 *   - `comment`: top-level comments on the account's recent videos become Triggers (policy decides whether to reply);
 *   - `dm`: incoming direct messages are classified by sender into owner / 阿箸Azure / trusted / other routes.
 *
 * Single poll loop, single credential, single seen/cursor/state namespace (`bili:*`), shared 412 cooldown and quota:
 *   - one loop (`runBiliLoop`) wakes for whichever channel is due (comment default 1800s, DM default 60s);
 *   - first successful poll of each channel only seeds seen (legacy `bili-comments:seen:*` / `bili-dm:seen:*` keys are
 *     imported and consulted so old events are never replayed);
 *   - any HTTP 412 trips `bili:cooldown` (10→20→40→60 min); no B站 request is made until expiry, then one lightweight
 *     `nav` read probe must succeed before polling resumes;
 *   - comments go through the existing Policy/Eval/Ticket pipeline unchanged; replies leave through the unified
 *     Outbox (`BiliOutbox`), which owns quota, rate limit and the terminal/unknown/retryable classification;
 *   - DMs: owner + 阿箸Azure (+ trusted uids) emit a Trigger with route/command metadata, a durable owner inbox item and
 *     a main-window notice; dispatch accepts them as tickets whose worker replies in natural language (M3: no Source
 *     template ack for them). Other senders never emit a Trigger, get a short persona auto-reply and stay archived.
 *     Every auto-reply is enqueued through the same Outbox (`ctx.notify`) with purpose `auto_dm_reply`.
 *
 * The old `bili-comments.ts` / `bili-dm.ts` modules remain exported for compatibility only; `cordis.patch.yml` keeps
 * both old SourceKinds disabled and enables this single one.
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
import {
  BiliOutboundError, biliFetchCommentsPageAt, biliFetchSessionMsgsPage, biliGetSessions, biliProbe, isBiliRisk,
  loadCredential, resolveCredentialFile, type BiliCredential, type BiliDmMessage, type BiliFetchedComment,
} from './bili-api.ts'
import { BILI_COOLDOWN_BASE_SECONDS, clearBiliCooldown, cooldownState, tripBiliCooldown, type BiliKv } from './bili-control.ts'
import { analyzeBiliCommand, composeBiliAutoReply, routeBiliDm, type BiliDmRoutePolicy, type BiliRouteConfig } from './bili-routing.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { sendCommentReply } from './bili-comments.ts'
import { sendDmMessage } from './bili-dm.ts'

export const SOURCE = 'bili'

/** Configuration of the single `bili` Source. Owner/Azure uids and the 10/day comment quota keep the current values. */
export const BiliConfigSchema = z.object({
  /** Explicit credential path; empty → `ANTWORKS_BILI_CREDENTIAL` → `~/.dsh/bili-duty/bili_credential.json`. */
  credentialFile: z.string().default(''),
  /** Canonical videos catalog; empty → `ANTWORKS_BILI_VIDEOS` → `~/.dsh/antworks/videos.json`. */
  videosFile: z.string().default(''),
  commentPollSeconds: z.number().int().min(60).max(86400).default(1800),
  dmPollSeconds: z.number().int().min(30).max(86400).default(60),
  pageSize: z.number().int().min(1).max(20).default(10),
  videos: z.number().int().min(1).max(36).default(4),
  dmSize: z.number().int().min(1).max(50).default(10),
  ownerUid: z.string().regex(/^[1-9]\d*$/).default('3461563925137842'),
  trustedUids: z.array(z.string().regex(/^[1-9]\d*$/)).default(['326328736']),
  commentReplyPerDay: z.number().int().min(0).max(1000).default(10),
  dmReplyPerDay: z.number().int().min(0).max(1000).default(50),
  /** 12:00 daily recommendation DM is undecided and off by default (待定，默认不启); 0 disables the bucket. */
  dutyDmPerDay: z.number().int().min(0).max(100).default(0),
  minSendIntervalMs: z.number().int().min(0).max(60000).default(3000),
  commentSendIntervalMs: z.number().int().min(0).max(60000).default(5000),
  dmSendIntervalMs: z.number().int().min(0).max(60000).default(2000),
  cooldownBaseSeconds: z.number().int().min(60).max(3600).default(BILI_COOLDOWN_BASE_SECONDS),
  maxSendAttempts: z.number().int().min(1).max(5).default(2),
  timeZone: z.string().min(1).default('Asia/Shanghai'),
}).strict()
export type BiliConfig = z.infer<typeof BiliConfigSchema>

/** Resolve the videos catalog: explicit config > env > `~/.dsh/antworks/videos.json`. */
export function resolveVideosFile(configFile?: string): string {
  const configured = typeof configFile === 'string' ? configFile.trim() : ''
  return configured || process.env.ANTWORKS_BILI_VIDEOS || path.join(os.homedir(), '.dsh', 'antworks', 'videos.json')
}

/** Latest `limit` videos from the catalog (array or `{videos:[...]}`), newest first (last entries reversed). */
export function recentBiliVideos(limit = 4, file = resolveVideosFile()): { bv: string; oid: number }[] {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
  const list = (Array.isArray(raw) ? raw : ((raw as { videos?: unknown[] } | null)?.videos ?? [])) as Array<{ bv?: unknown; oid?: unknown }>
  return list
    .filter(v => v && v.bv && Number(v.oid) > 0)
    .slice(-Math.max(1, limit))
    .map(v => ({ bv: String(v.bv), oid: Number(v.oid) }))
    .reverse()
}

/** Event key of one top-level comment (`comment:<bv>:<rpid>`), used in `bili:seen:<event>`. */
export const biliCommentEventId = (bv: string, rpid: number | string): string => `comment:${bv}:${rpid}`
/** Event key of one DM (`dm:<uid>:<msg_key>`). */
export const biliDmEventId = (uid: string, msgKey: string): string => `dm:${uid}:${msgKey}`

/** One comment → Trigger on the shared `bili` Source (Policy decides whether it becomes work). */
export function biliCommentTrigger(row: BiliFetchedComment): Trigger | undefined {
  if (!row || !row.bv || !row.rpid || !String(row.text ?? '').trim()) return undefined
  const id = biliCommentEventId(row.bv, row.rpid)
  const at = new Date(Number(row.ctime || 0) * 1000).toISOString()
  return {
    id: key(SOURCE, id), source: SOURCE,
    threads: [{ source: SOURCE, id }],
    actor: { source: SOURCE, id: String(row.uname || `mid:${row.mid}`) },
    human: true, addressed: 'direct', at, text: String(row.text),
    channel: { source: SOURCE, thread: `${SOURCE}:${id}`, address: { kind: 'comment', bv: String(row.bv), oid: String(row.oid), rpid: String(row.rpid) } },
    meta: {
      channel: 'comment', bv: row.bv, oid: row.oid, rpid: row.rpid, uid: row.uname, mid: row.mid, uname: row.uname,
      like: row.like ?? 0, replied: !!row.replied, text: String(row.text), from: row.uname, at,
    },
  }
}

/** One DM → Trigger carrying the route + command-risk metadata (only called for trusted senders). */
export function biliDmTrigger(uid: string, row: BiliDmMessage, config: BiliRouteConfig): Trigger | undefined {
  if (!uid || !row || row.fromMe || !row.key) return undefined
  const text = String(row.text ?? '').trim()
  if (!text) return undefined
  const policy = routeBiliDm(uid, config)
  const command = analyzeBiliCommand(text, policy)
  const id = biliDmEventId(uid, row.key)
  const at = new Date(Number(row.ts || 0) * 1000).toISOString()
  return {
    id: key(SOURCE, id), source: SOURCE,
    threads: [{ source: SOURCE, id: `dm:${uid}` }],
    actor: { source: SOURCE, id: String(uid) },
    human: true, addressed: 'direct', at, text: 'B站私信 · uid ' + uid + '：' + text,
    channel: { source: SOURCE, thread: `${SOURCE}:dm:${uid}`, address: { kind: 'dm', uid: String(uid), inbound_event_id: id } },
    meta: {
      channel: 'dm', uid: String(uid), key: row.key, msgKey: row.key, ts: row.ts, kind: row.kind, text, at, from: String(uid),
      route: policy.sender, routeLabel: policy.label, notice: policy.notice, autoReply: policy.autoReply, commands: policy.commands,
      commandDetected: command.detected, commandRisky: command.risky, commandAllowed: command.allowed,
      requiresConfirmation: command.requiresConfirmation, awaitingConfirmation: command.awaitingConfirmation, confirmWith: command.confirmWith,
    },
  }
}

/** Durable owner/trusted DM inbox item stored in KV (`bili:inbox:<uid>:<msg_key>`) for the main window / later reply. */
export interface BiliInboxItem {
  event_id: string
  uid: string
  msg_key: string
  ts: number
  at: string
  text: string
  route: BiliDmRoutePolicy['sender']
  notice: boolean
  autoReply: boolean
  commands: BiliDmRoutePolicy['commands']
  command: { detected: boolean; risky: boolean; allowed: boolean; requiresConfirmation: boolean; awaitingConfirmation: boolean; confirmWith: 'owner' | null }
  status: 'new'
}

export type BiliChannelPollResult =
  | { channel: 'comment'; fetched: number; fresh: number; emitted: number; seeded: boolean }
  | { channel: 'dm'; sessions: number; fetched: number; fresh: number; emitted: number; autoReplies: number; notices: number; seeded: boolean }

export type BiliPollResult = {
  skipped?: 'cooldown' | 'not-due'
  cooldownUntil?: number
  comment?: Extract<BiliChannelPollResult, { channel: 'comment' }>
  dm?: Extract<BiliChannelPollResult, { channel: 'dm' }>
}

/** Minimal context surface the poller uses (satisfied by SourceContext and by test fakes). */
export type BiliPollContext = Pick<SourceContext, 'state' | 'receive' | 'notify'> & {
  notifyMain?: SourceContext['notifyMain']
}

export type BiliPollDeps = {
  credential?: BiliCredential | (() => BiliCredential)
  fetch?: typeof fetch
  timeoutMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const SEEN = (eventId: string) => `bili:seen:${eventId}`
const POLLED_AT = (channel: 'comment' | 'dm') => `bili:polledAt:${channel}`
const SEEDED = (channel: 'comment' | 'dm') => `bili:seeded:${channel}`
const CURSOR_DM = (uid: string) => `bili:cursor:dm:${uid}`
const CURSOR_COMMENT = (bv: string) => `bili:cursor:comment:${bv}`
const INBOX = (uid: string, msgKey: string) => `bili:inbox:${uid}:${msgKey}`
const NOTICE = (uid: string, msgKey: string) => `bili:notice:${uid}:${msgKey}`

/** Safety bound for one catch-up poll; hitting it before the old cursor is a reported gap, never a silent cursor advance. */
const MAX_DM_PAGES = 25
const MAX_COMMENT_PAGES = 10

type CommentCursor = { ctime: number; rpid: number }

type StateLike = BiliKv & { keys?(prefix: string): string[] }

function getState(ctx: Pick<BiliPollContext, 'state'>): StateLike {
  return ctx.state as unknown as StateLike
}

function resolveCredential(deps: BiliPollDeps, config: BiliConfig): BiliCredential {
  if (typeof deps.credential === 'function') return deps.credential()
  if (deps.credential) return deps.credential
  return loadCredential(resolveCredentialFile(config.credentialFile))
}

/** Import legacy `bili-comments:seen:*` / `bili-dm:seen:*` keys into the unified `bili:seen:*` namespace once. */
function importLegacySeen(state: StateLike, channel: 'comment' | 'dm'): void {
  if (typeof state.keys !== 'function') return
  const legacyPrefix = channel === 'comment' ? 'bili-comments:seen:' : 'bili-dm:seen:'
  for (const oldKey of state.keys(legacyPrefix)) {
    const id = oldKey.slice(legacyPrefix.length)
    const nextKey = SEEN(channel === 'comment' ? `comment:${id}` : `dm:${id}`)
    if (state.get(nextKey) === undefined) state.set(nextKey, state.get(oldKey) ?? 1)
  }
}

function anySeen(state: StateLike, eventId: string, legacyKey: string): boolean {
  if (state.get(SEEN(eventId)) !== undefined) return true
  if (state.get(legacyKey) !== undefined) {
    state.set(SEEN(eventId), state.get(legacyKey) ?? 1)
    return true
  }
  return false
}

function compareCommentCursor(row: { ctime?: number; rpid?: number }, cursor: CommentCursor): number {
  return (Number(row.ctime) || 0) - cursor.ctime || (Number(row.rpid) || 0) - cursor.rpid
}

function maxCommentCursor(rows: BiliFetchedComment[], current?: CommentCursor): CommentCursor | undefined {
  let best = current
  for (const row of rows) {
    const next = { ctime: Number(row.ctime) || 0, rpid: Number(row.rpid) || 0 }
    if (!best || next.ctime > best.ctime || (next.ctime === best.ctime && next.rpid > best.rpid)) best = next
  }
  return best
}

type CommentCollection = { rows: BiliFetchedComment[]; complete: boolean; cursor?: CommentCursor; reason?: string }

/**
 * Fetch comment pages newest-first until the page reaches the old cursor (`<= cursor`), the API is exhausted,
 * or a safety page cap is hit. The cap means a gap exists and the caller must keep the old cursor and report it.
 */
async function collectCommentRows(
  cred: BiliCredential, video: { bv: string; oid: number }, config: BiliConfig,
  fetchImpl: typeof fetch, timeoutMs: number, stored: CommentCursor | undefined, seedOnly: boolean,
): Promise<CommentCollection> {
  let size = Math.max(1, Math.min(20, Math.trunc(Number(config.pageSize) || 10)))
  let page = await biliFetchCommentsPageAt(cred, video, 1, size, fetchImpl, timeoutMs)
  const rows = [...page.rows]
  if (seedOnly) {
    const cursor = maxCommentCursor(rows)
    return { rows, complete: true, ...(cursor ? { cursor } : {}) }
  }
  let pageNo = 1
  const done = (): CommentCollection => {
    const cursor = maxCommentCursor(rows, stored)
    return { rows, complete: true, ...(cursor ? { cursor } : {}) }
  }
  for (;;) {
    // Assuming the API lists newest pages first, a row at/below the old cursor means the covered range is complete.
    if (stored && page.rows.some(row => compareCommentCursor(row, stored) <= 0)) return done()
    // A short page is exhausted; a page larger than requested means the server ignored ps and returned a superset.
    if (page.rows.length === 0 || page.rows.length < size || page.rows.length > size) return done()
    if (page.total !== undefined && page.total > 0 && rows.length >= page.total) return done()
    if (pageNo >= MAX_COMMENT_PAGES) return { rows, complete: false, reason: `page cap ${MAX_COMMENT_PAGES} reached before old cursor` }
    pageNo += 1
    page = await biliFetchCommentsPageAt(cred, video, pageNo, size, fetchImpl, timeoutMs)
    const known = new Set(rows.map(row => row.rpid))
    let added = 0
    for (const row of page.rows) {
      if (known.has(row.rpid)) continue
      known.add(row.rpid)
      rows.push(row)
      added += 1
    }
    if (added === 0) {
      // Some servers ignore pn but honour a larger ps (max 20): retry once from page 1 with a larger window.
      // Only trust the retry if it actually returned more rows than the repeated page; otherwise it is a real gap.
      if (size < 20) {
        const larger = Math.min(20, size * 2)
        const retried = await biliFetchCommentsPageAt(cred, video, 1, larger, fetchImpl, timeoutMs)
        if (retried.rows.length > rows.length) {
          rows.length = 0
          rows.push(...retried.rows)
          page = retried
          pageNo = 1
          size = larger
          continue
        }
      }
      return { rows, complete: false, reason: 'pagination repeated a page without older rows before old cursor' }
    }
  }
}

async function pollComments(ctx: BiliPollContext, config: BiliConfig, cred: BiliCredential, fetchImpl: typeof fetch, timeoutMs: number, now: number): Promise<Extract<BiliChannelPollResult, { channel: 'comment' }>> {
  const state = getState(ctx)
  importLegacySeen(state, 'comment')
  // The unified source's first successful poll ALWAYS seeds (mark seen only, never emit). A legacy
  // `bili-comments:seeded` marker only says the old watcher seeded once — messages that arrived while it was
  // stopped/disabled after that were never seen, and replaying them at the switch would emit old backlog
  // (observed 2026-12-20: 4 old owner DMs from 12-18 13:58–14:06 were auto-replied after the v1.5 switch).
  const seeded = state.get(SEEDED('comment')) === undefined
  const videos = recentBiliVideos(config.videos, resolveVideosFile(config.videosFile))
  const candidates: BiliFetchedComment[] = []
  const cursors: Array<{ key: string; value: CommentCursor }> = []
  const gaps: string[] = []
  let fetched = 0
  for (const video of videos) {
    const key = CURSOR_COMMENT(video.bv)
    const stored = state.get(key) as CommentCursor | undefined
    const collected = await collectCommentRows(cred, video, config, fetchImpl, timeoutMs, stored, seeded)
    fetched += collected.rows.length
    if (!collected.complete) { gaps.push(`${video.bv} (${collected.reason ?? 'incomplete'})`); continue }
    // During catch-up only comments newer than the stored high-water mark are candidates; older comments below
    // it were either seeded already or belong to the legacy backlog and must not replay.
    const newer = seeded || !stored ? collected.rows : collected.rows.filter(row => compareCommentCursor(row, stored) > 0)
    candidates.push(...newer)
    if (collected.cursor) cursors.push({ key, value: collected.cursor })
  }
  if (gaps.length) throw new Error(`Bilibili comment ingress gap (B站评论翻页缺口): ${gaps.join('; ')}; cursors kept`)
  const myUid = String(cred.dedeuserid ?? '')
  // Fresh = unseen, valid, non-self, non-sole-@ rows. Old rows still get marked seen during seeding.
  const valid = candidates.filter(row => row && row.bv && row.rpid && String(row.text ?? '').trim()
    && !row.soleMention && !(row.mid && row.mid === myUid))
  valid.sort((a, b) => Number(a.ctime || 0) - Number(b.ctime || 0))
  let fresh = 0
  let emitted = 0
  for (const row of valid) {
    const eventId = biliCommentEventId(row.bv, row.rpid)
    if (anySeen(state, eventId, `bili-comments:seen:${row.bv}:${row.rpid}`)) continue
    fresh += 1
    if (seeded) { state.set(SEEN(eventId), 1); continue }
    const trigger = biliCommentTrigger(row)
    if (!trigger) { state.set(SEEN(eventId), 1); continue }
    await ctx.receive(trigger)
    state.set(SEEN(eventId), 1)
    emitted += 1
  }
  for (const cursor of cursors) state.set(cursor.key, cursor.value)
  state.set(SEEDED('comment'), 1)
  state.set(POLLED_AT('comment'), now)
  return { channel: 'comment', fetched, fresh, emitted, seeded }
}

type DmHandleResult = { trigger: boolean; notice: boolean; autoReply: boolean }

function previewText(text: string, max = 120): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(0, max) + '…' : value
}

async function handleDmEvent(ctx: BiliPollContext, config: BiliConfig, uid: string, policy: BiliDmRoutePolicy, row: BiliDmMessage, now: number): Promise<DmHandleResult> {
  const state = getState(ctx)
  const eventId = biliDmEventId(uid, row.key)
  const command = analyzeBiliCommand(row.text, policy)
  const at = new Date(now).toISOString()
  const result: DmHandleResult = { trigger: false, notice: false, autoReply: false }

  // Durable inbox item / archive record (idempotent by uid + msg_key).
  const inboxKey = INBOX(uid, row.key)
  if (state.get(inboxKey) === undefined) {
    const item: BiliInboxItem = {
      event_id: eventId, uid, msg_key: row.key, ts: row.ts, at, text: row.text, route: policy.sender,
      notice: policy.notice, autoReply: policy.autoReply, commands: policy.commands,
      command: {
        detected: command.detected, risky: command.risky, allowed: command.allowed,
        requiresConfirmation: command.requiresConfirmation, awaitingConfirmation: command.awaitingConfirmation, confirmWith: command.confirmWith,
      },
      status: 'new',
    }
    state.set(inboxKey, item)
  }

  // Only trusted senders (owner / Azure / configured trusted) ever reach the Engine with a Trigger.
  // Other senders' messages are auto-replied + archived and never become work, regardless of Policy.
  if (policy.sender !== 'other') {
    const trigger = biliDmTrigger(uid, row, config)
    if (trigger) {
      await ctx.receive(trigger)
      result.trigger = true
    }
  }

  // Main-window notice for owner / Azure / trusted senders (durable `notice` effect via SourceContext.notifyMain).
  if (policy.notice) {
    const noticeKey = NOTICE(uid, row.key)
    if (state.get(noticeKey) === undefined) {
      ctx.notifyMain?.(`bili:dm:${uid}:${row.key}`, {
        kind: 'bili_dm', event_id: eventId, inbox_key: inboxKey, from_uid: uid, route: policy.sender, route_label: policy.label,
        msg_key: row.key, at, text: row.text, notice: true, auto_reply: policy.autoReply, commands: policy.commands,
        command: {
          detected: command.detected, risky: command.risky, allowed: command.allowed,
          requires_confirmation: command.requiresConfirmation, awaiting_confirmation: command.awaitingConfirmation, confirm_with: command.confirmWith,
        },
      }, `B站私信 · ${policy.label}（uid ${uid}）：${previewText(row.text)}`)
      state.set(noticeKey, 1)
    }
    result.notice = true
  }

  // Auto-reply (only routes with autoReply, i.e. `other` since M3) goes through the single Bili Outbox via
  // `ctx.notify`; deterministic id + address metadata let the Outbox collapse a source auto-ack and an engine
  // acknowledgement for the same inbound should both ever be queued.
  if (policy.autoReply) {
    const text = composeBiliAutoReply(row.text, policy, command)
    const message: OutboundMessage = {
      id: `bili:auto-dm:${uid}:${row.key}`, kind: 'acknowledgement', text,
      channel: {
        source: SOURCE, thread: `${SOURCE}:dm:${uid}`,
        address: { kind: 'dm', uid, purpose: 'auto_dm_reply', inbound_event_id: eventId, reply_kind: 'acknowledgement' },
      },
    }
    ctx.notify(message)
    result.autoReply = true
  }
  return result
}

const dmRowOrder = (a: BiliDmMessage, b: BiliDmMessage): number =>
  a.ts - b.ts || (a.seqno ?? 0) - (b.seqno ?? 0) || a.key.localeCompare(b.key)

type DmCollection = { rows: BiliDmMessage[]; complete: boolean; reason?: string }

/**
 * Fetch DM pages newest-first until the page's oldest row is older than the previous cursor, the API is
 * exhausted, or a safety limit / pagination anomaly is reached. The last case is a gap: the caller must keep
 * the old cursor and report it rather than pretending the range was processed.
 */
async function collectDmRows(
  cred: BiliCredential, uid: string, config: BiliConfig, fetchImpl: typeof fetch, timeoutMs: number,
  boundary: number | undefined, seedOnly: boolean,
): Promise<DmCollection> {
  const maxPageSize = 50
  let size = Math.max(1, Math.min(maxPageSize, Math.trunc(Number(config.dmSize) || 10)))
  const collected = new Map<string, BiliDmMessage>()
  const add = (rows: BiliDmMessage[]): number => {
    let added = 0
    for (const row of rows) {
      if (!row.key || collected.has(row.key)) continue
      collected.set(row.key, row)
      added += 1
    }
    return added
  }
  const finish = (): DmCollection => ({ rows: [...collected.values()].sort(dmRowOrder), complete: true })
  const gap = (reason: string): DmCollection => ({ rows: [...collected.values()].sort(dmRowOrder), complete: false, reason })

  let page = await biliFetchSessionMsgsPage(cred, uid, { size }, fetchImpl, timeoutMs)
  add(page.messages)
  // First successful poll only seeds the newest page; its cursor is session.lastTs so older history never replays.
  if (seedOnly) return finish()
  let pages = 1
  let lastRequestEnd: number | undefined
  let lastMin: number | undefined
  for (;;) {
    const rows = page.messages // ascending (oldest first)
    const oldest = rows[0]
    if (boundary !== undefined && oldest && oldest.ts < boundary) return finish()
    // More rows than requested means the server ignored size and returned the whole window; treat it as complete.
    if (page.count > size) return finish()
    if (page.hasMore === false) return finish()
    if (page.count === 0) {
      if (page.hasMore === true && boundary !== undefined) return gap('API claimed more but returned an empty page before old cursor')
      return finish()
    }
    const short = page.count < size
    if (short && page.hasMore !== true) return finish()
    const pageMin = page.minSeqno ?? oldest?.seqno
    const seqnoPaging = typeof pageMin === 'number' && pageMin > 0
    let nextEnd = lastRequestEnd
    let nextSize = size
    if (seqnoPaging) {
      // The server ignored end_seqno (same/younger min seqno) or paging cannot advance: do not claim coverage.
      if (lastRequestEnd !== undefined && pageMin >= lastRequestEnd) return gap('seqno paging made no progress')
      if (lastMin !== undefined && pageMin >= lastMin) return gap('seqno paging did not move older')
      nextEnd = pageMin
    } else {
      // No seqno cursor: grow the single window (up to the API's 50-row page limit) instead of silently dropping older rows.
      if (size >= maxPageSize) return gap('page full and no seqno cursor to page older')
      nextSize = Math.min(maxPageSize, size * 2)
    }
    if (short && page.hasMore === true && !seqnoPaging && nextSize === size) return gap('API claimed more on a short page without a seqno cursor')
    if (pages >= MAX_DM_PAGES) return gap(`page cap ${MAX_DM_PAGES} reached before old cursor`)
    lastMin = seqnoPaging ? pageMin : lastMin
    lastRequestEnd = seqnoPaging ? nextEnd : lastRequestEnd
    size = nextSize
    page = await biliFetchSessionMsgsPage(cred, uid, { size, ...(seqnoPaging && nextEnd !== undefined ? { endSeqno: nextEnd } : {}) }, fetchImpl, timeoutMs)
    pages += 1
    const added = add(page.messages)
    if (added === 0 && page.count > 0) {
      const oldestNext = page.messages[0]
      const boundaryHit = boundary !== undefined && !!oldestNext && oldestNext.ts < boundary
      if (!boundaryHit) return gap('pagination repeated rows without older messages before old cursor')
    }
  }
}

async function pollDm(ctx: BiliPollContext, config: BiliConfig, cred: BiliCredential, fetchImpl: typeof fetch, timeoutMs: number, now: number): Promise<Extract<BiliChannelPollResult, { channel: 'dm' }>> {
  const state = getState(ctx)
  importLegacySeen(state, 'dm')
  // Same switch guard as comments: seed unseen backlog on the unified source's first poll even when a legacy
  // `bili-dm:seeded` marker exists (it does not cover messages the stopped old watcher never saw).
  const seeded = state.get(SEEDED('dm')) === undefined
  const sessions = await biliGetSessions(cred, fetchImpl, timeoutMs)
  let fetched = 0
  let fresh = 0
  let emitted = 0
  let autoReplies = 0
  let notices = 0
  const gaps: string[] = []
  for (const session of sessions) {
    const uid = session.uid
    const policy = routeBiliDm(uid, config)
    const cursorKey = CURSOR_DM(uid)
    const previous = state.get(cursorKey) ?? state.get(`bili-dm:lastTs:${uid}`)
    const previousTs = previous === undefined ? undefined : Number(previous)
    const changed = previousTs === undefined ? (session.lastTs > 0 || session.unread > 0) : previousTs !== session.lastTs
    // `changed` applies to every sender: a message read before the poll (unread=0) must still be fetched.
    if (!seeded && !(session.unread > 0 || changed)) continue
    const collected = await collectDmRows(cred, uid, config, fetchImpl, timeoutMs, seeded ? undefined : previousTs, seeded)
    if (!collected.complete) { gaps.push(`uid ${uid} (${collected.reason ?? 'incomplete'})`); continue }
    const rows = collected.rows
    fetched += rows.length
    for (const row of rows) {
      if (!row || row.fromMe || !row.key) continue
      // Rows older than the previous cursor belong to history before the covered range; never replay them.
      if (!seeded && previousTs !== undefined && row.ts > 0 && row.ts < previousTs) continue
      const eventId = biliDmEventId(uid, row.key)
      if (anySeen(state, eventId, `bili-dm:seen:${uid}:${row.key}`)) continue
      fresh += 1
      if (seeded) { state.set(SEEN(eventId), 1); continue }
      const handled = await handleDmEvent(ctx, config, uid, policy, row, now)
      state.set(SEEN(eventId), 1)
      if (handled.trigger) emitted += 1
      if (handled.autoReply) autoReplies += 1
      if (handled.notice) notices += 1
    }
    // Advance the cursor only after the whole fetched range was processed successfully.
    if (seeded) state.set(cursorKey, session.lastTs)
    else {
      let cursorTs = session.lastTs
      for (const row of rows) if ((Number(row.ts) || 0) > cursorTs) cursorTs = Number(row.ts)
      state.set(cursorKey, cursorTs)
    }
  }
  if (gaps.length) throw new Error(`Bilibili DM ingress gap (B站私信翻页缺口): ${gaps.join('; ')}; cursors kept`)
  state.set(SEEDED('dm'), 1)
  state.set(POLLED_AT('dm'), now)
  return { channel: 'dm', sessions: sessions.length, fetched, fresh, emitted, autoReplies, notices, seeded }
}

/**
 * One scheduler pass: honors the shared cooldown, runs a read probe after expiry, then polls whichever channels
 * are due (earliest due first; DM before comment on ties). Any 412 during a channel poll trips the shared cooldown
 * and throws; earlier successful channel work in the same pass stays recorded (seen/polledAt already advanced).
 */
export async function pollBiliOnce(ctx: BiliPollContext, config: BiliConfig, deps: BiliPollDeps = {}): Promise<BiliPollResult> {
  const state = getState(ctx)
  const now = (deps.now ?? Date.now)()
  const cred = resolveCredential(deps, config)
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const timeoutMs = deps.timeoutMs ?? 20000
  const cd = cooldownState(state, now)
  if (cd.active) return { skipped: 'cooldown', cooldownUntil: cd.until }
  if (cd.streak > 0) {
    try {
      await biliProbe(cred, fetchImpl, timeoutMs)
    } catch (error) {
      if (isBiliRisk(error)) tripBiliCooldown(state, now, config.cooldownBaseSeconds)
      throw error
    }
    clearBiliCooldown(state, now)
  }
  const lastComment = Number(state.get(POLLED_AT('comment')) ?? 0) || 0
  const lastDm = Number(state.get(POLLED_AT('dm')) ?? 0) || 0
  const due: Array<{ channel: 'comment' | 'dm'; dueAt: number }> = []
  const commentDueAt = lastComment ? lastComment + config.commentPollSeconds * 1000 : 0
  const dmDueAt = lastDm ? lastDm + config.dmPollSeconds * 1000 : 0
  if (now >= commentDueAt) due.push({ channel: 'comment', dueAt: commentDueAt })
  if (now >= dmDueAt) due.push({ channel: 'dm', dueAt: dmDueAt })
  if (!due.length) return { skipped: 'not-due' }
  due.sort((a, b) => a.dueAt - b.dueAt || (a.channel === 'dm' ? -1 : 1))
  const result: BiliPollResult = {}
  for (const item of due) {
    try {
      if (item.channel === 'comment') result.comment = await pollComments(ctx, config, cred, fetchImpl, timeoutMs, now)
      else result.dm = await pollDm(ctx, config, cred, fetchImpl, timeoutMs, now)
    } catch (error) {
      if (isBiliRisk(error)) tripBiliCooldown(state, now, config.cooldownBaseSeconds)
      throw error
    }
  }
  return result
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const stop = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

export type BiliLoopOptions = {
  poll?: (source: SourceContext, config: BiliConfig) => Promise<BiliPollResult>
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  deps?: BiliPollDeps
}

function nextSleepMs(source: SourceContext, config: BiliConfig, now: number): number {
  const lastComment = Number(source.state.get(record<number>(POLLED_AT('comment'))) ?? 0) || 0
  const lastDm = Number(source.state.get(record<number>(POLLED_AT('dm'))) ?? 0) || 0
  const commentDue = lastComment ? lastComment + config.commentPollSeconds * 1000 : now
  const dmDue = lastDm ? lastDm + config.dmPollSeconds * 1000 : now
  return Math.max(1000, Math.min(commentDue, dmDue) - now)
}

function describePoll(result: BiliPollResult): string {
  if (result.skipped === 'cooldown') return `cooldown until ${new Date(result.cooldownUntil ?? 0).toISOString()}`
  if (result.skipped === 'not-due') return 'not due'
  const parts: string[] = []
  if (result.comment) parts.push(`comment fetched ${result.comment.fetched}; new ${result.comment.fresh}; emitted ${result.comment.emitted}${result.comment.seeded ? ' (seeded)' : ''}`)
  if (result.dm) parts.push(`dm sessions ${result.dm.sessions}; fetched ${result.dm.fetched}; new ${result.dm.fresh}; emitted ${result.dm.emitted}; autoReplies ${result.dm.autoReplies}; notices ${result.dm.notices}${result.dm.seeded ? ' (seeded)' : ''}`)
  return parts.join(' | ')
}

/** Plugin loop: polls both channels from one loop, reporting health `bili`; failures never stop the loop. */
export async function runBiliLoop(source: SourceContext, signal: AbortSignal, options: BiliLoopOptions = {}): Promise<void> {
  const poll = options.poll ?? ((ctx, config) => pollBiliOnce(ctx, config, options.deps))
  const wait = options.wait ?? delay
  const now = options.deps?.now ?? Date.now
  await source.ready
  while (!signal.aborted) {
    const config = source.config<BiliConfig>(SOURCE)
    if (!config) { await wait(2000, signal); continue }
    let sleepMs = 1000
    try {
      const result = await poll(source, config)
      if (result.skipped === 'cooldown' && result.cooldownUntil !== undefined) sleepMs = Math.max(1000, result.cooldownUntil - now())
      else sleepMs = nextSleepMs(source, config, now())
      source.report(SOURCE, { state: 'ready', detail: describePoll(result), at: new Date(now()).toISOString() })
    } catch (error) {
      if (signal.aborted) return
      source.report(SOURCE, { state: 'error', detail: String(error), at: new Date(now()).toISOString() })
      sleepMs = 30_000
    }
    await wait(Math.min(Math.max(1000, sleepMs), 30_000), signal)
  }
}

const KIND_SCHEMA = BiliConfigSchema

/**
 * The single Bilibili SourceKind. Policy `allowed` covers both commenter usernames (as before for bili-comments)
 * and DM uids; admission row `bili` decides unlisted senders. Outbound replies are delivered by `BiliOutbox`
 * (the same registry channel is only a compatibility fallback).
 */
export const biliKind: SourceKind<BiliConfig> = {
  kind: SOURCE,
  title: { zh: 'B站（评论 + 私信）', en: 'Bilibili (comments + DMs)' },
  description: {
    zh: '一个 B站来源：评论走既有 Policy/Eval 决定是否回；私信按发件人路由（主人/阿箸Azure 提醒主窗并一律接单，由 worker 口语回复，风险命令先向主人确认一次；其他人只礼貌自动回复），所有出站经统一 B站 Outbox。',
    en: 'One Bilibili Source: comments go through Policy/Eval; DMs route by sender (owner/Azure get main-window notices and are always accepted as tickets whose worker replies naturally, risky commands confirmed once with the owner; others only a polite auto-reply). All outbound goes through the unified Bili Outbox.',
  },
  schema: KIND_SCHEMA,
  fields: [
    { key: 'credentialFile', type: 'text', advanced: true, label: { zh: '凭据文件', en: 'Credential file' },
      hint: { zh: '留空则用 ANTWORKS_BILI_CREDENTIAL 或 ~/.dsh/bili-duty/bili_credential.json（唯一凭据）。', en: 'Empty uses ANTWORKS_BILI_CREDENTIAL or ~/.dsh/bili-duty/bili_credential.json (single credential).' } },
    { key: 'videosFile', type: 'text', advanced: true, label: { zh: '视频目录文件', en: 'Videos catalog file' } },
    { key: 'commentPollSeconds', type: 'number', advanced: true, min: 60, max: 86400, label: { zh: '评论轮询间隔 / 秒', en: 'Comment poll interval / seconds' } },
    { key: 'dmPollSeconds', type: 'number', advanced: true, min: 30, max: 86400, label: { zh: '私信轮询间隔 / 秒', en: 'DM poll interval / seconds' } },
    { key: 'pageSize', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '每支视频取多少条评论', en: 'Comments fetched per video' } },
    { key: 'videos', type: 'number', advanced: true, min: 1, max: 36, label: { zh: '只看最新几支视频的评论', en: 'Newest videos to watch' } },
    { key: 'dmSize', type: 'number', advanced: true, min: 1, max: 50, label: { zh: '每个私信会话取多少条', en: 'Messages fetched per DM conversation' } },
    { key: 'commentReplyPerDay', type: 'number', advanced: true, min: 0, max: 1000, label: { zh: '评论自动回复 / 日', en: 'Comment auto-replies per day' } },
    { key: 'dmReplyPerDay', type: 'number', advanced: true, min: 0, max: 1000, label: { zh: '私信自动回复 / 日', en: 'DM auto-replies per day' } },
  ],
  health: [SOURCE],
  // Both channels share the single receiving scope row `bili`; admission decides unlisted senders.
  scope() { return { listened: true, observed: true, row: SOURCE } },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 B站用户（评论者用户名 / 私信 UID）', en: 'Bilibili users who may originate work (commenter username / DM UID)' }, columns: [
      { key: 'id', type: 'text', label: { zh: '用户名或 UID', en: 'Username or UID' } },
      { key: 'name', type: 'text', label: { zh: '备注', en: 'Note' }, optional: true }] }],
    explicit: {
      zh: '评论一律视为直接对账号说；私信只对主人/阿箸Azure/可信 UID 产出 Trigger。名单里的用户因此是明确请求，调度窗按 dispatch 一律接单（风险命令由 worker 先向主人确认一次）；其余由 admission.unlistedAddressed 决定（默认忽略）；非可信私信永远不会产出 Trigger。',
      en: 'Every comment is addressed directly to the account; only owner/Azure/trusted DM senders produce Triggers. A listed user is therefore explicit and dispatch always accepts their DMs as tickets (the worker confirms risky commands once with the owner); others follow admission.unlistedAddressed (ignored by default); untrusted DMs never produce a Trigger.',
    },
    rows: () => [{ id: SOURCE, label: { zh: 'B站评论与私信（全部）', en: 'Bilibili comments and DMs (all)' }, note: { zh: '单一 bili Source 的接收范围', en: 'The single bili Source scope' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }],
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.channel === 'dm' ? trigger.meta.msgKey ?? '' : trigger.meta.rpid ?? ''),
    async read(_commands, trigger) {
      const dm = trigger.meta.channel === 'dm'
      const text = String(trigger.meta.text ?? trigger.text ?? '')
      const from = String(trigger.meta.from ?? trigger.actor?.id ?? '')
      const at = String(trigger.meta.at ?? '')
      return {
        messages: [{ id: dm ? String(trigger.meta.msgKey ?? '') : String(trigger.meta.rpid ?? ''), from, at, text }],
        body: dm
          ? { kind: 'dm', uid: trigger.meta.uid, msg_key: trigger.meta.msgKey, route: trigger.meta.route, notice: trigger.meta.notice, commands: trigger.meta.commands,
            command_detected: trigger.meta.commandDetected, command_risky: trigger.meta.commandRisky, requires_confirmation: trigger.meta.requiresConfirmation,
            awaiting_confirmation: trigger.meta.awaitingConfirmation, confirm_with: trigger.meta.confirmWith }
          : { kind: 'comment', bv: trigger.meta.bv, rpid: trigger.meta.rpid, oid: trigger.meta.oid },
      }
    },
  },
  channel: {
    // Address shape check; runtime delivery goes through `BiliOutbox` (Outbox delegates channel.source === 'bili').
    allowed(address) {
      if (address.kind === 'comment') return /^\d+$/.test(String(address.oid ?? '')) && /^\d+$/.test(String(address.rpid ?? '')) && !!address.bv
      if (address.kind === 'dm') return /^[1-9]\d*$/.test(String(address.uid ?? ''))
      return false
    },
    async send(_host, message: OutboundMessage): Promise<'sent' | 'gone'> {
      // Compatibility fallback only (Outbox routes Bili messages to BiliOutbox before reaching this).
      const address = message.channel.address
      const cred = loadCredential(resolveCredentialFile())
      try {
        if (address.kind === 'dm') await sendDmMessage(cred, String(address.uid ?? ''), message.text)
        else await sendCommentReply(cred, { oid: String(address.oid ?? ''), rpid: String(address.rpid ?? '') }, message.text)
        return 'sent'
      } catch (error) {
        if (error instanceof BiliOutboundError && error.outcome === 'terminal') {
          console.warn('[bili] ' + error.message + '；outbox 将记为 channelGone（已丢弃、不再重试）')
          return 'gone'
        }
        throw error
      }
    },
    link(address) {
      if (address.kind === 'dm') {
        const uid = String(address.uid ?? '').trim()
        return uid
          ? { url: 'https://message.bilibili.com/#/whisper/mid' + encodeURIComponent(uid),
            label: { zh: 'B站私信 · UID ' + uid, en: 'Bilibili DM · UID ' + uid } }
          : { url: '', label: { zh: 'B站私信', en: 'Bilibili direct message' } }
      }
      const bv = String(address.bv ?? '').trim()
      const rpid = String(address.rpid ?? '').trim()
      const url = bv && rpid ? 'https://www.bilibili.com/video/' + encodeURIComponent(bv) + '/#reply' + encodeURIComponent(rpid) : ''
      return {
        url,
        label: rpid
          ? { zh: 'B站评论 ' + rpid + (bv ? '（' + bv + '）' : ''), en: 'Bilibili comment ' + rpid + (bv ? ' on ' + bv : '') }
          : { zh: 'B站评论', en: 'Bilibili comment' },
      }
    },
  },
}

export const name = 'dsh-superagent-bili-watch'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(biliKind), 'bili: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = (async () => {
      const source = sourceContext(ctx.orchestrator, biliKind)
      await runBiliLoop(source, controller.signal)
    })()
    return async () => { controller.abort(); await running }
  })
}
