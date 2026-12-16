import { describe, expect, it, vi } from 'vitest'
import { biliCommentsKind, commentKeyId, commentTrigger, pollOnce, type BiliComment, type BiliCommentsConfig } from '../src/sources/bili-comments.ts'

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
  it('评论 → Trigger：thread 是 bv:rpid，actor 是评论者，human=true，只读没有 channel', () => {
    const trigger = commentTrigger(comment())
    expect(trigger?.id).toMatch(/.+/)
    expect(trigger?.source).toBe('bili-comments')
    expect(trigger?.threads[0]).toEqual({ source: 'bili-comments', id: commentKeyId(comment()) })
    expect(trigger?.actor).toEqual({ source: 'bili-comments', id: 'OnlyClaws-ESP框架' })
    expect(trigger?.human).toBe(true)
    expect(trigger?.text).toBe('这期说了一个可验证的点')
    expect(trigger?.channel).toBeUndefined()
    expect(trigger?.addressed).toBeUndefined()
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

  it('Source kind 声明了接收范围和 policy（评论默认不是 explicit）；scope 用 observed 行', () => {
    expect(biliCommentsKind.kind).toBe('bili-comments')
    expect(biliCommentsKind.scope?.({ meta: {} }, CONFIG)).toEqual({ listened: true, observed: true, row: 'bili-comments' })
    expect(biliCommentsKind.channel).toBeUndefined()
    expect(biliCommentsKind.health).toEqual(['bili-comments'])
    const rows = biliCommentsKind.policy!.rows!(CONFIG as never)
    expect(rows[0]!.id).toBe('bili-comments')
    expect(biliCommentsKind.policy!.schema.parse({})).toEqual({ allowed: [] })
  })
})


