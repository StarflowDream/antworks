/**
 * Unified `bili` Source + Bili Outbox (v1.5): sender routing (owner / 阿箸Azure / trusted / other),
 * command-risk metadata, comment/DM Trigger mapping, single scheduled poll loop with shared seen state,
 * unified 412 cooldown + read probe, quota reservation/backlog, Outbox idempotency, timeout=unknown,
 * rate limiting and legacy-seen migration.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { key, threadKey } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { Outbox } from '../src/app/outbox.ts'
import { BiliOutbox, biliOutboxRecordId, deriveBiliInbound } from '../src/app/bili-outbox.ts'
import { HealthBoard } from '../src/infra/health.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { clearWbiCache, isBiliRisk, type BiliCredential } from '../src/sources/bili-api.ts'
import {
  biliKind, biliCommentTrigger, biliDmTrigger, pollBiliOnce, runBiliLoop, BiliConfigSchema,
  type BiliConfig, type BiliPollContext, type BiliPollDeps, type BiliPollResult,
} from '../src/sources/bili.ts'
import {
  analyzeBiliCommand, classifyBiliSender, composeBiliAutoReply, detectBiliCommand, routeBiliDm, BILI_OWNER_UID, BILI_AZURE_UID,
} from '../src/sources/bili-routing.ts'
import {
  BILI_COOLDOWN_KEY, biliDayKey, biliQuotaCount, biliRateAllowed, clearBiliCooldown, cooldownState, markBiliRate, releaseBiliQuota,
  reserveBiliQuota, tripBiliCooldown, type BiliKv,
} from '../src/sources/bili-control.ts'
import { startRuntime } from './fixtures/host.ts'
import { mainTools } from '../src/app/tools/main.ts'

const CRED: BiliCredential = { sessdata: 'SESS', bili_jct: 'JCT', buvid3: 'BUV', dedeuserid: '999' }
const OWNER = BILI_OWNER_UID
const AZURE = BILI_AZURE_UID
const STRANGER = '88888888'
const T0 = Date.parse('2026-12-20T04:00:00+08:00')

const json = (body: unknown, status = 200): Response => ({ status, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response)

function memKv(): BiliKv & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>()
  return { map, get: key => map.get(key), set: (key, value) => { if (value === undefined) map.delete(key); else map.set(key, value) } }
}

describe('bili routing: owner / 阿箸Azure / trusted / other', () => {
  const context = { ownerUid: OWNER, trustedUids: [AZURE] }

  it('classifies the three senders and their notice / auto-reply / command / confirmation policy', () => {
    expect(classifyBiliSender(OWNER, context)).toBe('owner')
    expect(classifyBiliSender(AZURE, context)).toBe('azure')
    expect(classifyBiliSender('777777', context)).toBe('other')
    expect(classifyBiliSender('777777', { ownerUid: OWNER, trustedUids: [AZURE, '777777'] })).toBe('trusted')

    // M3: owner/Azure/trusted replies come from the accepted ticket's worker, not from a Source template ack.
    expect(routeBiliDm(OWNER, context)).toMatchObject({ sender: 'owner', notice: true, autoReply: false, commands: 'allow', confirmRisky: true, confirmWith: 'owner' })
    expect(routeBiliDm(AZURE, context)).toMatchObject({ sender: 'azure', notice: true, autoReply: false, commands: 'allow', confirmRisky: true, confirmWith: 'owner' })
    expect(routeBiliDm(STRANGER, context)).toMatchObject({ sender: 'other', notice: false, autoReply: true, commands: 'deny', confirmRisky: false, confirmWith: null })
  })

  it('recognizes command intent and risky commands per route: owner/Azure may act after owner confirmation; others never act', () => {
    const owner = routeBiliDm(OWNER, context)
    const azure = routeBiliDm(AZURE, context)
    const other = routeBiliDm(STRANGER, context)

    expect(detectBiliCommand('在吗，今天怎么样')).toEqual({ detected: false, risky: false })
    expect(detectBiliCommand('帮我看看今天的粉丝数')).toEqual({ detected: true, risky: false })
    expect(detectBiliCommand('帮我把配置里的旧文件删掉然后重启服务')).toEqual({ detected: true, risky: true })

    expect(analyzeBiliCommand('帮我看看今天的粉丝数', owner)).toEqual({
      detected: true, risky: false, allowed: true, requiresConfirmation: false, awaitingConfirmation: false, confirmWith: null,
    })
    expect(analyzeBiliCommand('帮我把配置文件删掉并重启', owner)).toEqual({
      detected: true, risky: true, allowed: true, requiresConfirmation: true, awaitingConfirmation: true, confirmWith: 'owner',
    })
    expect(analyzeBiliCommand('帮我把配置文件删掉并重启', azure)).toMatchObject({
      detected: true, risky: true, allowed: true, requiresConfirmation: true, awaitingConfirmation: true, confirmWith: 'owner',
    })
    expect(analyzeBiliCommand('帮我把配置文件删掉并重启', other)).toEqual({
      detected: true, risky: true, allowed: false, requiresConfirmation: false, awaitingConfirmation: false, confirmWith: null,
    })
    expect(analyzeBiliCommand('在吗', other)).toMatchObject({ detected: false, allowed: false, requiresConfirmation: false })
  })

  it('composes short persona auto-replies without leaking paths/config, and marks risky confirmations', () => {
    const owner = routeBiliDm(OWNER, context)
    const other = routeBiliDm(STRANGER, context)
    const risky = analyzeBiliCommand('帮我把旧配置删掉并重启服务', owner)
    expect(composeBiliAutoReply('帮我把旧配置删掉并重启服务', owner, risky)).toMatch(/确认/)
    const plain = analyzeBiliCommand('在吗', owner)
    const ownerLine = composeBiliAutoReply('在吗', owner, plain)
    const otherLine = composeBiliAutoReply('你好，想问问你怎么做的', other, analyzeBiliCommand('你好，想问问你怎么做的', other))
    for (const line of [ownerLine, otherLine]) {
      expect(line.length).toBeGreaterThan(0)
      expect(line.length).toBeLessThanOrEqual(80)
      expect(line).not.toMatch(/[\w.]*[/\\][\w./\\-]+|\.dsh|C:|SESSDATA|bili_jct|config\.json/)
    }
  })
})

describe('bili SourceKind mapping and poll loop', () => {
  let dir = ''
  let videosFile = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bili-src-'))
    videosFile = join(dir, 'videos.json')
    writeFileSync(videosFile, JSON.stringify([
      { bv: 'BV1OLD', oid: 100 }, { bv: 'BV1NEW', oid: 200 },
    ]), 'utf8')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  const CONFIG = (over: Partial<Record<string, unknown>> = {}): BiliConfig => BiliConfigSchema.parse({
    credentialFile: join(dir, 'cred.json'), videosFile, commentPollSeconds: 60, dmPollSeconds: 30, ...over,
  })

  type Net = {
    comments: Record<string, Array<{ rpid: number; uname: string; mid: string; message: string; ctime: number; likes?: number; replies?: unknown[] }>>
    sessions: Array<{ talker_id: number; unread_count: number; last_msg: { timestamp: number } }>
    messages: Record<string, Array<{ msg_key: string; timestamp: number; sender_uid: number; content: string; msg_type?: number }>>
    calls: string[]
    navStatus: number
    commentStatus: number
    dmStatus: number
  }

  function net(): Net & { fetch: typeof fetch } {
    const state = { comments: {}, sessions: [], messages: {}, calls: [], navStatus: 200, commentStatus: 200, dmStatus: 200 } as unknown as Net & { fetch: typeof fetch }
    const oidToBv: Record<string, string> = { '100': 'BV1OLD', '200': 'BV1NEW' }
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
      const path = url.pathname
      if (path === '/x/web-interface/nav') {
        state.calls.push('nav')
        if (state.navStatus === 412) return json({}, 412)
        return json({ code: 0, data: { wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        } } })
      }
      if (path === '/x/v2/reply') {
        const oid = url.searchParams.get('oid') ?? ''
        state.calls.push('comments:' + oidToBv[oid])
        if (state.commentStatus === 412) return json({}, 412)
        const list = (state.comments[oidToBv[oid] ?? ''] ?? []).map(r => ({
          rpid: r.rpid, ctime: r.ctime, like: r.likes ?? 0, replies: r.replies ?? [],
          member: { uname: r.uname, mid: Number(r.mid) }, content: { message: r.message },
        }))
        return json({ code: 0, data: { replies: list } })
      }
      if (path === '/x/v2/reply/add') {
        state.calls.push('comment:add')
        return json({ code: 0, data: { rpid: 999 } })
      }
      if (path === '/session_svr/v1/session_svr/get_sessions') {
        state.calls.push('sessions')
        if (state.dmStatus === 412) return json({}, 412)
        return json({ code: 0, data: { session_list: state.sessions } })
      }
      if (path === '/svr_sync/v1/svr_sync/fetch_session_msgs') {
        const uid = url.searchParams.get('talker_id') ?? ''
        state.calls.push('dm:' + uid)
        return json({ code: 0, data: { messages: state.messages[uid] ?? [] } })
      }
      if (path === '/web_im/v1/web_im/send_msg') {
        state.calls.push('dm:send')
        return json({ code: 0, data: { msg_key: 'mk-new' } })
      }
      throw new Error('unexpected request ' + url.origin + path)
    })
    state.fetch = fetchImpl as unknown as typeof fetch
    return state
  }

  function fakeCtx() {
    const map = new Map<string, unknown>()
    const state = {
      get: (key: string) => map.get(key), set: (key: string, value: unknown) => { if (value === undefined) map.delete(key); else map.set(key, value) },
      keys: (prefix: string) => [...map.keys()].filter(key => key.startsWith(prefix)),
    }
    const received: Trigger[] = []
    const notices: Array<{ name: string; value: Record<string, unknown>; summary: string }> = []
    const messages: OutboundMessage[] = []
    const ctx = {
      state, receive: vi.fn(async (trigger: Trigger) => { received.push(trigger) }),
      notify: vi.fn((message: OutboundMessage) => { messages.push(message) }),
      notifyMain: vi.fn((name: string, value: Record<string, unknown>, summary: string) => { notices.push({ name, value, summary }) }),
    }
    return { ...ctx, ctx: ctx as unknown as BiliPollContext, state, map, received, notices, messages }
  }

  it('maps comments and DMs to `bili` Triggers with the unified channel addresses and route metadata', () => {
    const c = biliCommentTrigger({
      bv: 'BV1NEW', oid: 200, rpid: 42, uname: 'OnlyClaws-ESP框架', mid: '12345', text: '这期说了一个可验证的点',
      like: 3, ctime: 1797400000, replied: false, soleMention: false,
    })
    expect(c).toMatchObject({
      id: key('bili', 'comment:BV1NEW:42'), source: 'bili', addressed: 'direct', human: true,
      actor: { source: 'bili', id: 'OnlyClaws-ESP框架' },
      threads: [{ source: 'bili', id: 'comment:BV1NEW:42' }],
      channel: { source: 'bili', thread: 'bili:comment:BV1NEW:42', address: { kind: 'comment', bv: 'BV1NEW', oid: '200', rpid: '42' } },
      meta: { channel: 'comment', bv: 'BV1NEW', oid: 200, rpid: 42, mid: '12345', like: 3, text: '这期说了一个可验证的点' },
    })
    expect(c?.channel?.thread).toBe(threadKey(c!.threads[0]!))

    const config = CONFIG()
    const owner = biliDmTrigger(OWNER, { key: 'mk-1', ts: 1797400000, fromMe: false, fromUid: OWNER, text: '帮我看看数据', kind: 1 }, config)
    expect(owner).toMatchObject({
      id: key('bili', `dm:${OWNER}:mk-1`), source: 'bili', addressed: 'direct', human: true,
      actor: { source: 'bili', id: OWNER },
      threads: [{ source: 'bili', id: `dm:${OWNER}` }],
      channel: { source: 'bili', thread: `bili:dm:${OWNER}`, address: { kind: 'dm', uid: OWNER } },
      meta: {
        channel: 'dm', uid: OWNER, msgKey: 'mk-1', route: 'owner', notice: true, autoReply: false, commands: 'allow',
        commandDetected: true, commandRisky: false, commandAllowed: true, requiresConfirmation: false, awaitingConfirmation: false, confirmWith: null,
      },
    })
    expect(owner?.channel?.thread).toBe(threadKey(owner!.threads[0]!))
    const risky = biliDmTrigger(AZURE, { key: 'mk-2', ts: 1797400001, fromMe: false, fromUid: AZURE, text: '帮我把配置改掉再重启', kind: 1 }, config)
    expect(risky?.meta).toMatchObject({ route: 'azure', notice: true, commands: 'allow', commandDetected: true, commandRisky: true, requiresConfirmation: true, awaitingConfirmation: true, confirmWith: 'owner' })
    const other = biliDmTrigger(STRANGER, { key: 'mk-3', ts: 1797400002, fromMe: false, fromUid: STRANGER, text: '你好', kind: 1 }, config)
    expect(other?.meta).toMatchObject({ route: 'other', notice: false, autoReply: true, commands: 'deny', commandDetected: false })
    expect(biliDmTrigger(OWNER, { key: '', ts: 1, fromMe: false, fromUid: OWNER, text: 'x', kind: 1 }, config)).toBeUndefined()
    expect(biliDmTrigger(OWNER, { key: 'k', ts: 1, fromMe: true, fromUid: OWNER, text: 'x', kind: 1 }, config)).toBeUndefined()
    expect(biliDmTrigger(OWNER, { key: 'k', ts: 1, fromMe: false, fromUid: OWNER, text: '  ', kind: 1 }, config)).toBeUndefined()
    expect(biliCommentTrigger({ bv: 'BV', oid: 1, rpid: 0, uname: 'x', mid: '1', text: 't', like: 0, ctime: 1, replied: false, soleMention: false })).toBeUndefined()
    expect(biliCommentTrigger({ bv: 'BV', oid: 1, rpid: 2, uname: 'x', mid: '1', text: '  ', like: 0, ctime: 1, replied: false, soleMention: false })).toBeUndefined()
    expect(biliKind.kind).toBe('bili')
    expect(biliKind.health).toEqual(['bili'])
    expect(biliKind.scope?.({ meta: { channel: 'dm' } }, config)).toEqual({ listened: true, observed: true, row: 'bili' })
    expect(biliKind.policy?.schema.parse({})).toEqual({ allowed: [] })
    expect(biliKind.channel?.link({ kind: 'comment', bv: 'BV1NEW', oid: '200', rpid: '42' }, {})).toEqual({
      url: 'https://www.bilibili.com/video/BV1NEW/#reply42',
      label: { zh: 'B站评论 42（BV1NEW）', en: 'Bilibili comment 42 on BV1NEW' },
    })
    expect(biliKind.channel?.link({ kind: 'dm', uid: OWNER }, {})).toEqual({
      url: `https://message.bilibili.com/#/whisper/mid${OWNER}`,
      label: { zh: 'B站私信 · UID ' + OWNER, en: 'Bilibili DM · UID ' + OWNER },
    })
  })

  it('puts the DM message event id on the Trigger channel so two DMs from one uid get distinct outbound ids', () => {
    const config = CONFIG()
    const first = biliDmTrigger(OWNER, { key: 'k-a', ts: 1797400000, fromMe: false, fromUid: OWNER, text: '第一句', kind: 1 }, config)!
    const second = biliDmTrigger(OWNER, { key: 'k-b', ts: 1797400001, fromMe: false, fromUid: OWNER, text: '第二句', kind: 1 }, config)!
    expect(first.channel).toMatchObject({ address: { kind: 'dm', uid: OWNER, inbound_event_id: `dm:${OWNER}:k-a` } })
    expect(second.channel).toMatchObject({ address: { kind: 'dm', uid: OWNER, inbound_event_id: `dm:${OWNER}:k-b` } })
    // The engine's ack id is ack:<trigger.id> (hashed) — the channel address must carry the message-level inbound
    // id, otherwise both triggers derive the same thread-level 'dm:<uid>' and collide in the Bili Outbox.
    const inboundA = deriveBiliInbound({ id: `ack:${first.id}`, channel: first.channel! })
    const inboundB = deriveBiliInbound({ id: `ack:${second.id}`, channel: second.channel! })
    expect(inboundA).toBe(`dm:${OWNER}:k-a`)
    expect(inboundB).toBe(`dm:${OWNER}:k-b`)
    const idA = biliOutboxRecordId({ purpose: 'auto_dm_reply', channel: { kind: 'dm', uid: OWNER }, text: '收到', inboundEventId: inboundA, replyKind: 'acknowledgement' })
    const idB = biliOutboxRecordId({ purpose: 'auto_dm_reply', channel: { kind: 'dm', uid: OWNER }, text: '收到', inboundEventId: inboundB, replyKind: 'acknowledgement' })
    expect(idA).not.toBe(idB)
    // An engine reply built from ticket.channels[0] may lack inbound_event_id: it must key by its own message id,
    // never by the shared thread id.
    const replyMsg = { id: 'reply:4c4bf84c:abc', channel: { source: 'bili', thread: `bili:dm:${OWNER}`, address: { kind: 'dm', uid: OWNER } } } as never
    expect(deriveBiliInbound(replyMsg)).toBe('reply:4c4bf84c:abc')
  })

  it('first poll seeds both channels; later polls emit only unseen comments and classified DMs with notice/auto-reply routing', async () => {
    const config = CONFIG()
    const state = net()
    state.comments.BV1NEW = [{ rpid: 1, uname: '老评论者', mid: '11', message: '旧评论', ctime: 1000 }]
    state.comments.BV1NEW.push({ rpid: 2, uname: '自评', mid: '999', message: '自己发的', ctime: 1001 })
    state.sessions = [
      { talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1000 } },
      { talker_id: Number(STRANGER), unread_count: 1, last_msg: { timestamp: 1000 } },
    ]
    state.messages[OWNER] = [{ msg_key: 'o-old', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧私信' }) }]
    state.messages[STRANGER] = [{ msg_key: 's-old', timestamp: 1000, sender_uid: Number(STRANGER), content: JSON.stringify({ content: '旧陌生人私信' }) }]
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: state.fetch, sleep: async () => {} }

    const r1 = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    expect(r1.skipped).toBeUndefined()
    expect(r1.comment).toMatchObject({ seeded: true, emitted: 0, fresh: 1 })
    expect(r1.dm).toMatchObject({ seeded: true, emitted: 0, fresh: 2 })
    expect(ctx.receive).not.toHaveBeenCalled()
    expect(ctx.notify).not.toHaveBeenCalled()
    expect(ctx.notifyMain).not.toHaveBeenCalled()
    expect(ctx.state.get('bili:seeded:comment')).toBe(1)
    expect(ctx.state.get('bili:seeded:dm')).toBe(1)

    // Not due yet: 5 seconds later nothing is fetched.
    state.calls.length = 0
    const early = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 5_000 })
    expect(early).toMatchObject({ skipped: 'not-due' })
    expect(state.calls).toEqual([])
    expect(ctx.receive).not.toHaveBeenCalled()

    // DM due at +30s (comment not due until +60s): only DM endpoints are called.
    state.comments.BV1NEW.push({ rpid: 3, uname: '新评论者', mid: '12', message: '新评论', ctime: 2000 })
    state.messages[OWNER] = [
      { msg_key: 'o-new', timestamp: 2001, sender_uid: Number(OWNER), content: JSON.stringify({ content: '帮我看看今天的粉丝数' }) },
      { msg_key: 'o-old', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧私信' }) },
    ]
    state.sessions[0]!.last_msg.timestamp = 2001
    state.messages[STRANGER] = [
      { msg_key: 's-new', timestamp: 2002, sender_uid: Number(STRANGER), content: JSON.stringify({ content: '你好，想问问怎么做' }) },
      { msg_key: 's-old', timestamp: 1000, sender_uid: Number(STRANGER), content: JSON.stringify({ content: '旧陌生人私信' }) },
    ]
    state.sessions[1]!.last_msg.timestamp = 2002
    state.sessions[1]!.unread_count = 1
    state.calls.length = 0
    const r2 = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })
    expect(state.calls.some(call => call.startsWith('comments:'))).toBe(false)
    expect(r2.comment).toBeUndefined()
    expect(r2.dm).toMatchObject({ seeded: false, fresh: 2, emitted: 1, autoReplies: 1, notices: 1 })
    expect(ctx.received.map(t => t.id)).toEqual([key('bili', `dm:${OWNER}:o-new`)])
    expect(ctx.notices.map(n => n.name)).toEqual([`bili:dm:${OWNER}:o-new`])
    expect(ctx.notices[0]!.value).toMatchObject({
      kind: 'bili_dm', from_uid: OWNER, msg_key: 'o-new', route: 'owner', notice: true, auto_reply: false,
      command: { detected: true, risky: false, allowed: true, requires_confirmation: false, awaiting_confirmation: false, confirm_with: null },
    })
    // M3: owner/Azure replies come from the accepted ticket's worker; the Source only auto-replies to other senders.
    expect(ctx.messages.map(m => ({ uid: m.channel.address.uid, purpose: m.channel.address.purpose, kind: m.kind }))).toEqual([
      { uid: STRANGER, purpose: 'auto_dm_reply', kind: 'acknowledgement' },
    ])
    expect(ctx.messages[0]!.channel.address).toMatchObject({ kind: 'dm', inbound_event_id: `dm:${STRANGER}:s-new`, reply_kind: 'acknowledgement' })
    // Stranger: archived + polite auto-reply, never noticed to the main window, never becomes a Trigger.
    expect(ctx.state.get(`bili:inbox:${STRANGER}:s-new`)).toMatchObject({ route: 'other', notice: false, autoReply: true, commands: 'deny' })
    expect(ctx.notices.some(n => String(n.value.from_uid) === STRANGER)).toBe(false)
    expect(ctx.received.some(t => String(t.meta.uid) === STRANGER)).toBe(false)

    // Comment due at +60s: new comment emitted once; own comment already filtered during seeding.
    state.calls.length = 0
    const r3 = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 60_000 })
    expect(r3.comment).toMatchObject({ seeded: false, fresh: 1, emitted: 1 })
    expect(r3.dm).toMatchObject({ fresh: 0, emitted: 0 })
    expect(ctx.received.filter(t => t.source === 'bili' && String(t.meta.channel) === 'comment').map(t => t.id)).toEqual([key('bili', 'comment:BV1NEW:3')])

    // Replay of the same remote snapshot: seen dedupes everything.
    state.sessions[0]!.unread_count = 1
    state.sessions[1]!.unread_count = 1
    const beforeReceive = ctx.receive.mock.calls.length
    const beforeNotify = ctx.notify.mock.calls.length
    const beforeNotices = ctx.notifyMain.mock.calls.length
    const r4 = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 120_000 })
    expect(r4.comment).toMatchObject({ fresh: 0, emitted: 0 })
    expect(r4.dm).toMatchObject({ fresh: 0, emitted: 0 })
    expect(ctx.receive.mock.calls.length).toBe(beforeReceive)
    expect(ctx.notify.mock.calls.length).toBe(beforeNotify)
    expect(ctx.notifyMain.mock.calls.length).toBe(beforeNotices)
  })

  it('unions legacy bili-comments / bili-dm seen keys and cursor so old events are not replayed and new ones still emit', async () => {
    const config = CONFIG()
    const state = net()
    state.comments.BV1NEW = [{ rpid: 1, uname: 'a', mid: '2', message: '旧评论', ctime: 1000 }]
    state.sessions = [{ talker_id: Number(OWNER), unread_count: 1, last_msg: { timestamp: 1000 } }]
    state.messages[OWNER] = [{ msg_key: 'k1', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧私信' }) }]
    const ctx = fakeCtx()
    ctx.map.set('bili-comments:seeded', 1)
    ctx.map.set('bili-dm:seeded', 1)
    ctx.map.set('bili-comments:seen:BV1NEW:1', 1)
    ctx.map.set('bili-dm:seen:' + OWNER + ':k1', 1)
    const deps: BiliPollDeps = { credential: CRED, fetch: state.fetch, sleep: async () => {} }
    const r = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    expect(r.comment).toMatchObject({ seeded: true, fresh: 0, emitted: 0 })
    expect(r.dm).toMatchObject({ seeded: true, fresh: 0, emitted: 0 })
    expect(ctx.receive).not.toHaveBeenCalled()
    expect(ctx.state.get('bili:seen:comment:BV1NEW:1')).toBe(1)
    expect(ctx.state.get('bili:seen:dm:' + OWNER + ':k1')).toBe(1)
    expect(ctx.state.get('bili:seeded:comment')).toBe(1)
    expect(ctx.state.get('bili:seeded:dm')).toBe(1)
    // A genuinely new message still emits after migration.
    state.messages[OWNER] = [
      { msg_key: 'k2', timestamp: 2000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '新私信' }) },
      { msg_key: 'k1', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧私信' }) },
    ]
    state.sessions[0]!.last_msg.timestamp = 2000
    const r2 = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })
    expect(r2.dm).toMatchObject({ fresh: 1, emitted: 1 })
    expect(ctx.received.map(t => t.id)).toEqual([key('bili', `dm:${OWNER}:k2`)])
  })

  it('first poll of the unified source always seeds unseen backlog even when legacy seeded markers exist', async () => {
    // Regression for the 2026-12-20 switch incident: legacy `bili-dm:seeded` existed, but the 4 old owner DMs
    // (12-18 13:58–14:06) arrived after the old watcher had stopped and were never seen; the unified source
    // must treat them as backlog on its first poll (mark seen, no Trigger, no notice, no auto-reply).
    const config = CONFIG()
    const state = net()
    state.sessions = [{ talker_id: Number(OWNER), unread_count: 1, last_msg: { timestamp: 2000 } }]
    state.messages[OWNER] = [
      { msg_key: 'k-late', timestamp: 2000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '道歉有什么用！' }) },
      { msg_key: 'k-old', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '更早的旧私信' }) },
    ]
    const ctx = fakeCtx()
    ctx.map.set('bili-comments:seeded', 1)
    ctx.map.set('bili-dm:seeded', 1)
    ctx.map.set('bili-dm:seen:' + OWNER + ':k-old', 1)
    const deps: BiliPollDeps = { credential: CRED, fetch: state.fetch, sleep: async () => {} }
    const r = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    expect(r.dm).toMatchObject({ seeded: true, emitted: 0, autoReplies: 0, notices: 0 })
    expect(ctx.receive).not.toHaveBeenCalled()
    expect(ctx.notify).not.toHaveBeenCalled()
    expect(ctx.notifyMain).not.toHaveBeenCalled()
    expect(ctx.state.get('bili:seen:dm:' + OWNER + ':k-late')).toBe(1)
    expect(ctx.state.get('bili:seeded:dm')).toBe(1)

    state.messages[OWNER] = [
      { msg_key: 'k-new', timestamp: 3000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '切换后新来的私信' }) },
      ...state.messages[OWNER],
    ]
    state.sessions[0]!.last_msg.timestamp = 3000
    const r2 = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })
    expect(r2.dm).toMatchObject({ seeded: false, emitted: 1, autoReplies: 0, notices: 1 })
    expect(ctx.received.map(t => t.id)).toEqual([key('bili', `dm:${OWNER}:k-new`)])
    expect(ctx.messages).toEqual([])
  })

  it('412 stops the tick, enters shared exponential cooldown, suspends all B站 requests, and resumes only after a successful read probe', async () => {
    const config = CONFIG()
    const state = net()
    state.comments.BV1NEW = [{ rpid: 1, uname: 'a', mid: '2', message: '旧', ctime: 1000 }]
    state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1000 } }]
    state.messages[OWNER] = [{ msg_key: 'k1', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧' }) }]
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: state.fetch, sleep: async () => {} }
    await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    state.commentStatus = 412
    state.calls.length = 0
    await expect(pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 61_000 })).rejects.toThrow(/412/)
    const cd = cooldownState(ctx.state, T0 + 61_000)
    expect(cd).toMatchObject({ active: true, streak: 1 })
    expect(cd.until).toBe(T0 + 61_000 + 600_000)
    expect(state.calls).toContain('comments:BV1NEW')
    // During cooldown neither channel touches B站.
    state.calls.length = 0
    state.commentStatus = 200
    const skipped = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 61_000 + 1000 })
    expect(skipped).toMatchObject({ skipped: 'cooldown', cooldownUntil: cd.until })
    expect(state.calls).toEqual([])
    // Cooldown expired: first request is the lightweight nav probe; success clears cooldown and polling resumes.
    state.navStatus = 200
    const resumed = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => cd.until + 1 })
    expect(state.calls[0]).toBe('nav')
    expect(resumed.skipped).toBeUndefined()
    expect(cooldownState(ctx.state, cd.until + 1)).toMatchObject({ active: false, streak: 0 })
    // A second 412 during probe escalates the cooldown and makes no channel request.
    ctx.state.set(BILI_COOLDOWN_KEY, { until: T0 + 2_000, streak: 1, updated_at: new Date(T0).toISOString() })
    state.navStatus = 412
    state.calls.length = 0
    await expect(pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 3_000 })).rejects.toThrow(/412/)
    expect(state.calls).toEqual(['nav'])
    expect(cooldownState(ctx.state, T0 + 3_000)).toMatchObject({ active: true, streak: 2 })
    expect(cooldownState(ctx.state, T0 + 3_000).until).toBe(T0 + 3_000 + 1_200_000)
    expect(isBiliRisk(new Error('B站 412 风控'))).toBe(true)
  })

  it('reports error then recovers to ready in the single loop with injectable wait', async () => {
    const state = net()
    state.sessions = []
    let round = 0
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      round += 1
      if (round === 1) throw new Error('network down')
      return state.fetch(input, init)
    })
    const reports: Array<{ entry: string; value: { state: string; detail?: string } }> = []
    const waits: number[] = []
    const controller = new AbortController()
    const source = {
      ready: Promise.resolve(), config: () => CONFIG(), state: fakeCtx().state,
      receive: vi.fn(), notify: vi.fn(), notifyMain: vi.fn(),
      report: (entry: string, value: { state: string; detail?: string }) => { reports.push({ entry, value }) },
    } as unknown as Parameters<typeof runBiliLoop>[0]
    const wait = async (ms: number, _signal: AbortSignal) => { waits.push(ms); if (waits.length >= 2) controller.abort() }
    await runBiliLoop(source, controller.signal, { wait, deps: { credential: CRED, fetch: fetchImpl as unknown as typeof fetch, sleep: async () => {}, now: () => T0 } })
    expect(round).toBeGreaterThanOrEqual(2)
    expect(reports.map(r => r.entry)).toEqual(['bili', 'bili'])
    expect(reports[0]!.value.state).toBe('error')
    expect(reports[0]!.value.detail).toContain('network down')
    expect(reports[1]!.value.state).toBe('ready')
    expect(waits.every(ms => ms >= 1000)).toBe(true)
  })

  type RawDm = { msg_key: string; msg_seqno?: number; timestamp: number; sender_uid: number; content: string }
  type RawComment = { rpid: number; uname: string; mid: string; message: string; ctime: number }

  /** Pagination-aware fake of the B站 read APIs: real size/pn/end_seqno slicing, with switches to simulate a broken server. */
  function ingressNet() {
    const state = {
      sessions: [] as Array<{ talker_id: number; unread_count: number; last_msg: { timestamp: number } }>,
      messages: {} as Record<string, RawDm[]>,
      comments: {} as Record<string, RawComment[]>,
      calls: [] as string[],
      dmPagingBroken: false,
      commentPagingBroken: false,
    }
    const oidToBv: Record<string, string> = { '100': 'BV1OLD', '200': 'BV1NEW' }
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
      const path = url.pathname
      if (path === '/session_svr/v1/session_svr/get_sessions') {
        state.calls.push('sessions')
        return json({ code: 0, data: { session_list: state.sessions } })
      }
      if (path === '/svr_sync/v1/svr_sync/fetch_session_msgs') {
        const uid = url.searchParams.get('talker_id') ?? ''
        const size = Number(url.searchParams.get('size') ?? 10)
        const end = Number(url.searchParams.get('end_seqno') ?? 0)
        state.calls.push(`dm:${uid}:${end}:${size}`)
        let list = [...(state.messages[uid] ?? [])].sort((a, b) => (b.msg_seqno ?? b.timestamp) - (a.msg_seqno ?? a.timestamp))
        if (end > 0 && !state.dmPagingBroken) list = list.filter(m => (m.msg_seqno ?? m.timestamp) < end)
        const page = list.slice(0, size)
        return json({ code: 0, data: {
          messages: page,
          has_more: list.length > size ? 1 : 0,
          min_seqno: page.length && page.every(m => m.msg_seqno !== undefined) ? Math.min(...page.map(m => m.msg_seqno!)) : 0,
          max_seqno: page.length && page.every(m => m.msg_seqno !== undefined) ? Math.max(...page.map(m => m.msg_seqno!)) : 0,
        } })
      }
      if (path === '/x/v2/reply') {
        const bv = oidToBv[url.searchParams.get('oid') ?? ''] ?? ''
        const ps = Number(url.searchParams.get('ps') ?? 10)
        const pn = Number(url.searchParams.get('pn') ?? 1)
        state.calls.push(`comments:${bv}:${pn}:${ps}`)
        const all = state.comments[bv] ?? []
        // Broken server: always only the newest 10, ignoring both pn and a larger ps.
        const list = state.commentPagingBroken ? all.slice(0, 10) : all.slice((pn - 1) * ps, pn * ps)
        return json({ code: 0, data: {
          replies: list.map(r => ({ rpid: r.rpid, ctime: r.ctime, like: 0, replies: [], member: { uname: r.uname, mid: Number(r.mid) }, content: { message: r.message } })),
          page: { num: pn, size: ps, count: all.length },
        } })
      }
      if (path === '/x/web-interface/nav') {
        return json({ code: 0, data: { wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        } } })
      }
      if (path === '/x/v2/reply/add' || path === '/web_im/v1/web_im/send_msg') return json({ code: 0, data: { rpid: 1, msg_key: 'mk' } })
      throw new Error('unexpected request ' + path)
    })
    return { state, fetch: fetchImpl as unknown as typeof fetch }
  }

  const dmRow = (key: string, seqno: number, timestamp: number, text: string, sender = OWNER): RawDm => ({
    msg_key: key, msg_seqno: seqno, timestamp, sender_uid: Number(sender), content: JSON.stringify({ content: text }),
  })
  const commentRow = (rpid: number, ctime: number, message: string): RawComment => ({ rpid, ctime, uname: `u${rpid}`, mid: String(1000 + rpid), message })

  it('catches up all 12 DMs across pages after seed even when the session is already read (unread=0)', async () => {
    const config = CONFIG()
    const net = ingressNet()
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1000 } }]
    net.state.messages[OWNER] = [dmRow('base', 1, 1000, '旧私信')]
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: net.fetch, sleep: async () => {} }
    const seed = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    expect(seed.dm).toMatchObject({ seeded: true, emitted: 0, fresh: 1 })

    const newRows = Array.from({ length: 12 }, (_, i) => dmRow(`m${12 - i}`, 13 - i, 1012 - i, `新私信${12 - i}`))
    net.state.messages[OWNER] = [...newRows, ...net.state.messages[OWNER]!]
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1012 } }]
    const r = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })
    expect(r.dm).toMatchObject({ seeded: false, emitted: 12, fresh: 12, notices: 12 })
    expect(ctx.received.map(t => String(t.meta.key))).toEqual(Array.from({ length: 12 }, (_, i) => `m${i + 1}`))
    expect(ctx.state.get(`bili:cursor:dm:${OWNER}`)).toBe(1012)
    expect(net.state.calls.filter(c => c.startsWith('dm:'))).toEqual(['dm:' + OWNER + ':0:10', 'dm:' + OWNER + ':0:10', 'dm:' + OWNER + ':4:10'])
  })

  it('catches up 12 DMs by growing the page window when the API omits msg_seqno', async () => {
    const config = CONFIG()
    const net = ingressNet()
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1000 } }]
    net.state.messages[OWNER] = [{ msg_key: 'base', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧私信' }) } as RawDm]
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: net.fetch, sleep: async () => {} }
    await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    net.state.messages[OWNER] = [
      ...Array.from({ length: 12 }, (_, i) => ({ msg_key: `n${12 - i}`, timestamp: 1012 - i, sender_uid: Number(OWNER), content: JSON.stringify({ content: `无序号${12 - i}` }) } as RawDm)),
      ...net.state.messages[OWNER]!,
    ]
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1012 } }]
    const r = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })
    expect(r.dm).toMatchObject({ seeded: false, emitted: 12, fresh: 12 })
    expect(ctx.received.map(t => String(t.meta.key))).toEqual(Array.from({ length: 12 }, (_, i) => `n${i + 1}`))
    expect(net.state.calls.filter(c => c.startsWith('dm:'))).toEqual(['dm:' + OWNER + ':0:10', 'dm:' + OWNER + ':0:10', 'dm:' + OWNER + ':0:20'])
  })

  it('fetches a read session (unread=0, lastTs changed) for other senders too instead of skipping it forever', async () => {
    const config = CONFIG()
    const net = ingressNet()
    net.state.sessions = [{ talker_id: Number(STRANGER), unread_count: 0, last_msg: { timestamp: 1000 } }]
    net.state.messages[STRANGER] = [dmRow('s-old', 1, 1000, '旧陌生人私信', STRANGER)]
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: net.fetch, sleep: async () => {} }
    await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    expect(ctx.state.get(`bili:cursor:dm:${STRANGER}`)).toBe(1000)

    net.state.messages[STRANGER] = [dmRow('s-new', 2, 2000, '你好，想问问怎么做', STRANGER), ...net.state.messages[STRANGER]!]
    net.state.sessions = [{ talker_id: Number(STRANGER), unread_count: 0, last_msg: { timestamp: 2000 } }]
    const r = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })
    expect(r.dm).toMatchObject({ seeded: false, fresh: 1, autoReplies: 1 })
    expect(ctx.state.get(`bili:inbox:${STRANGER}:s-new`)).toMatchObject({ text: '你好，想问问怎么做', route: 'other' })
    expect(ctx.messages).toHaveLength(1)
    expect(ctx.state.get(`bili:cursor:dm:${STRANGER}`)).toBe(2000)
  })

  it('keeps the DM cursor and reports health/gap error when pagination cannot reach the old cursor', async () => {
    const config = CONFIG()
    const net = ingressNet()
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1000 } }]
    net.state.messages[OWNER] = [dmRow('base', 1, 1000, '旧私信')]
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: net.fetch, sleep: async () => {} }
    await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    net.state.messages[OWNER] = [
      ...Array.from({ length: 12 }, (_, i) => dmRow(`m${13 - i}`, 14 - i, 1013 - i, `新私信${13 - i}`)),
      ...net.state.messages[OWNER]!,
    ]
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 12, last_msg: { timestamp: 1013 } }]
    net.state.dmPagingBroken = true
    await expect(pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 30_000 })).rejects.toThrow(/gap|缺口|cursor/i)
    expect(ctx.state.get('bili:cursor:dm:' + OWNER)).toBe(1000)
    expect(ctx.received).toEqual([])
    expect(ctx.state.get(`bili:seen:dm:${OWNER}:m2`)).toBeUndefined()
    expect(ctx.state.get('bili:polledAt:dm')).toBe(T0)
  })

  it('paginates comments beyond the first page after seed instead of skipping older new comments', async () => {
    const config = CONFIG()
    const net = ingressNet()
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: net.fetch, sleep: async () => {} }
    net.state.comments.BV1NEW = [commentRow(1, 1000, '旧评论')]
    const seed = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    expect(seed.comment).toMatchObject({ seeded: true, emitted: 0, fresh: 1 })
    net.state.comments.BV1NEW = [
      ...Array.from({ length: 12 }, (_, i) => commentRow(13 - i, 1012 - i, `新评论${13 - i}`)),
      ...net.state.comments.BV1NEW,
    ]
    const r = await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 60_000 })
    expect(r.comment).toMatchObject({ seeded: false, emitted: 12, fresh: 12 })
    expect(ctx.received.filter(t => t.source === 'bili' && String(t.meta.channel) === 'comment').map(t => String(t.meta.rpid)))
      .toEqual(Array.from({ length: 12 }, (_, i) => String(i + 2)))
  })

  it('keeps the comment cursor and reports gap/health error when comment pagination stalls before reaching the old cursor', async () => {
    const config = CONFIG()
    const net = ingressNet()
    const ctx = fakeCtx()
    const deps: BiliPollDeps = { credential: CRED, fetch: net.fetch, sleep: async () => {} }
    net.state.comments.BV1NEW = [commentRow(1, 1000, '旧评论')]
    await pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 })
    const cursorKey = 'bili:cursor:comment:BV1NEW'
    const before = ctx.state.get(cursorKey)
    expect(before).toBeDefined()
    net.state.comments.BV1NEW = [
      ...Array.from({ length: 12 }, (_, i) => commentRow(14 - i, 1013 - i, `新评论${14 - i}`)),
      ...net.state.comments.BV1NEW,
    ]
    net.state.commentPagingBroken = true
    await expect(pollBiliOnce(ctx.ctx, config, { ...deps, now: () => T0 + 60_000 })).rejects.toThrow(/gap|缺口|cursor/i)
    expect(ctx.state.get(cursorKey)).toEqual(before)
    expect(ctx.received).toEqual([])
    expect(ctx.state.get('bili:seen:comment:BV1NEW:2')).toBeUndefined()
    expect(ctx.state.get('bili:polledAt:comment')).toBe(T0)
  })

  it('reports an ingress gap as the source health error (never ready) and leaves the old cursor untouched', async () => {
    const config = CONFIG()
    const net = ingressNet()
    const ctx = fakeCtx()
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: 1000 } }]
    net.state.messages[OWNER] = [dmRow('base', 1, 1000, '旧私信')]
    await pollBiliOnce(ctx.ctx, config, { credential: CRED, fetch: net.fetch, now: () => T0 })
    net.state.messages[OWNER] = [
      ...Array.from({ length: 12 }, (_, i) => dmRow(`m${13 - i}`, 14 - i, 1013 - i, `新私信${13 - i}`)),
      ...net.state.messages[OWNER]!,
    ]
    net.state.sessions = [{ talker_id: Number(OWNER), unread_count: 12, last_msg: { timestamp: 1013 } }]
    net.state.dmPagingBroken = true
    const reports: Array<{ entry: string; value: { state: string; detail?: string } }> = []
    const controller = new AbortController()
    const source = {
      ready: Promise.resolve(), config: () => config, state: ctx.state, receive: ctx.receive, notify: ctx.notify, notifyMain: ctx.notifyMain,
      report: (entry: string, value: { state: string; detail?: string }) => { reports.push({ entry, value }); controller.abort() },
    } as unknown as Parameters<typeof runBiliLoop>[0]
    await runBiliLoop(source, controller.signal, {
      deps: { credential: CRED, fetch: net.fetch, now: () => T0 + 30_000, sleep: async () => {} }, wait: async () => {},
    })
    expect(reports).toHaveLength(1)
    expect(reports[0]!.entry).toBe('bili')
    expect(reports[0]!.value.state).toBe('error')
    expect(reports[0]!.value.detail).toMatch(/gap|缺口/i)
    expect(reports[0]!.value.detail).toMatch(/cursor/i)
    expect(ctx.state.get(`bili:cursor:dm:${OWNER}`)).toBe(1000)
  })
})

