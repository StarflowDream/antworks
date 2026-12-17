/**
 * Bilibili Direct Messages Source —— 把 B站私信接成只读事件源（2026-12-17 加）。
 *
 * 做法：读 ~/.dsh/antworks/bili_credential.json 的登录 Cookie，轮询 get_sessions 会话列表；
 * 对 unread>0 或 lastTs 变化的会话 GET fetch_session_msgs 取最近 size 条非本人消息。
 * 映射：
 *   Trigger = 一条对方发来的非空私信（id = key('bili-dm', `${uid}:${msg_key||msg_seqno||ts}`)）
 *   Thread  = uid，即 `bili-dm:<uid>`（同一 B站用户的私信归在一个 Thread）
 *   Actor   = 对方 uid（human: true, addressed: 'direct'，只读，不带 channel）
 *   Channel = 无（不自动回私信；要不要回、怎么回仍归主会话）
 *
 * 两件安全/节流设计：
 *   1) 首轮 seed：第一次成功轮询时把已有消息全部记为已见、不产出 Trigger，避免历史私信一次性灌进 superagent；
 *      之后只发未见过的 (uid, msg_key) 或未读数仍 >0 的会话里新出现的消息。
 *   2) 默认 120 秒轮询，最小 60 秒；每轮出错由插件循环上报 health error，下一轮继续（固定间隔，不做退避）。
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'bili-dm'
const KIND_SCHEMA = z.object({
  pollSeconds: z.number().int().min(60).max(86400).default(120),
  size: z.number().int().min(1).max(50).default(10),
}).strict()
export type BiliDmConfig = z.infer<typeof KIND_SCHEMA>

export type BiliCredential = {
  sessdata: string
  bili_jct?: string
  buvid3?: string
  dedeuserid: string
}

export const DEFAULT_CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', 'antworks', 'bili_credential.json')

/** 凭据路径：默认 ~/.dsh/antworks/bili_credential.json，可用 ANTWORKS_BILI_CREDENTIAL 覆盖（与 bili-comments 一致）。 */
export function credentialFile(): string {
  return process.env.ANTWORKS_BILI_CREDENTIAL || DEFAULT_CREDENTIAL_FILE
}

/** 读凭据（绝不把内容写进错误或日志）。 */
export function loadCredential(file = credentialFile()): BiliCredential {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new Error('无法读取 B站私信凭据 ' + file + ': ' + (error instanceof Error ? error.message : String(error)))
  }
  const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number') ? String(value).trim() : ''
  const sessdata = text(raw?.sessdata)
  const dedeuserid = text(raw?.dedeuserid)
  if (!sessdata || !dedeuserid) throw new Error('B站私信凭据缺少 sessdata 或 dedeuserid: ' + file)
  const bili_jct = text(raw?.bili_jct)
  const buvid3 = text(raw?.buvid3)
  return { sessdata, ...(bili_jct ? { bili_jct } : {}), ...(buvid3 ? { buvid3 } : {}), dedeuserid }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36'
const API = 'https://api.vc.bilibili.com'

export function biliDmHeaders(cred: BiliCredential): Record<string, string> {
  const cookie = [
    'SESSDATA=' + cred.sessdata,
    ...(cred.bili_jct ? ['bili_jct=' + cred.bili_jct] : []),
    ...(cred.buvid3 ? ['buvid3=' + cred.buvid3] : []),
    'DedeUserID=' + cred.dedeuserid,
  ].join('; ')
  return {
    'User-Agent': UA,
    Referer: 'https://message.bilibili.com/',
    Origin: 'https://message.bilibili.com',
    Cookie: cookie,
  }
}

type BiliData = Record<string, any>

async function biliGet(url: string, cred: BiliCredential, fetchImpl: typeof fetch, timeoutMs: number): Promise<BiliData> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: biliDmHeaders(cred), signal: controller.signal })
    if (res.status === 412) throw new Error('B站 412 风控（等 10 分钟以上再试，别连续重试）')
    let data: any
    try { data = await res.json() } catch { throw new Error('B站私信返回非 JSON（可能风控）：HTTP ' + res.status) }
    if (!data || data.code !== 0) {
      const code = data?.code ?? '?'
      const message = data?.message ?? ''
      throw new Error(('B站私信接口 code ' + code + ' ' + message).trim() + '（HTTP ' + res.status + '）')
    }
    return (data.data ?? {}) as BiliData
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('B站私信请求超时')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export type BiliDmSession = { uid: string; unread: number; lastTs: number }

