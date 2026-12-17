import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { threadKey, type Trigger } from '../src/core/index.ts'
import {
  biliDmHeaders, biliDmKind, dmKeyId, dmTrigger, fetchSessionMsgs, getSessions, inject, loadCredential, name, pollOnce, runBiliDmLoop,
  type BiliCredential, type BiliDmConfig,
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
    expect(biliDmKind.channel).toBeUndefined()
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
      meta: { uid: '100', key: 'new-1', msgKey: 'new-1', ts: 1500, text: '第一条新消息' },
    })
    expect(threadKey(first.threads[0]!)).toBe('bili-dm:100')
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
