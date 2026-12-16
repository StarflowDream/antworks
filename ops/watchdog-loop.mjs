#!/usr/bin/env node
// superagent Watchdog 独立循环（2026-12-15 加）。
// 独立 Node 进程，每 WATCHDOG_INTERVAL_MS（默认 60000ms）读一次 orchestrator.sqlite 的 thread/ticket 快照，
// 调 scanWatchdog 找 eval-overdue / assignment-not-started / worker-stuck / delivery-error / question-waiting，
// 把心跳写 ~/.dsh/state/superagent/watchdog-heartbeat.json，追加 watchdog-loop.jsonl。
// 只读、不自动修复。Crash / 退出由外层 job 管理；本次启动用本会话 managed background job。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scanWatchdog, summarizeWatchdog } from '../src/watchdog.ts';

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DIR = path.join(HOME, 'state', 'superagent');
const DB = process.env.WATCHDOG_DB || path.join(DIR, 'orchestrator.sqlite');
const HEARTBEAT = path.join(DIR, 'watchdog-heartbeat.json');
const LOG = path.join(DIR, 'watchdog-loop.jsonl');
const STALE_MIN = Number(process.env.WATCHDOG_STALE_MIN || 5);
const INTERVAL_MS = Math.max(1000, Number(process.env.WATCHDOG_INTERVAL_MS || 60000));

function tick() {
  let threads = [], tickets = [], readError = null;
  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    try { threads = db.prepare('SELECT value FROM thread').all().map((r) => JSON.parse(r.value)); } catch { }
    try { tickets = db.prepare('SELECT value FROM ticket').all().map((r) => JSON.parse(r.value)); } catch { }
    db.close();
  } catch (e) { readError = e instanceof Error ? e.message : String(e); }
  const now = Date.now();
  const findings = readError ? [] : scanWatchdog({ threads, tickets, now, staleMs: STALE_MIN * 60_000 });
  const rec = {
    ts: new Date(now).toISOString(), pid: process.pid, db: DB, readError,
    threads: threads.length, tickets: tickets.length, count: findings.length,
    summary: summarizeWatchdog(findings), findings: findings.slice(0, 20),
  };
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(HEARTBEAT, JSON.stringify(rec, null, 2) + '\n', 'utf8');
    fs.appendFileSync(LOG, JSON.stringify({ ...rec, findings: findings.length }) + '\n', 'utf8');
  } catch { /* 写失败不退出：stdout 仍会显示 */ }
  console.log(`[watchdog ${rec.ts}] threads=${rec.threads} tickets=${rec.tickets} findings=${rec.count}${rec.readError ? ' readError=' + rec.readError : ''}${rec.summary ? ' ' + rec.summary : ''}`);
}

console.log(`watchdog-loop start pid=${process.pid} db=${DB} interval=${INTERVAL_MS}ms stale=${STALE_MIN}min`);
tick();
const timer = setInterval(tick, INTERVAL_MS);
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
process.on('SIGINT', () => { clearInterval(timer); process.exit(0); });
