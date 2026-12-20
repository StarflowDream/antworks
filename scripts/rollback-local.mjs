#!/usr/bin/env node
// dsh-superagent local rollback helper (P5 deploy/rollback scripting).
//
// Restores both installed targets (plugins-src copy and the profile node_modules copy) from a backup
// directory written by `deploy-local.mjs --deploy` (see its backup-<stamp>/manifest.json).
//
// Safety model:
//   - default is a dry run: it verifies the backup files against the manifest and prints what would change.
//   - `--apply` writes: first every backup file is verified against its recorded sha256; then files are written
//     whole through a temp file + rename; files that exist now but are not part of the backup (new bundle files
//     added by the later deploy) are MOVED into <backup-dir>/rollback-extras/<key>/ instead of being deleted.
//   - it never deletes files, never calls plugin_manager and never restarts the host; it prints the manual reload
//     steps at the end.
//
// Usage:
//   node scripts/rollback-local.mjs <backup-dir> [--apply]
//   node scripts/rollback-local.mjs --help
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const MANAGED_TOP_FILES = ['cordis.patch.yml', 'package.json', 'local-skills.manifest.json']
export const MANAGED_DIRS = ['lib', 'prompts', 'local-skills']
const SHA_RE = /^[0-9a-f]{64}$/

export class UsageError extends Error {}

