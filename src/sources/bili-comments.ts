/**
 * Bilibili Comments Source —— 把账号「这鱼有主」视频下的新评论接成事件源，并可经 outbox 回评（2026-12-16 加，2026-12-17 补出站）。
 *
 * 做法：直接读 videos.json 里最新 N 支视频（默认 4，别一支支全扫——2026-12-16 18:59
 * 头一版调 dm_io.py comments 全量 34 支，连着重启查了几次就吃了 B站 412 风控），用
 * bili_credential.json 的 cookie 调 /x/v2/reply 取第一页。映射：
 *   Trigger = 一条顶层评论（rpids 全局唯一，id = key('bili-comments', `${bv}:${rpid}`)）
 *   Thread  = `${bv}:${rpid}`，即「一条评论 + 它下面的回复」
 *   Actor   = 评论者用户名（human: true）
 *   Addressed = 'direct'：评论一律视为直接对账号说；只有 `policy.sources['bili-comments'].allowed` 里的评论者
 *               因此成为 explicit，其余由 `admission.unlistedAddressed`（inferred/ignore）决定。
 *   Channel = { source, thread: `bili-comments:${bv}:${rpid}`, address: { bv, oid, rpid } }（thread 与 key 约定一致）；
 *             worker 的 reply 经 outbox POST /x/v2/reply/add 回到该评论（root=parent=rpid）。
 *
 * 两件安全/节流设计：
 *   1) **首次轮询只种下游标**：当前已有评论全部记为已见、不产出 Trigger，避免历史几十条
 *      评论一次性灌进 superagent 变成几十个待评候选；之后只发「上次之后的新 rpid」。
 *   2) 默认每 1800 秒轮询一次（dm_io.py 每次要逐支点 30+ 个视频接口，太勤会撞 B站风控）。
 *
 * 出站失败策略见 sendCommentReply / sendCommentWithPolicy：412、非 JSON、业务 code!=0 等明确拒绝返回
 * 'gone' 让 outbox 停止重试（代价：回执记 dropped/channelGone，不再自动重发）；仅超时/网络异常抛给 outbox 指数退避。
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
import { BILI_USER_AGENT, BiliOutboundError, biliCookieHeader, credentialFile, loadCredential, networkFailureOutcome, settleBiliDelivery, type BiliCredential } from './bili-api.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'bili-comments'
const KIND_SCHEMA = z.object({
  pollSeconds: z.number().int().min(60).max(86400).default(1800),
  pageSize: z.number().int().min(1).max(20).default(10),
  videos: z.number().int().min(1).max(36).default(4),
}).strict()
export type BiliCommentsConfig = z.infer<typeof KIND_SCHEMA>

// 2026-12-16 清洁版：账号自己的 videos.json 与 B站凭据都从环境变量给（默认 ~/.dsh/antworks/），不写死路径/账号。
//   videos.json：数组或 {videos:[{bv, oid, ...}]}；bili_credential.json：{sessdata, bili_jct, dedeuserid}
// 凭据加载/Cookie 与 bili-dm 共用 bili-api.ts 的 loadCredential()（ANTWORKS_BILI_CREDENTIAL 覆盖同一份）。
const VIDEOS_FILE = process.env.ANTWORKS_BILI_VIDEOS || path.join(os.homedir(), '.dsh', 'antworks', 'videos.json')

/** dm_io.py comments 的一行输出（只看用得到的字段）。 */
export type BiliComment = {
  bv: string
  oid: number
  rpid: number
  uid: string
  text: string
  like?: number
  ctime: number
  replied?: boolean
  skipped?: string | null
}

/** 最新 limit 支视频（videos.json 的最后几项）。 */
export function recentVideos(limit = 4, file = VIDEOS_FILE): { bv: string; oid: number }[] {
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const list = Array.isArray(raw) ? raw : (raw.videos || [])
  return list
    .filter((v: { bv?: string; oid?: number }) => v && v.bv && v.oid)
    .slice(-Math.max(1, limit))
    .map((v: { bv: string; oid: number }) => ({ bv: String(v.bv), oid: Number(v.oid) }))
    .reverse()
}

