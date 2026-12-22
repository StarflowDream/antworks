/**
 * B站评论/私信源共用的凭据、Cookie 与 WBI 签名工具。
 *
 * WBI 算法对照本机 `bili-duty/.venv/Lib/site-packages/bilibili_api 17.4.2`：
 *   - `utils/network.py:1915 _get_mixin_key`：GET /x/web-interface/nav 取 data.wbi_img.img_url/sub_url，
 *     各取文件名（去扩展名）拼成 64 字符，按 `OE`（network.py:1509）置换后取前 32 位；
 *   - `utils/network.py:1927 _enc_wbi`：去 w_rid，写入 wts，缺省 web_location=1550101，
 *     对按 key 排序的参数做 urlencode，拼 mixin key 后取 MD5 即 w_rid；
 *   - `data/api/session.json` 的 `operate.send_msg` 标了 `"wbi": true`，所以发私信必须带 w_rid+wts。
 * 密钥短时缓存（10 分钟），期间不重复请求 nav；测试可用 clearWbiCache() 清掉。
 *
 * 2026-12-20 `bili` 统一源新增（v1.5）：
 *   - 统一的 B站出站失败分类 `BiliOutboundError.outcome`：terminal（412/非 JSON/code!=0/目标非法，不重试）、
 *     unknown（请求可能已到达 B站：超时、连接中断等，Outbox 标 unknown 不自动重发）、retryable（明确的发送前失败，
 *     如 ECONNREFUSED/ENOTFOUND，允许有限重试）；旧 `retryable` 布尔保留给旧 `bili-comments`/`bili-dm` 兼容。
 *   - 统一凭据解析 `resolveCredentialFile()`：显式配置 > ANTWORKS_BILI_CREDENTIAL > 规范位置
 *     `~/.dsh/bili-duty/bili_credential.json`（不再默认读 `~/.dsh/antworks/bili_credential.json` 副本）。
 *   - 新 `src/sources/bili.ts` 复用的读接口（会话/消息、评论第一页、轻量 nav 探测），错误同样分类。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type BiliCredential = {
  sessdata: string
  bili_jct?: string
  buvid3?: string
  dedeuserid: string
}

/** Old default kept for the deprecated `bili-comments`/`bili-dm` modules' compatibility exports. */
export const DEFAULT_CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', 'antworks', 'bili_credential.json')
/** Single canonical credential location for the unified `bili` Source and Bili Outbox (see audit §3.3). */
export const CANONICAL_CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', 'bili-duty', 'bili_credential.json')

/** 旧接口：默认 `~/.dsh/antworks/bili_credential.json`，可用 ANTWORKS_BILI_CREDENTIAL 覆盖（旧模块兼容保留）。 */
export function credentialFile(): string {
  return process.env.ANTWORKS_BILI_CREDENTIAL || DEFAULT_CREDENTIAL_FILE
}

/**
 * 统一 `bili` Source/Outbox 的凭据路径：显式配置优先，其次环境变量，最后规范位置
 * `~/.dsh/bili-duty/bili_credential.json`。环境变量只作为部署注入的单个路径。
 */
export function resolveCredentialFile(explicit?: string): string {
  const configured = typeof explicit === 'string' ? explicit.trim() : ''
  return configured || process.env.ANTWORKS_BILI_CREDENTIAL || CANONICAL_CREDENTIAL_FILE
}

/** 读凭据（绝不把内容写进错误或日志）。 */
export function loadCredential(file = credentialFile()): BiliCredential {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new Error('无法读取 B站凭据 ' + file + ': ' + (error instanceof Error ? error.message : String(error)))
  }
  const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number') ? String(value).trim() : ''
  const sessdata = text(raw?.sessdata)
  const dedeuserid = text(raw?.dedeuserid)
  if (!sessdata || !dedeuserid) throw new Error('B站凭据缺少 sessdata 或 dedeuserid: ' + file)
  const bili_jct = text(raw?.bili_jct)
  const buvid3 = text(raw?.buvid3)
  return { sessdata, ...(bili_jct ? { bili_jct } : {}), ...(buvid3 ? { buvid3 } : {}), dedeuserid }
}

export const BILI_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36'

export function biliCookieHeader(cred: BiliCredential): string {
  return [
    'SESSDATA=' + cred.sessdata,
    ...(cred.bili_jct ? ['bili_jct=' + cred.bili_jct] : []),
    ...(cred.buvid3 ? ['buvid3=' + cred.buvid3] : []),
    'DedeUserID=' + cred.dedeuserid,
  ].join('; ')
}

