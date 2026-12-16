#!/usr/bin/env node
/** superagent 独立 verifier 循环（2026-12-15 加）。
 * 每 VERIFIER_INTERVAL_MS（默认 60000）调一次 verifier.runScan：只看新完成、没验过的工单；
 * 有可重跑声明就自己重跑比对。心跳写 ~/.dsh/state/superagent/verifier-heartbeat.json，
 * 追加 verifier-loop.jsonl。只读、不改工单不改 DB。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runScan } from './verifier.mjs'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = process.env.VERIFIER_DIR || path.join(HOME, 'state', 'superagent')
const HEARTBEAT = path.join(DIR, 'verifier-heartbeat.json')
const LOOPLOG = path.join(DIR, 'verifier-loop.jsonl')
const INTERVAL_MS = Math.max(1000, Number(process.env.VERIFIER_INTERVAL_MS || 60000))

function tick() {
  let rec
  try {
    const s = runScan()
    rec = { ts: new Date().toISOString(), pid: process.pid, checkedNow: s.checked, failedNow: s.failed, newResults: s.results.map((r) => ({ ticketId: r.ticketId, verdict: r.verdict })), error: s.error || null }
  } catch (e) {
    rec = { ts: new Date().toISOString(), pid: process.pid, error: String(e && e.message || e) }
  }
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.writeFileSync(HEARTBEAT, JSON.stringify(rec, null, 2) + '\n', 'utf8')
    fs.appendFileSync(LOOPLOG, JSON.stringify(rec) + '\n', 'utf8')
  } catch { }
  console.log(`[verifier ${rec.ts}] checkedNow=${rec.checkedNow ?? 0} failedNow=${rec.failedNow ?? 0}${rec.error ? ' error=' + rec.error : ''}`)
}

console.log(`verifier-loop start pid=${process.pid} interval=${INTERVAL_MS}ms`)
tick()
const timer = setInterval(tick, INTERVAL_MS)
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0) })
process.on('SIGINT', () => { clearInterval(timer); process.exit(0) })