/** 评论请求头（轮询与回评共用同一凭据）；reply=true 时补回评所需的 Origin/Content-Type。 */
function commentHeaders(cred: BiliCredential, reply = false): Record<string, string> {
  return {
    'user-agent': BILI_USER_AGENT,
    referer: 'https://www.bilibili.com/',
    ...(reply ? { origin: 'https://www.bilibili.com', 'content-type': 'application/x-www-form-urlencoded' } : {}),
    cookie: biliCookieHeader(cred),
  }
}

function biliHeaders(): Record<string, string> {
  return commentHeaders(loadCredential())
}

/** 取评论（只读）：最新几支视频各取第一页。412/非 JSON 抛出能看懂的风控错误。 */
export async function fetchBiliComments(config: Partial<BiliCommentsConfig> = {}, timeoutMs = 20000): Promise<BiliComment[]> {
  const limit = Number(config.videos ?? 4)
  const ps = Math.max(1, Math.min(20, Number(config.pageSize ?? 10)))
  const headers = biliHeaders()
  const out: BiliComment[] = []
  for (const { bv, oid } of recentVideos(limit)) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(`https://api.bilibili.com/x/v2/reply?type=1&oid=${oid}&pn=1&ps=${ps}&sort=2`, { headers, signal: ctrl.signal })
      if (res.status === 412) throw new Error('B站 412 风控（等 10 分钟以上再试，别连续重试）')
      const text = await res.text()
      let data: { code?: number; message?: string; data?: { replies?: unknown[] | null } }
      try { data = JSON.parse(text) } catch { throw new Error(`B站返回非 JSON（可能风控）：HTTP ${res.status}`) }
      if (data.code !== 0) throw new Error(`B站评论接口 code ${data.code} ${data.message ?? ''}`.trim())
      for (const r of (data.data?.replies ?? []) as Array<Record<string, any>>) {
        const msg = String(r?.content?.message ?? '').slice(0, 160)
        const sole = /^(\s*@[^\s@]+)+\s*$/.test(msg)
        out.push({ bv, oid, rpid: r.rpid, uid: String(r?.member?.uname ?? ''), text: msg, like: Number(r.like ?? 0), ctime: Number(r.ctime ?? 0), replied: Boolean(r?.replies?.length) || sole, skipped: sole ? 'sole_mention' : null })
      }
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw new Error('B站评论请求超时')
      throw e
    } finally { clearTimeout(timer) }
    await new Promise(resolve => setTimeout(resolve, 350))
  }
  return out
}

export const commentKeyId = (row: Pick<BiliComment, 'bv' | 'rpid'>): string => `${row.bv}:${row.rpid}`

/**
 * 一条新评论 → Trigger，带能回评的 channel（thread 与 Thread key 一致）。
 * 评论一律视为直接对账号说（addressed:'direct'）；但只有 `policy.sources['bili-comments'].allowed` 里的
 * 评论者会成为 explicit，其余由 `admission.unlistedAddressed`（inferred/ignore）决定。
 */
export function commentTrigger(row: BiliComment): Trigger | undefined {
  if (!row || !row.bv || !row.rpid || !String(row.text ?? '').trim()) return undefined
  const id = commentKeyId(row)
  const at = new Date(Number(row.ctime || 0) * 1000).toISOString()
  return {
    id: key(SOURCE, id),
    source: SOURCE,
    threads: [{ source: SOURCE, id }],
    actor: { source: SOURCE, id: String(row.uid || `oid:${row.oid}`) },
    human: true,
    addressed: 'direct',
    at,
    text: String(row.text),
    channel: { source: SOURCE, thread: `bili-comments:${id}`, address: { bv: String(row.bv), oid: String(row.oid), rpid: String(row.rpid) } },
    meta: { bv: row.bv, oid: row.oid, rpid: row.rpid, uid: row.uid, like: row.like ?? 0, replied: !!row.replied, text: String(row.text), from: row.uid, at },
  }
}

export type BiliPollResult = { fetched: number; fresh: number; emitted: number; seeded: boolean }

/**
 * 轮询一轮：按 ctime 升序处理未见过的评论。首次（seeded 未置位）只记已见不产出；
 * 之后每条新评论先 receive 再记已见（receive 抛错不会把评论丢掉）。返回计数给健康/测试用。
 */