/**
 * 出站失败分类（v1.5）：
 *   - `terminal`：B站已明确拒绝/风控（412、非 JSON、业务 code!=0、目标/内容非法），终态 gone，不重试；
 *   - `unknown`：请求可能已经到达 B站（超时、发送中断、socket hang up 等），标 unknown，**不自动重发**；
 *   - `retryable`：明确的发送前失败（连接被拒、域名解析不到等），只允许有限次重试。
 */
export type BiliFailureOutcome = 'terminal' | 'unknown' | 'retryable'

/** 由 Node fetch 抛出的网络错误推断是否确定没发出去：只有连接建立前的失败才算 retryable，其余按 unknown。 */
export function networkFailureOutcome(error: unknown): 'retryable' | 'unknown' {
  const raw = error as { code?: unknown; cause?: { code?: unknown } } | undefined
  const code = String(raw?.code ?? raw?.cause?.code ?? '')
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_INVALID_URL'].includes(code) ? 'retryable' : 'unknown'
}

/**
 * 出站投递失败。`retryable` 是旧版布尔（超时/网络异常为 true，交给旧 channel/outbox 退避）；
 * 新 `bili` Outbox 只信 `outcome`：terminal → gone、unknown → unknown 不重试、retryable → 有限重试。
 */
export class BiliOutboundError extends Error {
  readonly retryable: boolean
  readonly outcome: BiliFailureOutcome
  /** True when the failure is a B站 risk-control response (HTTP 412), which trips the shared cooldown. */
  readonly risk: boolean
  constructor(message: string, retryable = false, outcome: BiliFailureOutcome = retryable ? 'retryable' : 'terminal', risk = false) {
    super(message)
    this.name = 'BiliOutboundError'
    this.retryable = retryable
    this.outcome = outcome
    this.risk = risk
  }
}

/** Whether an error is a B站 412 risk-control response (shared cooldown trigger), from old or new code paths. */
export function isBiliRisk(error: unknown): boolean {
  if (error instanceof BiliOutboundError && error.risk) return true
  const message = error instanceof Error ? error.message : String(error)
  return /412/.test(message) && (/风控/.test(message) || /HTTP 412/.test(message))
}

/** `OE` 置换表，原样抄自 bilibili_api/utils/network.py:1509。 */
export const WBI_MIXIN_KEY_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52,
] as const

/** 从 nav 返回的 img_url/sub_url 求 mixin key：拼文件名 → 按 OE 置换 → 取前 32 位。 */
export function wbiMixinKey(imgUrl: string, subUrl: string): string {
  const fileKey = (url: string): string => {
    const name = url.split('/').pop() ?? ''
    return name.split('.')[0] ?? ''
  }
  const raw = fileKey(imgUrl) + fileKey(subUrl)
  let permuted = ''
  for (const index of WBI_MIXIN_KEY_TABLE) permuted += raw[index] ?? ''
  return permuted.slice(0, 32)
}

/** 与 Python urllib.parse.urlencode（quote_plus）一致的编码：空格变 +，除 -_.~ 外都转义，十六进制大写。 */
function quotePlus(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+')
}

export type SignedWbiQuery = { query: string; w_rid: string; wts: number }

/**
 * 复刻 `_enc_wbi(params, mixin_key)`：保留传入参数，去掉旧 w_rid，强制写入 wts，
 * 缺省补 web_location=1550101；按 key 排序 urlencode 后拼 mixin key 做 MD5。
 * 返回的 query 已按该顺序编码并附 w_rid，可直接放进 URL 的 query string。
 */
