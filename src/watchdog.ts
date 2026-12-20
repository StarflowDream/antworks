// Watchdog — 文章《Exploring Super-agent Design》五模块之一：独立检查进度与错误。
// 2026-12-15 第一版：只做纯函数扫描，从已落盘的 Thread / Ticket 状态里找需要人看一眼的异常；
// 不自动重试、不自动改状态（自动恢复要等 Watchdog 独立会话接上后的下一步）。
// 2026-12-20 v1 接进 Runtime：只为既有 must 通知没有覆盖的发现给出 wake 候选（wake: true）、证据与建议；
// 观察期零自动恢复——Runtime 只把发现写成 watchdog.raised / watchdog.resolved 事实，不调用任何 TaskService 命令。
import type { QuestionRecord, ReportState, Thread, Ticket } from './core/model.ts'

export type WatchdogSeverity = 'info' | 'warning' | 'action-needed'
export type WatchdogKind = 'eval-overdue' | 'assignment-not-started' | 'worker-stuck' | 'delivery-error' | 'question-waiting' | 'worker-lost'
  | 'progress-stalled' | 'repeated-failure' | 'question-reminder'
/** An existing must notice that already tells the front window about a finding; Watchdog v1 never wakes for those. */
export type WatchdogCover = 'task.blocked' | 'task.failed' | 'attention.raised' | 'answer.delivery_failed'
/** Deterministic evidence of one finding: state observed, how long it lasted, and the last durable action it rests on. */
export interface WatchdogEvidence {
  /** The durable state the finding is based on (e.g. pending, running, blocked, failed, delivery_failed, overdue). */
  state: string
  /** Timestamp of that durable evidence (assignment createdAt, report at, delivery at, evaluation deadline, ...). */
  at?: string
  /** How long `at` had lasted when the scan ran; absent when `at` is absent or unparseable. */
  elapsedMs?: number
  assignmentId?: string
  reportState?: ReportState
  questionId?: string
  deliveryError?: string
  /** Prerequisite tickets the pending Assignment is legally waiting for; such an Assignment is not reported. */
  waitingOn?: string[]
  /** Only worker-lost / progress-stalled: the worker agent was missing or idle in the quiescence snapshot. */
  agent?: 'missing' | 'idle'
  /** Only worker-lost / progress-stalled: when the quiescence snapshot was taken. */
  checkedAt?: string
  /** Only repeated-failure: how many failed reports fell inside the window (including the latest one). */
  failureCount?: number
  /** Only repeated-failure: the failed Assignments counted, oldest first. */
  failureAssignmentIds?: string[]
}

export type WatchdogFinding = {
  kind: WatchdogKind
  severity: WatchdogSeverity
  /** Thread key or Ticket id this finding is about. */
  id: string
  summary: string
  /** Stable incident identity (rule + ticket/thread + assignment + key timestamp): unchanged across ticks while evidence is. */
  key: string
  /** True when Watchdog v1 should wake the front window for this finding (no existing must notice covers it). */
  wake: boolean
  /** The existing must notice already covering this finding; when present Watchdog never wakes for it. */
  coveredBy?: WatchdogCover
  evidence?: WatchdogEvidence
  /** Literal advice for a person; Watchdog v1 never executes it. */
  suggestion?: string
}

/** The read-only slice of one DshExecutor quiescence ticket entry that Watchdog reads. */
export interface WatchdogQuiescenceTicket {
  ticket_id: string
  exists: boolean
  ended: boolean
  agent: 'idle' | 'running' | 'missing'
  stopping: boolean
  settling: boolean
  starting: boolean
  resuming: boolean
  pending_effects: readonly string[]
  jobs: readonly unknown[]
  subagents: readonly unknown[]
  unknown: readonly string[]
  error?: string
}
export interface WatchdogQuiescence { checked_at?: string; tickets: readonly WatchdogQuiescenceTicket[] }

