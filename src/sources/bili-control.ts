/**
 * B站统一风控/配额/限速的小型 KV 账本（v1.5，2026-12-20）。
 *
 * 单一 `bili` Source 的轮询与 `BiliOutbox` 的出站共用同一份 KV（Superagent Store 的 kv 表），因此：
 *   - 412 → `bili:cooldown`：任意一方遇到 HTTP 412 都立即置位，所有 B站读/写停手；连续 412 指数增长
 *     （10 → 20 → 40 → 60 分钟封顶），冷却到期后必须先经过一次轻量读探测（nav）成功才清除；
 *   - 配额：`(day, bucket)` 账本，入 Outbox 前预占；终态失败（gone/failed）退回，超配额记录留 backlog；
 *   - 限速：`bili:rate` 全局间隔 + 评论/私信分频道间隔。
 * 所有函数都是同步的纯 KV 读写，便于用假时钟做确定性测试。
 */
export interface BiliKv {
  get(key: string): unknown
  set(key: string, value: unknown): void
}

export const BILI_COOLDOWN_KEY = 'bili:cooldown'
export const BILI_RATE_KEY = 'bili:rate'
export const BILI_QUOTA_PREFIX = 'bili:quota:'

export interface BiliCooldownView {
  active: boolean
  until: number
  streak: number
}

type CooldownRecord = { until: number; streak: number; updated_at: string; reason?: string }

export const BILI_COOLDOWN_BASE_SECONDS = 600
/** Streak multipliers: 10, 20, 40, then 60 minutes cap. */
const COOLDOWN_MINUTES = [10, 20, 40, 60] as const

/** Current cooldown view. Expired-but-nonzero streak means the next request must first pass a read probe. */
export function cooldownState(kv: BiliKv, now: number): BiliCooldownView {
  const record = kv.get(BILI_COOLDOWN_KEY) as Partial<CooldownRecord> | undefined
  const until = Number(record?.until ?? 0) || 0
  const streak = Number(record?.streak ?? 0) || 0
  return { active: until > now, until, streak }
}

/** Record a 412 risk-control response: decrement nothing, extend cooldown exponentially from the streak. */
export function tripBiliCooldown(kv: BiliKv, now: number, baseSeconds = BILI_COOLDOWN_BASE_SECONDS): BiliCooldownView {
  const previous = kv.get(BILI_COOLDOWN_KEY) as Partial<CooldownRecord> | undefined
  const streak = Math.max(0, Number(previous?.streak ?? 0) || 0) + 1
  const minutes = COOLDOWN_MINUTES[Math.min(streak - 1, COOLDOWN_MINUTES.length - 1)]!
  // Scale with baseSeconds relative to the default 10-minute base so tests/callers can tune the entry step.
  const stepMs = Math.round((minutes / COOLDOWN_MINUTES[0]!) * baseSeconds * 1000)
  const record: CooldownRecord = { until: now + stepMs, streak, updated_at: new Date(now).toISOString(), reason: 'http_412' }
  kv.set(BILI_COOLDOWN_KEY, record)
  return { active: true, until: record.until, streak }
}

/** Clear the cooldown after a successful read probe or successful request. Keeps a zeroed record for audit/readers. */
export function clearBiliCooldown(kv: BiliKv, now = Date.now()): void {
  const record: CooldownRecord = { until: 0, streak: 0, updated_at: new Date(now).toISOString() }
  kv.set(BILI_COOLDOWN_KEY, record)
}

/** Day bucket in the configured time zone (default Asia/Shanghai), formatted YYYY-MM-DD. */
export function biliDayKey(now: number, timeZone = 'Asia/Shanghai'): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now))
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now))
  }
}

type QuotaRecord = { day: string; bucket: string; count: number; ids: string[] }

function quotaKey(day: string, bucket: string): string {
  return `${BILI_QUOTA_PREFIX}${day}:${bucket}`
}

