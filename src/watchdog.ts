// Watchdog — 文章《Exploring Super-agent Design》五模块之一：独立检查进度与错误。
// 2026-12-15 第一版：只做纯函数扫描，从已落盘的 Thread / Ticket 状态里找需要人看一眼的异常；
// 不自动重试、不自动改状态（自动恢复要等 Watchdog 独立会话接上后的下一步）。
import type { Thread, Ticket } from './core/model.ts'

export type WatchdogSeverity = 'info' | 'warning' | 'action-needed'
export type WatchdogFinding = {
  kind: 'eval-overdue' | 'assignment-not-started' | 'worker-stuck' | 'delivery-error' | 'question-waiting'
  severity: WatchdogSeverity
  /** Thread key or Ticket id this finding is about. */
  id: string
  summary: string
}

export interface WatchdogInput {
  threads: readonly Thread[]
  tickets: readonly Ticket[]
  /** Current time; defaults to now. Injectable for tests. */
  now?: string | number
  /** How old a pending assignment must be before it is reported (default 5 min). */
  staleMs?: number
}

const toMs = (value: string | number): number => (typeof value === 'number' ? value : Date.parse(value))

/**
 * Scan durable state for things a person (or an independent Watchdog session) should look at.
 * Deterministic and side-effect free: same input → same findings, sorted by kind then id.
 */
export function scanWatchdog(input: WatchdogInput): WatchdogFinding[] {
  const now = toMs(input.now ?? Date.now())
  const staleMs = Math.max(0, input.staleMs ?? 5 * 60_000)
  const findings: WatchdogFinding[] = []

  for (const thread of input.threads) {
    const evaluation = thread.evaluating
    if (!evaluation || evaluation.pausedAt) continue
    const deadline = toMs(evaluation.deadline)
    if (Number.isFinite(deadline) && deadline < now) {
      const lateSec = Math.max(1, Math.round((now - deadline) / 1000))
      findings.push({
        kind: 'eval-overdue',
        severity: 'action-needed',
        id: thread.key,
        summary: `Eval ${evaluation.id} 已超过截止时间 ${lateSec}s（delivered=${evaluation.delivered ?? 'no'}，${evaluation.triggerIds.length} 个 Trigger）`,
      })
    }
  }

  for (const ticket of input.tickets) {
    if (ticket.ended) continue
    if (ticket.attention) {
      findings.push({
        kind: 'question-waiting',
        severity: 'action-needed',
        id: ticket.id,
        summary: `工单「${ticket.title}」在等人回答：${ticket.attention.question}`,
      })
    }
    if (ticket.delivery) {
      findings.push({
        kind: 'delivery-error',
        severity: 'warning',
        id: ticket.id,
        summary: `工单「${ticket.title}」输入投递失败（${ticket.delivery.at}）：${ticket.delivery.error}`,
      })
    }
    const latest = ticket.assignments.at(-1)
    if (!latest) continue
    if (latest.state === 'pending' && toMs(latest.createdAt) + staleMs < now) {
      const ageMin = Math.round((now - toMs(latest.createdAt)) / 60_000)
      findings.push({
        kind: 'assignment-not-started',
        severity: 'warning',
        id: ticket.id,
        summary: `工单「${ticket.title}」的 Assignment ${latest.id} 排队 ${ageMin} 分钟仍未启动`,
      })
    }
    if (latest.report && (latest.report.state === 'failed' || latest.report.state === 'blocked')) {
      findings.push({
        kind: 'worker-stuck',
        severity: 'action-needed',
        id: ticket.id,
        summary: `工单「${ticket.title}」的 Assignment ${latest.id} 报 ${latest.report.state}：${latest.report.summary}`,
      })
    }
  }

  findings.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
  return findings
}

/** One-line summary for a report; empty string when there is nothing to report. */
export function summarizeWatchdog(findings: readonly WatchdogFinding[]): string {
  if (!findings.length) return ''
  const counts = new Map<string, number>()
  for (const f of findings) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1)
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([kind, n]) => `${kind}×${n}`).join('，')
}
