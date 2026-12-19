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
  // 降级/兼容：事件监听不可用或某次对账失败时，退回原来的按 pollSeconds 轮询。原有配置键与范围保持不变。
  pollSeconds: z.number().int().min(5).max(3600).default(15),
  // 事件驱动为主：监听期间每隔 reconcileSeconds 完整对账一次，补收可能漏掉的 fs.watch 事件。
  reconcileSeconds: z.number().int().min(5).max(3600).default(60),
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

/** The conversation root carried by a local Channel thread (`local:<recipient>:<root>`). */
function threadRoot(thread: string, recipient: string): string {
  const prefix = `${SOURCE}:${recipient}:`
  return thread.startsWith(prefix) ? thread.slice(prefix.length) : ''
}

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
    channel: { source: SOURCE, thread: `${SOURCE}:${thread}`, address: { recipient, ...(dir ? { dir } : {}), message: record.id, root } },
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
    { key: 'pollSeconds', type: 'number', advanced: true, min: 5, max: 3600, label: { zh: '降级轮询间隔 / 秒', en: 'Fallback polling interval / seconds' },
      hint: { zh: '事件监听不可用时退回按此间隔轮询；原有配置继续有效。', en: 'Polling interval used when watching is unavailable; existing configs keep working.' } },
    { key: 'reconcileSeconds', type: 'number', advanced: true, min: 5, max: 3600, label: { zh: '兜底对账间隔 / 秒', en: 'Reconciliation interval / seconds' },
      hint: { zh: '事件驱动为主；每隔这么久完整对账一次，补收可能漏掉的变化。', en: 'Event-driven by default; a full reconciliation runs at this interval to catch missed changes.' } },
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
      // A reply belongs to the thread's original root; older queued addresses only carry the local thread key.
      const root = String(message.channel.address.root ?? '') || threadRoot(String(message.channel.thread ?? ''), recipient)
      const file = mailboxFile(dir, recipient)
      if (!fs.existsSync(path.dirname(file))) return 'gone'
      if (fs.existsSync(file)) {
        const seen = fs.readFileSync(file, 'utf8')
        if (seen.includes(`"id":${JSON.stringify(message.id)}`)) return 'sent'
      }
      fs.appendFileSync(file, JSON.stringify({
        kind: 'msg', id: message.id, ts: new Date().toISOString(), from: 'dsh-superagent',
        to: recipient, text: message.text, re: root || null, message: message.id,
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
      // 默认空表：谁都不许发起工作（Eval 判 not_a_member）；成员只来自保存的 settings，不再读环境变量。
      allowed: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()).default([]),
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
    const source = sourceContext(ctx.orchestrator, localKind)
    const running = watchLocal(source, controller.signal)
    return async () => { controller.abort(); await running }
  })
}

/** 默认的防抖时长：合并一次写入引发的多个 fs.watch 通知，也让半行写入先落完整。 */
export const DEFAULT_DEBOUNCE_MS = 150
/** 活动期间重读配置的间隔：源被关闭/改目录或收件人时能及时停掉旧监听、换上新监听。 */
const CONFIG_CHECK_MS = 2000
/** 低频兜底对账的默认间隔（秒）；配置字段是 reconcileSeconds。 */
export const DEFAULT_RECONCILE_SECONDS = 60

/** fs.watch 返回值里本 Source 用到的部分；测试可注入假监听器。 */
export interface LocalDirWatcher {
  close(): void
  on?(event: 'error', listener: (error: unknown) => void): unknown
}
export interface LocalWatchOptions {
  /** 原始文件事件合并后多久触发一次 pollOnce；默认 DEFAULT_DEBOUNCE_MS。 */
  debounceMs?: number
  /** 多久重读一次 source.config 以感知启停/配置变化；默认 2000ms。 */
  configCheckMs?: number
  /** 监听器工厂；默认用 fs.watch 监听整个信箱目录。 */
  watchDirectory?: (dir: string, onChange: (event: string, filename: string | null) => void) => LocalDirWatcher
}

function defaultWatchDirectory(dir: string, onChange: (event: string, filename: string | null) => void): LocalDirWatcher {
  return fs.watch(dir, (event, filename) => onChange(event, filename == null ? null : String(filename)))
}

/** 只把信箱目录里我们关心的 <recipient>.jsonl 变化算作事件；拿不到文件名时保守地当作有关。 */
function watchedFile(filename: string | null, recipients: LocalConfig['recipients']): boolean {
  if (filename == null) return true
  const base = filename.split(/[\\/]/).pop()!.toLowerCase()
  return recipients.some(row => `${row.id}.jsonl`.toLowerCase() === base)
}

