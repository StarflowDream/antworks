import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { threadKey, type OutboundMessage } from '../src/core/index.ts'
import { BiliOutboundError, type BiliCredential } from '../src/sources/bili-api.ts'
import { biliCommentsKind, commentKeyId, commentTrigger, pollOnce, sendCommentReply, type BiliComment, type BiliCommentsConfig } from '../src/sources/bili-comments.ts'

const comment = (over: Partial<BiliComment> = {}): BiliComment => ({
  bv: 'BV1TEST', oid: 117500574433507, rpid: 327157260448, uid: 'OnlyClaws-ESP框架',
  text: '这期说了一个可验证的点', like: 3, ctime: 1797400000, replied: false, skipped: null, ...over,
})

const CONFIG: BiliCommentsConfig = { pollSeconds: 1800, pageSize: 10, videos: 4 }

function fakeCtx() {
  const state = new Map<string, unknown>()
  const received: unknown[] = []
  return {
    state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => { state.set(k, v) } },
    receive: vi.fn(async (t: unknown) => { received.push(t) }),
    received,
  }
}

describe('bili-comments source', () => {
  it('评论 → Trigger：thread 是 bv:rpid，actor 是评论者，human=true，addressed=direct，带可回评 channel 且 thread 与 key 一致', () => {
    const trigger = commentTrigger(comment())
    expect(trigger?.id).toMatch(/.+/)
    expect(trigger?.source).toBe('bili-comments')
    expect(trigger?.threads[0]).toEqual({ source: 'bili-comments', id: commentKeyId(comment()) })
    expect(trigger?.actor).toEqual({ source: 'bili-comments', id: 'OnlyClaws-ESP框架' })
    expect(trigger?.human).toBe(true)
    expect(trigger?.text).toBe('这期说了一个可验证的点')
    expect(trigger?.channel).toEqual({
      source: 'bili-comments', thread: 'bili-comments:BV1TEST:327157260448',
      address: { bv: 'BV1TEST', oid: '117500574433507', rpid: '327157260448' },
    })
    expect(trigger?.channel?.thread).toBe(threadKey(trigger!.threads[0]!))
    expect(trigger?.addressed).toBe('direct')
    expect(trigger?.meta).toMatchObject({ bv: 'BV1TEST', oid: 117500574433507, rpid: 327157260448 })
  })

  it('空文本/缺 rpid 不产生 Trigger', () => {
    expect(commentTrigger(comment({ text: '   ' }))).toBeUndefined()
    expect(commentTrigger(comment({ rpid: 0 }))).toBeUndefined()
    expect(commentTrigger(comment({ bv: '' }))).toBeUndefined()
  })

  it('首次轮询只种下游标：已有的旧评论一条都不发', async () => {
    const ctx = fakeCtx()
    const rows = [comment({ rpid: 1, text: '旧评论A' }), comment({ rpid: 2, text: '旧评论B' })]
    const r1 = await pollOnce(ctx as never, CONFIG, async () => rows)
    expect(r1).toMatchObject({ fetched: 2, fresh: 2, emitted: 0, seeded: true })
    expect(ctx.receive).not.toHaveBeenCalled()

    // 再拉同一批：全部已见，无新增
    const r2 = await pollOnce(ctx as never, CONFIG, async () => rows)
    expect(r2).toMatchObject({ fetched: 2, fresh: 0, emitted: 0, seeded: false })
    expect(ctx.receive).not.toHaveBeenCalled()
  })

  it('之后只发新评论，旧评论不再发；按 ctime 升序投递', async () => {
    const ctx = fakeCtx()
    const old = [comment({ rpid: 1, ctime: 100 }), comment({ rpid: 2, ctime: 200 })]
    await pollOnce(ctx as never, CONFIG, async () => old) // seed
    const next = [
      ...old,
      comment({ rpid: 3, text: '新评论-后', ctime: 400 }),
      comment({ rpid: 4, text: '新评论-先', ctime: 300 }),
    ]
    const r = await pollOnce(ctx as never, CONFIG, async () => next)
    expect(r).toMatchObject({ fetched: 4, fresh: 2, emitted: 2, seeded: false })
    expect(ctx.received).toHaveLength(2)
    expect((ctx.received[0] as { text: string }).text).toBe('新评论-先')
    expect((ctx.received[1] as { text: string }).text).toBe('新评论-后')
  })

  it('rpid 是全局 id：同一条评论在不同 bv 下键不同', () => {
    expect(commentKeyId(comment({ bv: 'A', rpid: 9 }))).not.toBe(commentKeyId(comment({ bv: 'B', rpid: 9 })))
  })

  it('Source kind 声明了接收范围和 policy（评论为 direct，名单由 policy 决定）；scope 用 observed 行', () => {
    expect(biliCommentsKind.kind).toBe('bili-comments')
    expect(biliCommentsKind.scope?.({ meta: {} }, CONFIG)).toEqual({ listened: true, observed: true, row: 'bili-comments' })
    expect(biliCommentsKind.channel).toBeDefined()
    expect(biliCommentsKind.channel!.link({ bv: 'BV1TEST', oid: '117500574433507', rpid: '327157260448' }, {})).toEqual({
      url: 'https://www.bilibili.com/video/BV1TEST/#reply327157260448',
      label: { zh: 'B站评论 327157260448（BV1TEST）', en: 'Bilibili comment 327157260448 on BV1TEST' },
    })
    expect(biliCommentsKind.channel!.link({}, {})).toEqual({ url: '', label: { zh: 'B站评论', en: 'Bilibili comment' } })
    expect(biliCommentsKind.health).toEqual(['bili-comments'])
    const rows = biliCommentsKind.policy!.rows!(CONFIG as never)
    expect(rows[0]!.id).toBe('bili-comments')
    expect(biliCommentsKind.policy!.schema.parse({})).toEqual({ allowed: [] })
  })
})