export async function pollOnce(
  ctx: Pick<SourceContext, 'state' | 'receive'>,
  config: Partial<BiliCommentsConfig> = {},
  fetchRows: (config: Partial<BiliCommentsConfig>) => Promise<BiliComment[]> = fetchBiliComments,
): Promise<BiliPollResult> {
  const rows = await fetchRows(config)
  const seededKey = record<number>(`${SOURCE}:seeded`)
  const seeded = !ctx.state.get(seededKey)
  const sorted = [...rows].sort((a, b) => Number(a.ctime || 0) - Number(b.ctime || 0))
  let fresh = 0
  let emitted = 0
  for (const row of sorted) {
    if (!row || !row.bv || !row.rpid) continue
    const seenKey = record<number>(`${SOURCE}:seen:${commentKeyId(row)}`)
    if (ctx.state.get(seenKey)) continue
    fresh += 1
    if (seeded) { ctx.state.set(seenKey, 1); continue }
    const trigger = commentTrigger(row)
    if (!trigger) { ctx.state.set(seenKey, 1); continue }
    await ctx.receive(trigger)
    ctx.state.set(seenKey, 1)
    emitted += 1
  }
  if (seeded) ctx.state.set(seededKey, 1)
  return { fetched: rows.length, fresh, emitted, seeded }
}

export type BiliCommentReplyTarget = { oid: string; rpid: string }
export type BiliCommentSendOptions = { fetch?: typeof fetch; timeoutMs?: number }

/**
 * 回一条评论：POST https://api.bilibili.com/x/v2/reply/add，x-www-form-urlencoded。
 * 字段对齐 dsh-bili-scroll/lib/comment.mjs replyComment（type/oid/root/parent/message/csrf），并按接口补 plat=1；
 * headers 对齐参考的 UA/Referer/Origin/Cookie（Cookie 用现有凭据文件，不另设一份）。
 * 失败一律抛 BiliOutboundError：412/非 JSON/code!=0/目标非法为不可重试（retryable=false），
 * 超时/网络异常为可重试（retryable=true）；本函数不自行重试。
 */