/** 会话列表：只保留 uid 为正整数的私信会话（同参考 dm.mjs 的 talker_id 过滤）。 */
export async function getSessions(cred: BiliCredential, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliDmSession[]> {
  const data = await biliGet(API + '/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&Build=0&mobi_app=web', cred, fetchImpl, timeoutMs)
  const list = Array.isArray(data.session_list) ? data.session_list : []
  return list.map((s: any) => ({
    uid: String(s?.talker_id ?? ''),
    unread: Number(s?.unread_count) || 0,
    lastTs: Number(s?.last_msg?.timestamp) || 0,
  })).filter(s => Number(s.uid) > 0)
}

export type BiliDmMessage = { key: string; ts: number; fromMe: boolean; text: string; kind: number }

function parseMessage(raw: any, myUid: number): BiliDmMessage {
  const mt = Number(raw?.msg_type) || 1
  let text = ''
  try {
    const c = JSON.parse(String(raw?.content ?? '{}'))
    if ((mt === 7 || mt === 8) && (c?.jump_url || c?.bvid || c?.author || c?.title)) {
      const bv = String(c?.bvid || '') || (String(c?.jump_url || '').match(/BV[0-9A-Za-z]{10}/) || [])[0] || ''
      const title = String(c?.title || c?.headline || c?.desc || '').slice(0, 80)
      const who = String(c?.author || '').slice(0, 30)
      text = '[分享视频] ' + (title || '(无标题)') + (who ? ' / ' + who : '') + (bv ? ' ' + bv : '')
    } else {
      text = String(c?.content ?? c?.text ?? '')
    }
  } catch {
    text = String(raw?.content ?? '')
  }
  return {
    key: String(raw?.msg_key || raw?.msg_seqno || raw?.timestamp || '').trim(),
    ts: Number(raw?.timestamp) || 0,
    fromMe: Number(raw?.sender_uid) === myUid,
    kind: mt,
    text: text.trim().slice(0, 500),
  }
}

/** 读一个会话最近的消息（GET）：接口倒序返回，这里翻成从旧到新。 */
export async function fetchSessionMsgs(cred: BiliCredential, uid: string, size = 10, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliDmMessage[]> {
  const n = Math.max(1, Math.min(50, Math.trunc(Number(size) || 10)))
  const query = new URLSearchParams({ talker_id: String(uid), session_type: '1', size: String(n), build: '0', mobi_app: 'web' })
  const data = await biliGet(API + '/svr_sync/v1/svr_sync/fetch_session_msgs?' + query.toString(), cred, fetchImpl, timeoutMs)
  const list = Array.isArray(data.messages) ? data.messages : []
  const myUid = Number(cred.dedeuserid)
  return list.slice().reverse().map((raw: any) => parseMessage(raw, myUid))
}

export const dmKeyId = (uid: string, msgKey: string): string => uid + ':' + msgKey

/** 一条非本人、非空的私信 → Trigger。只读：不带 channel。 */
export function dmTrigger(uid: string, row: BiliDmMessage): Trigger | undefined {
  if (!uid || !row || row.fromMe || !row.key) return undefined
  const text = String(row.text ?? '').trim()
  if (!text) return undefined
  const id = dmKeyId(uid, row.key)
  const at = new Date(Number(row.ts || 0) * 1000).toISOString()
  return {
    id: key(SOURCE, id),
    source: SOURCE,
    threads: [{ source: SOURCE, id: uid }],
    actor: { source: SOURCE, id: uid },
    human: true,
    addressed: 'direct',
    at,
    text: 'B站私信 · uid ' + uid + '：' + text,
    meta: { uid, key: row.key, msgKey: row.key, ts: row.ts, text, at, from: uid, kind: row.kind },
  }
}

export type BiliDmPollResult = { sessions: number; fetched: number; fresh: number; emitted: number; seeded: boolean }

export type BiliDmDeps = {
  credential?: BiliCredential | (() => BiliCredential)
  fetch?: typeof fetch
  timeoutMs?: number
}

/**
 * 轮询一轮：先取会话列表，只对 unread>0 或 lastTs 变化（含首次）的会话拉消息。
 * 首轮只记 seen 不产出；之后每条新私信先 receive 再记 seen（receive 抛错不会把消息丢掉）。
 * 每个会话成功处理后才推进 lastTs，失败的会话下一轮仍会被重新拉取。
 */
export async function pollOnce(
  ctx: Pick<SourceContext, 'state' | 'receive'>,
  config: Partial<BiliDmConfig> = {},
  deps: BiliDmDeps = {},
): Promise<BiliDmPollResult> {
  const credential = typeof deps.credential === 'function' ? deps.credential() : deps.credential
  const cred = credential ?? loadCredential()
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const timeoutMs = deps.timeoutMs ?? 20000
  const size = Math.max(1, Math.min(50, Math.trunc(Number(config.size ?? 10)) || 10))
  const seededKey = record<number>(SOURCE + ':seeded')
  const seeded = !ctx.state.get(seededKey)
  const sessions = await getSessions(cred, fetchImpl, timeoutMs)
  let fetched = 0
  let fresh = 0
  let emitted = 0
  for (const session of sessions) {
    const uid = session.uid
    const lastTsKey = record<number>(SOURCE + ':lastTs:' + uid)
    const previous = ctx.state.get(lastTsKey)
    const changed = previous === undefined ? session.lastTs > 0 || session.unread > 0 : previous !== session.lastTs
    if (!seeded && !(session.unread > 0 || changed)) continue
    const rows = await fetchSessionMsgs(cred, uid, size, fetchImpl, timeoutMs)
    fetched += rows.length
    for (const row of rows) {
      if (!row || row.fromMe || !row.key) continue
      const seenKey = record<number>(SOURCE + ':seen:' + dmKeyId(uid, row.key))
      if (ctx.state.get(seenKey)) continue
      fresh += 1
      if (seeded) { ctx.state.set(seenKey, 1); continue }
      const trigger = dmTrigger(uid, row)
      if (!trigger) { ctx.state.set(seenKey, 1); continue }
      await ctx.receive(trigger)
      ctx.state.set(seenKey, 1)
      emitted += 1
    }
    ctx.state.set(lastTsKey, session.lastTs)
  }
  if (seeded) ctx.state.set(seededKey, 1)
  return { sessions: sessions.length, fetched, fresh, emitted, seeded }
}

export const biliDmKind: SourceKind<BiliDmConfig> = {
  kind: SOURCE,
  title: { zh: 'B站私信', en: 'Bilibili direct messages' },
  description: {
    zh: '轮询 B站私信，把新收到的私信转成事件（只读，不自动回复）。',
    en: 'Polls Bilibili direct messages and turns new incoming messages into events (read-only, no automatic replies).',
  },
  schema: KIND_SCHEMA,
  fields: [
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 86400, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'size', type: 'number', advanced: true, min: 1, max: 50, label: { zh: '每个会话取多少条消息', en: 'Messages fetched per conversation' } },
  ],
  health: [SOURCE],
  // 私信是直接发给账号的消息：接收所有会话，admission 表决定它们是候选还是忽略。
  scope() { return { listened: true, observed: true, row: SOURCE } },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的私信用户', en: 'Message senders who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: 'B站 UID', en: 'Bilibili UID' } },
      { key: 'name', type: 'text', label: { zh: '备注', en: 'Note' }, optional: true }] }],
    explicit: { zh: '名单里的 UID 发来私信，就是直接向智能体提出的请求。', en: 'A direct message from a listed UID is an explicit request to the agent.' },
    rows: () => [{ id: SOURCE, label: { zh: 'B站私信（全部会话）', en: 'Bilibili DMs (all conversations)' }, note: { zh: '直接发给账号的私信', en: 'Direct messages to the account' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }],
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.key ?? ''),
    async read(_commands, trigger) {
      const text = String(trigger.meta.text ?? trigger.text ?? '')
      const from = String(trigger.meta.uid ?? trigger.actor?.id ?? '')
      const at = String(trigger.meta.at ?? '')
      return {
        messages: [{ id: String(trigger.meta.key ?? ''), from, at, text }],
        body: { uid: from },
      }
    },
  },
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const stop = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

