import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { threadKey, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { BiliOutboundError, clearWbiCache, signWbiQuery, wbiMixinKey } from '../src/sources/bili-api.ts'
import {
  BILI_DM_DEV_ID, biliDmHeaders, biliDmKind, dmKeyId, dmTrigger, fetchSessionMsgs, getSessions, inject, loadCredential, name, pollOnce, runBiliDmLoop,
  sendDmMessage, sendDmWithPolicy, type BiliCredential, type BiliDmConfig,
} from '../src/sources/bili-dm.ts'

const CRED: BiliCredential = { sessdata: 'SESS', bili_jct: 'JCT', buvid3: 'BUV', dedeuserid: '999' }
const CONFIG: BiliDmConfig = { pollSeconds: 120, size: 10 }

type RawMessage = {
  msg_key?: string
  msg_seqno?: number
  timestamp: number
  sender_uid: number
  content: string
  msg_type?: number
}
type RawSession = { talker_id: number | string; unread_count?: number | string; last_msg?: { timestamp?: number | string } }
type NetState = { sessions: RawSession[]; messages: Record<string, RawMessage[]> }

const rawMessage = (over: Partial<RawMessage> = {}): RawMessage => ({
  msg_key: 'mk-1', timestamp: 1000, sender_uid: 100, msg_type: 1,
  content: JSON.stringify({ content: '消息' }), ...over,
})
const rawSession = (over: Partial<RawSession> = {}): RawSession => ({
  talker_id: 100, unread_count: 0, last_msg: { timestamp: 1000 }, ...over,
})
const jsonResponse = (body: unknown, status = 200): Response =>
  ({ status, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response)

function router(state: NetState) {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
    calls.push({ url, init })
    if (url.pathname.endsWith('/get_sessions')) return jsonResponse({ code: 0, data: { session_list: state.sessions } })
    if (url.pathname.endsWith('/fetch_session_msgs')) {
      const uid = url.searchParams.get('talker_id') ?? ''
      return jsonResponse({ code: 0, data: { messages: state.messages[uid] ?? [] } })
    }
    throw new Error('unexpected request ' + url.pathname)
  })
  return {
    fetchMock, fetchImpl: fetchMock as unknown as typeof fetch, calls,
    messageCalls: () => calls.filter(c => c.url.pathname.endsWith('/fetch_session_msgs')),
  }
}

function fakeCtx() {
  const state = new Map<string, unknown>()
  const received: Trigger[] = []
  const receive = vi.fn(async (trigger: Trigger): Promise<void> => { received.push(trigger) })
  return {
    state: {
      get: (k: string) => state.get(k),
      set: (k: string, v: unknown) => { if (v === undefined) state.delete(k); else state.set(k, v) },
    },
    receive, received, stateMap: state,
  }
}

