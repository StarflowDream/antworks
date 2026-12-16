#!/usr/bin/env node
// superagent Watchdog 独立跑的一步（2026-12-15 接上五模块的第 5 块）。
// 从落盘的 orchestrator.sqlite 读 Thread/Ticket 快照 → scanWatchdog 只读扫描 → 输出摘要 + 落 watchdog-last.json。
// 用法：node ops/watchdog-run.mjs [--json] [--strict] [--stale-min 5] [--db <path>] [--out <path>]
// 不自动改任何状态、不自动重试 —— 只把要人看一眼的异常显形。--strict 时有 findings 退出 1。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { scanWatchdog, summarizeWatchdog } from '../src/watchdog.ts';

const argv = process.argv.slice(2);
const arg = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DB = arg('--db', path.join(HOME, 'state', 'superagent', 'orchestrator.sqlite'));
const OUT = arg('--out', path.join(HOME, 'state', 'superagent', 'watchdog-last.json'));
const staleMin = Number(arg('--stale-min', '5'));
const staleMs = Number.isFinite(staleMin) && staleMin >= 0 ? staleMin * 60_000 : 5 * 60_000;

let threads = [];
let tickets = [];
let readError = null;
try {
  const db = new DatabaseSync(DB, { readOnly: true });
  const read = (table) => {
    try { return db.prepare(`SELECT value FROM ${table}`).all().map((r) => JSON.parse(r.value)); }
    catch { return []; }
  };
  threads = read('thread');
  tickets = read('ticket');
  db.close();
} catch (e) {
  readError = e instanceof Error ? e.message : String(e);
}

const now = Date.now();
const findings = readError ? [] : scanWatchdog({ threads, tickets, now, staleMs });
const report = {
  ts: new Date(now).toISOString(), db: DB, readError, threads: threads.length, tickets: tickets.length,
  staleMs, count: findings.length, summary: summarizeWatchdog(findings), findings,
};
try {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
} catch { /* 报告写不进去也不影响 stdout；brief 里会按无输出处理 */ }

if (argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else if (readError) {
  console.log(`findings=? readError=${readError}`);
} else if (!findings.length) {
  console.log('findings=0');
} else {
  console.log(`findings=${findings.length} summary=${report.summary}`);
  for (const f of findings) console.log(`- [${f.severity}] ${f.kind} ${f.id}: ${f.summary}`);
}
if (argv.includes('--strict') && (readError || findings.length)) process.exit(1);
