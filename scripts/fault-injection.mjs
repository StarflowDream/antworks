#!/usr/bin/env node
/**
 * Host-level fault-injection regression matrix.
 *
 * Runs the real-Store fault specs against temporary SQLite files and fails closed when any expected scenario did not run
 * or did not pass. Scenarios:
 *  - storage-crash-atomicity     child SIGKILLed inside BEGIN IMMEDIATE, reopened Store sees no partial row;
 *  - projection-crash-recovery   child commits a flow fact and dies before FrontBridge; a new Store/Bridge folds it once;
 *  - frontbridge-crash-recovery  restart/lease/queued_host recovery and two writers over the same SQLite file;
 *  - runtime-concurrency         concurrent front/runtime operations keep their invariants;
 *  - watchdog-rollback-isolation a failing Watchdog tick rolls back every fact and leaves health=error only.
 *
 * Usage: node scripts/fault-injection.mjs
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs')
const SCENARIOS = [
  { id: 'storage-crash-atomicity', file: 'tests/fault-injection.spec.ts', match: /SIGKILLed inside an open write transaction/ },
  { id: 'projection-crash-recovery', file: 'tests/fault-injection.spec.ts', match: /projecting process dies/ },
  { id: 'frontbridge-crash-recovery', file: 'tests/front-bridge.spec.ts', match: /restart|lease|two pumps over the same SQLite file/ },
  { id: 'runtime-concurrency', file: 'tests/runtime-concurrency.spec.ts' },
  { id: 'watchdog-rollback-isolation', file: 'tests/watchdog-effect.spec.ts', match: /rolls back every fact/ },
]
const files = [...new Set(SCENARIOS.map(scenario => scenario.file))]
const outDir = mkdtempSync(join(tmpdir(), 'antworks-fault-injection-'))
const reportFile = join(outDir, 'report.json')
try {
  const result = spawnSync(process.execPath, [vitest, 'run', ...files, '--maxWorkers=2', '--reporter=json', `--outputFile=${reportFile}`], {
    cwd: root, encoding: 'utf8', timeout: 300_000, windowsHide: true,
  })
  if (result.error) throw result.error
  let report
  try { report = JSON.parse(readFileSync(reportFile, 'utf8')) } catch {
    process.stderr.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '')
    console.error('[FAIL] fault-injection: vitest produced no readable JSON report')
    process.exit(1)
  }
  const suites = new Map()
  for (const suite of report.testResults ?? []) suites.set(resolve(suite.name).toLowerCase(), suite)
  let failed = 0
  for (const scenario of SCENARIOS) {
    const suite = suites.get(resolve(root, scenario.file).toLowerCase())
    const assertions = (suite?.assertionResults ?? []).filter(item => !scenario.match || scenario.match.test(item.fullName ?? item.title ?? ''))
    const passed = assertions.filter(item => item.status === 'passed').length
    const bad = assertions.filter(item => item.status !== 'passed').length
    const ok = suite?.status === 'passed' && passed > 0 && bad === 0
    console.log(`${ok ? '[OK]' : '[FAIL]'} ${scenario.id} — ${scenario.file}: ${passed} passed${bad ? `, ${bad} not passed` : ''}`)
    if (!ok) failed++
  }
  const totalPassed = (report.testResults ?? []).reduce((sum, suite) => sum + (suite.assertionResults ?? []).filter(item => item.status === 'passed').length, 0)
  const totalFailed = (report.testResults ?? []).reduce((sum, suite) => sum + (suite.assertionResults ?? []).filter(item => item.status === 'failed').length, 0)
  if (totalFailed || result.status !== 0) {
    process.stderr.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '')
    console.error(`[FAIL] fault-injection: vitest exit ${result.status}, ${totalFailed} failed test(s)`)
    process.exit(1)
  }
  if (failed) {
    console.error(`[FAIL] fault-injection: ${failed} scenario(s) missing or not passing (${totalPassed} passed tests total)`)
    process.exit(1)
  }
  console.log(`[OK] fault-injection matrix: ${SCENARIOS.length} scenarios, ${totalPassed} passed tests`)
} finally {
  rmSync(outDir, { recursive: true, force: true })
}