/**
 * 事件驱动优先的 local 循环（从 apply 抽出以便测试）：
 * - 用 fs.watch 监听 mailboxDir（Windows 上监听目录能同时覆盖新建/追加/替换文件），原始通知防抖后调用现有 pollOnce；
 *   游标与 Trigger 映射完全由 pollOnce 决定，这里不碰 trigger/pos 语义。
 * - 每隔 reconcileSeconds（默认 60s）无论有没有事件都跑一次 pollOnce 对账，补收丢失的监听通知；
 * - fs.watch 创建失败或发出 error 时降级：按原来的 pollSeconds 轮询，并在每个降级轮询点重试安装监听器；
 *   某次 pollOnce 失败也先按 pollSeconds 重试，成功后恢复低频对账。
 * - 配置被关掉、目录或收件人变化时拆掉旧监听并按新配置立即对账一次；health 仍通过 'local' 条目上报。
 */
export async function watchLocal(ctx: SourceContext, signal: AbortSignal, options: LocalWatchOptions = {}): Promise<void> {
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
  const configCheckMs = Math.max(1, options.configCheckMs ?? CONFIG_CHECK_MS)
  const watchDirectory = options.watchDirectory ?? defaultWatchDirectory

  let dirty = false
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let wakeReason = false
  let wake: (() => void) | undefined
  let watcher: LocalDirWatcher | undefined
  let watcherToken = 0
  let nextWatchAttempt = 0
  let failed = false
  let forcePoll = false
  let lastPollAt = 0
  let nextReconcile = 0
  let lastIntervalMs = 0
  let activeKey: string | undefined

  const signalWake = () => {
    wakeReason = true
    const finish = wake
    wake = undefined
    finish?.()
  }
  const clearDebounce = () => {
    if (debounceTimer !== undefined) { clearTimeout(debounceTimer); debounceTimer = undefined }
  }
  const stopWatching = () => {
    clearDebounce()
    dirty = false
    watcherToken++
    if (watcher) {
      try { watcher.close() } catch { /* 监听器已经关闭 */ }
      watcher = undefined
    }
  }
  const waitFor = (ms: number): Promise<void> => new Promise(resolve => {
    if (signal.aborted || wakeReason) { resolve(); return }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      if (wake === finish) wake = undefined
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    wake = finish
  })

  await ctx.ready
  try {
    while (!signal.aborted) {
      wakeReason = false
      const config = ctx.config<LocalConfig>(SOURCE)
      if (!config) {
        stopWatching()
        activeKey = undefined
        failed = false
        forcePoll = false
        lastPollAt = 0
        nextReconcile = 0
        lastIntervalMs = 0
        await waitFor(configCheckMs)
        continue
      }
      const dir = mailboxDir(config)
      const recipients = mailboxRecipients(config)
      const configKey = JSON.stringify([dir, recipients])
      if (configKey !== activeKey) {
        stopWatching()
        activeKey = configKey
        nextWatchAttempt = 0
        failed = false
        forcePoll = false
        lastPollAt = 0
        nextReconcile = 0
        lastIntervalMs = 0
      }
      const pollMs = Math.max(5, config.pollSeconds) * 1000
      const reconcileMs = Math.max(5, config.reconcileSeconds ?? DEFAULT_RECONCILE_SECONDS) * 1000
      const now = Date.now()
      if (dir && !watcher && now >= nextWatchAttempt) {
        nextWatchAttempt = now + pollMs
        if (fs.existsSync(dir)) {
          const token = ++watcherToken
          try {
            const created = watchDirectory(dir, (_event, filename) => {
              if (token !== watcherToken) return
              if (!watchedFile(filename, recipients)) return
              dirty = true
              clearDebounce()
              debounceTimer = setTimeout(() => { debounceTimer = undefined; signalWake() }, debounceMs)
            })
            watcher = created
            created.on?.('error', () => {
              if (token !== watcherToken) return
              watcherToken++
              try { created.close() } catch { /* 监听器已经关闭 */ }
              watcher = undefined
              nextWatchAttempt = Date.now() + pollMs
              signalWake()
            })
            // 刚装好监听器时补对一次账：覆盖降级期间（或目录刚出现时）没有事件可依赖的窗口。
            forcePoll = true
          } catch {
            watcherToken++
            watcher = undefined
          }
        }
      }
      const watching = watcher !== undefined
      const intervalMs = watching && !failed ? reconcileMs : pollMs
      if (lastPollAt > 0 && intervalMs !== lastIntervalMs) nextReconcile = lastPollAt + intervalMs
      lastIntervalMs = intervalMs
      const due = forcePoll || lastPollAt === 0 || Date.now() >= nextReconcile
      const debounced = dirty && debounceTimer === undefined
      if (due || debounced) {
        dirty = false
        clearDebounce()
        forcePoll = false
        try {
          await pollOnce(ctx, config)
          ctx.report('local', health('ready', 'pollFailures', { count: '0', error: '' }))
          failed = false
        } catch (error) {
          if (signal.aborted) break
          ctx.report('local', { state: 'error', detail: String(error) })
          failed = true
        }
        lastPollAt = Date.now()
        const afterMs = watcher !== undefined && !failed ? reconcileMs : pollMs
        lastIntervalMs = afterMs
        nextReconcile = lastPollAt + afterMs
        continue
      }
      await waitFor(Math.max(1, Math.min(nextReconcile - Date.now(), configCheckMs)))
    }
  } finally {
    stopWatching()
  }
}
