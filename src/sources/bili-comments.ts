/**
 * Bilibili Comments Source —— 把账号「这鱼有主」视频下的**新评论**接成事件源（2026-12-16 加）。
 *
 * 为什么：superagent 原来只接了本机信箱（夜间窗口.jsonl），信箱长期没新消息就只是待命。
 * B站评论区是真实的外部输入（提问、纠错、给数据），先接成只读事件源。
 *
 * 做法：直接读 `data/videos.json` 里**最新 N 支**视频（默认 4，别一支支全扫——2026-12-16 18:59
 * 头一版调 dm_io.py comments 全量 34 支，连着重启查了几次就吃了 B站 412 风控），用
 * `bili_credential.json` 的 cookie 调 `/x/v2/reply` 取第一页。映射：
 *   Trigger = 一条顶层评论（rpids 全局唯一，id = key('bili-comments', `${bv}:${rpid}`)）
 *   Thread  = `${bv}:${rpid}`，即「一条评论 + 它下面的回复」
 *   Actor   = 评论者用户名（human: true）
 *   Channel = 无（只读，不自动回评论；要不要回、怎么回仍归主会话）
 *
 * 两件安全/节流设计：
 *   1) **首次轮询只种下游标**：当前已有评论全部记为已见、不产出 Trigger，避免历史几十条
 *      评论一次性灌进 superagent 变成几十个待评候选；之后只发「上次之后的新 rpid」。
 *   2) 默认每 1800 秒轮询一次（dm_io.py 每次要逐支点 30+ 个视频接口，太勤会撞 B站风控）。
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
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
const VIDEOS_FILE = process.env.ANTWORKS_BILI_VIDEOS || path.join(os.homedir(), '.dsh', 'antworks', 'videos.json')
const CRED_FILE = process.env.ANTWORKS_BILI_CREDENTIAL || path.join(os.homedir(), '.dsh', 'antworks', 'bili_credential.json')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36'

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

function biliHeaders(): Record<string, string> {
  const c = JSON.parse(readFileSync(CRED_FILE, 'utf8'))
  return {
    'user-agent': UA,
    referer: 'https://www.bilibili.com/',
    cookie: `SESSDATA=${c.sessdata}; bili_jct=${c.bili_jct}; DedeUserID=${c.dedeuserid}`,
  }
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

/** 一条新评论 → Trigger。只读：不带 channel。 */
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
    at,
    text: String(row.text),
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

export const biliCommentsKind: SourceKind<BiliCommentsConfig> = {
  kind: SOURCE,
  title: { zh: 'B站评论', en: 'Bilibili comments' },
  description: {
    zh: '读取「这鱼有主」视频下的新评论，每条新评论成一个事件（只读，不自动回复）。',
    en: 'Reads new top-level comments on the account’s videos as events (read-only, no automatic replies).',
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
    explicit: { zh: '评论区不是对话，本 Source 不把任何评论当「点名请求」；是否进入评估由 admission 表决定。', en: 'A comment section is not a chat; this Source never marks a comment as addressed. The admission table decides candidacy.' },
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