export interface WatchdogInput {
  threads: readonly Thread[]
  tickets: readonly Ticket[]
  /** Current time; defaults to now. Injectable for tests. */
  now?: string | number
  /** How old a pending assignment must be before it is reported (default 5 min). */
  staleMs?: number
  /** How long a running Assignment may stay quiet with an idle agent before progress-stalled (default 10 min). */
  progressStaleMs?: number
  /** How many failed reports within failureWindowMs make a repeated-failure finding (default 3). */
  failureThreshold?: number
  /** Sliding window for repeated-failure (default 6 hours). */
  failureWindowMs?: number
  /** How long an open Question waits for a person before one reminder (default 30 min). */
  questionRemindMs?: number
  /** Global processing pause: no findings at all while paused (legally parked work is not reported). */
  paused?: boolean
  /** Current Question records (store.questions); a delivery_failed Question already has an answer.delivery_failed must notice. */
  questions?: readonly QuestionRecord[]
  /** Read-only quiescence snapshot from DshExecutor.quiescence; absent means worker-lost is not evaluated (fail-conservative). */
  quiescence?: WatchdogQuiescence
}

const toMs = (value: string | number): number => (typeof value === 'number' ? value : Date.parse(value))
const elapsed = (now: number, at: string | undefined): number | undefined => {
  if (at === undefined) return undefined
  const ms = toMs(at)
  return Number.isFinite(ms) ? Math.max(0, now - ms) : undefined
}
type Assignment = Ticket['assignments'][number]
/** The latest timestamp the Assignment can prove activity at: a report, a delivery, a turn end, or its start. */
export function watchdogProgressActivityAt(assignment: Assignment): string | undefined {
  const candidates = [assignment.report?.at, assignment.deliveredAt, assignment.idleAt, assignment.startedAt, assignment.createdAt]
    .filter((value): value is string => value !== undefined)
  let best: string | undefined
  let bestMs = -Infinity
  for (const value of candidates) {
    const ms = toMs(value)
    if (Number.isFinite(ms) && ms > bestMs) { best = value; bestMs = ms }
  }
  return best
}
/** True when the quiescence entry describes a plain, live worker with nothing in flight. */
function workerQuiescent(entry: WatchdogQuiescenceTicket): boolean {
  return entry.exists && !entry.ended && !entry.stopping && !entry.settling && !entry.starting && !entry.resuming
    && entry.pending_effects.length === 0 && entry.jobs.length === 0 && entry.subagents.length === 0
    && entry.unknown.length === 0 && entry.error === undefined
}

/**
 * Scan durable state for things a person (or an independent Watchdog session) should look at.
 * Deterministic and side-effect free: same input → same findings, sorted by kind then id then key.
 * `wake` says whether Watchdog v1 (src/app/watchdog.ts) may raise a watchdog.raised fact for the finding; findings that
 * an existing must notice already covers (task.blocked/failed, attention.raised, answer.delivery_failed) carry
 * `coveredBy` and `wake: false`, and eval-overdue is outside v1's wake scope.
 */