function sha256File(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function lstatOrNull(target) { try { return fs.lstatSync(target) } catch { return undefined } }
function toOsPath(rel) { return rel.split('/').filter(part => part.length > 0) }

function formatStamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export function parseArgs(argv) {
  const args = { backupDir: undefined, apply: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--apply') args.apply = true
    else if (token === '--help' || token === '-h') args.help = true
    else if (token.startsWith('-')) throw new UsageError(`未知参数：${token}`)
    else if (args.backupDir === undefined) args.backupDir = token
    else throw new UsageError(`多余参数：${token}`)
  }
  if (!args.help && !args.backupDir) throw new UsageError('缺少 <backup-dir>')
  return args
}

function assertSafeRel(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false
  if (rel.includes('\\') || rel.startsWith('/')) return false
  if (rel.split('/').some(part => part === '' || part === '.' || part === '..')) return false
  return true
}

/** Reads and structurally validates a deploy-local backup manifest. Throws on anything suspicious. */
export function readManifest(backupDir) {
  const manifestPath = path.join(backupDir, 'manifest.json')
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch (error) {
    throw new Error(`备份清单不可读：${manifestPath}（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.targets) || manifest.targets.length === 0) {
    throw new Error('备份清单缺 targets')
  }
  for (const target of manifest.targets) {
    if (!target || typeof target !== 'object') throw new Error('备份清单 target 非法')
    if (typeof target.key !== 'string' || !/^[A-Za-z0-9._-]+$/.test(target.key)) throw new Error(`备份清单 target.key 非法：${JSON.stringify(target.key)}`)
    if (typeof target.root !== 'string' || !path.isAbsolute(target.root)) throw new Error(`备份清单 target.root 非绝对路径：${JSON.stringify(target.root)}`)
    if (!target.files || typeof target.files !== 'object' || Array.isArray(target.files)) throw new Error(`备份清单 ${target.key}.files 非法`)
    for (const [rel, sha] of Object.entries(target.files)) {
      if (!assertSafeRel(rel)) throw new Error(`备份清单 ${target.key} 含不安全路径：${JSON.stringify(rel)}`)
      if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error(`备份清单 ${target.key}/${rel} 的 sha 非法`)
    }
  }
  return manifest
}

/** Enumerates the managed files currently present in one target (top files + managed dirs, recursive). */
export function listManagedFiles(root) {
  const out = new Map()
  for (const rel of MANAGED_TOP_FILES) {
    const abs = path.join(root, rel)
    const st = lstatOrNull(abs)
    if (!st) continue
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`目标受管顶层路径不是普通文件：${abs}`)
    out.set(rel, sha256File(abs))
  }
  const walk = (dirAbs, relBase) => {
    const st = lstatOrNull(dirAbs)
    if (!st) return
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`目标受管目录路径不是目录：${dirAbs}`)
    for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      const abs = path.join(dirAbs, ent.name)
      const rel = `${relBase}/${ent.name}`
      if (ent.isSymbolicLink()) throw new Error(`目标受管目录含符号链接：${abs}`)
      if (ent.isDirectory()) walk(abs, rel)
      else if (ent.isFile()) out.set(rel, sha256File(abs))
      else throw new Error(`目标受管目录含特殊文件：${abs}`)
    }
  }
  for (const dir of MANAGED_DIRS) walk(path.join(root, dir), dir)
  return out
}

/**
 * Builds the rollback plan without writing. Verifies:
 *   - the backup files exist and match the manifest sha256;
 *   - the manifest roots exist as directories.
 * Returns { errors, targets: [{ key, root, files, restore, unchanged, extras, missingFromBackup, badBackup }] }.
 */
export function planRollback(backupDir, manifest = readManifest(backupDir)) {
  const errors = []
  const targets = []
  for (const target of manifest.targets) {
    const entry = { key: target.key, root: target.root, files: target.files, restore: [], unchanged: [], extras: [], badBackup: [], missingInTarget: [] }
    const rootStat = lstatOrNull(target.root)
    if (!rootStat || !rootStat.isDirectory()) {
      errors.push(`${target.key}: 目标目录不存在：${target.root}`)
      targets.push(entry)
      continue
    }
    for (const [rel, expected] of Object.entries(target.files)) {
      const backupFile = path.join(backupDir, target.key, ...toOsPath(rel))
      const st = lstatOrNull(backupFile)
      if (!st || !st.isFile()) { entry.badBackup.push({ rel, reason: 'missing', path: backupFile }); continue }
      let actual
      try { actual = sha256File(backupFile) } catch (error) { entry.badBackup.push({ rel, reason: 'unreadable', path: backupFile, detail: String(error) }); continue }
      if (actual !== expected) entry.badBackup.push({ rel, reason: 'sha-mismatch', path: backupFile, expected, actual })
    }
    if (entry.badBackup.length) {
      for (const bad of entry.badBackup) errors.push(`${target.key}: 备份文件不完整/哈希不符（${bad.reason}）：${bad.rel}`)
    }
    let current
    try { current = listManagedFiles(target.root) } catch (error) {
      errors.push(`${target.key}: ${error instanceof Error ? error.message : String(error)}`)
      targets.push(entry)
      continue
    }
    for (const [rel, expected] of Object.entries(target.files)) {
      const now = current.get(rel)
      if (now === expected) entry.unchanged.push(rel)
      else if (now === undefined) { entry.restore.push(rel); entry.missingInTarget.push(rel) }
      else entry.restore.push(rel)
    }
    entry.extras = [...current.keys()].filter(rel => !(rel in target.files)).sort()
    targets.push(entry)
  }
  return { errors, targets }
}

function writeWhole(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.rollback-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`)
  try {
    fs.copyFileSync(src, tmp)
    fs.renameSync(tmp, dest)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* best-effort cleanup of our own temp file */ }
    throw error
  }
}

/**
 * Applies a previously computed plan: every file in the manifest is copied from the backup; current managed files
 * that are not in the backup are moved into <backupDir>/rollback-extras/<key>/ (never deleted). Re-verifies after.
 */
export function applyRollback(backupDir, plan) {
  if (plan.errors.length) throw new Error('回滚计划存在错误，未写任何文件')
  const stamp = `${formatStamp(new Date())}-${process.pid}`
  const moved = []
  const written = []
  for (const target of plan.targets) {
    for (const rel of target.extras) {
      const src = path.join(target.root, ...toOsPath(rel))
      const dest = path.join(backupDir, 'rollback-extras', target.key, ...toOsPath(rel))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.renameSync(src, dest)
      moved.push({ key: target.key, rel, dest })
    }
    for (const rel of target.restore) {
      const src = path.join(backupDir, target.key, ...toOsPath(rel))
      const dest = path.join(target.root, ...toOsPath(rel))
      writeWhole(src, dest)
      written.push({ key: target.key, rel })
    }
    for (const [rel, expected] of Object.entries(target.files)) {
      const actual = sha256File(path.join(target.root, ...toOsPath(rel)))
      if (actual !== expected) throw new Error(`回滚后校验失败：${target.key}/${rel}（期望 ${expected}，实际 ${actual}）`)
    }
  }
  return { written, moved }
}

function printPlan(log, plan, args) {
  for (const target of plan.targets) {
    log(`[rollback-local] ${target.key}: ${target.root}`)
    log(`  还原 ${target.restore.length} 个文件 / 不变 ${target.unchanged.length} 个 / 多余(将移出) ${target.extras.length} 个`)
    for (const rel of target.restore) log(`    write ${rel}`)
    for (const rel of target.extras) log(`    extra ${rel} -> ${path.join(args.backupDir, 'rollback-extras', target.key)}`)
  }
}

function printHelp(emit) {
  emit([
    '用法：node scripts/rollback-local.mjs <backup-dir> [--apply]',
    '',
    '  <backup-dir>  deploy-local.mjs --deploy 生成的备份目录（含 manifest.json 与 plugins-src/、profile/）',
    '  默认（不带 --apply）是 dry-run：只验证备份并打印还原计划，不写任何文件。',
    '  --apply       先从备份校验全部文件，然后写回两个目标；目标中不在备份里的受管文件会被移动到',
    '                <backup-dir>/rollback-extras/<key>/（不删除）。',
    '  --help        显示本帮助。',
    '',
    '脚本不调用 plugin_manager、不重启宿主。回滚后请按 deploy-local.mjs 打印的方式热重载插件并核对 sha256。',
  ].join('\n'))
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? (line => process.stdout.write(`${line}\n`))
  const error = deps.error ?? (line => process.stderr.write(`${line}\n`))
  let args
  try { args = parseArgs(argv) } catch (caught) {
    if (caught instanceof UsageError) { error(`[rollback-local] 用法错误：${caught.message}`); printHelp(error); return 2 }
    throw caught
  }
  if (args.help) { printHelp(log); return 0 }
  let backupDir
  try { backupDir = path.resolve(args.backupDir) } catch { error('[rollback-local] backup-dir 非法'); return 2 }
  if (!lstatOrNull(backupDir)?.isDirectory()) { error(`[rollback-local] 备份目录不存在：${backupDir}`); return 1 }
  args.backupDir = backupDir
  log(`[rollback-local] 模式：${args.apply ? 'APPLY（写目标）' : 'DRY-RUN（默认；不写文件）'}`)
  log(`[rollback-local] backupDir: ${backupDir}`)
  let plan
  try { plan = planRollback(backupDir) } catch (caught) {
    error(`[rollback-local] ${caught instanceof Error ? caught.message : String(caught)}`)
    return 1
  }
  printPlan(log, plan, args)
  if (plan.errors.length) {
    error(`[rollback-local] 验证失败（未写任何文件）：`)
    for (const message of plan.errors) error(`  - ${message}`)
    return 1
  }
  const wouldWrite = plan.targets.reduce((sum, target) => sum + target.restore.length, 0)
  const wouldMove = plan.targets.reduce((sum, target) => sum + target.extras.length, 0)
  if (!args.apply) {
    log(`[rollback-local] DRY-RUN 结束：未写任何文件。将还原 ${wouldWrite} 个文件、移出 ${wouldMove} 个多余文件。`)
    log('[rollback-local] 真正回滚需显式加 --apply。')
    return 0
  }
  try {
    const result = applyRollback(backupDir, plan)
    log(`[rollback-local] 已回滚：写 ${result.written.length} 个文件，移出 ${result.moved.length} 个多余文件；全部还原文件 sha256 校验通过。`)
  } catch (caught) {
    error(`[rollback-local] 回滚失败：${caught instanceof Error ? caught.message : String(caught)}`)
    return 1
  }
  log('[rollback-local] 下一步：手工 hot reload 插件 dsh-superagent（plugin_manager 关→开 include:dsh-superagent），')
  log('[rollback-local] 然后核对 live lib/index.js sha256 与健康状态；若回滚异常，停下并报告。')
  return 0
}

function isDirectRun() {
  try { return process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) } catch { return false }
}
if (isDirectRun()) process.exitCode = main()