describe('bili-dm source', () => {
  it('配置、导出与 kind 元数据：pollSeconds 默认 120（60–86400），size 默认 10', () => {
    expect(biliDmKind.schema.parse({})).toEqual({ pollSeconds: 120, size: 10 })
    expect(biliDmKind.schema.parse({ pollSeconds: 60, size: 50 })).toEqual({ pollSeconds: 60, size: 50 })
    expect(() => biliDmKind.schema.parse({ pollSeconds: 59 })).toThrow()
    expect(() => biliDmKind.schema.parse({ pollSeconds: 86401 })).toThrow()
    expect(() => biliDmKind.schema.parse({ size: 0 })).toThrow()
    expect(() => biliDmKind.schema.parse({ size: 51 })).toThrow()
    expect(() => biliDmKind.schema.parse({ extra: true })).toThrow()
    expect(name).toBe('dsh-superagent-bili-dm')
    expect(inject).toEqual(['orchestrator'])
    expect(biliDmKind.kind).toBe('bili-dm')
    expect(biliDmKind.health).toEqual(['bili-dm'])
    expect(biliDmKind.scope?.({ meta: {} }, CONFIG)).toEqual({ listened: true, observed: true, row: 'bili-dm' })
    expect(biliDmKind.channel).toBeDefined()
    expect(biliDmKind.channel!.link({ uid: '100' }, {})).toEqual({
      url: 'https://message.bilibili.com/#/whisper/mid100',
      label: { zh: 'B站私信 · UID 100', en: 'Bilibili DM · UID 100' },
    })
    expect(biliDmKind.channel!.link({}, {})).toEqual({ url: '', label: { zh: 'B站私信', en: 'Bilibili direct message' } })
    expect(biliDmKind.policy!.schema.parse({})).toEqual({ allowed: [] })
    expect(biliDmKind.policy!.rows!(CONFIG as never)[0]!.id).toBe('bili-dm')
  })

  it('读取凭据文件并校验，错误不泄露 Cookie 值；headers 带 UA/Referer/Cookie', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bili-dm-'))
    try {
      const file = join(dir, 'bili_credential.json')
      writeFileSync(file, JSON.stringify({ sessdata: 'S', bili_jct: 'J', buvid3: 'B', dedeuserid: 123 }), 'utf8')
      expect(loadCredential(file)).toEqual({ sessdata: 'S', bili_jct: 'J', buvid3: 'B', dedeuserid: '123' })
      writeFileSync(file, JSON.stringify({ sessdata: 'SECRET-SESS' }), 'utf8')
      let message = ''
      try { loadCredential(file) } catch (error) { message = String(error) }
      expect(message).toMatch(/dedeuserid/)
      expect(message).not.toContain('SECRET-SESS')
      expect(() => loadCredential(join(dir, 'missing.json'))).toThrow(/无法读取/)
      const headers = new Headers(biliDmHeaders(CRED))
      expect(headers.get('user-agent')).toContain('Mozilla/5.0')
      expect(headers.get('referer')).toBe('https://message.bilibili.com/')
      expect(headers.get('cookie')).toContain('SESSDATA=SESS')
      expect(headers.get('cookie')).toContain('bili_jct=JCT')
      expect(headers.get('cookie')).toContain('buvid3=BUV')
      expect(headers.get('cookie')).toContain('DedeUserID=999')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('get_sessions：GET + UA/Referer/Cookie，映射会话并过滤无效 uid', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => jsonResponse({
      code: 0, data: { session_list: [
        { talker_id: 100, unread_count: 2, last_msg: { timestamp: 1700 } },
        { talker_id: 200, unread_count: '0', last_msg: { timestamp: '1800' } },
        { talker_id: 0, unread_count: 1, last_msg: { timestamp: 9 } },
      ] },
    }))
    const sessions = await getSessions(CRED, fetchMock as unknown as typeof fetch)
    expect(sessions).toEqual([{ uid: '100', unread: 2, lastTs: 1700 }, { uid: '200', unread: 0, lastTs: 1800 }])
    const [input, init] = fetchMock.mock.calls[0]!
    const url = new URL(String(input))
    expect(url.origin + url.pathname).toBe('https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ session_type: '1', group_id: '0', Build: '0', mobi_app: 'web' })
    expect(init?.method).toBe('GET')
    const headers = new Headers(init?.headers)
    expect(headers.get('user-agent')).toContain('Mozilla/5.0')
    expect(headers.get('referer')).toBe('https://message.bilibili.com/')
    expect(headers.get('cookie')).toContain('SESSDATA=SESS')
    expect(headers.get('cookie')).toContain('bili_jct=JCT')
    expect(headers.get('cookie')).toContain('buvid3=BUV')
  })

  it('fetch_session_msgs：GET/size/翻成时间升序，识别 fromMe、分享卡片与空消息', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => jsonResponse({ code: 0, data: { messages: [
      rawMessage({ msg_key: 'new', timestamp: 300, content: JSON.stringify({ content: '新消息' }) }),
      rawMessage({ msg_key: 'mine', timestamp: 200, sender_uid: 999, content: JSON.stringify({ content: '我发的' }) }),
      rawMessage({ msg_key: 'card', timestamp: 150, msg_type: 7, content: JSON.stringify({ bvid: 'BV1TESTHash0', title: '视频标题', author: 'UP主' }) }),
      rawMessage({ msg_key: 'empty', timestamp: 100, content: JSON.stringify({ content: '   ' }) }),
    ] } }))
    const rows = await fetchSessionMsgs(CRED, '100', 10, fetchMock as unknown as typeof fetch)
    const [input, init] = fetchMock.mock.calls[0]!
    const url = new URL(String(input))
    expect(url.origin + url.pathname).toBe('https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ talker_id: '100', session_type: '1', size: '10', build: '0', mobi_app: 'web' })
    expect(init?.method).toBe('GET')
    expect(new Headers(init?.headers).get('cookie')).toContain('SESSDATA=SESS')
    expect(rows.map(row => row.key)).toEqual(['empty', 'card', 'mine', 'new'])
    expect(rows.find(row => row.key === 'new')).toMatchObject({ text: '新消息', fromMe: false, ts: 300 })
    expect(rows.find(row => row.key === 'mine')).toMatchObject({ text: '我发的', fromMe: true })
    expect(rows.find(row => row.key === 'card')).toMatchObject({ text: '[分享视频] 视频标题 / UP主 BV1TESTHash0', kind: 7 })
    expect(rows.find(row => row.key === 'empty')?.text).toBe('')
    // 缺 msg_key 时退到 msg_seqno；size 超上限时夹到 50
    const second = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => jsonResponse({ code: 0, data: { messages: [
      rawMessage({ msg_key: '', msg_seqno: 42, timestamp: 500 }),
    ] } }))
    const fallback = await fetchSessionMsgs(CRED, '100', 99, second as unknown as typeof fetch)
    expect(fallback[0]?.key).toBe('42')
    expect(new URL(String(second.mock.calls[0]![0])).searchParams.get('size')).toBe('50')
  })

  it('首轮 seed 不发、unchanged 不拉取；unread>0 即使 lastTs 未变也会拉取但已见消息不重发', async () => {
    const state: NetState = {
      sessions: [rawSession({ unread_count: 2, last_msg: { timestamp: 1000 } })],
      messages: { '100': [
        rawMessage({ msg_key: 'old-2', timestamp: 1000, content: JSON.stringify({ content: '旧2' }) }),
        rawMessage({ msg_key: 'old-1', timestamp: 900, content: JSON.stringify({ content: '旧1' }) }),
        rawMessage({ msg_key: 'mine', timestamp: 800, sender_uid: 999, content: JSON.stringify({ content: '我自己' }) }),
      ] },
    }
    const net = router(state)
    const ctx = fakeCtx()
    const r1 = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(r1).toEqual({ sessions: 1, fetched: 3, fresh: 2, emitted: 0, seeded: true })
    expect(ctx.receive).not.toHaveBeenCalled()
    expect(net.messageCalls()).toHaveLength(1)
    // 已读且 lastTs 没变：不再拉该会话
    state.sessions = [rawSession({ unread_count: 0, last_msg: { timestamp: 1000 } })]
    const r2 = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(r2).toEqual({ sessions: 1, fetched: 0, fresh: 0, emitted: 0, seeded: false })
    expect(net.messageCalls()).toHaveLength(1)
    expect(ctx.receive).not.toHaveBeenCalled()
    // unread>0 但 lastTs 没变：仍拉取；上一轮已见的不重发
    state.sessions = [rawSession({ unread_count: 1, last_msg: { timestamp: 1000 } })]
    const r3 = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(r3).toEqual({ sessions: 1, fetched: 3, fresh: 0, emitted: 0, seeded: false })
    expect(net.messageCalls()).toHaveLength(2)
    expect(ctx.receive).not.toHaveBeenCalled()
  })

  it('之后新消息才 emit：lastTs 变化或 unread>0 触发拉取，按 uid:msg_key 去重，同 key 不同 uid 各自成 Trigger', async () => {
    const state: NetState = {
      sessions: [rawSession({ unread_count: 0, last_msg: { timestamp: 1000 } })],
      messages: { '100': [rawMessage({ msg_key: 'old', timestamp: 1000, content: JSON.stringify({ content: '旧消息' }) })] },
    }
    const net = router(state)
    const ctx = fakeCtx()
    await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    const before = net.messageCalls().length
    const idle = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(idle).toMatchObject({ fetched: 0, fresh: 0, emitted: 0 })
    expect(net.messageCalls()).toHaveLength(before)
    // uid 100 lastTs 变化（unread=0），新增两条；uid 200 unread>0，同 msg_key 'new-1' 属于另一个会话
    state.sessions = [
      rawSession({ talker_id: 100, unread_count: 0, last_msg: { timestamp: 2000 } }),
      rawSession({ talker_id: 200, unread_count: 1, last_msg: { timestamp: 1500 } }),
    ]
    state.messages = {
      '100': [
        rawMessage({ msg_key: 'new-2', timestamp: 2000, content: JSON.stringify({ content: '第二条新消息' }) }),
        rawMessage({ msg_key: 'new-1', timestamp: 1500, content: JSON.stringify({ content: '第一条新消息' }) }),
        rawMessage({ msg_key: 'old', timestamp: 1000, content: JSON.stringify({ content: '旧消息' }) }),
      ],
      '200': [rawMessage({ msg_key: 'new-1', timestamp: 1500, sender_uid: 200, content: JSON.stringify({ content: '另一个会话' }) })],
    }
    const r = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(r).toEqual({ sessions: 2, fetched: 4, fresh: 3, emitted: 3, seeded: false })
    expect(ctx.received.map(t => t.text)).toEqual([
      'B站私信 · uid 100：第一条新消息',
      'B站私信 · uid 100：第二条新消息',
      'B站私信 · uid 200：另一个会话',
    ])
    const first = ctx.received[0]!
    expect(first).toMatchObject({
      source: 'bili-dm', human: true, addressed: 'direct', at: new Date(1500 * 1000).toISOString(),
      actor: { source: 'bili-dm', id: '100' },
      threads: [{ source: 'bili-dm', id: '100' }],
      channel: { source: 'bili-dm', thread: 'bili-dm:100', address: { uid: '100' } },
      meta: { uid: '100', key: 'new-1', msgKey: 'new-1', ts: 1500, text: '第一条新消息' },
    })
    expect(threadKey(first.threads[0]!)).toBe('bili-dm:100')
    expect(first.channel?.thread).toBe(threadKey(first.threads[0]!))
    expect(first.id).toBe(dmTrigger('100', { key: 'new-1', ts: 1500, fromMe: false, text: '第一条新消息', kind: 1 })?.id)
    expect(new Set(ctx.received.map(t => t.id)).size).toBe(3)
    // unread>0 强制重拉同一批：全部已见，不重发
    state.sessions = state.sessions.map(s => ({ ...s, unread_count: 1 }))
    const again = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(again).toMatchObject({ fetched: 4, fresh: 0, emitted: 0, seeded: false })
    expect(ctx.received).toHaveLength(3)
  })

  it('过滤 fromMe 与空消息：只 emit 对方发来的非空文本；dmTrigger 同样拒绝', async () => {
    const state: NetState = {
      sessions: [rawSession({ unread_count: 0, last_msg: { timestamp: 1000 } })],
      messages: { '100': [rawMessage({ msg_key: 'old', timestamp: 1000, content: JSON.stringify({ content: '旧消息' }) })] },
    }
    const net = router(state)
    const ctx = fakeCtx()
    await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    state.sessions = [rawSession({ unread_count: 1, last_msg: { timestamp: 2000 } })]
    state.messages = { '100': [
      rawMessage({ msg_key: 'mine-new', timestamp: 2000, sender_uid: 999, content: JSON.stringify({ content: '我发的新消息' }) }),
      rawMessage({ msg_key: 'blank', timestamp: 1900, content: JSON.stringify({ content: '   ' }) }),
      rawMessage({ msg_key: 'image', timestamp: 1850, msg_type: 2, content: JSON.stringify({ url: 'https://example.invalid/a.jpg' }) }),
      rawMessage({ msg_key: 'card', timestamp: 1800, msg_type: 7, content: JSON.stringify({ bvid: 'BV1TESTHash0', title: '视频标题', author: 'UP主' }) }),
      rawMessage({ msg_key: 'good', timestamp: 1700, content: JSON.stringify({ content: '新私信' }) }),
      rawMessage({ msg_key: 'old', timestamp: 1000, content: JSON.stringify({ content: '旧消息' }) }),
    ] }
    const r = await pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: net.fetchImpl })
    expect(r).toEqual({ sessions: 1, fetched: 6, fresh: 4, emitted: 2, seeded: false })
    expect(ctx.received.map(t => t.text)).toEqual([
      'B站私信 · uid 100：新私信',
      'B站私信 · uid 100：[分享视频] 视频标题 / UP主 BV1TESTHash0',
    ])
    expect(ctx.received.some(t => ['mine-new', 'blank', 'image'].includes(String(t.meta.key)))).toBe(false)
    expect(dmTrigger('100', { key: 'mine', ts: 1, fromMe: true, text: 'x', kind: 1 })).toBeUndefined()
    expect(dmTrigger('100', { key: 'blank', ts: 1, fromMe: false, text: '  ', kind: 1 })).toBeUndefined()
    expect(dmTrigger('100', { key: '', ts: 1, fromMe: false, text: 'x', kind: 1 })).toBeUndefined()
    expect(dmKeyId('100', 'k')).toBe('100:k')
    expect(dmKeyId('100', 'k')).not.toBe(dmKeyId('200', 'k'))
  })

  it('接口错误抛出可读错误：code!=0 / 非 JSON / 412', async () => {
    const ctx = fakeCtx()
    const apiError = vi.fn(async (): Promise<Response> => jsonResponse({ code: -101, message: '账号未登录' }))
    await expect(pollOnce(ctx as never, CONFIG, { credential: CRED, fetch: apiError as unknown as typeof fetch }))
      .rejects.toThrow(/code -101.*账号未登录/)
    const nonJson = vi.fn(async (): Promise<Response> => ({ status: 200, json: async () => { throw new Error('bad json') } } as unknown as Response))
    await expect(getSessions(CRED, nonJson as unknown as typeof fetch)).rejects.toThrow(/非 JSON/)
    const risk = vi.fn(async (): Promise<Response> => jsonResponse({}, 412))
    await expect(getSessions(CRED, risk as unknown as typeof fetch)).rejects.toThrow(/412/)
  })

  it('错误上报：一轮失败 report error，下一轮继续并恢复 report ready，间隔为 pollSeconds', async () => {
    let round = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      expect(url.pathname.endsWith('/get_sessions')).toBe(true)
      round += 1
      if (round === 1) throw new Error('network down')
      return jsonResponse({ code: 0, data: { session_list: [] } })
    })
    const reports: Array<{ entry: string; value: { state: string; detail?: string; at?: string } }> = []
    const waits: number[] = []
    const controller = new AbortController()
    const source = {
      ready: Promise.resolve(),
      config: () => CONFIG,
      state: { get: () => undefined, set: () => {} },
      receive: vi.fn(),
      report: (entry: string, value: { state: string; detail?: string; at?: string }) => { reports.push({ entry, value }) },
    } as unknown as Parameters<typeof runBiliDmLoop>[0]
    const wait = async (ms: number, _signal: AbortSignal): Promise<void> => {
      waits.push(ms)
      if (waits.length >= 2) controller.abort()
    }
    await runBiliDmLoop(source, controller.signal, { deps: { credential: CRED, fetch: fetchMock as unknown as typeof fetch }, wait })
    expect(round).toBe(2)
    expect(reports.map(r => r.value.state)).toEqual(['error', 'ready'])
    expect(reports[0]).toMatchObject({ entry: 'bili-dm', value: { state: 'error', detail: expect.stringContaining('network down') } })
    expect(reports[1]).toMatchObject({ entry: 'bili-dm', value: { state: 'ready' } })
    expect(reports[1]!.value.detail).toContain('sessions 0')
    expect(waits).toEqual([120000, 120000])
  })
})


