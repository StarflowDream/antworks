#!/usr/bin/env node
/**
 * Boundary ledger check: every path that differs from the vendored upstream baseline must be registered in
 * scripts/local-patches-boundary.json (the machine-readable index generated from and maintained with LOCAL-PATCHES.md).
 * Fails closed on an unregistered changed path; stale entries are warnings unless --strict is passed.
 *
 * Usage: node scripts/check-local-patches.mjs [--base <rev>] [--worktree] [--strict] [--json]
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const MANIFEST_PATH = 'scripts/local-patches-boundary.json'

/** Compare the changed paths against the registered allowlist. */
export function checkBoundary(changedPaths, registered) {
  const changed = [...new Set(changedPaths.filter(Boolean))].sort()
  const registeredSet = new Set(registered)
  const changedSet = new Set(changed)
  const unregistered = changed.filter(path => !registeredSet.has(path))
  const stale = [...registeredSet].filter(path => !changedSet.has(path)).sort()
  return { ok: unregistered.length === 0, changed, unregistered, stale }
}

/** Parse `git diff --name-only` output (LF or CRLF, one path per line, duplicates possible with renames). */
export function parseChangedPaths(output) {
  return [...new Set(output.split(/\r?\n/).map(line => line.trim()).filter(Boolean))]
}

export function readRegistry(manifestFile) {
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  if (manifest.version !== 1 || typeof manifest.upstreamBaseline !== 'string' || !Array.isArray(manifest.registered) || manifest.registered.some(item => typeof item !== 'string')) {
    throw new Error(`invalid boundary manifest: ${manifestFile}`)
  }
  return manifest
}

export function checkRepository({ base, worktree = false, manifestFile = join(root, MANIFEST_PATH), repository = root } = {}) {
  const manifest = readRegistry(manifestFile)
  const baseline = base ?? manifest.upstreamBaseline
  const args = worktree
    ? ['diff', '--name-only', '--no-renames', baseline]
    : ['diff', '--name-only', '--no-renames', `${baseline}..HEAD`]
  const output = execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return { ...checkBoundary(parseChangedPaths(output), manifest.registered), baseline, manifestFile }
}

function main(argv) {
  const options = { worktree: false, strict: false, json: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--worktree') options.worktree = true
    else if (arg === '--strict') options.strict = true
    else if (arg === '--json') options.json = true
    else if (arg === '--base') { options.base = argv[++index]; if (!options.base) throw new Error('--base needs a revision') }
    else throw new Error(`unknown argument: ${arg}`)
  }
  const result = checkRepository(options)
  const ok = result.ok && (!options.strict || result.stale.length === 0)
  if (options.json) {
    process.stdout.write(JSON.stringify({ ...result, strict: options.strict, pass: ok }, null, 2) + '\n')
  } else {
    const scope = options.worktree ? 'working tree' : 'HEAD'
    if (!result.ok) {
      console.error(`[FAIL] boundary: ${result.unregistered.length} unregistered path(s) differ from ${result.baseline} (${scope}):`)
      for (const path of result.unregistered) console.error(`  - ${path}`)
      console.error('Register them in LOCAL-PATCHES.md and scripts/local-patches-boundary.json, or revert the change.')
    }
    if (result.stale.length) {
      console.error(`${options.strict ? '[FAIL]' : '[WARN]'} boundary: ${result.stale.length} registered path(s) no longer differ from ${result.baseline}:`)
      for (const path of result.stale) console.error(`  - ${path}`)
    }
    if (ok) console.log(`[OK] boundary: ${result.changed.length} changed path(s) vs ${result.baseline} (${scope}) are all registered`)
  }
  process.exit(ok ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)) } catch (error) {
    console.error(`[FAIL] boundary check error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