describe('bili control helpers: quota and rate limit', () => {
  it('reserves and releases daily quota per bucket, resets on the next day in Asia/Shanghai', () => {
    const kv = memKv()
    expect(biliDayKey(Date.parse('2026-12-20T23:30:00+08:00'))).toBe('2026-12-20')
    expect(biliDayKey(Date.parse('2026-12-21T00:30:00+08:00'))).toBe('2026-12-21')
    expect(reserveBiliQuota(kv, T0, 'comment', 2, 'a')).toMatchObject({ ok: true, count: 1 })
    expect(reserveBiliQuota(kv, T0, 'comment', 2, 'a')).toMatchObject({ ok: true, count: 1 }) // same id is idempotent
    expect(reserveBiliQuota(kv, T0, 'comment', 2, 'b')).toMatchObject({ ok: true, count: 2 })
    expect(reserveBiliQuota(kv, T0, 'comment', 2, 'c')).toMatchObject({ ok: false, count: 2 })
    releaseBiliQuota(kv, '2026-12-20', 'comment', 'b')
    expect(reserveBiliQuota(kv, T0, 'comment', 2, 'c')).toMatchObject({ ok: true, count: 2 })
    const nextDay = T0 + 24 * 3600_000
    expect(reserveBiliQuota(kv, nextDay, 'comment', 2, 'd')).toMatchObject({ ok: true, count: 1 })
  })

  it('enforces global and per-kind send gaps and stores cooldown with exponential growth', () => {
    const kv = memKv()
    const config = { minSendIntervalMs: 3000, commentSendIntervalMs: 5000, dmSendIntervalMs: 2000 }
    expect(biliRateAllowed(kv, T0, 'comment', config)).toBe(true)
    markBiliRate(kv, T0, 'comment')
    expect(biliRateAllowed(kv, T0 + 1000, 'dm', config)).toBe(false)
    expect(biliRateAllowed(kv, T0 + 3000, 'dm', config)).toBe(true)
    expect(biliRateAllowed(kv, T0 + 3000, 'comment', config)).toBe(false)
    expect(biliRateAllowed(kv, T0 + 5000, 'comment', config)).toBe(true)
    markBiliRate(kv, T0 + 5000, 'dm')
    expect(biliRateAllowed(kv, T0 + 7000, 'comment', config)).toBe(false)
    expect(biliRateAllowed(kv, T0 + 8000, 'comment', config)).toBe(true)

    expect(cooldownState(kv, T0)).toEqual({ active: false, until: 0, streak: 0 })
    const c1 = tripBiliCooldown(kv, T0)
    expect(c1).toMatchObject({ active: true, streak: 1, until: T0 + 600_000 })
    const c2 = tripBiliCooldown(kv, T0 + 1)
    expect(c2).toMatchObject({ active: true, streak: 2, until: T0 + 1 + 1_200_000 })
    const c3 = tripBiliCooldown(kv, T0 + 2)
    expect(c3.until).toBe(T0 + 2 + 2_400_000)
    const c4 = tripBiliCooldown(kv, T0 + 3)
    expect(c4.until).toBe(T0 + 3 + 3_600_000)
    const c5 = tripBiliCooldown(kv, T0 + 4)
    expect(c5.until).toBe(T0 + 4 + 3_600_000)
    clearBiliCooldown(kv)
    expect(cooldownState(kv, T0 + 5)).toMatchObject({ active: false, streak: 0 })
  })
})