describe('bili-dm outbound channel (WBI + send_msg)', () => {
  // Python 参考库 bilibili_api 17.4.2 用官方示例 wbi_img 算出的向量（见 utils/network.py:1509/1915/1927）。
  const MIXIN = 'ea1db124af3c7062474693fa704f4ff8'
  const NOW = 1700000000
  let dir = ''
  let previous: string | undefined
  beforeEach(() => {
    previous = process.env.ANTWORKS_BILI_CREDENTIAL
    dir = mkdtempSync(join(tmpdir(), 'bili-dm-out-'))
    writeFileSync(join(dir, 'cred.json'), JSON.stringify(CRED), 'utf8')
    process.env.ANTWORKS_BILI_CREDENTIAL = join(dir, 'cred.json')
    clearWbiCache()
  })
  afterEach(() => {
    clearWbiCache()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (previous === undefined) delete process.env.ANTWORKS_BILI_CREDENTIAL
    else process.env.ANTWORKS_BILI_CREDENTIAL = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const dmMessage = (text = '你好，世界 🐟\n第二行', uid = '100'): OutboundMessage => ({
    id: 'reply:bili-dm:' + uid + ':' + text,
    channel: { source: 'bili-dm', thread: 'bili-dm:' + uid, address: { uid } },
    text, kind: 'reply',
  })

  it('WBI 纯函数对照 Python bilibili_api 17.4.2 测试向量：mixin key 置换、去旧 w_rid/覆盖 wts、MD5 签名', () => {
    const img = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png'
    const sub = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
    const mixin = wbiMixinKey(img, sub)
    expect(mixin).toBe(MIXIN)
    const signed = signWbiQuery({ w_sender_uid: 999, w_receiver_id: 100 }, mixin, NOW)
    expect(signed.wts).toBe(NOW)
    expect(signed.w_rid).toBe('ae8980813cd401c4b54ff06bff00ae8d')
    expect(signed.query).toBe('w_receiver_id=100&w_sender_uid=999&web_location=1550101&wts=1700000000&w_rid=ae8980813cd401c4b54ff06bff00ae8d')
    // 旧 w_rid 被丢弃、wts 被当前时间覆盖；重复调用结果稳定。
    expect(signWbiQuery({ w_sender_uid: 999, w_receiver_id: 100, w_rid: 'old', wts: 1 }, mixin, NOW)).toEqual(signed)
  })

  it('send_msg：POST 表单 + WBI query；中文 JSON 内容、发送者/接收者/csrf/Cookie 均正确，成功返回 sent', async () => {
    const fetchMock = vi.fn(async (): Promise<Response> => jsonResponse({ code: 0, message: '0', data: { msg_key: 'mk-new' } }))
    const text = '你好，世界 🐟\n第二行 & a=b'
    const result = await sendDmMessage(CRED, '100', text, { fetch: fetchMock as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })
    expect(result).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    const url = new URL(String(input))
    expect(url.origin + url.pathname).toBe('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg')
    expect(init.method).toBe('POST')
    const headers = new Headers(init.headers)
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(headers.get('user-agent')).toContain('Mozilla/5.0')
    expect(headers.get('referer')).toBe('https://message.bilibili.com/')
    expect(headers.get('origin')).toBe('https://message.bilibili.com')
    const cookie = headers.get('cookie') ?? ''
    for (const part of ['SESSDATA=SESS', 'bili_jct=JCT', 'buvid3=BUV', 'DedeUserID=999']) expect(cookie).toContain(part)
    // 独立按参考算法算 w_rid：sorted urlencode + mixin key 的 MD5。
    const base = 'w_receiver_id=100&w_sender_uid=999&web_location=1550101&wts=' + NOW
    const expectedRid = createHash('md5').update(base + MIXIN, 'utf8').digest('hex')
    expect(expectedRid).toBe('ae8980813cd401c4b54ff06bff00ae8d')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      w_sender_uid: '999', w_receiver_id: '100', wts: String(NOW), web_location: '1550101', w_rid: expectedRid,
    })
    expect(url.searchParams.get('w_rid')).toHaveLength(32)
    expect(init.body).toBeInstanceOf(URLSearchParams)
    const rawBody = String(init.body)
    expect(rawBody).toContain(encodeURIComponent('你好，世界'))
    const form = init.body as URLSearchParams
    expect(form.get('msg[sender_uid]')).toBe('999')
    expect(form.get('msg[receiver_id]')).toBe('100')
    expect(form.get('msg[receiver_type]')).toBe('1')
    expect(form.get('msg[msg_type]')).toBe('1')
    expect(form.get('msg[msg_status]')).toBe('0')
    expect(form.get('msg[dev_id]')).toBe(BILI_DM_DEV_ID)
    expect(form.get('msg[new_face_version]')).toBe('0')
    expect(form.get('msg[timestamp]')).toBe(String(NOW))
    expect(form.get('csrf')).toBe('JCT')
    expect(form.get('csrf_token')).toBe('JCT')
    expect(form.get('from_filework')).toBe('0')
    expect(form.get('build')).toBe('0')
    expect(form.get('mobi_app')).toBe('web')
    const encoded = form.get('msg[content]')!
    expect(encoded).toBe(JSON.stringify({ content: text }))
    expect(JSON.parse(encoded)).toEqual({ content: text })
    expect(JSON.parse(encoded).content).toBe(text)
  })

  it('channel.send：先 GET nav 取 wbi_img 并缓存，再用 WBI 签名的 query 发 send_msg；第二次不再取 nav', async () => {
    const NAV = 'https://api.bilibili.com/x/web-interface/nav'
    const img = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png'
    const sub = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
    const calls: Array<{ url: URL; init: RequestInit | undefined }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      calls.push({ url, init })
      if (url.origin + url.pathname === NAV) return jsonResponse({ code: 0, data: { wbi_img: { img_url: img, sub_url: sub } } })
      if (url.pathname.endsWith('/web_im/v1/web_im/send_msg')) return jsonResponse({ code: 0, data: { msg_key: 'mk' } })
      throw new Error('unexpected request ' + url.pathname)
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await biliDmKind.channel!.send({} as never, dmMessage('私信正文'))
    expect(result).toBe('sent')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe(NAV)
    expect(calls[0]!.init?.method).toBe('GET')
    const navHeaders = new Headers(calls[0]!.init?.headers)
    expect(navHeaders.get('cookie')).toContain('SESSDATA=SESS')
    expect(navHeaders.get('cookie')).toContain('DedeUserID=999')
    const sendUrl = calls[1]!.url
    expect(sendUrl.origin + sendUrl.pathname).toBe('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg')
    const params = Object.fromEntries(sendUrl.searchParams)
    expect(params).toMatchObject({ w_sender_uid: '999', w_receiver_id: '100', web_location: '1550101' })
    expect(Number(params.wts)).toBeGreaterThan(1700000000)
    const expectedRid = createHash('md5').update('w_receiver_id=100&w_sender_uid=999&web_location=1550101&wts=' + params.wts + MIXIN, 'utf8').digest('hex')
    expect(params.w_rid).toBe(expectedRid)
    expect(new URLSearchParams(String(calls[1]!.init?.body)).get('msg[content]')).toBe(JSON.stringify({ content: '私信正文' }))
    // 密钥缓存命中：第二次只发 send_msg，不再请求 nav。
    fetchMock.mockClear()
    calls.length = 0
    expect(await biliDmKind.channel!.send({} as never, dmMessage('第二条'))).toBe('sent')
    expect(calls.map(call => call.url.origin + call.url.pathname)).toEqual(['https://api.vc.bilibili.com/web_im/v1/web_im/send_msg'])
  })

  it.each([
    ['HTTP 412 风控', () => jsonResponse({}, 412), /412.*风控/, /412.*风控/],
    ['非 JSON 响应', () => ({ status: 200, json: async () => { throw new Error('bad json') } } as unknown as Response), /非 JSON/, /非 JSON/],
    ['业务 code!=0', () => jsonResponse({ code: -101, message: '账号未登录' }), /发送失败：code -101.*账号未登录/, /code -101.*账号未登录/],
  ])('%s：低层抛不可重试的可读 BiliOutboundError；策略返回 gone、只请求一次并告警（outbox 记 dropped）', async (_name, makeResponse, lowLevelRe, warningRe) => {
    const fetchMock = vi.fn(async (): Promise<Response> => makeResponse())
    const low = await sendDmMessage(CRED, '100', '回复', { fetch: fetchMock as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })
      .then(() => undefined, (error: unknown) => error)
    expect(low).toBeInstanceOf(BiliOutboundError)
    expect((low as BiliOutboundError).retryable).toBe(false)
    expect((low as Error).message).toMatch(lowLevelRe)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockClear()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await sendDmWithPolicy(CRED, '100', '回复', { fetch: fetchMock as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })
    expect(result).toBe('gone')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = String(warn.mock.calls[0]![0])
    expect(logged).toMatch(warningRe)
    expect(logged).toContain('channelGone')
  })

  it('WBI nav 失败也分级：412/非 JSON 不可重试且不发 send_msg；网络异常 retryable=true', async () => {
    const risk = vi.fn(async (): Promise<Response> => jsonResponse({}, 412))
    const a = await sendDmMessage(CRED, '100', '回复', { fetch: risk as unknown as typeof fetch, nowSeconds: NOW }).then(() => undefined, (error: unknown) => error)
    expect(a).toBeInstanceOf(BiliOutboundError)
    expect((a as BiliOutboundError).retryable).toBe(false)
    expect((a as Error).message).toMatch(/412.*风控.*WBI/)
    expect(risk).toHaveBeenCalledTimes(1)
    clearWbiCache()
    const nonJson = vi.fn(async (): Promise<Response> => ({ status: 200, json: async () => { throw new Error('bad') } } as unknown as Response))
    const b = await sendDmMessage(CRED, '100', '回复', { fetch: nonJson as unknown as typeof fetch, nowSeconds: NOW }).then(() => undefined, (error: unknown) => error)
    expect(b).toBeInstanceOf(BiliOutboundError)
    expect((b as BiliOutboundError).retryable).toBe(false)
    expect((b as Error).message).toMatch(/WBI.*非 JSON/)
    expect(nonJson).toHaveBeenCalledTimes(1)
    clearWbiCache()
    const down = vi.fn(async (): Promise<Response> => { throw new Error('dns down') })
    const c = await sendDmMessage(CRED, '100', '回复', { fetch: down as unknown as typeof fetch, nowSeconds: NOW }).then(() => undefined, (error: unknown) => error)
    expect(c).toBeInstanceOf(BiliOutboundError)
    expect((c as BiliOutboundError).retryable).toBe(true)
    expect((c as Error).message).toMatch(/WBI 密钥网络请求失败.*dns down/)
  })

  it('超时/网络异常：策略原样抛出 retryable=true 的可读错误交 outbox 退避，不伪装成功或 gone', async () => {
    const network = vi.fn(async (): Promise<Response> => { throw new Error('ECONNRESET') })
    const low = await sendDmMessage(CRED, '100', '回复', { fetch: network as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })
      .then(() => undefined, (error: unknown) => error)
    expect(low).toBeInstanceOf(BiliOutboundError)
    expect((low as BiliOutboundError).retryable).toBe(true)
    expect((low as Error).message).toMatch(/发送网络请求失败.*ECONNRESET/)
    await expect(sendDmWithPolicy(CRED, '100', '回复', { fetch: network as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW }))
      .rejects.toThrow(/发送网络请求失败.*ECONNRESET/)
    expect(network).toHaveBeenCalledTimes(2)
    const timeout = vi.fn(async (): Promise<Response> => { const error = new Error('aborted'); error.name = 'AbortError'; throw error })
    const aborted = await sendDmMessage(CRED, '100', '回复', { fetch: timeout as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })
      .then(() => undefined, (error: unknown) => error)
    expect(aborted).toBeInstanceOf(BiliOutboundError)
    expect((aborted as BiliOutboundError).retryable).toBe(true)
    expect((aborted as Error).message).toMatch(/超时.*重复风险/)
  })

  it('缺 bili_jct 抛可读错误（不发请求、由 outbox 重试）；目标 UID/内容非法直接 gone 不请求', async () => {
    const fetchMock = vi.fn(async (): Promise<Response> => jsonResponse({ code: 0 }))
    await expect(sendDmWithPolicy({ ...CRED, bili_jct: undefined }, '100', '回复', { fetch: fetchMock as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW }))
      .rejects.toThrow(/bili_jct/)
    expect(fetchMock).not.toHaveBeenCalled()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await sendDmWithPolicy(CRED, 'not-a-uid', '回复', { fetch: fetchMock as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })).toBe('gone')
    expect(await sendDmWithPolicy(CRED, '100', '   ', { fetch: fetchMock as unknown as typeof fetch, mixinKey: MIXIN, nowSeconds: NOW })).toBe('gone')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(2)
  })
})