export async function sendCommentReply(cred: BiliCredential, target: BiliCommentReplyTarget, text: string, options: BiliCommentSendOptions = {}): Promise<'sent'> {
  if (!cred.bili_jct) throw new Error('B站凭据缺少 bili_jct，无法回评: ' + credentialFile())
  const oid = String(target?.oid ?? '').trim()
  const rpid = String(target?.rpid ?? '').trim()
  if (!/^\d+$/.test(oid) || !/^\d+$/.test(rpid)) throw new BiliOutboundError('B站回评目标缺少有效的 oid/rpid，未发送', false)
  if (!String(text ?? '').trim()) throw new BiliOutboundError('B站评论回复内容为空，未发送', false)
  const body = new URLSearchParams({
    type: '1',
    oid,
    root: rpid,
    parent: rpid,
    message: String(text),
    csrf: cred.bili_jct,
    plat: '1',
  })
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 20000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let res: Response
    try {
      res = await fetchImpl('https://api.bilibili.com/x/v2/reply/add', { method: 'POST', headers: commentHeaders(cred, true), body, signal: controller.signal })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new BiliOutboundError('B站回评请求超时（可能已发出，重试有重复风险）', true, 'unknown')
      throw new BiliOutboundError('B站回评网络请求失败：' + (error instanceof Error ? error.message : String(error)), true, networkFailureOutcome(error))
    }
    if (res.status === 412) throw new BiliOutboundError('B站 412 风控，回评未发出（等 10 分钟以上再试，已停止自动重试）', false, 'terminal', true)
    let data: any
    try { data = await res.json() } catch { throw new BiliOutboundError('B站评论接口返回非 JSON（可能风控），回评未发出：HTTP ' + res.status, false) }
    if (!data || data.code !== 0) {
      const code = data?.code ?? '?'
      const message = data?.message ?? data?.msg ?? ''
      throw new BiliOutboundError(('B站回评失败：code ' + code + ' ' + message).trim() + '（HTTP ' + res.status + '）', false)
    }
    return 'sent'
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 出站重试策略（供 channel.send 使用）：
 *   - 幂等性：outbox 按 message.id 只排队/投递一次；但 B站 reply/add 没有幂等 token，
 *     服务端已收下而响应超时/断线时，outbox 对传输层错误的退避重试可能产生重复回复（尽力而为的边界）。
 *   - 可重试：只有 fetch 超时/网络异常抛给 outbox，按 5s→10s→…→300s 退避。
 *   - 不可重试：412、非 JSON、业务 code!=0、目标/内容非法等转为 'gone'。代价是 outbox 将其回执
 *     直接结算为 dropped/channelGone（不保留原错误文本，也不会在风控解除后自动重发）；
 *     可读原因通过 console.warn 留宿主日志，由人决定是否手动重发。
 */
export async function sendCommentWithPolicy(cred: BiliCredential, target: BiliCommentReplyTarget, text: string, options: BiliCommentSendOptions = {}): Promise<'sent' | 'gone'> {
  return settleBiliDelivery('bili-comments', () => sendCommentReply(cred, target, text, options))
}

export const biliCommentsKind: SourceKind<BiliCommentsConfig> = {
  kind: SOURCE,
  title: { zh: 'B站评论', en: 'Bilibili comments' },
  description: {
    zh: '读取「这鱼有主」视频下的新评论，每条新评论成一个事件；回复经 outbox 回到对应评论。',
    en: 'Reads new top-level comments on the account’s videos as events; replies go back to the comment through the outbox.',
  },
  schema: KIND_SCHEMA,
  fields: [
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 86400, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'pageSize', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '每支取多少条评论', en: 'Comments fetched per video' } },
    { key: 'videos', type: 'number', advanced: true, min: 1, max: 36, label: { zh: '只看最新几支视频的评论', en: 'Newest videos to watch' } },
  ],
  health: [SOURCE],
  // 评论区没有「点名智能体」这回事：接收所有视频的评论，admission 表决定它们是候选还是忽略。
  scope() { return { listened: true, observed: true, row: SOURCE } },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的评论者', en: 'Commenters who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '评论者（用户名）', en: 'Commenter (username)' } },
      { key: 'name', type: 'text', label: { zh: '备注', en: 'Note' }, optional: true }] }],
    explicit: { zh: '评论一律视为直接对账号说；名单里的评论者因此是明确的请求，其余由 admission.unlistedAddressed 决定（默认忽略）。', en: 'Every comment is treated as addressed directly to the account; a listed commenter is therefore an explicit request, while others are decided by admission.unlistedAddressed (ignored by default).' },
    rows: () => [{ id: SOURCE, label: { zh: '视频评论（全部视频）', en: 'Video comments (all videos)' }, note: { zh: '每支视频最新一页', en: 'Latest page per video' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }],
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.rpid ?? ''),
    async read(_commands, trigger) {
      const text = String(trigger.meta.text ?? trigger.text ?? '')
      const from = String(trigger.meta.from ?? trigger.actor?.id ?? '')
      const at = String(trigger.meta.at ?? '')
      return {
        messages: [{ id: String(trigger.meta.rpid ?? ''), from, at, text }],
        body: { bv: trigger.meta.bv, rpid: trigger.meta.rpid, oid: trigger.meta.oid },
      }
    },
  },
  channel: {
    async send(_host, message: OutboundMessage): Promise<'sent' | 'gone'> {
      const { oid, rpid } = message.channel.address
      return sendCommentWithPolicy(loadCredential(), { oid: String(oid ?? ''), rpid: String(rpid ?? '') }, message.text)
    },
    link(address) {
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

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const stop = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

export const name = 'dsh-superagent-bili-comments'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(biliCommentsKind), 'bili-comments: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = (async () => {
      const source = sourceContext(ctx.orchestrator, biliCommentsKind)
      await source.ready
      while (!controller.signal.aborted) {
        const config = source.config<BiliCommentsConfig>(SOURCE)
        if (!config) { await delay(2000, controller.signal); continue }
        try {
          const result = await pollOnce(source, config)
          source.report(SOURCE, {
            state: 'ready',
            detail: `fetched ${result.fetched}; new ${result.fresh}; emitted ${result.emitted}${result.seeded ? ' (seeded)' : ''}`,
            at: new Date().toISOString(),
          })
        } catch (error) {
          if (controller.signal.aborted) return
          source.report(SOURCE, { state: 'error', detail: String(error), at: new Date().toISOString() })
        }
        await delay(Math.max(60, config.pollSeconds) * 1000, controller.signal)
      }
    })()
    return async () => { controller.abort(); await running }
  })
}