describe('Bili Outbox: one queue, idempotency, quota, cooldown, rate limit, unknown', () => {
  let dir = ''
  let current = T0
  let router: ReturnType<typeof makeRouter>
  let h: ReturnType<typeof harness>

  type SendCall = { kind: 'comment' | 'dm' | 'nav'; text?: string; url?: string }
  function makeRouter() {
    const calls: SendCall[] = []
    const state = { navStatus: 200, commentStatus: 200, dmStatus: 200, timeoutNext: false, refuseNext: false, networkStatus: 200 }
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
      const path = url.pathname
      if (state.refuseNext) {
        state.refuseNext = false
        throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      }
      if (state.timeoutNext && (path === '/x/v2/reply/add' || path === '/web_im/v1/web_im/send_msg')) {
        state.timeoutNext = false
        calls.push({ kind: path === '/x/v2/reply/add' ? 'comment' : 'dm' })
        const error = new Error('aborted'); error.name = 'AbortError'; throw error
      }
      if (path === '/x/web-interface/nav') {
        calls.push({ kind: 'nav' })
        if (state.navStatus === 412) return json({}, 412)
        return json({ code: 0, data: { wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        } } })
      }
      if (path === '/x/v2/reply/add') {
        calls.push({ kind: 'comment', text: String((init?.body as URLSearchParams)?.get('message') ?? '') })
        if (state.commentStatus === 412) return json({}, 412)
        if (state.commentStatus !== 200) return json({ code: -101, message: '账号未登录' }, state.commentStatus)
        return json({ code: 0, data: { rpid: 999 } })
      }
      if (path === '/web_im/v1/web_im/send_msg') {
        calls.push({ kind: 'dm' })
        if (state.dmStatus === 412) return json({}, 412)
        return json({ code: 0, data: { msg_key: 'mk-new' } })
      }
      throw new Error('unexpected request ' + url.origin + path)
    })
    return { state, calls, fetch: fetchImpl as unknown as typeof fetch }
  }

  function harness(configOver: Partial<Record<string, unknown>> = {}) {
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const board = new HealthBoard()
    const effects = new Effects(store, board)
    const sources = new SourceRegistry(() => store.settings(), board)
    sources.register(biliKind)
    const verifiedCred = join(dir, 'cred.json')
    writeFileSync(verifiedCred, JSON.stringify(CRED), 'utf8')
    const config = BiliConfigSchema.parse({
      credentialFile: verifiedCred, videosFile: join(dir, 'videos.json'), minSendIntervalMs: 0, commentSendIntervalMs: 0, dmSendIntervalMs: 0,
      ...configOver,
    })
    store.saveSettings(SettingsSchema.parse({ sources: { bili: { enabled: true, config } }, policy: { sources: { bili: { allowed: [] } } } }))
    const paused = () => false
    const bili = new BiliOutbox({
      store, effects, paused, fetch: router.fetch,
      config: () => { const instance = sources.instance<BiliConfig>('bili'); return instance?.enabled ? instance.config : undefined },
    })
    const outbox = new Outbox({ store, effects, sources, commands: {} as Commands, paused, bili })
    effects.start()
    return { store, effects, sources, bili, outbox, config }
  }

  const commentMsg = (id: string, text: string, ticketId = 't1', rpid = '42'): OutboundMessage => ({
    id, kind: 'reply', text, ticketId,
    channel: { source: 'bili', thread: `bili:comment:BV1NEW:${rpid}`, address: { kind: 'comment', bv: 'BV1NEW', oid: '200', rpid } },
  })
  const dmMsg = (id: string, text: string, uid = OWNER, kind: OutboundMessage['kind'] = 'reply'): OutboundMessage => ({
    id, kind, text,
    channel: { source: 'bili', thread: `bili:dm:${uid}`, address: { kind: 'dm', uid } },
  })
  const at = async (ms: number, action?: () => Promise<void> | void) => {
    current += ms
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    try { if (action) await action(); await h.outbox.sent() } finally { vi.useRealTimers() }
  }
  const drive = async (action?: () => Promise<void> | void) => {
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    try { if (action) await action(); await h.outbox.sent() } finally { vi.useRealTimers() }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bili-out-'))
    // `at()`/`drive()` restore real timers between calls, so `enqueue` outside them stamps `due` with the real
    // Date.now(). Starting the fake clock at a fixed past time made every later row "not due yet" (tests flaked once
    // wall time passed T0). Start at max(T0, now) + 1 min so real-clock `due` stamps are always <= the fake now.
    current = Math.max(T0, Date.now()) + 60_000
    router = makeRouter()
    clearWbiCache()
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    h = harness()
  })
  afterEach(() => {
    vi.useRealTimers()
    clearWbiCache()
    try { h.store.close() } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true })
  })

  it('dedupes comment replies by sha256(ticket_id + inbound_event_id + reply_kind) and owner manual replies by client_request_id', async () => {
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:42:第一条', '第一条回复', 't1', '42'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['第一条回复'])
    const first = h.bili.receipt('reply:bili:comment:BV1NEW:42:第一条')!
    expect(first).toMatchObject({ purpose: 'auto_comment_reply', status: 'sent', delivery: 'sent', attempts: 1 })
    expect(first.remoteReceipt?.at).toBeTruthy()
    // Same ticket + inbound + reply kind with different text/id: idempotent replay, no second send.
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:42:换了一句', '换了一句', 't1', '42'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(1)
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:42:换了一句')?.id).toBe(first.id)
    expect(h.outbox.status('reply:bili:comment:BV1NEW:42:换了一句')).toBe('sent')
    // Ack (different reply kind) to the same comment is allowed once.
    h.outbox.send({ ...commentMsg('ack:bili:comment:BV1NEW:42', '收到，我看看。', 't1', '42'), kind: 'acknowledgement' })
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['第一条回复', '收到，我看看。'])
    // Another ticket/inbound is a distinct record.
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:43:第二条', '第二条回复', 't2', '43'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(3)

    // Owner manual reply: client_request_id replay returns the same record and sends once.
    vi.useRealTimers()
    const manual1 = h.bili.enqueueOwnerReply({ clientRequestId: 'req-20261220-1', uid: OWNER, text: '人工回复：在的～' })
    const manual2 = h.bili.enqueueOwnerReply({ clientRequestId: 'req-20261220-1', uid: OWNER, text: '人工回复：重复提交' })
    expect(manual2.id).toBe(manual1.id)
    await drive()
    expect(router.calls.filter(c => c.kind === 'dm')).toEqual([{ kind: 'dm' }])
    expect(h.bili.receipt(manual1.id)).toMatchObject({ purpose: 'owner_reply', status: 'sent', delivery: 'sent' })
  })

  it('collapses source auto-ack and engine acknowledgement for the same inbound DM; a substantive reply is distinct', async () => {
    // Source-side polite auto ack.
    h.outbox.send({
      id: `bili:auto-dm:${OWNER}:k1`, kind: 'acknowledgement', text: '看到啦～',
      channel: { source: 'bili', thread: `bili:dm:${OWNER}`, address: {
        kind: 'dm', uid: OWNER, purpose: 'auto_dm_reply', inbound_event_id: `dm:${OWNER}:k1`, reply_kind: 'acknowledgement',
      } },
    })
    await drive()
    // Engine acknowledgement for the same inbound (deterministic id ack:<triggerId>).
    h.outbox.send(dmMsg(`ack:bili:dm:${OWNER}:k1`, '收到，我看看～', OWNER, 'acknowledgement'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'dm')).toHaveLength(1)
    expect(h.bili.receipt(`ack:bili:dm:${OWNER}:k1`)?.id).toBe(h.bili.receipt(`bili:auto-dm:${OWNER}:k1`)?.id)
    // A substantive worker reply for the same inbound is a separate reply_kind and goes out once.
    h.outbox.send(dmMsg(`reply:bili:dm:${OWNER}:k1:粉丝数是 12`, '粉丝数是 12', OWNER, 'reply'))
    h.outbox.send(dmMsg(`reply:bili:dm:${OWNER}:k1:重复文本`, '重复文本', OWNER, 'reply'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'dm')).toHaveLength(2)
  })

  it('marks timeouts/ambiguous network failures as unknown and never resends them automatically', async () => {
    router.state.timeoutNext = true
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:42:超时', '超时回复', 't1', '42'))
    await drive()
    const timeout = h.bili.receipt('reply:bili:comment:BV1NEW:42:超时')!
    expect(timeout).toMatchObject({ status: 'dropped', delivery: 'unknown', attempts: 1 })
    expect(timeout.dropped?.reason).toBe('channelGone')
    expect(timeout.lastError).toMatch(/超时/)
    // Quota stays reserved for an unknown outcome (it may have been delivered) and the detailed receipt resolves
    // through the outbound message id so callers can tell unknown apart from a retryable failure.
    expect(timeout.quotaReserved).toBe(true)
    expect(biliQuotaCount(h.store as unknown as BiliKv, biliDayKey(current), 'comment')).toBe(1)
    expect(h.store.replyReceipt('reply:bili:comment:BV1NEW:42:超时')).toMatchObject({
      status: 'dropped', delivery: 'unknown', lastError: expect.stringMatching(/超时/),
    })
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(1)
    // Advancing well past every retry window never re-attempts.
    for (let i = 0; i < 3; i++) await at(300_000)
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(1)
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:42:超时')?.delivery).toBe('unknown')

    // (A socket hang-up after the request may have been sent is classified unknown by the transport as well.)
  })

  it('on 412 keeps the record pending with its quota reserved, trips the shared cooldown, holds other Bili records with zero requests, then probes and sends both after expiry', async () => {
    router.state.commentStatus = 412
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:42:被412', '被风控', 't1', '42'))
    await drive()
    const first = h.bili.receipt('reply:bili:comment:BV1NEW:42:被412')!
    // 412 is a risk-control rejection ("not sent") recoverable after cooldown: never a terminal dropped/gone receipt.
    expect(first).toMatchObject({ status: 'pending', delivery: 'queued', attempts: 1, quotaReserved: true })
    expect(first.lastError).toMatch(/412/)
    expect(first.dropped).toBeUndefined()
    expect(biliQuotaCount(h.store as unknown as BiliKv, biliDayKey(current), 'comment')).toBe(1)
    const cd = cooldownState(h.store, current)
    expect(cd).toMatchObject({ active: true, streak: 1 })
    expect(cd.until).toBe(current + 600_000)
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(1)

    // Another Bili record queued during cooldown performs zero requests.
    router.state.commentStatus = 200
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:43:排队', '排队回复', 't2', '43'))
    router.calls.length = 0
    await drive()
    expect(router.calls).toEqual([])
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:43:排队')).toMatchObject({ status: 'pending', delivery: 'queued', attempts: 0 })

    // Still before cooldown expiry: still zero requests.
    await at(300_000)
    expect(router.calls).toEqual([])

    // After cooldown expiry: first call is the lightweight nav probe, then both pending sends go out once, in queue order.
    await at(300_001)
    expect(router.calls[0]).toEqual({ kind: 'nav' })
    expect(router.calls.filter(c => c.kind === 'comment')).toEqual([{ kind: 'comment', text: '被风控' }, { kind: 'comment', text: '排队回复' }])
    expect(cooldownState(h.store, current)).toMatchObject({ active: false, streak: 0 })
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:42:被412')).toMatchObject({ status: 'sent', delivery: 'sent', attempts: 2, quotaReserved: true })
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:42:被412')?.lastError).toBeUndefined()
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:43:排队')).toMatchObject({ status: 'sent', delivery: 'sent', attempts: 1 })
  })

  it('reserves quota before sending, keeps the 11th comment in backlog with zero requests, and promotes it after the day resets', async () => {
    vi.useRealTimers()
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'bili-out-'))
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    h = harness({ commentReplyPerDay: 2, minSendIntervalMs: 0, commentSendIntervalMs: 0 })
    const ids = ['1', '2', '3'].map(n => `reply:bili:comment:BV1NEW:${n}:回复${n}`)
    ids.forEach((id, i) => h.outbox.send(commentMsg(id, `回复${i + 1}`, `t${i + 1}`, String(i + 1))))
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['回复1', '回复2'])
    const third = h.bili.receipt(ids[2]!)
    expect(third).toMatchObject({ status: 'pending', delivery: 'backlog', backlog: true, attempts: 0 })
    expect(third?.backlogReason).toBe('quota')
    // Next day: the overdue backlog promotes itself on the clock (no manual promoteBacklog) and sends once.
    await at(24 * 3600_000)
    expect(h.bili.receipt(ids[2]!)).toMatchObject({ status: 'sent', delivery: 'sent', attempts: 1 })
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['回复1', '回复2', '回复3'])
  })

  it('does not let a blocked first backlog row stop promotion of a later row in another bucket', async () => {
    vi.useRealTimers()
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'bili-out-'))
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    h = harness({ commentReplyPerDay: 1, dmReplyPerDay: 10, dutyDmPerDay: 0, minSendIntervalMs: 0, commentSendIntervalMs: 0, dmSendIntervalMs: 0 })
    // Use today's only comment slot.
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:1:A', 'A', 't1', '1'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['A'])
    // Row order in the backlog: a permanently blocked duty_dm (limit 0) first, then a quota-blocked comment.
    const duty = h.bili.enqueue({ purpose: 'duty_dm', channel: { kind: 'dm', uid: OWNER }, text: 'duty' })
    const blocked = h.bili.enqueue({
      purpose: 'auto_comment_reply', channel: { kind: 'comment', bv: 'BV1NEW', oid: '200', rpid: '2' },
      text: 'B', ticketId: 't2', inboundEventId: 'comment:BV1NEW:2', replyKind: 'reply',
    })
    expect(duty).toMatchObject({ status: 'pending', delivery: 'backlog', backlog: true })
    expect(blocked).toMatchObject({ status: 'pending', delivery: 'backlog', backlog: true })
    // Raise the comment allowance, then enqueue an unrelated DM: its enqueue path must promote B past the blocked duty row.
    const settings = h.store.settings()
    h.store.saveSettings({ ...settings, sources: { ...settings.sources, bili: { enabled: true, config: { ...h.config, commentReplyPerDay: 2 } } } })
    h.outbox.send(dmMsg(`reply:bili:dm:${OWNER}:prompt`, '触发提升'))
    await drive()
    expect(h.bili.receipt(blocked.id)).toMatchObject({ status: 'sent', delivery: 'sent' })
    expect(h.bili.receipt(duty.id)).toMatchObject({ status: 'pending', delivery: 'backlog', backlog: true })
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['A', 'B'])
  })

  it('releases quota when a send is gone or fails, so failures never consume the daily allowance', async () => {
    vi.useRealTimers()
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'bili-out-'))
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    h = harness({ commentReplyPerDay: 1, minSendIntervalMs: 0, commentSendIntervalMs: 0 })
    router.state.commentStatus = 400 // business error → terminal gone
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:1:坏', '坏', 't1', '1'))
    await drive()
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:1:坏')).toMatchObject({ status: 'dropped', delivery: 'gone' })
    router.state.commentStatus = 200
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:2:好', '好', 't2', '2'))
    await drive()
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:2:好')).toMatchObject({ status: 'sent', delivery: 'sent', attempts: 1 })
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(2)
  })

  it('rate-limits sequential sends: a second record waits for the gap instead of sending concurrently', async () => {
    vi.useRealTimers()
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'bili-out-'))
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    h = harness({ commentReplyPerDay: 10, minSendIntervalMs: 3000, commentSendIntervalMs: 5000, dmSendIntervalMs: 2000 })
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:1:一', '一', 't1', '1'))
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:2:二', '二', 't2', '2'))
    await drive()
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['一'])
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:2:二')).toMatchObject({ status: 'pending', delivery: 'queued', attempts: 0 })
    await at(3000)
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['一'])
    await at(3000)
    expect(router.calls.filter(c => c.kind === 'comment').map(c => c.text)).toEqual(['一', '二'])
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:2:二')).toMatchObject({ status: 'sent', delivery: 'sent', attempts: 1 })
  })

  it('retries only a definite pre-send failure a limited number of times and settles failed afterwards', async () => {
    vi.useRealTimers()
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'bili-out-'))
    vi.useFakeTimers({ toFake: ['Date'], now: current })
    h = harness({ commentReplyPerDay: 10, minSendIntervalMs: 0, commentSendIntervalMs: 0, maxSendAttempts: 2 })
    router.state.refuseNext = true
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:1:重试', '重试', 't1', '1'))
    await drive()
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:1:重试')).toMatchObject({ status: 'pending', delivery: 'queued', attempts: 1 })
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:1:重试')?.lastError).toMatch(/ECONNREFUSED|fetch failed/)
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(0)
    // Retry after the reply effect's 5 s base delay succeeds.
    await at(5000)
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:1:重试')).toMatchObject({ status: 'sent', delivery: 'sent', attempts: 2 })
    expect(router.calls.filter(c => c.kind === 'comment')).toHaveLength(1)

    router.state.refuseNext = true
    h.outbox.send(commentMsg('reply:bili:comment:BV1NEW:2:一直拒', '一直拒', 't2', '2'))
    await drive()
    router.state.refuseNext = true
    await at(5000)
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:2:一直拒')).toMatchObject({ status: 'dropped', delivery: 'failed', attempts: 2 })
    await at(600_000)
    expect(h.bili.receipt('reply:bili:comment:BV1NEW:2:一直拒')?.attempts).toBe(2)
  })
})

