/**
 * Local Source —— 把「本机的信箱」接成一等事件源（2026-12-11 加）。
 *
 * 为什么要有它：官方原型只带 GitHub 与飞书两个 Source，而我这边的活根本不在那两个地方
 * （账本、信箱、B 站评论、定时）。要「先把官方原型做成能用的」，第一步不是改 Eval，
 * 是给 Eval 一个它认得的输入口。
 *
 * 事件形状：`<dir>/<recipient>.jsonl`，一行一条，两种记录——
 *   {"kind":"msg","id":"msg-x","ts":"...","from":"白天窗口","to":"夜间窗口","text":"...","re":null}
 *   {"kind":"read"|"ack","re":"msg-x",...}    （已读/签收，不作为事件）
 *
 * 映射（照 docs/008-cookbook 的表格来的）：
 *   Trigger  = 一条 msg
 *   Thread   = `<recipient>:<re || id>`，即「一件事 + 它下面来回的话」
 *   Actor    = from（信源自带的身份，不是跨源映射）
 *   Channel  = 往同一个收件人的信箱再写一条 msg（幂等键 = message.id）
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, Localized, SourceKind } from './kind.ts'

export const SOURCE = 'local'
const KIND_SCHEMA = z.object({
  // 2026-12-11 改：dir 允许留空，留空时读环境变量 DSH_SUPERAGENT_LOCAL_DIR。
  // 原因：Source 实例配置存在应用的 settings 里，而 Windows 这台机器上没有面板可点的现成路径；
  // 留空 + 环境变量既能启动不崩，也能在不起面板的情况下配好。
  dir: z.string().default(''),
  recipients: z.array(z.object({
    id: z.string().regex(/^[^\s/\\:*?"<>|]+$/),
    listen: z.enum(['mentions', 'all']),
  }).strict()).default([]),
  pollSeconds: z.number().int().min(5).max(3600).default(15),
}).strict()
export type LocalConfig = z.infer<typeof KIND_SCHEMA>

/** 真正用的信箱目录：配置优先，其次环境变量；都没有就返回空串（轮询会跳过）。 */
export function mailboxDir(config: LocalConfig): string {
  return config.dir || process.env.DSH_SUPERAGENT_LOCAL_DIR || ''
}

/** 真正用的收件人：配置优先，其次环境变量（逗号分隔）；都没有就空。 */
export function mailboxRecipients(config: LocalConfig): LocalConfig['recipients'] {
  if (config.recipients.length) return config.recipients
  const env = (process.env.DSH_SUPERAGENT_LOCAL_RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean)
  return env.map(id => ({ id, listen: 'all' as const }))
}

/** 一行信箱记录。msg 之外的记录只用来算「读没读」，不产生事件。 */
const RecordSchema = z.looseObject({
  kind: z.enum(['msg', 'read', 'ack']),
  id: z.string().min(1),
  ts: z.string().min(1),
  from: z.string().optional(),
  text: z.string().optional(),
  re: z.string().nullable().optional(),
  message: z.string().optional(),
})
type MailRecord = z.infer<typeof RecordSchema>

export function mailboxFile(dir: string, recipient: string): string {
  return path.join(dir, `${recipient}.jsonl`)
}