/**
 * Reserve one unit of a daily quota bucket before accepting work into the Outbox.
 * Idempotent per `id` (re-reserving the same record id does not consume twice). `limit <= 0` means the bucket is off.
 */
export function reserveBiliQuota(kv: BiliKv, now: number, bucket: string, limit: number, id: string, timeZone = 'Asia/Shanghai'):
  { ok: boolean; day: string; count: number; limit: number } {
  const day = biliDayKey(now, timeZone)
  const key = quotaKey(day, bucket)
  const existing = kv.get(key) as Partial<QuotaRecord> | undefined
  const ids = Array.isArray(existing?.ids) ? existing!.ids.filter((item): item is string => typeof item === 'string') : []
  const count = Math.max(ids.length, Number(existing?.count ?? 0) || ids.length)
  if (ids.includes(id)) return { ok: true, day, count, limit }
  const max = Math.max(0, Math.trunc(Number(limit) || 0))
  if (max <= 0 || count >= max) return { ok: false, day, count, limit: max }
  const next: QuotaRecord = { day, bucket, count: count + 1, ids: [...ids, id] }
  kv.set(key, next)
  return { ok: true, day, count: next.count, limit: max }
}

/** Release a previously reserved unit (terminal gone/failed, or withdrawn before sending). */
export function releaseBiliQuota(kv: BiliKv, day: string, bucket: string, id: string): void {
  const key = quotaKey(day, bucket)
  const existing = kv.get(key) as Partial<QuotaRecord> | undefined
  const ids = Array.isArray(existing?.ids) ? existing!.ids.filter((item): item is string => typeof item === 'string') : []
  if (!ids.includes(id)) return
  const remaining = ids.filter(item => item !== id)
  const next: QuotaRecord = { day, bucket, count: remaining.length, ids: remaining }
  kv.set(key, next)
}

/** Count of already-reserved units in a bucket (reserved now or earlier). */
export function biliQuotaCount(kv: BiliKv, day: string, bucket: string): number {
  const existing = kv.get(quotaKey(day, bucket)) as Partial<QuotaRecord> | undefined
  return Array.isArray(existing?.ids) ? existing!.ids.length : Number(existing?.count ?? 0) || 0
}

type RateRecord = { lastAt: number; byKind: Record<string, number> }

export interface BiliRateConfig {
  minSendIntervalMs?: number
  commentSendIntervalMs?: number
  dmSendIntervalMs?: number
}

/** Whether a B站 send of `kind` ('comment' | 'dm') is allowed now under the shared global + per-kind gaps. */
export function biliRateAllowed(kv: BiliKv, now: number, kind: string, config: BiliRateConfig): boolean {
  const record = kv.get(BILI_RATE_KEY) as Partial<RateRecord> | undefined
  const lastAt = Number(record?.lastAt ?? 0) || 0
  const byKind = (record?.byKind ?? {}) as Record<string, number>
  const globalGap = Math.max(0, Number(config.minSendIntervalMs ?? 0) || 0)
  const kindGap = Math.max(0, Number(kind === 'dm' ? config.dmSendIntervalMs ?? 0 : config.commentSendIntervalMs ?? 0) || 0)
  if (lastAt && now - lastAt < globalGap) return false
  const kindAt = Number(byKind[kind] ?? 0) || 0
  if (kindAt && now - kindAt < kindGap) return false
  return true
}

/** Record that a send attempt of `kind` reached the network (or was attempted); advances both gaps. */
export function markBiliRate(kv: BiliKv, now: number, kind: string): void {
  const record = kv.get(BILI_RATE_KEY) as Partial<RateRecord> | undefined
  const byKind = { ...((record?.byKind ?? {}) as Record<string, number>), [kind]: now }
  const next: RateRecord = { lastAt: Math.max(now, Number(record?.lastAt ?? 0) || 0), byKind }
  kv.set(BILI_RATE_KEY, next)
}