describe('bili-comments outbound channel', () => {
  const CRED: BiliCredential = { sessdata: 'SESS', bili_jct: 'JCT', buvid3: 'BUV', dedeuserid: '999' }
  const TARGET = { oid: '117500574433507', rpid: '327157260448' }
  const jsonResponse = (body: unknown, status = 200): Response => ({ status, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response)
  const replyMessage = (text = '感谢反馈，已修正。'): OutboundMessage => ({
    id: 'reply:bili-comments:BV1TEST:' + TARGET.rpid + ':' + text,
    channel: { source: 'bili-comments', thread: 'bili-comments:BV1TEST:' + TARGET.rpid, address: { bv: 'BV1TEST', ...TARGET } },
    text, kind: 'reply',
  })
  let dir = ''
  let previous: string | undefined
  beforeEach(() => {
    previous = process.env.ANTWORKS_BILI_CREDENTIAL
    dir = mkdtempSync(join(tmpdir(), 'bili-comments-out-'))
    writeFileSync(join(dir, 'cred.json'), JSON.stringify(CRED), 'utf8')
    process.env.ANTWORKS_BILI_CREDENTIAL = join(dir, 'cred.json')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (previous === undefined) delete process.env.ANTWORKS_BILI_CREDENTIAL
    else process.env.ANTWORKS_BILI_CREDENTIAL = previous
    rmSync(dir, { recursive: true, force: true })
  })

  it('channel.send 回评：POST reply/add，headers/Cookie 与表单字段正确，中文原文编码，成功返回 sent', async () => {
    const fetchMock = vi.fn(async (): Promise<Response> => jsonResponse({ code: 0, message: '0', data: { rpid: 9999, rpid_str: '9999' } }))
    vi.stubGlobal('fetch', fetchMock)
    const text = '感谢反馈，已修正 👍\n第二行 & x=1'
    const result = await biliCommentsKind.channel!.send({} as never, replyMessage(text))
    expect(result).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(input).toBe('https://api.bilibili.com/x/v2/reply/add')
    expect(init.method).toBe('POST')
    const headers = new Headers(init.headers)
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(headers.get('origin')).toBe('https://www.bilibili.com')
    expect(headers.get('referer')).toBe('https://www.bilibili.com/')
    expect(headers.get('user-agent')).toContain('Mozilla/5.0')
    const cookie = headers.get('cookie') ?? ''
    for (const part of ['SESSDATA=SESS', 'bili_jct=JCT', 'buvid3=BUV', 'DedeUserID=999']) expect(cookie).toContain(part)
    expect(init.body).toBeInstanceOf(URLSearchParams)
    const form = init.body as URLSearchParams
    expect(Object.fromEntries(form)).toEqual({
      type: '1', oid: TARGET.oid, root: TARGET.rpid, parent: TARGET.rpid, message: text, csrf: 'JCT', plat: '1',
    })
    expect(form.get('message')).toBe(text)
  })

  it('凭据缺 bili_jct：抛可读错误且不发请求（不拿空 csrf 去撞接口）', async () => {
    writeFileSync(join(dir, 'cred.json'), JSON.stringify({ sessdata: 'SESS', buvid3: 'BUV', dedeuserid: '999' }), 'utf8')
    const fetchMock = vi.fn(async (): Promise<Response> => jsonResponse({ code: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(biliCommentsKind.channel!.send({} as never, replyMessage())).rejects.toThrow(/bili_jct/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['HTTP 412 风控', () => jsonResponse({}, 412), /412.*风控/, /412.*风控/],
    ['非 JSON 响应', () => ({ status: 200, json: async () => { throw new Error('bad json') } } as unknown as Response), /非 JSON/, /非 JSON/],
    ['业务 code!=0', () => jsonResponse({ code: -101, message: '账号未登录' }), /回评失败：code -101.*账号未登录/, /code -101.*账号未登录/],
  ])('%s：低层抛不可重试的可读 BiliOutboundError；channel 返回 gone、只请求一次并告警（outbox 记 dropped）', async (_name, makeResponse, lowLevelRe, warningRe) => {
    const fetchMock = vi.fn(async (): Promise<Response> => makeResponse())
    const low = await sendCommentReply(CRED, TARGET, '回复', { fetch: fetchMock as unknown as typeof fetch }).then(() => undefined, (error: unknown) => error)
    expect(low).toBeInstanceOf(BiliOutboundError)
    expect((low as BiliOutboundError).retryable).toBe(false)
    expect((low as Error).message).toMatch(lowLevelRe)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockClear()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', fetchMock)
    const result = await biliCommentsKind.channel!.send({} as never, replyMessage('回复'))
    expect(result).toBe('gone')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = String(warn.mock.calls[0]![0])
    expect(logged).toMatch(warningRe)
    expect(logged).toContain('channelGone')
  })

  it('超时/网络异常：抛 retryable=true 的可读错误交给 outbox 退避重试，不伪装成功或 gone', async () => {
    const network = vi.fn(async (): Promise<Response> => { throw new Error('socket hang up') })
    const low = await sendCommentReply(CRED, TARGET, '回复', { fetch: network as unknown as typeof fetch }).then(() => undefined, (error: unknown) => error)
    expect(low).toBeInstanceOf(BiliOutboundError)
    expect((low as BiliOutboundError).retryable).toBe(true)
    expect((low as Error).message).toMatch(/网络请求失败.*socket hang up/)
    vi.stubGlobal('fetch', network)
    await expect(biliCommentsKind.channel!.send({} as never, replyMessage('回复'))).rejects.toThrow(/网络请求失败.*socket hang up/)
    expect(network).toHaveBeenCalledTimes(2)
    const timeout = vi.fn(async (): Promise<Response> => { const error = new Error('aborted'); error.name = 'AbortError'; throw error })
    const aborted = await sendCommentReply(CRED, TARGET, '回复', { fetch: timeout as unknown as typeof fetch }).then(() => undefined, (error: unknown) => error)
    expect(aborted).toBeInstanceOf(BiliOutboundError)
    expect((aborted as BiliOutboundError).retryable).toBe(true)
    expect((aborted as Error).message).toMatch(/超时/)
  })
})