export type BiliDmLoopOptions = {
  poll?: (source: SourceContext, config: BiliDmConfig) => Promise<BiliDmPollResult>
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  deps?: BiliDmDeps
}

/** 插件循环：出错只上报 health error，等 pollSeconds 后下一轮继续；关闭时由 signal 立即唤醒退出。 */
export async function runBiliDmLoop(source: SourceContext, signal: AbortSignal, options: BiliDmLoopOptions = {}): Promise<void> {
  const poll = options.poll ?? ((ctx, config) => pollOnce(ctx, config, options.deps))
  const wait = options.wait ?? delay
  await source.ready
  while (!signal.aborted) {
    const config = source.config<BiliDmConfig>(SOURCE)
    if (!config) { await wait(2000, signal); continue }
    try {
      const result = await poll(source, config)
      source.report(SOURCE, {
        state: 'ready',
        detail: 'sessions ' + result.sessions + '; fetched ' + result.fetched + '; new ' + result.fresh + '; emitted ' + result.emitted + (result.seeded ? ' (seeded)' : ''),
        at: new Date().toISOString(),
      })
    } catch (error) {
      if (signal.aborted) return
      source.report(SOURCE, { state: 'error', detail: String(error), at: new Date().toISOString() })
    }
    await wait(Math.max(60, config.pollSeconds) * 1000, signal)
  }
}

export const name = 'dsh-superagent-bili-dm'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(biliDmKind), 'bili-dm: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const source = sourceContext(ctx.orchestrator, biliDmKind)
    const running = runBiliDmLoop(source, controller.signal)
    return async () => { controller.abort(); await running }
  })
}
