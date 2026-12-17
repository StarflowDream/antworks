/** Outbox delivery: paused processing, a Source kind registering late, and terminal versus retryable channel failures. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return 'sent' }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})

it('settles a channel result of gone as a final drop and never retries it', async () => {
  const send = vi.fn(async (): Promise<'sent' | 'gone'> => 'gone')
  const kind: SourceKind<Record<string, never>> = { kind: 'refusing', title: { zh: '拒绝', en: 'Refusing' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send, link: () => ({ url: '', label: { zh: '拒绝', en: 'Refusing' } }) } }
  h.runtime.sources.register(kind)
  h.runtime.outbox.send({ id: 'refused', channel: { source: 'refusing', thread: 'refusing:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect(send).toHaveBeenCalledTimes(1)
  expect([h.runtime.outbox.status('refused'), h.runtime.store.receipts.get('refused')?.dropped?.reason]).toEqual(['dropped', 'channelGone'])
  // A 412 handler returns gone; advancing well past the largest reply backoff must not call it again.
  await at(300_000)
  await at(300_000)
  expect(send).toHaveBeenCalledTimes(1)
})

it('retries an ordinary channel throw with the reply backoff, then keeps the sent receipt', async () => {
  let calls = 0
  const send = vi.fn(async (): Promise<'sent' | 'gone'> => {
    calls += 1
    if (calls === 1) throw new Error('B站私信发送网络请求失败：ECONNRESET')
    return 'sent'
  })
  const kind: SourceKind<Record<string, never>> = { kind: 'flaky', title: { zh: '重试', en: 'Flaky' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send, link: () => ({ url: '', label: { zh: '重试', en: 'Flaky' } }) } }
  h.runtime.sources.register(kind)
  h.runtime.outbox.send({ id: 'flaky', channel: { source: 'flaky', thread: 'flaky:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('flaky'), send.mock.calls.length]).toEqual(['pending', 1])
  expect(h.runtime.health.reply?.state).toBe('ready')
  // The reply effect waits 5 seconds before its first retry; the second attempt succeeds.
  await at(5000)
  expect([h.runtime.outbox.status('flaky'), send.mock.calls.length]).toEqual(['sent', 2])
})