export function signWbiQuery(params: Record<string, string | number>, mixinKey: string, nowSeconds = Math.floor(Date.now() / 1000)): SignedWbiQuery {
  const values = new Map<string, string>()
  for (const [k, v] of Object.entries(params)) {
    if (k === 'w_rid' || v === undefined || v === null) continue
    values.set(k, String(v))
  }
  const wts = Math.floor(nowSeconds)
  values.set('wts', String(wts))
  if (!values.get('web_location')) values.set('web_location', '1550101')
  const sorted = [...values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const base = sorted.map(([k, v]) => quotePlus(k) + '=' + quotePlus(v)).join('&')
  const w_rid = createHash('md5').update(base + mixinKey, 'utf8').digest('hex')
  return { query: base + '&w_rid=' + w_rid, w_rid, wts }
}

const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
export const WBI_CACHE_MS = 10 * 60_000
let wbiCache: { key: string; expiresAt: number } | undefined

/** 仅测试用：清空进程内 WBI 密钥缓存。 */
export function clearWbiCache(): void { wbiCache = undefined }

/** GET nav 取 WBI 密钥（带当前凭据 Cookie）；412/非 JSON/缺少 wbi_img 都抛可读错误并保留 retryable/outcome 分类。 */
export async function getWbiMixinKey(cred: BiliCredential, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<string> {
  if (wbiCache && wbiCache.expiresAt > Date.now()) return wbiCache.key
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let res: Response
    try {
      res = await fetchImpl(NAV_URL, {
        method: 'GET',
        headers: {
          'User-Agent': BILI_USER_AGENT,
          Referer: 'https://www.bilibili.com/',
          Origin: 'https://www.bilibili.com',
          Cookie: biliCookieHeader(cred),
        },
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new BiliOutboundError('B站 WBI 密钥请求超时', true, 'unknown')
      throw new BiliOutboundError('B站 WBI 密钥网络请求失败：' + (error instanceof Error ? error.message : String(error)), true, networkFailureOutcome(error))
    }
    if (res.status === 412) throw new BiliOutboundError('B站 412 风控（获取 WBI 签名密钥时），未发送', false, 'terminal', true)
    let body: any
    try { body = await res.json() } catch { throw new BiliOutboundError('B站 WBI 导航接口返回非 JSON（可能风控）：HTTP ' + res.status, false) }
    const imgUrl = body?.data?.wbi_img?.img_url
    const subUrl = body?.data?.wbi_img?.sub_url
    if (typeof imgUrl !== 'string' || typeof subUrl !== 'string') {
      const code = body?.code ?? '?'
      const message = body?.message ?? body?.msg ?? ''
      throw new BiliOutboundError(('B站 WBI 导航接口未返回 wbi_img：code ' + code + ' ' + message).trim() + '（HTTP ' + res.status + '）', false)
    }
    const key = wbiMixinKey(imgUrl, subUrl)
    if (!/^[0-9A-Za-z]{32}$/.test(key)) throw new BiliOutboundError('B站 WBI 导航接口返回的密钥格式无效', false)
    wbiCache = { key, expiresAt: Date.now() + WBI_CACHE_MS }
    return key
  } finally {
    clearTimeout(timer)
  }
}

/** 供旧两个出站 channel 复用：把终态拒绝转成 'gone' 并留下可读告警，其余错误原样抛出交给 outbox。 */
export async function settleBiliDelivery(label: string, work: () => Promise<'sent'>): Promise<'sent' | 'gone'> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof BiliOutboundError && !error.retryable) {
      // 代价说明：outbox 收到 'gone' 只会把回执记成 dropped/channelGone 并停止重试，消息不会自动重发，
      // 也不会保留这段错误文本到回执里；因此这里把可读原因打到宿主日志，交由人决定是否手动重试/重开。
      console.warn('[' + label + '] ' + error.message + '；outbox 将记为 channelGone（已丢弃、不再重试）')
      return 'gone'
    }
    throw error
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// v1.5: unified `bili` Source transport helpers (read + probe). Old `bili-comments.ts` / `bili-dm.ts` stay untouched
// and keep their own copies for backward compatibility; the new source and Outbox only use the helpers below.

/** Comment fetch result for the unified `bili` Source (one top-level comment of one video). */
export type BiliFetchedComment = {
  bv: string
  oid: number
  rpid: number
  /** Commenter display name (used as actor id, matching legacy `bili-comments` policy lists). */
  uname: string
  /** Commenter numeric uid string. */
  mid: string
  text: string
  like: number
  ctime: number
  replied: boolean
  /** Pure @-mention comments are deterministically filtered by the unified source. */
  soleMention: boolean
}

/** DM session summary for the unified `bili` Source. */
export type BiliDmSession = { uid: string; unread: number; lastTs: number }
/** DM message for the unified `bili` Source. `seqno` (msg_seqno) is the API's pagination cursor when present. */
export type BiliDmMessage = { key: string; ts: number; fromMe: boolean; fromUid: string; text: string; kind: number; seqno?: number }

const DM_API = 'https://api.vc.bilibili.com'

/** DM request headers (UA/Referer/Origin/Cookie from the single credential). */
export function biliDmHeaders(cred: BiliCredential): Record<string, string> {
  return {
    'User-Agent': BILI_USER_AGENT,
    Referer: 'https://message.bilibili.com/',
    Origin: 'https://message.bilibili.com',
    Cookie: biliCookieHeader(cred),
  }
}

/** Comment request headers; `reply=true` adds Origin/Content-Type for POST /x/v2/reply/add. */
export function biliCommentHeaders(cred: BiliCredential, reply = false): Record<string, string> {
  return {
    'user-agent': BILI_USER_AGENT,
    referer: 'https://www.bilibili.com/',
    ...(reply ? { origin: 'https://www.bilibili.com', 'content-type': 'application/x-www-form-urlencoded' } : {}),
    cookie: biliCookieHeader(cred),
  }
}

/** GET a B站 JSON API with the shared credential and classified failures (412 → risk + terminal; timeout → unknown). */
export async function biliGetJson(url: string, headers: Record<string, string>, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let res: Response
    try {
      res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new BiliOutboundError('B站请求超时', true, 'unknown')
      throw new BiliOutboundError('B站网络请求失败：' + (error instanceof Error ? error.message : String(error)), true, networkFailureOutcome(error))
    }
    if (res.status === 412) throw new BiliOutboundError('B站 412 风控（等 10 分钟以上再试，别连续重试）', false, 'terminal', true)
    let data: any
    try { data = await res.json() } catch { throw new BiliOutboundError('B站返回非 JSON（可能风控）：HTTP ' + res.status, false) }
    if (!data || data.code !== 0) {
      const code = data?.code ?? '?'
      const message = data?.message ?? data?.msg ?? ''
      throw new BiliOutboundError(('B站接口 code ' + code + ' ' + message).trim() + '（HTTP ' + res.status + '）', false)
    }
    return data.data ?? {}
  } finally {
    clearTimeout(timer)
  }
}

/** GET the DM session list; keeps only positive-integer talker ids. */
export async function biliGetSessions(cred: BiliCredential, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliDmSession[]> {
  const data = await biliGetJson(DM_API + '/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&Build=0&mobi_app=web', biliDmHeaders(cred), fetchImpl, timeoutMs)
  const list = Array.isArray(data.session_list) ? data.session_list : []
  return list.map((s: any) => ({
    uid: String(s?.talker_id ?? ''),
    unread: Number(s?.unread_count) || 0,
    lastTs: Number(s?.last_msg?.timestamp) || 0,
  })).filter((s: BiliDmSession) => /^[1-9]\d*$/.test(s.uid))
}

/** Parse one raw DM record: text/card fallback, fromMe by sender uid, msg_key fallback chain. */
export function parseBiliDmMessage(raw: any, myUid: number): BiliDmMessage {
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
  const seqno = Number(raw?.msg_seqno)
  return {
    key: String(raw?.msg_key || raw?.msg_seqno || raw?.timestamp || '').trim(),
    ts: Number(raw?.timestamp) || 0,
    fromMe: Number(raw?.sender_uid) === myUid,
    fromUid: String(raw?.sender_uid ?? ''),
    kind: mt,
    text: text.trim().slice(0, 500),
    ...(Number.isFinite(seqno) && seqno > 0 ? { seqno } : {}),
  }
}

/** One page of DM history plus the server's pagination metadata (`has_more`, `min_seqno`, `max_seqno`). */
export type BiliDmMessagePage = {
  /** Rows in chronological order (oldest → newest), same order as `biliFetchSessionMsgs`. */
  messages: BiliDmMessage[]
  /** Raw row count returned by the API before local field filtering. */
  count: number
  /** Server `has_more` when supplied; undefined when the API omitted it. */
  hasMore?: boolean
  minSeqno?: number
  maxSeqno?: number
}

export type BiliDmPageOptions = { size?: number; endSeqno?: number; beginSeqno?: number }

/**
 * Read one page of one DM conversation. `endSeqno` asks for messages strictly older than that seqno;
 * `beginSeqno` asks for messages strictly newer. Without them the API returns the newest page.
 */
export async function biliFetchSessionMsgsPage(cred: BiliCredential, uid: string, options: BiliDmPageOptions = {}, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliDmMessagePage> {
  const n = Math.max(1, Math.min(50, Math.trunc(Number(options.size) || 10)))
  const query = new URLSearchParams({ talker_id: String(uid), session_type: '1', size: String(n), build: '0', mobi_app: 'web' })
  const end = Math.trunc(Number(options.endSeqno) || 0)
  const begin = Math.trunc(Number(options.beginSeqno) || 0)
  if (end > 0) query.set('end_seqno', String(end))
  if (begin > 0) query.set('begin_seqno', String(begin))
  const data = await biliGetJson(DM_API + '/svr_sync/v1/svr_sync/fetch_session_msgs?' + query.toString(), biliDmHeaders(cred), fetchImpl, timeoutMs)
  const list = Array.isArray(data.messages) ? data.messages : []
  const myUid = Number(cred.dedeuserid)
  const messages: BiliDmMessage[] = list.slice().reverse().map((raw: any) => parseBiliDmMessage(raw, myUid))
  const seqnos = messages.map(message => message.seqno).filter((seqno): seqno is number => typeof seqno === 'number' && seqno > 0)
  const serverMin = Number(data.min_seqno)
  const serverMax = Number(data.max_seqno)
  const minSeqno = seqnos.length ? Math.min(...seqnos) : (Number.isFinite(serverMin) && serverMin > 0 ? serverMin : undefined)
  const maxSeqno = seqnos.length ? Math.max(...seqnos) : (Number.isFinite(serverMax) && serverMax > 0 ? serverMax : undefined)
  const rawHasMore = data.has_more ?? data.hasMore
  const hasMore = rawHasMore === undefined || rawHasMore === null ? undefined : rawHasMore === true || Number(rawHasMore) > 0
  return {
    messages, count: list.length,
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(minSeqno !== undefined ? { minSeqno } : {}),
    ...(maxSeqno !== undefined ? { maxSeqno } : {}),
  }
}

/** Read the most recent messages of one DM conversation (API returns newest first; reversed to oldest→newest). */
export async function biliFetchSessionMsgs(cred: BiliCredential, uid: string, size = 10, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliDmMessage[]> {
  return (await biliFetchSessionMsgsPage(cred, uid, { size }, fetchImpl, timeoutMs)).messages
}

/** One page of top-level comments plus the API total (`data.page.count`) when supplied. */
export type BiliFetchedCommentPage = { rows: BiliFetchedComment[]; total?: number }

/** Read one page (`pn`, 1-based) of top-level comments of one video; rows keep the fields the unified source maps/filters. */
export async function biliFetchCommentsPageAt(cred: BiliCredential, video: { bv: string; oid: number }, page = 1, pageSize = 10, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliFetchedCommentPage> {
  const ps = Math.max(1, Math.min(20, Math.trunc(Number(pageSize) || 10)))
  const pn = Math.max(1, Math.trunc(Number(page) || 1))
  // sort=0 is chronological (newest first); sort=2 is "hot" and would hide new low-rank comments on later pages.
  const url = `https://api.bilibili.com/x/v2/reply?type=1&oid=${Number(video.oid)}&pn=${pn}&ps=${ps}&sort=0`
  const data = await biliGetJson(url, biliCommentHeaders(cred), fetchImpl, timeoutMs)
  const replies = Array.isArray(data.replies) ? data.replies : []
  const rows: BiliFetchedComment[] = []
  for (const r of replies as Array<Record<string, any>>) {
    const msg = String(r?.content?.message ?? '').slice(0, 160)
    const sole = /^(\s*@[^\s@]+)+\s*$/.test(msg)
    rows.push({
      bv: video.bv, oid: Number(video.oid), rpid: Number(r?.rpid ?? 0),
      uname: String(r?.member?.uname ?? ''), mid: String(r?.member?.mid ?? ''),
      text: msg, like: Number(r?.like ?? 0), ctime: Number(r?.ctime ?? 0),
      replied: Boolean(r?.replies?.length) || sole, soleMention: sole,
    })
  }
  const total = Number(data?.page?.count)
  return { rows, ...(Number.isFinite(total) && total >= 0 ? { total } : {}) }
}

/** Read page 1 of top-level comments of one video; rows keep the fields the unified source maps/filters. */
export async function biliFetchCommentsPage(cred: BiliCredential, video: { bv: string; oid: number }, pageSize = 10, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<BiliFetchedComment[]> {
  return (await biliFetchCommentsPageAt(cred, video, 1, pageSize, fetchImpl, timeoutMs)).rows
}

/**
 * Lightweight read probe (`GET /x/web-interface/nav`, no WBI cache side effects) used after a cooldown expires:
 * success means B站 is answering normally again; 412 re-trips the cooldown; other failures throw classified errors.
 */
export async function biliProbe(cred: BiliCredential, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 20000): Promise<void> {
  const headers = {
    'User-Agent': BILI_USER_AGENT,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    Cookie: biliCookieHeader(cred),
  }
  await biliGetJson(NAV_URL, headers, fetchImpl, timeoutMs)
}