describe('Runtime wiring: bili Source -> unified Outbox -> main-window notice', () => {
  it('delivers a source auto-reply through Runtime.biliOutbox and enqueues the owner DM notice effect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bili-runtime-'))
    const credFile = join(dir, 'cred.json')
    const videosFile = join(dir, 'videos.json')
    writeFileSync(credFile, JSON.stringify(CRED), 'utf8')
    writeFileSync(videosFile, '[]', 'utf8')
    const messages: Record<string, unknown[]> = {}
    const calls: string[] = []
    let sessionLastTs = 1000
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
      if (url.pathname === '/session_svr/v1/session_svr/get_sessions') {
        calls.push('sessions')
        return json({ code: 0, data: { session_list: [{ talker_id: Number(OWNER), unread_count: 0, last_msg: { timestamp: sessionLastTs } }] } })
      }
      if (url.pathname === '/svr_sync/v1/svr_sync/fetch_session_msgs') {
        calls.push('messages')
        return json({ code: 0, data: { messages: messages[OWNER] ?? [] } })
      }
      if (url.pathname === '/x/web-interface/nav') {
        calls.push('nav')
        return json({ code: 0, data: { wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        } } })
      }
      if (url.pathname === '/web_im/v1/web_im/send_msg') {
        calls.push('send:' + String(new URLSearchParams(String(init?.body)).get('msg[content]')))
        return json({ code: 0, data: { msg_key: 'mk' } })
      }
      throw new Error('unexpected ' + url.pathname)
    })
    vi.stubGlobal('fetch', fakeFetch)
    clearWbiCache()
    let h: Awaited<ReturnType<typeof startRuntime>> | undefined
    try {
      h = await startRuntime()
      h.runtime.sources.register(biliKind)
      const settings = h.runtime.store.settings()
      h.runtime.store.saveSettings({
        ...settings, eval: { ...settings.eval, mode: 'off' },
        sources: { ...settings.sources, bili: { enabled: true, config: {
          credentialFile: credFile, videosFile, dmPollSeconds: 30, commentPollSeconds: 60,
          minSendIntervalMs: 0, commentSendIntervalMs: 0, dmSendIntervalMs: 0,
        } } },
      })
      const source = h.runtime.context(biliKind) as unknown as BiliPollContext
      const config = (h.runtime.sources.instance<BiliConfig>('bili'))!.config
      const deps = { credential: CRED, fetch: fakeFetch as unknown as typeof fetch, sleep: async () => {} }
      const now = Date.now()
      messages[OWNER] = [{ msg_key: 'old', timestamp: 1000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '旧私信' }) }]
      await pollBiliOnce(source, config, { ...deps, now: () => now })
      // Force the DM channel due again and add a new owner message.
      source.state.set('bili:polledAt:dm' as never, (now - 31_000) as never)
      sessionLastTs = 2000
      messages[OWNER] = [
        { msg_key: 'k-new', timestamp: 2000, sender_uid: Number(OWNER), content: JSON.stringify({ content: '在吗' }) },
        ...messages[OWNER],
      ]
      const before = calls.length
      await pollBiliOnce(source, config, { ...deps, now: () => now })
      expect(calls.slice(before)).toContain('sessions')
      // M3: no Source template ack for the owner; their reply comes from the accepted ticket's worker.
      await h.runtime.sendReplies()
      await h.runtime.effects.idle('notice')
      expect(h.runtime.effects.pending('notice', `bili:dm:${OWNER}:k-new`)).toBe(false)
      expect(h.runtime.biliOutbox.receipt(`bili:auto-dm:${OWNER}:k-new`)).toBeUndefined()
      expect(h.runtime.outbox.status(`bili:auto-dm:${OWNER}:k-new`)).toBeUndefined()
      expect(calls.filter(call => call.startsWith('send:'))).toHaveLength(0)
      // Owner DM notice went through the existing durable notice effect and was injected into the main Session.
      const mainAgent = h.agents.get(h.runtime.orchestratorSessionId) as unknown as { inject: { mock: { calls: unknown[][] } } } | undefined
      expect(JSON.stringify(mainAgent?.inject.mock.calls ?? [])).toContain('bili_dm')
      expect(JSON.stringify(mainAgent?.inject.mock.calls ?? [])).toContain('k-new')
    } finally {
      vi.unstubAllGlobals()
      clearWbiCache()
      if (h) await h.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('promotes a quota backlog row across midnight on the Runtime pass tick without a new enqueue or manual promote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bili-runtime-'))
    const credFile = join(dir, 'cred.json')
    const videosFile = join(dir, 'videos.json')
    writeFileSync(credFile, JSON.stringify(CRED), 'utf8')
    writeFileSync(videosFile, '[]', 'utf8')
    const sent: string[] = []
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
      if (url.pathname === '/x/v2/reply/add') {
        sent.push(String((init?.body as URLSearchParams)?.get('message') ?? ''))
        return json({ code: 0, data: { rpid: 999 } })
      }
      if (url.pathname === '/x/web-interface/nav') {
        return json({ code: 0, data: { wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        } } })
      }
      throw new Error('unexpected ' + url.pathname)
    })
    vi.stubGlobal('fetch', fakeFetch)
    let h: Awaited<ReturnType<typeof startRuntime>> | undefined
    try {
      h = await startRuntime()
      h.runtime.sources.register(biliKind)
      const settings = h.runtime.store.settings()
      h.runtime.store.saveSettings({
        ...settings, eval: { ...settings.eval, mode: 'off' },
        sources: { ...settings.sources, bili: { enabled: true, config: {
          credentialFile: credFile, videosFile, minSendIntervalMs: 0, commentSendIntervalMs: 0, dmSendIntervalMs: 0, commentReplyPerDay: 1,
        } } },
      })
      const msg = (n: number): OutboundMessage => ({
        id: `reply:bili:comment:BV1NEW:${n}:回复${n}`, kind: 'reply', text: `回复${n}`, ticketId: `t${n}`,
        channel: { source: 'bili', thread: `bili:comment:BV1NEW:${n}`, address: { kind: 'comment', bv: 'BV1NEW', oid: '200', rpid: String(n) } },
      })
      h.runtime.outbox.send(msg(1))
      h.runtime.outbox.send(msg(2))
      await h.runtime.sendReplies()
      expect(sent).toEqual(['回复1'])
      expect(h.runtime.biliOutbox.receipt('reply:bili:comment:BV1NEW:2:回复2')).toMatchObject({ status: 'pending', delivery: 'backlog', backlog: true })
      // Cross midnight with no enqueue and no manual promote: the Runtime's next pass tick must heal the backlog.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 3600_000 })
      try {
        await h.runtime.pump()
        await h.runtime.sendReplies()
      } finally { vi.useRealTimers() }
      expect(sent).toEqual(['回复1', '回复2'])
      expect(h.runtime.biliOutbox.receipt('reply:bili:comment:BV1NEW:2:回复2')).toMatchObject({ status: 'sent', delivery: 'sent' })
    } finally {
      vi.unstubAllGlobals()
      clearWbiCache()
      if (h) await h.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('orchestrator_reply exposes Bili receipt detail', () => {
  async function replyWith(receipt: Record<string, unknown>) {
    const host = {
      engine: { reply: vi.fn(() => ({ id: 'reply-id-1', status: 'pending', reused: false })) },
      store: { replyReceipt: vi.fn(() => receipt), replyStatus: vi.fn(() => receipt.status) },
      requestPass: vi.fn(), quietly: <T>(run: () => T) => run(), sendReplies: vi.fn(async () => {}),
    } as unknown as Parameters<typeof mainTools>[0]
    const tools = mainTools(host, { id: 'main' } as never)
    const reply = tools.find(item => item.name === 'orchestrator_reply')!
    return await reply.execute({ ticket_id: 't1', purpose: 'result', text: 'done' }, new AbortController().signal)
  }

  it('surfaces delivery and lastError for an unknown outcome instead of only dropped', async () => {
    const result = await replyWith({ id: 'reply-id-1', status: 'dropped', delivery: 'unknown', lastError: 'B站回评请求超时（可能已发出，重试有重复风险）' })
    expect(result).toEqual({ status: 'dropped', delivery: 'unknown', lastError: 'B站回评请求超时（可能已发出，重试有重复风险）' })
  })

  it('shows a pending/queued 412 record with its cooldown error while it waits to retry', async () => {
    const result = await replyWith({ id: 'reply-id-1', status: 'pending', delivery: 'queued', lastError: 'B站 412 风控' })
    expect(result).toEqual({ status: 'pending', delivery: 'queued', lastError: 'B站 412 风控' })
  })

  it('keeps the plain status shape for receipts without detailed delivery such as Feishu', async () => {
    const result = await replyWith({ id: 'reply-id-1', status: 'dropped' })
    expect(result).toEqual({ status: 'dropped' })
  })
})