/** 读一个收件人的信箱；文件不存在按空处理（不抛，轮询第一次跑很常见）。 */
export function readMailbox(dir: string, recipient: string): MailRecord[] {
  const file = mailboxFile(dir, recipient)
  if (!fs.existsSync(file)) return []
  const out: MailRecord[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const parsed = RecordSchema.safeParse(JSON.parse(line))
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

export const localTriggerId = (recordId: string): string => key(SOURCE, recordId)

/**
 * 一条信箱消息 → 一个 Trigger。自己写的消息（from === 本人身份）不产生 Trigger。
 * `dir` 必须带上：出站回复按 channel.address.dir 定位信箱目录，不带就无法投递
 * （2026-12-11 自检发现的回信 bug，见 tests/local.spec.ts 的端到端用例）。
 */
export function localTrigger(record: MailRecord, recipient: string, me: string, dir = ''): Trigger | undefined {
  if (record.kind !== 'msg') return undefined
  if ((record.from ?? '') === me) return undefined
  const root = record.re || record.id
  const thread = `${recipient}:${root}`
  return {
    id: localTriggerId(record.id),
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: record.from || 'unknown' },
    human: true,
    ...(record.re ? {} : { addressed: 'direct' as const }),
    at: record.ts,
    text: record.text ?? '',
    channel: { source: SOURCE, thread: `${SOURCE}:${thread}`, address: { recipient, ...(dir ? { dir } : {}), message: record.id } },
    meta: { recipient, messageId: record.id, root, from: record.from ?? '' },
  }
}

export const localKind: SourceKind<LocalConfig> = {
  kind: SOURCE,
  title: { zh: '本机信箱', en: 'Local mailbox' },
  description: {
    zh: '接收这些收件人的信箱消息；回复写回同一个信箱。',
    en: 'Receives the mailbox messages of these recipients; replies go back to the same mailbox.',
  },
  schema: KIND_SCHEMA,
  fields: [
    { key: 'dir', type: 'text', label: { zh: '信箱目录', en: 'Mailbox directory' },
      hint: { zh: '一个收件人一个 .jsonl；目录里的文件不由本 Source 创建。', en: 'One .jsonl per recipient; files are not created by this Source.' } },
    { key: 'recipients', type: 'rows', label: { zh: '接收的收件人', en: 'Recipients' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '收件人', en: 'Recipient' } },
        { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
          { value: 'mentions', label: { zh: '仅直接点名', en: 'Addressed only' } },
          { value: 'all', label: { zh: '全部消息', en: 'All messages' } }] },
      ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 5, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: ['local'],
  scope({ meta }, config) {
    const row = mailboxRecipients(config).find(item => item.id === meta.recipient)
    if (!row) return { listened: false, reason: 'recipient_not_listed' }
    return { listened: true, observed: row.listen === 'all', row: row.id }
  },
  channel: {
    allowed: (address, config) => mailboxRecipients(config).some(item => item.id === address.recipient),
    // 幂等：同一条出站消息重投时，按 message.id 去重——信箱里已经有这个 id 就不再写第二遍。
    async send(_host, message: OutboundMessage): Promise<'sent' | 'gone'> {
      const recipient = String(message.channel.address.recipient ?? '')
      const dir = String(message.channel.address.dir ?? '')
      if (!recipient || !dir) throw new Error('Missing local reply target')
      const file = mailboxFile(dir, recipient)
      if (!fs.existsSync(path.dirname(file))) return 'gone'
      if (fs.existsSync(file)) {
        const seen = fs.readFileSync(file, 'utf8')
        if (seen.includes(`"id":${JSON.stringify(message.id)}`)) return 'sent'
      }
      fs.appendFileSync(file, JSON.stringify({
        kind: 'msg', id: message.id, ts: new Date().toISOString(), from: 'dsh-superagent',
        to: recipient, text: message.text, re: null, message: message.id,
      }) + '\n', 'utf8')
      return 'sent'
    },
    link: address => ({ url: '', label: { zh: `本机信箱 ${address.recipient}`, en: `Local mailbox ${address.recipient}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId),
    async read(_commands, trigger, _part): Promise<{ messages: ContextMessage[]; body: Record<string, unknown> }> {
      const recipient = String(trigger.meta.recipient ?? '')
      const root = String(trigger.meta.root ?? '')
      const rows = readMailbox(localKindConfig(trigger), recipient)
        .filter(r => r.kind === 'msg' && ((r.re || r.id) === root || r.id === root))
      const messages = rows.map(r => ({
        id: r.id, from: r.from ?? '', at: r.ts, text: r.text ?? '', ...(r.re ? { reply_to: r.re } : {}),
      }))
      return { messages, body: { recipient, root } }
    },
  },
  policy: {
    schema: z.object({
      // 2026-12-11 本地适配：没有面板可点时，allowed 从环境变量 DSH_SUPERAGENT_LOCAL_ALLOWED 兜底
      // （逗号分隔），否则默认空表 —— 空表的含义是「谁都不许发起工作」，Eval 会把每条都判 not_a_member。
      allowed: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()).default(() => (process.env.DSH_SUPERAGENT_LOCAL_ALLOWED || '')
        .split(',').map(s => s.trim()).filter(Boolean).map(id => ({ id }))),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的窗口/人', en: 'Who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '名字', en: 'Name' } }, { key: 'name', type: 'text', label: { zh: '备注', en: 'Note' }, optional: true }] },
    ],
    explicit: {
      zh: '名单里的名字往信箱投递一条不在任何回复线程里的消息，就是明确的请求。',
      en: 'A message from a listed name that is not a reply in any thread is an explicit request.',
    },
    rows(stored) {
      const config = KIND_SCHEMA.parse(stored)
      return config.recipients.map(r => ({
        id: r.id,
        label: r.id as string,
        note: (r.listen === 'all'
          ? { zh: '全部消息', en: 'All messages' }
          : { zh: '仅直接点名', en: 'Addressed only' }) as Localized,
        cells: { listedUnaddressed: r.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: r.listen === 'all' },
      }))
    },
  },
}

/** threadContext 需要 dir，而接口只给 trigger——把当前配置缓存在这里，由轮询循环每次刷新。 */
let ACTIVE_CONFIG: LocalConfig | undefined
const localKindConfig = (_trigger: Trigger): string => ACTIVE_CONFIG?.dir ?? ''

function nextPosition(ctx: SourceContext, recipient: string): number {
  return Number(ctx.state.get(record<number>(`${SOURCE}:pos:${recipient}`))) || 0
}

/** 轮询一轮：每个列出的收件人从上次位置往后读，逐条 receive。返回处理条数，给测试用。 */
export async function pollOnce(ctx: SourceContext, config: LocalConfig, me = 'dsh-superagent'): Promise<number> {
  const dir = mailboxDir(config)
  if (!dir) return 0
  const recipients = mailboxRecipients(config)
  ACTIVE_CONFIG = { ...config, dir, recipients }
  let handled = 0
  for (const row of recipients) {
    const rows = readMailbox(dir, row.id)
    if (!rows.length) continue
    const from = nextPosition(ctx, row.id)
    const byId = new Map<string, number>()
    let index = 0
    for (const rec of rows) {
      byId.set(rec.id, index++)
    }
    const ordered = rows.slice(from)
    for (const rec of ordered) {
      const trigger = localTrigger(rec, row.id, me, dir)
      if (trigger) {
        await ctx.receive(trigger)
        handled++
      }
    }
    const pos = from + ordered.length
    ctx.state.set(record<number>(`${SOURCE}:pos:${row.id}`), pos)
  }
  return handled
}

export const name = 'dsh-superagent-local'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(localKind), 'local: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = (async () => {
      const source = sourceContext(ctx.orchestrator, localKind)
      await source.ready
      while (!controller.signal.aborted) {
        const config = source.config<LocalConfig>(SOURCE)
        if (!config) { await delay(2000, controller.signal); continue }
        try {
          await pollOnce(source, config)
          source.report('local', health('ready', 'pollFailures', { count: '0', error: '' }))
        } catch (error) {
          if (controller.signal.aborted) return
          source.report('local', { state: 'error', detail: String(error) })
        }
        await delay(Math.max(5, config.pollSeconds) * 1000, controller.signal)
      }
    })()
    return async () => { controller.abort(); await running }
  })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const stop = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}