export function scanWatchdog(input: WatchdogInput): WatchdogFinding[] {
  if (input.paused) return []
  const now = toMs(input.now ?? Date.now())
  const staleMs = Math.max(0, input.staleMs ?? 5 * 60_000)
  const progressStaleMs = Math.max(0, input.progressStaleMs ?? 10 * 60_000)
  const failureThreshold = Math.max(2, Math.floor(input.failureThreshold ?? 3))
  const failureWindowMs = Math.max(0, input.failureWindowMs ?? 6 * 60 * 60_000)
  const questionRemindMs = Math.max(0, input.questionRemindMs ?? 30 * 60_000)
  const questions = input.questions ?? []
  const findings: WatchdogFinding[] = []

  for (const thread of input.threads) {
    const evaluation = thread.evaluating
    if (!evaluation || evaluation.pausedAt) continue
    const deadline = toMs(evaluation.deadline)
    if (Number.isFinite(deadline) && deadline < now) {
      const lateMs = Math.max(0, now - deadline)
      const lateSec = Math.max(1, Math.round(lateMs / 1000))
      findings.push({
        kind: 'eval-overdue',
        severity: 'action-needed',
        id: thread.key,
        summary: `Eval ${evaluation.id} 已超过截止时间 ${lateSec}s（delivered=${evaluation.delivered ?? 'no'}，${evaluation.triggerIds.length} 个 Trigger）`,
        key: `eval-overdue:${thread.key}:${evaluation.id}:${evaluation.deadline}`,
        wake: false,
        evidence: { state: 'overdue', at: evaluation.deadline, elapsedMs: lateMs },
        suggestion: '建议由人查看该 Thread 的 Eval 与评估会话；Watchdog v1 不为 eval-overdue 唤醒。',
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
        key: `question-waiting:${ticket.id}:${ticket.attention.id}`,
        wake: false,
        coveredBy: 'attention.raised',
        evidence: { state: 'open', questionId: ticket.attention.id },
        suggestion: '已有 attention.raised must 通知告知前台，Watchdog 不重复唤醒。',
      })
      // One reminder per Question, only while it is still waiting for a person to answer. A Question that was answered
      // (even if delivery is pending) has its own route and is never reminded here.
      const liveQuestion = questions.find(question => question.ticket_id === ticket.id && question.question_id === ticket.attention!.id)
      if (liveQuestion && liveQuestion.status === 'open') {
        const askedMs = toMs(liveQuestion.asked_at)
        const waitedMs = Number.isFinite(askedMs) ? Math.max(0, now - askedMs) : undefined
        if (waitedMs !== undefined && waitedMs > questionRemindMs) {
          const waitedMin = Math.round(waitedMs / 60_000)
          findings.push({
            kind: 'question-reminder',
            severity: 'warning',
            id: ticket.id,
            summary: `工单「${ticket.title}」的问题 ${liveQuestion.question_id} 仍在等人回答，已等待 ${waitedMin} 分钟：${liveQuestion.text}`,
            key: `question-reminder:${ticket.id}:${liveQuestion.question_id}`,
            wake: true,
            evidence: { state: 'open', at: liveQuestion.asked_at, elapsedMs: waitedMs, questionId: liveQuestion.question_id },
            suggestion: `请主人记得答复该问题（superagent_answer 或面板回复；需确认，Watchdog 不会代答）。每条问题只提醒一次。`,
          })
        }
      }
    }
    if (ticket.delivery) {
      // A delivery_failed Question already got an answer.delivery_failed must notice; only an uncovered ticket.delivery wakes.
      const failedQuestion = questions.find(question => question.ticket_id === ticket.id && question.status === 'delivery_failed')
      const evidence: WatchdogEvidence = { state: 'delivery_failed', at: ticket.delivery.at, deliveryError: ticket.delivery.error }
      const held = elapsed(now, ticket.delivery.at)
      if (held !== undefined) evidence.elapsedMs = held
      if (failedQuestion) evidence.questionId = failedQuestion.question_id
      findings.push({
        kind: 'delivery-error',
        severity: 'warning',
        id: ticket.id,
        summary: `工单「${ticket.title}」输入投递失败（${ticket.delivery.at}）：${ticket.delivery.error}`,
        key: `delivery-error:${ticket.id}:${ticket.delivery.at}`,
        wake: !failedQuestion,
        ...failedQuestion ? { coveredBy: 'answer.delivery_failed' as const } : {},
        evidence,
        suggestion: failedQuestion
          ? '已有 answer.delivery_failed must 通知告知前台（可在前台重新答复该 Question），Watchdog 不重复唤醒。'
          : `建议调用 superagent_retry(ticket_id=${ticket.id}, expected_version=…) 重新投递（需确认；Watchdog 不会自动执行）。`,
      })
    }
    const latest = ticket.assignments.at(-1)
    if (!latest) continue
    if (latest.state === 'pending' && !ticket.waitingOn?.length && toMs(latest.createdAt) + staleMs < now) {
      const ageMs = Math.max(0, now - toMs(latest.createdAt))
      const ageMin = Math.round(ageMs / 60_000)
      findings.push({
        kind: 'assignment-not-started',
        severity: 'warning',
        id: ticket.id,
        summary: `工单「${ticket.title}」的 Assignment ${latest.id} 排队 ${ageMin} 分钟仍未启动`,
        key: `assignment-not-started:${ticket.id}:${latest.id}:${latest.createdAt}`,
        wake: true,
        evidence: { state: 'pending', at: latest.createdAt, elapsedMs: ageMs, assignmentId: latest.id },
        suggestion: `建议调用 superagent_status 查看该工单与 Executor 的槽位/启动状态；若确认卡死，由人按当前工具 schema 处理，例如 superagent_stop 或 superagent_retry(ticket_id=${ticket.id}, expected_version=…)（需确认；Watchdog 不会自动执行）。`,
      })
    }
    if (latest.report && (latest.report.state === 'failed' || latest.report.state === 'blocked')) {
      const report = latest.report
      const evidence: WatchdogEvidence = { state: report.state, at: report.at, assignmentId: latest.id, reportState: report.state }
      const held = elapsed(now, report.at)
      if (held !== undefined) evidence.elapsedMs = held
      const coveredBy: WatchdogCover = report.state === 'blocked' ? 'task.blocked' : 'task.failed'
      findings.push({
        kind: 'worker-stuck',
        severity: 'action-needed',
        id: ticket.id,
        summary: `工单「${ticket.title}」的 Assignment ${latest.id} 报 ${report.state}：${report.summary}`,
        key: `worker-stuck:${ticket.id}:${latest.id}:${report.state}:${report.at}`,
        wake: false,
        coveredBy,
        evidence,
        suggestion: `已有 ${coveredBy} must 通知告知前台，Watchdog 不重复唤醒。`,
      })
    }
    // repeated-failure: the same open ticket keeps failing. A single failed report is already covered by task.failed;
    // this rule only wakes when the latest report is still failed and enough failed reports fall inside the window.
    if (latest.report?.state === 'failed') {
      const failed = ticket.assignments.flatMap(assignment => {
        const report = assignment.report
        if (report?.state !== 'failed') return []
        const at = toMs(report.at)
        return Number.isFinite(at) && at <= now && now - at <= failureWindowMs ? [{ assignment, report, at }] : []
      })
      if (failed.length >= failureThreshold) {
        const latestFailure = failed.findLast(item => item.assignment.id === latest.id && item.report.at === latest.report!.at) ?? failed[failed.length - 1]!
        const held = Math.max(0, now - latestFailure.at)
        const windowMin = Math.round(failureWindowMs / 60_000)
        const ids = failed.map(item => item.assignment.id)
        findings.push({
          kind: 'repeated-failure',
          severity: 'action-needed',
          id: ticket.id,
          summary: `工单「${ticket.title}」在 ${windowMin} 分钟内已连续 ${failed.length} 次报 failed（最近一次 ${latest.report.at}：${latest.report.summary}）`,
          key: `repeated-failure:${ticket.id}:${latestFailure.assignment.id}:${latestFailure.report.at}:${failed.length}`,
          wake: true,
          evidence: {
            state: 'failed', at: latestFailure.report.at, elapsedMs: held, assignmentId: latestFailure.assignment.id,
            reportState: 'failed', failureCount: failed.length, failureAssignmentIds: ids,
          },
          suggestion: `建议先看最近几次失败报告与 worker 日志，确认根因后再决定 superagent_stop 或修复后 superagent_retry(ticket_id=${ticket.id}, expected_version=…)（需确认；Watchdog 不会自动重试或停止）。`,
        })
      }
    }
    // progress-stalled: conservative — a running Assignment with no parked report, no open question and nothing left
    // to deliver, whose worker agent is idle with no jobs/subagents/pending effects and has been quiet past the window.
    if (latest.state === 'running' && !ticket.attention && ticket.undelivered.length === 0
      && (latest.report === undefined || latest.report.state === 'progress')) {
      const entry = input.quiescence?.tickets.find(item => item.ticket_id === ticket.id)
      if (entry && entry.agent === 'idle' && workerQuiescent(entry)) {
        const at = watchdogProgressActivityAt(latest)
        const atMs = at === undefined ? NaN : toMs(at)
        if (at !== undefined && Number.isFinite(atMs) && now - atMs > progressStaleMs) {
          const held = Math.max(0, now - atMs)
          const quietMin = Math.round(held / 60_000)
          const evidence: WatchdogEvidence = {
            state: latest.report?.state === 'progress' ? 'progress' : 'running', at, elapsedMs: held,
            assignmentId: latest.id, agent: 'idle', ...latest.report ? { reportState: latest.report.state } : {},
          }
          if (input.quiescence?.checked_at !== undefined) evidence.checkedAt = input.quiescence.checked_at
          findings.push({
            kind: 'progress-stalled',
            severity: 'warning',
            id: ticket.id,
            summary: `工单「${ticket.title}」的 Assignment ${latest.id} 仍为 running，但 worker 已空闲 ${quietMin} 分钟且无进行中的 job/subagent`,
            key: `progress-stalled:${ticket.id}:${latest.id}:${at}`,
            wake: true,
            evidence,
            suggestion: `建议由人确认 worker 是否停在半途（superagent_status 查看当前状态）；确认后可 superagent_stop 或 superagent_retry(ticket_id=${ticket.id}, expected_version=…)（需确认；Watchdog 不会自动执行）。`,
          })
        }
      }
    }
    // worker-lost: conservative — only a running Assignment with no pending launch/delivery effect, not stopping, no
    // jobs/subagents and no unknown host services is reported; a waiting/blocked/failed/ready/dropped report or an
    // open question has its own route (or is legally parked), so it is never called lost here.
    const report = latest.report
    const parked = report !== undefined && report.state !== 'progress'
    if (latest.state === 'running' && !ticket.attention && !parked) {
      const entry = input.quiescence?.tickets.find(item => item.ticket_id === ticket.id)
      if (entry && entry.agent === 'missing' && workerQuiescent(entry)) {
        const at = latest.startedAt ?? latest.createdAt
        const evidence: WatchdogEvidence = { state: 'running', at, assignmentId: latest.id, agent: 'missing' }
        const held = elapsed(now, at)
        if (held !== undefined) evidence.elapsedMs = held
        if (input.quiescence?.checked_at !== undefined) evidence.checkedAt = input.quiescence.checked_at
        findings.push({
          kind: 'worker-lost',
          severity: 'action-needed',
          id: ticket.id,
          summary: `工单「${ticket.title}」的 Assignment ${latest.id} 仍为 running，但 worker agent 缺失（${input.quiescence?.checked_at ?? '检查时'}：无待处理 effect、无 job/subagent、未在停止）`,
          key: `worker-lost:${ticket.id}:${latest.id}:${at}`,
          wake: true,
          evidence,
          suggestion: `建议先由人确认 worker 会话确实丢失（superagent_status 查看当前状态）；确认后按当前工具 schema 处理，例如 superagent_stop 后重新提交，或 superagent_retry(ticket_id=${ticket.id}, expected_version=…)（需确认；Watchdog 不会自动执行）。`,
        })
      }
    }
  }

  findings.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.key.localeCompare(b.key))
  return findings
}

/** Findings Watchdog v1 may wake for: only those with `wake: true` (no existing must notice covers them). */
export function watchdogIncidents(findings: readonly WatchdogFinding[]): WatchdogFinding[] {
  return findings.filter(finding => finding.wake)
}

/** Stable idempotency key (flow_fact.event_id) of the raised fact for a finding. */
export const watchdogRaisedEventId = (finding: Pick<WatchdogFinding, 'key'>): string => `watchdog:raised:${finding.key}`

/** Stable idempotency key (flow_fact.event_id) of the resolved fact for an incident. */
export const watchdogResolvedEventId = (finding: Pick<WatchdogFinding, 'key'>): string => `watchdog:resolved:${finding.key}`

/** One-line summary for a report; empty string when there is nothing to report. */
export function summarizeWatchdog(findings: readonly WatchdogFinding[]): string {
  if (!findings.length) return ''
  const counts = new Map<string, number>()
  for (const f of findings) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1)
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([kind, n]) => `${kind}×${n}`).join('，')
}
