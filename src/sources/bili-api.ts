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

export const DEFAULT_CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', 'antworks', 'bili_credential.json')

/** 凭据路径：默认 ~/.dsh/antworks/bili_credential.json，可用 ANTWORKS_BILI_CREDENTIAL 覆盖（两个 B站源共用这一份）。 */
export function credentialFile(): string {
  return process.env.ANTWORKS_BILI_CREDENTIAL || DEFAULT_CREDENTIAL_FILE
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
 * 出站投递失败。retryable=false 是 B站已明确拒绝或风控（412、非 JSON、业务 code!=0、目标缺失等），
 * 交给各 Source 的 channel 包装层转成 'gone' 让 outbox 停止重试；retryable=true 只是传输层不确定失败
 * （超时/连接错误），抛给 outbox 按 5s→10s→…→300s 退避重试。
 */
export class BiliOutboundError extends Error {
  readonly retryable: boolean
  constructor(message: string, retryable = false) {
    super(message)
    this.name = 'BiliOutboundError'
    this.retryable = retryable
  }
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

/** GET nav 取 WBI 密钥（带当前凭据 Cookie）；412/非 JSON/缺少 wbi_img 都抛可读错误并保留 retryable 分类。 */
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
      if (error instanceof Error && error.name === 'AbortError') throw new BiliOutboundError('B站 WBI 密钥请求超时', true)
      throw new BiliOutboundError('B站 WBI 密钥网络请求失败：' + (error instanceof Error ? error.message : String(error)), true)
    }
    if (res.status === 412) throw new BiliOutboundError('B站 412 风控（获取 WBI 签名密钥时），未发送', false)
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

/** 供两个出站 channel 复用：把终态拒绝转成 'gone' 并留下可读告警，其余错误原样抛出交给 outbox。 */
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
