import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBoundary, checkRepository, parseChangedPaths } from './check-local-patches.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'scripts', 'check-local-patches.mjs')

test('checkBoundary accepts every changed path that is registered', () => {
  const result = checkBoundary(['src/a.ts', 'tests/a.spec.ts'], ['tests/a.spec.ts', 'src/a.ts', 'docs/extra.md'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.changed, ['src/a.ts', 'tests/a.spec.ts'])
  assert.deepEqual(result.unregistered, [])
  assert.deepEqual(result.stale, ['docs/extra.md'])
})

test('checkBoundary fails closed on an unregistered upstream-path edit or new file', () => {
  const result = checkBoundary(['src/a.ts', 'src/upstream-untouched-before.ts', 'src/new-local.ts'], ['src/a.ts'])
  assert.equal(result.ok, false)
  assert.deepEqual(result.unregistered, ['src/new-local.ts', 'src/upstream-untouched-before.ts'])
})

test('parseChangedPaths handles LF, CRLF, blank lines and de-duplicates', () => {
  assert.deepEqual(parseChangedPaths('a.ts\r\nb.ts\n\na.ts\n'), ['a.ts', 'b.ts'])
})

test('the real repository diff against the manifest baseline has no unregistered paths', () => {
  const result = checkRepository()
  assert.equal(result.ok, true, `unregistered: ${result.unregistered.join(', ')}`)
  assert.ok(result.changed.length > 200, `expected a large refactor diff, got ${result.changed.length}`)
  assert.equal(result.baseline, 'e27cc1e')
})

test('CLI exits 0 and reports OK against the current commit', () => {
  const run = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8', timeout: 30_000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /\[OK\] boundary: \d+ changed path\(s\) vs e27cc1e \(HEAD\) are all registered/)
})

test('CLI rejects an unknown base revision instead of silently passing', () => {
  const run = spawnSync(process.execPath, [script, '--base', 'no-such-revision-for-boundary-test'], { cwd: root, encoding: 'utf8', timeout: 30_000 })
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /\[FAIL\] boundary check error/)
})
