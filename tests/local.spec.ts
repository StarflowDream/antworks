import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localKind, localTrigger, localTriggerId, mailboxFile, pollOnce, readMailbox, watchLocal, type LocalConfig } from '../src/sources/local.ts'
import { record } from '../src/kv.ts'
import { allowedSender, SettingsSchema } from '../src/policy.ts'

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'local-source-'))
}

function writeMail(dir: string, recipient: string, rows: unknown[]): void {
  writeFileSync(mailboxFile(dir, recipient), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
}

const CONFIG: LocalConfig = { dir: '', recipients: [{ id: 'night', listen: 'all' }], pollSeconds: 15, reconcileSeconds: 60 }

describe('local source', () => {
  it('把一条信箱消息映射成 Trigger：线程按 root 归并，actor 用投递人，channel 带上回信目录', () => {
    const trigger = localTrigger({ kind: 'msg', id: 'msg-1', ts: '2026-12-11T10:00:00Z', from: 'day', text: '你好', re: null }, 'night', 'dsh-superagent', '/mail')
    // key() 会把 id 规范化成稳定哈希（不是可读串），所以断言「等于同一个派生函数」而不是字面量
    expect(trigger?.id).toBe(localTriggerId('msg-1'))
    expect(localTriggerId('msg-2')).not.toBe(trigger?.id)
    expect(trigger!.threads[0]!.id).toBe('night:msg-1')
    expect(trigger!.actor.id).toBe('day')
    expect(trigger!.addressed).toBe('direct')
    expect(trigger!.meta.recipient).toBe('night')
    expect(trigger!.channel!.address.dir).toBe('/mail')
    expect(trigger!.channel!.address.root).toBe('msg-1')
  })

  it('回复消息进同一个线程，且不再标记为直接点名', () => {
    const trigger = localTrigger({ kind: 'msg', id: 'msg-2', ts: '2026-12-11T10:01:00Z', from: 'day', text: '再问一句', re: 'msg-1' }, 'night', 'dsh-superagent')
    expect(trigger!.threads[0]!.id).toBe('night:msg-1')
    expect(trigger!.addressed).toBeUndefined()
  })

  it('自己发的消息不产生 Trigger；read/ack 也不是事件', () => {
    expect(localTrigger({ kind: 'msg', id: 'msg-3', ts: 't', from: 'dsh-superagent', text: 'x' }, 'night', 'dsh-superagent')).toBeUndefined()
    expect(localTrigger({ kind: 'read', id: 'read-1', ts: 't', re: 'msg-1' }, 'night', 'dsh-superagent')).toBeUndefined()
  })

  it('轮询只处理游标之后的条目，并把游标推进', async () => {
    const dir = tmp()
    try {
      const config: LocalConfig = { ...CONFIG, dir }
      writeMail(dir, 'night', [
        { kind: 'msg', id: 'msg-a', ts: '2026-12-11T10:00:00Z', from: 'day', text: '第一条', re: null },
      ])
      const state = new Map<string, unknown>()
      const received: unknown[] = []
      const ctx = {
        state: {
          get: (k: string) => state.get(k),
          set: (k: string, v: unknown) => { state.set(k, v) },
        },
        receive: vi.fn(async (t: unknown) => { received.push(t) }),
      } as unknown as Parameters<typeof pollOnce>[0]

      const first = await pollOnce(ctx, config)
      expect(first).toBe(1)
      expect(received).toHaveLength(1)
      expect(state.get(record(`local:pos:night`))).toBe(1)

      // 没有新条目：再跑一次不应重复投递
      expect(await pollOnce(ctx, config)).toBe(0)
      expect(received).toHaveLength(1)

      // 追加一条，只投递新的那条
      writeMail(dir, 'night', [
        { kind: 'msg', id: 'msg-a', ts: '2026-12-11T10:00:00Z', from: 'day', text: '第一条', re: null },
        { kind: 'msg', id: 'msg-b', ts: '2026-12-11T10:02:00Z', from: 'day', text: '第二条', re: null },
      ])
      expect(await pollOnce(ctx, config)).toBe(1)
      expect(received).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('轮询产出的 Trigger 能直接回信：channel 自带 dir，不靠额外配置', async () => {
    const dir = tmp()
    try {
      const config: LocalConfig = { ...CONFIG, dir }
      writeMail(dir, 'night', [
        { kind: 'msg', id: 'msg-e2e', ts: '2026-12-11T10:00:00Z', from: 'day', text: '在吗', re: null },
      ])
      const state = new Map<string, unknown>()
      const received: Array<{ channel: { source: string; thread: string; address: Record<string, string> } }> = []
      const ctx = {
        state: {
          get: (k: string) => state.get(k),
          set: (k: string, v: unknown) => { state.set(k, v) },
        },
        receive: vi.fn(async (t: unknown) => { received.push(t as never) }),
      } as unknown as Parameters<typeof pollOnce>[0]

      await pollOnce(ctx, config)
      expect(received).toHaveLength(1)
      // 真实故障（2026-12-11 第八次自检）：Trigger 的 channel 不带 dir，
      // 出站回复抛 Missing local reply target。用轮询真正产出的 channel 回一次信。
      const send = localKind.channel!.send
      const message = { id: 'out-e2e', text: '在', channel: received[0]!.channel }
      expect(await send({} as never, message as unknown as Parameters<typeof send>[1])).toBe('sent')
      const out = readMailbox(dir, 'night').filter(r => r.id === 'out-e2e')
      expect(out).toHaveLength(1)
      // The reply belongs to the original root, so thread context and later replies stay in one conversation.
      expect(out[0]!.re).toBe('msg-e2e')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('回复写回信箱，并且同一个 message.id 只写一次（幂等）', async () => {
    const dir = tmp()
    try {
      writeMail(dir, 'night', [])
      const send = localKind.channel!.send
      const message = {
        id: 'out-1', text: '收到',
        channel: { source: 'local', thread: 'local:night:msg-a', address: { recipient: 'night', dir, message: 'msg-a' } },
      } as unknown as Parameters<typeof send>[1]
      expect(await send({} as never, message)).toBe('sent')
      expect(await send({} as never, message)).toBe('sent')
      const rows = readMailbox(dir, 'night')
      expect(rows.filter(r => r.id === 'out-1')).toHaveLength(1)
      // Older queued addresses without an explicit root still resolve it from the local thread key.
      expect(rows.find(r => r.id === 'out-1')!.re).toBe('msg-a')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scope 只放行列出的收件人', () => {
    const scope = localKind.scope!
    expect(scope({ meta: { recipient: 'night' } }, { ...CONFIG })?.listened).toBe(true)
    expect(scope({ meta: { recipient: 'someone' } }, { ...CONFIG })?.listened).toBe(false)
  })

  it('takes local policy members only from saved settings, never from DSH_SUPERAGENT_LOCAL_ALLOWED', () => {
    const previous = process.env.DSH_SUPERAGENT_LOCAL_ALLOWED
    process.env.DSH_SUPERAGENT_LOCAL_ALLOWED = 'day,night'
    try {
      const empty = localKind.policy!.schema.parse({}) as { allowed: unknown[] }
      expect(empty.allowed).toEqual([])
      const settings = SettingsSchema.parse({ policy: { sources: { local: { allowed: [] } } } })
      expect(allowedSender(settings, { source: 'local', id: 'day' })).toBeUndefined()
      const listed = SettingsSchema.parse({ policy: { sources: { local: { allowed: [{ id: 'day' }] } } } })
      expect(allowedSender(listed, { source: 'local', id: 'day' })).toEqual({ id: 'day' })
    } finally {
      if (previous === undefined) delete process.env.DSH_SUPERAGENT_LOCAL_ALLOWED
      else process.env.DSH_SUPERAGENT_LOCAL_ALLOWED = previous
    }
  })
})

type WatchChange = (event: string, filename: string | null) => void
interface FakeWatcher {
  dir: string
  closed: boolean
  change: WatchChange
  errors: Array<(error: unknown) => void>
  on(event: string, listener: (error: unknown) => void): void
  close(): void
}

function fakeWatchFactory() {
  const watchers: FakeWatcher[] = []
  const watchDirectory = (dir: string, onChange: WatchChange): FakeWatcher => {
    const watcher: FakeWatcher = {
      dir, closed: false, change: onChange, errors: [],
      on(event, listener) { if (event === 'error') this.errors.push(listener) },
      close() { this.closed = true },
    }
    watchers.push(watcher)
    return watcher
  }
  return { watchers, watchDirectory }
}

function watchEnv(getConfig: () => LocalConfig | undefined) {
  const state = new Map<string, unknown>()
  const received: Array<{ text?: string; meta: Record<string, string> }> = []
  const reports: Array<{ entry: string; value: { state: string; code?: string } }> = []
  let posWrites = 0
  const source = {
    ready: Promise.resolve(),
    config: () => getConfig(),
    state: {
      get: (k: string) => state.get(k),
      set: (k: string, v: unknown) => { state.set(k, v); if (k.startsWith('local:pos:')) posWrites++ },
    },
    receive: vi.fn(async (trigger: { text?: string; meta: Record<string, string> }) => { received.push(trigger) }),
    report: (entry: string, value: { state: string; code?: string }) => { reports.push({ entry, value }) },
  } as unknown as Parameters<typeof watchLocal>[0]
  return { source, state, received, reports, posWrites: () => posWrites }
}

const mail = (id: string, text: string) => ({ kind: 'msg' as const, id, ts: '2026-12-11T10:00:00Z', from: 'day', text, re: null })

describe('local source (event-driven)', () => {
  it('配置兼容：旧的 pollSeconds 配置照常解析，新增 reconcileSeconds 默认 60 秒', () => {
    const parsed = localKind.schema.parse({ dir: 'D:/mail', recipients: [{ id: 'night', listen: 'all' }], pollSeconds: 15 })
    expect(parsed.pollSeconds).toBe(15)
    expect(parsed.reconcileSeconds).toBe(60)
    expect(localKind.schema.parse({}).reconcileSeconds).toBe(60)
    expect(localKind.schema.parse({ pollSeconds: 120 }).pollSeconds).toBe(120)
    expect(localKind.schema.parse({ reconcileSeconds: 90 }).reconcileSeconds).toBe(90)
  })

  it('事件驱动：fs.watch 通知防抖后立即 pollOnce，游标与 Trigger 语义不变', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const dir = tmp()
    const ac = new AbortController()
    let running: Promise<void> | undefined
    try {
      const config: LocalConfig = { ...CONFIG, dir, reconcileSeconds: 60 }
      writeMail(dir, 'night', [mail('msg-1', '第一条')])
      const fake = fakeWatchFactory()
      const env = watchEnv(() => config)
      running = watchLocal(env.source, ac.signal, { debounceMs: 100, configCheckMs: 1000, watchDirectory: fake.watchDirectory })
      await vi.advanceTimersByTimeAsync(0)
      expect(env.received.map(t => t.meta.messageId)).toEqual(['msg-1'])
      expect(env.posWrites()).toBe(1)
      expect(env.reports.at(-1)).toMatchObject({ entry: 'local', value: { state: 'ready', code: 'pollFailures' } })
      expect(fake.watchers).toHaveLength(1)
      expect(fake.watchers[0]!.dir).toBe(dir)

      // 追加第二条；连发两次原始事件，防抖窗口内的通知只应合并成一次 pollOnce。
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条')])
      fake.watchers[0]!.change('change', 'night.jsonl')
      await vi.advanceTimersByTimeAsync(60)
      fake.watchers[0]!.change('change', 'night.jsonl')
      await vi.advanceTimersByTimeAsync(60)
      expect(env.posWrites()).toBe(1)
      expect(env.received).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(50)
      expect(env.posWrites()).toBe(2)
      expect(env.received).toHaveLength(2)
      expect(env.received[1]).toMatchObject({ text: '第二条', meta: { messageId: 'msg-2', recipient: 'night' } })
      expect(env.state.get(record('local:pos:night'))).toBe(2)

      // 与信箱无关的文件名不触发轮询。
      fake.watchers[0]!.change('rename', 'someone-else.jsonl')
      await vi.advanceTimersByTimeAsync(500)
      expect(env.posWrites()).toBe(2)
      expect(env.received).toHaveLength(2)

      // 拿不到文件名（null）时保守地当作信箱变化处理。
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条'), mail('msg-3', '第三条')])
      fake.watchers[0]!.change('change', null)
      await vi.advanceTimersByTimeAsync(100)
      expect(env.received).toHaveLength(3)
      expect(env.state.get(record('local:pos:night'))).toBe(3)

      ac.abort()
      await running
      expect(fake.watchers[0]!.closed).toBe(true)
    } finally {
      ac.abort()
      await running?.catch(() => {})
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('事件丢失时按 reconcileSeconds 低频兜底对账（默认 60 秒）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const dir = tmp()
    const ac = new AbortController()
    let running: Promise<void> | undefined
    try {
      const config: LocalConfig = { ...CONFIG, dir }
      writeMail(dir, 'night', [mail('msg-1', '第一条')])
      const fake = fakeWatchFactory()
      const env = watchEnv(() => config)
      running = watchLocal(env.source, ac.signal, { debounceMs: 100, configCheckMs: 1000, watchDirectory: fake.watchDirectory })
      await vi.advanceTimersByTimeAsync(0)
      expect(env.received).toHaveLength(1)
      expect(env.posWrites()).toBe(1)

      // 新消息落盘，但模拟 fs.watch 通知丢失（不调用 change）。
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条')])
      await vi.advanceTimersByTimeAsync(59_000)
      expect(env.received).toHaveLength(1)
      expect(env.posWrites()).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(env.received).toHaveLength(2)
      expect(env.posWrites()).toBe(2)
      expect(env.state.get(record('local:pos:night'))).toBe(2)

      ac.abort()
      await running
    } finally {
      ac.abort()
      await running?.catch(() => {})
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fs.watch 不可用时降级为按原 pollSeconds 轮询，并在可重试时恢复监听与 health', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const dir = tmp()
    const ac = new AbortController()
    let running: Promise<void> | undefined
    try {
      const config: LocalConfig = { ...CONFIG, dir, pollSeconds: 5, reconcileSeconds: 60 }
      writeMail(dir, 'night', [mail('msg-1', '第一条')])
      let failWatch = true
      const restored = fakeWatchFactory()
      const watchDirectory = vi.fn((d: string, onChange: WatchChange) => {
        if (failWatch) throw new Error('ENOSYS: fs.watch unavailable')
        return restored.watchDirectory(d, onChange)
      })
      const env = watchEnv(() => config)
      running = watchLocal(env.source, ac.signal, { debounceMs: 100, configCheckMs: 1000, watchDirectory })
      await vi.advanceTimersByTimeAsync(0)
      expect(env.received).toHaveLength(1)
      expect(env.posWrites()).toBe(1)
      expect(restored.watchers).toHaveLength(0)
      expect(env.reports.at(-1)).toMatchObject({ entry: 'local', value: { state: 'ready' } })

      // 降级轮询：写新消息但不发通知，4 秒时还没收，5 秒轮询点收到。
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条')])
      await vi.advanceTimersByTimeAsync(4_000)
      expect(env.received).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(env.received).toHaveLength(2)
      expect(env.posWrites()).toBe(2)

      // 监听恢复可用：下一个 5 秒轮询点装上监听器，并立即补对一次账收下漏掉的第三条。
      failWatch = false
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条'), mail('msg-3', '第三条')])
      await vi.advanceTimersByTimeAsync(5_000)
      expect(restored.watchers).toHaveLength(1)
      expect(env.received).toHaveLength(3)
      expect(env.posWrites()).toBe(3)

      // 恢复后又是事件驱动：不用等 60 秒对账或 5 秒降级轮询，防抖 100ms 后就收到第四条。
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条'), mail('msg-3', '第三条'), mail('msg-4', '第四条')])
      restored.watchers[0]!.change('change', 'night.jsonl')
      await vi.advanceTimersByTimeAsync(100)
      expect(env.received).toHaveLength(4)
      expect(env.state.get(record('local:pos:night'))).toBe(4)

      ac.abort()
      await running
      expect(restored.watchers[0]!.closed).toBe(true)
    } finally {
      ac.abort()
      await running?.catch(() => {})
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('监听器 error 事件后关闭并降级轮询，不留下未处理的异常', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const dir = tmp()
    const ac = new AbortController()
    let running: Promise<void> | undefined
    try {
      const config: LocalConfig = { ...CONFIG, dir, pollSeconds: 5, reconcileSeconds: 60 }
      writeMail(dir, 'night', [mail('msg-1', '第一条')])
      const fake = fakeWatchFactory()
      // 只给第一个监听器；出错后降级期间不再装新的，验证轮询本身接住了后续消息。
      let calls = 0
      const watchDirectory = vi.fn((d: string, onChange: WatchChange) => {
        calls++
        if (calls > 1) throw new Error('ENOSYS: fs.watch unavailable')
        return fake.watchDirectory(d, onChange)
      })
      const env = watchEnv(() => config)
      running = watchLocal(env.source, ac.signal, { debounceMs: 100, configCheckMs: 1000, watchDirectory })
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.watchers).toHaveLength(1)
      expect(fake.watchers[0]!.errors).toHaveLength(1)
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条')])
      fake.watchers[0]!.errors[0]!(new Error('EPERM: watch failed'))
      expect(fake.watchers[0]!.closed).toBe(true)
      await vi.advanceTimersByTimeAsync(4_000)
      expect(env.received).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(env.received).toHaveLength(2)
      expect(env.state.get(record('local:pos:night'))).toBe(2)
      ac.abort()
      await running
    } finally {
      ac.abort()
      await running?.catch(() => {})
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('真实 fs.watch：目录里信箱文件被改写后防抖触发 pollOnce（不靠轮询兜底）', async () => {
    const dir = tmp()
    const ac = new AbortController()
    let running: Promise<void> | undefined
    try {
      // 兜底间隔故意设得很大：3 秒内能收到第二条只可能来自 fs.watch。
      const config: LocalConfig = { ...CONFIG, dir, pollSeconds: 3600, reconcileSeconds: 3600 }
      writeMail(dir, 'night', [mail('msg-1', '第一条')])
      const env = watchEnv(() => config)
      running = watchLocal(env.source, ac.signal, { debounceMs: 50, configCheckMs: 500 })
      await vi.waitFor(() => expect(env.received).toHaveLength(1), { timeout: 5000 })
      writeMail(dir, 'night', [mail('msg-1', '第一条'), mail('msg-2', '第二条')])
      await vi.waitFor(() => expect(env.received).toHaveLength(2), { timeout: 5000 })
      expect(env.received[1]).toMatchObject({ text: '第二条', meta: { messageId: 'msg-2' } })
      expect(env.state.get(record('local:pos:night'))).toBe(2)
      // 没有新变化时不会重复投递。
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(env.received).toHaveLength(2)
      ac.abort()
      await running
      expect(env.reports.at(-1)).toMatchObject({ entry: 'local', value: { state: 'ready', code: 'pollFailures' } })
    } finally {
      ac.abort()
      await running?.catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
