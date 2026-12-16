import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localKind, localTrigger, localTriggerId, mailboxFile, pollOnce, readMailbox, type LocalConfig } from '../src/sources/local.ts'
import { record } from '../src/kv.ts'

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'local-source-'))
}

function writeMail(dir: string, recipient: string, rows: unknown[]): void {
  writeFileSync(mailboxFile(dir, recipient), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
}

const CONFIG: LocalConfig = { dir: '', recipients: [{ id: 'night', listen: 'all' }], pollSeconds: 15 }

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
      expect(readMailbox(dir, 'night').filter(r => r.id === 'out-e2e')).toHaveLength(1)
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
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scope 只放行列出的收件人', () => {
    const scope = localKind.scope!
    expect(scope({ meta: { recipient: 'night' } }, { ...CONFIG })?.listened).toBe(true)
    expect(scope({ meta: { recipient: 'someone' } }, { ...CONFIG })?.listened).toBe(false)
  })
})
