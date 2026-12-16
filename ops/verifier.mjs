#!/usr/bin/env node
/**
 * superagent 独立 verifier（2026-12-15 加）
 *
 * 作用：不信任 worker 的自述。对 orchestrator.sqlite 里 ended.outcome==='completed'、
 * assignment.report.state==='ready' 的工单，如果 report.summary 里写了能被机械重跑的
 * 只读声明（目前 allowlist 只放 `node .../self/handoff.mjs --verify`），就自己起子进程
 * 重跑一遍，比对：退出码、最后一行（稳定前缀 ✓ 全部核得上；「共 N 条」的条数可能随时间
 * 变，不同则记 countDrift，不算失败）。
 *
 * 用法：node ops/verifier.mjs [--json]
 * 环境：VERIFIER_DB（默认 ~/.dsh/state/superagent/orchestrator.sqlite）
 *       VERIFIER_DIR（默认 ~/.dsh/state/superagent）
 * 退出码：0 = 没有失败（含无可验证声明）；1 = 有 verified:false。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = process.env.VERIFIER_DIR || path.join(HOME, 'state', 'superagent')
const DB = process.env.VERIFIER_DB || path.join(DIR, 'orchestrator.sqlite')
const STATE = path.join(DIR, 'verifier-state.json')
const LAST = path.join(DIR, 'verifier-last.json')
const LOG = path.join(DIR, 'verifier-log.jsonl')
const WS = process.env.ANTWORKS_VERIFY_WS || process.cwd()

/** 从 report.summary 抽出可重跑的声明；抽不到或不在 allowlist → null。 */
export function parseClaim(summary) {
  if (typeof summary !== 'string') return null
  const cm = summary.match(/`(node\s+[^`]+)`/i)
  if (!cm) return null
  const command = cm[1].trim()
  if (!/(?:self[\\/]|scripts[\\/])?handoff\.mjs\s+--verify\b/.test(command)) return null
  // 两种写法：英文（12-15 的 worker）"Exit code: 0. ... Last output line: `✓ 全部核得上（…）`"；
  // 中文（12-11 的 worker）"命令退出码：**0**\n最后一行结论：**✓ 全部核得上（…）**"。两种都要认。
  const exitM = summary.match(/(?:Exit code|退出码)\s*[:：]?\s*\**\s*(\d+)/i)
  const lineM = summary.match(/Last output line:\s*`([^`]+)`/i)
    || summary.match(/(✓\s*全部核得上[^\n*`]*)/)
  return { command, claimedExit: exitM ? Number(exitM[1]) : null, claimedLine: lineM ? lineM[1].trim() : null }
}

/** 一行输出的稳定签名：是否 ✓ 全部核得上 + 共 N 条。 */
export function sig(line) {
  const text = String(line ?? '').trim()
  const ok = /✓\s*全部核得上/.test(text)
  const m = text.match(/共\s*(\d+)\s*条/)
  return { ok, count: m ? Number(m[1]) : null, raw: text }
}

/** 自己跑 allowlist 里的命令。只读：不改任何文件。 */
export function rerun(claim, workspace = WS) {
  const parts = claim.command.split(/\s+/)
  if (parts[0] !== 'node') return { error: 'unsupported command' }
  const args = parts.slice(1)
  const r = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8', timeout: 120000, windowsHide: true })
  const out = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean)
  const last = out.length ? out[out.length - 1].trim() : ''
  return { exit: r.status, signal: r.signal || null, lastLine: last, stderrTail: String(r.stderr || '').slice(-200), error: r.error ? String(r.error.message || r.error) : null }
}

/** 比对声明与重跑结果。 */
export function compare(claim, run) {
  const claimed = sig(claim.claimedLine)
  const actual = sig(run.lastLine)
  const exitMatch = claim.claimedExit !== null && run.exit === claim.claimedExit
  const lineMatch = claimed.ok === actual.ok && claimed.ok === true
  const countDrift = claimed.count !== null && actual.count !== null && claimed.count !== actual.count
  const verified = exitMatch && lineMatch && !run.error && run.signal === null
  return { verified, exitMatch, lineMatch, countDrift, claimedCount: claimed.count, actualCount: actual.count, claimedExit: claim.claimedExit, actualExit: run.exit }
}

function loadState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } }
function saveState(state) { try { fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n', 'utf8') } catch { } }

/** 扫一遍已完成工单；已记录过 verdict 的 ticket 跳过（除非 fresh:true）。 */
export function runScan({ fresh = false } = {}) {
  const state = loadState()
  const results = []
  let tickets = []
  try {
    const db = new DatabaseSync(DB, { readOnly: true })
    tickets = db.prepare('SELECT id, value FROM ticket').all().map((r) => JSON.parse(r.value))
    db.close()
  } catch (e) {
    return { ts: new Date().toISOString(), db: DB, error: String(e && e.message || e), results, failed: 0, checked: 0 }
  }
  for (const t of tickets) {
    const ended = t.ended && t.ended.outcome === 'completed'
    if (!ended) continue
    const assignments = Array.isArray(t.assignments) ? t.assignments : []
    const a = [...assignments].reverse().find((x) => x.report && x.report.state === 'ready')
    if (!a) continue
    const prev = state[t.id]
    if (!fresh && prev && prev.assignmentId === a.id) continue
    const claim = parseClaim(a.report.summary)
    if (!claim) {
      state[t.id] = { assignmentId: a.id, verdict: 'unverifiable', verifiedAt: new Date().toISOString() }
      results.push({ ticketId: t.id, title: t.title, assignmentId: a.id, verdict: 'unverifiable' })
      continue
    }
    const run = rerun(claim)
    const cmp = compare(claim, run)
    const rec = { ticketId: t.id, title: t.title, assignmentId: a.id, verdict: cmp.verified ? 'verified' : 'failed', claim, run, ...cmp, checkedAt: new Date().toISOString() }
    state[t.id] = { assignmentId: a.id, verdict: rec.verdict, verifiedAt: rec.checkedAt }
    results.push(rec)
  }
  saveState(state)
  const failed = results.filter((r) => r.verdict === 'failed').length
  const checked = results.filter((r) => r.verdict === 'verified' || r.verdict === 'failed').length
  const summary = { ts: new Date().toISOString(), db: DB, results, failed, checked, totalTickets: tickets.length }
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.writeFileSync(LAST, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    fs.appendFileSync(LOG, JSON.stringify({ ts: summary.ts, checked, failed, results: results.map((r) => ({ ticketId: r.ticketId, verdict: r.verdict, countDrift: r.countDrift })) }) + '\n', 'utf8')
  } catch { }
  return summary
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  const json = process.argv.includes('--json')
  const summary = runScan({ fresh: process.argv.includes('--fresh') })
  if (json) console.log(JSON.stringify(summary, null, 2))
  else {
    console.log(`verifier ${summary.ts} tickets=${summary.totalTickets} checked=${summary.checked} failed=${summary.failed}${summary.error ? ' error=' + summary.error : ''}`)
    for (const r of summary.results) {
      if (r.verdict === 'unverifiable') console.log(`  ? ${r.ticketId} ${r.title || ''} — 报告里没有可机械重跑的声明`)
      else console.log(`  ${r.verdict === 'verified' ? 'PASS' : 'FAIL'} ${r.ticketId} ${r.title || ''} — exit ${r.claimedExit}→${r.actualExit} match=${r.exitMatch} line=${r.lineMatch}${r.countDrift ? ` countDrift ${r.claimedCount}→${r.actualCount}` : ''} actualLast=${JSON.stringify(r.run.lastLine)}`)
    }
    if (summary.checked === 0 && summary.results.length === 0) console.log('  (无新增可验证工单)')
  }
  process.exit(summary.failed > 0 ? 1 : 0)
}
