#!/usr/bin/env node
// dsh-superagent local deploy helper (P1 v1).
//
// Whitelist-only sync from the repo to the two installed copies under a DSH home:
//   <home>/plugins-src/dsh-superagent-0.1.0-20261216
//   <home>/profiles/desktop/node_modules/dsh-superagent
// Managed paths: lib/**, prompts/**, cordis.patch.yml, package.json, local-skills/** (if present).
//
// Safety model:
//   - default is --dry-run: no build, no backup, no writes.
//   - --deploy backs up the managed files of both targets before writing, then writes whole files
//     through a temp file + rename, then verifies sha256 for repo + both targets.
//   - stale/extra files in the targets are only reported, never deleted.
//   - this script never calls plugin_manager and never restarts the host; it prints the manual
//     hot-reload steps at the end.
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TARGETS = [
  { key: 'plugins-src', rel: 'plugins-src/dsh-superagent-0.1.0-20261216' },
  { key: 'profile', rel: 'profiles/desktop/node_modules/dsh-superagent' },
]
export const MANAGED_TOP_FILES = ['cordis.patch.yml', 'package.json', 'local-skills.manifest.json']
const REQUIRED_TOP_FILES = ['cordis.patch.yml', 'package.json']
export const SKILLS_MANIFEST = 'local-skills.manifest.json'
export const APPROVED_SKILLS = ['dsh-doc']
export const EXPECTED_HOST_VERSION = '0.3.0-rc.4'
export const MANAGED_DIRS = ['lib', 'prompts', 'local-skills']
const REQUIRED_DIRS = ['lib', 'prompts']
export const SHARED_BACKUP_DIR = 'D:/Documents/deepseek-harness/default-workspace/_backup'
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = path.resolve(SCRIPT_DIR, '..')

export class UsageError extends Error {}

function lstatOrNull(target) {
  try { return fs.lstatSync(target) } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null
    throw error
  }
}
function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
function sha256Buf(buf) { return createHash('sha256').update(buf).digest('hex') }
/** Canonical skill tree hash: sha256 over sorted lines `${sha256}  ${size}  ${posixPath}\n`. */
export function skillTreeHash(files) {
  return sha256Buf(Object.keys(files).sort().map(rel => `${files[rel].sha256}  ${files[rel].size}  ${rel}\n`).join(''))
}
function listSkillFiles(dir, label) {
  const out = []
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const childAbs = path.join(abs, ent.name), childRel = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isSymbolicLink()) throw new Error(`${label}: symlink not allowed: ${childRel}`)
      if (ent.isDirectory()) walk(childAbs, childRel)
      else if (ent.isFile()) out.push(childRel)
      else throw new Error(`${label}: special file not allowed: ${childRel}`)
    }
  }
  walk(dir, '')
  return out.sort()
}

/** Build the pinned manifest from `<repo>/local-skills`; used by `--write-skills-manifest` for upgrades. */
export function buildSkillsManifest(repo) {
  const root = path.resolve(repo)
  const skillsDir = path.join(root, 'local-skills')
  const stat = lstatOrNull(skillsDir)
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`repo 缺少 local-skills/ 目录：${skillsDir}`)
  const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  if (JSON.stringify(dirs) !== JSON.stringify(APPROVED_SKILLS)) throw new Error(`local-skills 仅允许批准技能 ${APPROVED_SKILLS.join(',')}，实际目录：${dirs.join(',')}`)
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (ent.isDirectory() && APPROVED_SKILLS.includes(ent.name)) continue
    throw new Error(`local-skills 根含未批准条目：${ent.name}`)
  }
  const previous = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, SKILLS_MANIFEST), 'utf8')) } catch { return undefined } })()
  const skills = {}
  for (const name of APPROVED_SKILLS) {
    const dir = path.join(skillsDir, name)
    const files = {}
    let totalBytes = 0
    for (const rel of listSkillFiles(dir, `skill ${name}`)) {
      const buf = fs.readFileSync(path.join(dir, ...rel.split('/')))
      files[rel] = { size: buf.length, sha256: sha256Buf(buf) }
      totalBytes += buf.length
    }
    skills[name] = {
      version: EXPECTED_HOST_VERSION,
      source: `DeepSeek Harness desktop ${EXPECTED_HOST_VERSION} app.asar:dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/${name}`,
      fileCount: Object.keys(files).length, totalBytes, treeSha256: skillTreeHash(files), files,
    }
  }
  const source = previous?.source ?? {
    host: 'DeepSeek Harness desktop', hostVersion: EXPECTED_HOST_VERSION, package: '@deepseek-ai/dsh-agent-preset',
    packageVersion: EXPECTED_HOST_VERSION, pathInAsar: 'dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc',
    asarSha256: 'unknown', extractedAt: new Date().toISOString(),
  }
  if (source.hostVersion !== undefined && source.hostVersion !== EXPECTED_HOST_VERSION) throw new Error(`既有 manifest hostVersion 不是 ${EXPECTED_HOST_VERSION}`)
  return {
    schema: 1, allowlist: [...APPROVED_SKILLS], source,
    treeHashAlgorithm: 'sha256(concat over sorted paths of sha256 + two spaces + size + two spaces + path + newline)',
    skills,
  }
}

/** Strictly verify `<repo>/local-skills` against the committed `<repo>/local-skills.manifest.json`; throws on any mismatch. */
export function verifyLocalSkills(repo) {
  const root = path.resolve(repo)
  const skillsDir = path.join(root, 'local-skills')
  const manifestPath = path.join(root, SKILLS_MANIFEST)
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch (error) { throw new Error(`local-skills manifest 不可读：${MANIFEST_TOP_LABEL}（${error instanceof Error ? error.message : String(error)}）`) }
  const errors = []
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('local-skills manifest 必须是对象')
  if (manifest.schema !== 1) errors.push(`schema 必须是 1，实际 ${JSON.stringify(manifest.schema)}`)
  const allowlist = Array.isArray(manifest.allowlist) ? manifest.allowlist : []
  if (JSON.stringify(allowlist) !== JSON.stringify(APPROVED_SKILLS)) errors.push(`allowlist 必须精确等于 ${JSON.stringify(APPROVED_SKILLS)}，实际 ${JSON.stringify(manifest.allowlist)}`)
  for (const name of allowlist) if (typeof name !== 'string' || !APPROVED_SKILLS.includes(name)) errors.push(`manifest 含未批准技能：${JSON.stringify(name)}`)
  if (manifest.source?.packageVersion !== EXPECTED_HOST_VERSION) errors.push(`source.packageVersion 必须是 ${EXPECTED_HOST_VERSION}，实际 ${JSON.stringify(manifest.source?.packageVersion)}`)
  if (manifest.source?.hostVersion !== undefined && manifest.source.hostVersion !== EXPECTED_HOST_VERSION) errors.push(`source.hostVersion 必须是 ${EXPECTED_HOST_VERSION}`)
  const entries = manifest.skills
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) errors.push('skills 必须是对象')
  else {
    for (const name of Object.keys(entries)) if (!APPROVED_SKILLS.includes(name)) errors.push(`manifest 含未批准技能：${name}`)
  }
  const rootEntries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  for (const ent of rootEntries) {
    if (ent.isSymbolicLink() || !ent.isDirectory()) { errors.push(`local-skills 根含未批准条目：${ent.name}`); continue }
    if (!APPROVED_SKILLS.includes(ent.name)) errors.push(`local-skills 含未批准技能目录：${ent.name}`)
  }
  for (const name of APPROVED_SKILLS) {
    const entry = entries?.[name]
    if (!entry || typeof entry !== 'object') { errors.push(`manifest 缺少批准技能：${name}`); continue }
    if (entry.version !== EXPECTED_HOST_VERSION) errors.push(`skill ${name} version 必须是 ${EXPECTED_HOST_VERSION}，实际 ${JSON.stringify(entry.version)}`)
    const dir = path.join(skillsDir, name)
    let stat
    try { stat = fs.lstatSync(dir) } catch { errors.push(`skill ${name} 缺少目录：${dir}`); continue }
    if (stat.isSymbolicLink() || !stat.isDirectory()) { errors.push(`skill ${name} 目录不是普通目录`); continue }
    let actualFiles
    try { actualFiles = listSkillFiles(dir, `skill ${name}`) } catch (error) { errors.push(String(error instanceof Error ? error.message : error)); continue }
    const declared = entry.files && typeof entry.files === 'object' && !Array.isArray(entry.files) ? entry.files : {}
    const declaredNames = Object.keys(declared).sort()
    for (const rel of declaredNames) if (rel.startsWith('/') || rel.split('/').some(p => p === '..' || p === '.' || p === '')) errors.push(`skill ${name} manifest 路径非法：${rel}`)
    for (const rel of declaredNames) if (!actualFiles.includes(rel)) errors.push(`skill ${name} 缺文件：${rel}`)
    for (const rel of actualFiles) if (!declaredNames.includes(rel)) errors.push(`skill ${name} 多出未批准文件：${rel}`)
    const computed = {}, declaredComputed = {}
    for (const rel of actualFiles) {
      const buf = fs.readFileSync(path.join(dir, ...rel.split('/')))
      const actual = { size: buf.length, sha256: sha256Buf(buf) }
      computed[rel] = actual
      const expected = declared[rel]
      if (!expected) continue
      declaredComputed[rel] = { size: expected.size, sha256: expected.sha256 }
      if (expected.size !== actual.size) errors.push(`skill ${name} size 不符 ${rel}：期望 ${expected.size}，实际 ${actual.size}`)
      if (expected.sha256 !== actual.sha256) errors.push(`skill ${name} sha256 不符 ${rel}：期望 ${expected.sha256}，实际 ${actual.sha256}`)
    }
    const declaredTree = skillTreeHash(declaredComputed), actualTree = skillTreeHash(computed)
    if (entry.treeSha256 !== declaredTree) errors.push(`skill ${name} manifest treeSha256 不符：期望 ${entry.treeSha256}，计算 ${declaredTree}`)
    if (entry.treeSha256 !== actualTree) errors.push(`skill ${name} 实际 treeSha256 不符：期望 ${entry.treeSha256}，计算 ${actualTree}`)
    if (entry.fileCount !== declaredNames.length || entry.fileCount !== actualFiles.length) errors.push(`skill ${name} fileCount 不符：manifest ${entry.fileCount}，声明 ${declaredNames.length}，实际 ${actualFiles.length}`)
    const totalBytes = actualFiles.reduce((sum, rel) => sum + computed[rel].size, 0)
    if (entry.totalBytes !== totalBytes) errors.push(`skill ${name} totalBytes 不符：期望 ${entry.totalBytes}，实际 ${totalBytes}`)
  }
  if (errors.length > 0) throw new Error(`local-skills manifest/整树校验失败（fail-closed，未写任何目标）：\n${errors.map(e => `  - ${e}`).join('\n')}`)
  return { ok: true, skills: APPROVED_SKILLS.slice(), files: APPROVED_SKILLS.length }
}
const MANIFEST_TOP_LABEL = SKILLS_MANIFEST
function toOsPath(rel) {
  return rel.split('/')
}
function sortedNames(entries) {
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** Recursively lists files under dir as posix paths relative to relBase. Symlinks/special files are rejected or reported. */
function walkDirectory(dir, relBase, onUnsupported) {
  const out = []
  const stack = [{ abs: dir, rel: relBase }]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of sortedNames(fs.readdirSync(current.abs, { withFileTypes: true }))) {
      const abs = path.join(current.abs, entry.name)
      const rel = `${current.rel}/${entry.name}`
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        if (onUnsupported) { onUnsupported(rel); continue }
        throw new Error(`不支持的条目（符号链接或特殊文件）：${rel}`)
      }
      if (entry.isDirectory()) stack.push({ abs, rel })
      else out.push(rel)
    }
  }
  return out.sort()
}

export function parseArgs(argv, env = process.env) {
  const args = {
    deploy: false,
    dryRun: false,
    build: true,
    repo: DEFAULT_REPO,
    home: (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()) || path.join(os.homedir(), '.dsh'),
    backupDir: undefined,
    writeSkillsManifest: false,
    help: false,
  }
  const takeValue = (flag, index) => {
    const token = argv[index]
    if (token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1)
      if (!value) throw new UsageError(`${flag} 需要一个非空参数`)
      return { value, next: index }
    }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} 需要一个参数`)
    return { value, next: index + 1 }
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--deploy') args.deploy = true
    else if (token === '--dry-run') args.dryRun = true
    else if (token === '--no-build') args.build = false
    else if (token === '--write-skills-manifest') args.writeSkillsManifest = true
    else if (token === '--help' || token === '-h') args.help = true
    else if (token === '--repo' || token.startsWith('--repo=')) {
      const { value, next } = takeValue('--repo', i); args.repo = value; i = next
    } else if (token === '--home' || token.startsWith('--home=')) {
      const { value, next } = takeValue('--home', i); args.home = value; i = next
    } else if (token === '--backup-dir' || token.startsWith('--backup-dir=')) {
      const { value, next } = takeValue('--backup-dir', i); args.backupDir = value; i = next
    } else throw new UsageError(`未知参数：${token}`)
  }
  if (args.deploy && args.dryRun) throw new UsageError('--deploy 与 --dry-run 不能同时使用')
  return args
}

export function resolveBackupDir(repo, explicit, { sharedDir = SHARED_BACKUP_DIR, exists = fs.existsSync } = {}) {
  if (typeof explicit === 'string' && explicit !== '') return path.resolve(explicit)
  if (exists(sharedDir)) return path.resolve(sharedDir)
  return path.join(path.resolve(repo), '_backup')
}

/** Collects the deployment whitelist from repo: lib/**, prompts/**, cordis.patch.yml, package.json, local-skills/** (if present). */
export function collectManifest(repo) {
  const root = path.resolve(repo)
  const rootStat = lstatOrNull(root)
  if (!rootStat || !rootStat.isDirectory()) throw new Error(`--repo 不是已存在的目录：${root}`)
  const files = []
  const addFile = rel => {
    const abs = path.join(root, ...toOsPath(rel))
    const stat = fs.lstatSync(abs)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`repo 中受管路径不是普通文件：${rel}`)
    files.push({ path: rel, size: stat.size, sha256: sha256File(abs) })
  }
  for (const rel of REQUIRED_TOP_FILES) {
    if (!lstatOrNull(path.join(root, rel))) throw new Error(`repo 缺少部署必需文件：${rel}`)
    addFile(rel)
  }
  for (const dir of REQUIRED_DIRS) {
    const stat = lstatOrNull(path.join(root, dir))
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`repo 缺少部署必需目录：${dir}/（先 npm run build，或检查 --repo）`)
    }
    for (const rel of walkDirectory(path.join(root, dir), dir)) addFile(rel)
  }
  if (!files.some(file => file.path.startsWith('lib/'))) {
    throw new Error('repo/lib/ 为空，无法部署（先运行 npm run build，或去掉 --no-build）')
  }
  let localSkills = 'absent'
  const skillsDir = path.join(root, 'local-skills')
  const manifestFile = path.join(root, SKILLS_MANIFEST)
  const skillsStat = lstatOrNull(skillsDir)
  if (skillsStat) {
    if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) throw new Error('repo/local-skills 不是目录，无法按白名单同步')
    if (!lstatOrNull(manifestFile)) throw new Error(`repo/local-skills 存在但缺少 ${SKILLS_MANIFEST}（fail-closed；可用 --write-skills-manifest 生成）`)
    verifyLocalSkills(root)
    addFile(SKILLS_MANIFEST)
    const walked = walkDirectory(skillsDir, 'local-skills')
    for (const rel of walked) addFile(rel)
    localSkills = walked.length > 0 ? 'present' : 'empty'
  } else if (lstatOrNull(manifestFile)) {
    throw new Error(`repo 存在 ${SKILLS_MANIFEST} 但缺少 local-skills/ 目录`)
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files, localSkills }
}

function nonDirectoryAncestor(targetRoot, rel) {
  const parts = toOsPath(rel)
  for (let i = 1; i < parts.length; i++) {
    const sub = parts.slice(0, i).join('/')
    const stat = lstatOrNull(path.join(targetRoot, ...toOsPath(sub)))
    if (!stat) return undefined
    if (stat.isSymbolicLink() || !stat.isDirectory()) return sub
  }
  return undefined
}

/** Computes what would change in one target. Never writes. */
export function planTarget(targetRoot, manifestFiles) {
  let rootStat
  try { rootStat = fs.lstatSync(targetRoot) } catch {
    throw new Error(`目标目录不存在：${targetRoot}`)
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`目标不是目录：${targetRoot}`)

  const existing = new Map()
  const conflicts = []
  for (const rel of MANAGED_TOP_FILES) {
    const abs = path.join(targetRoot, rel)
    const stat = lstatOrNull(abs)
    if (!stat) continue
    if (stat.isSymbolicLink() || !stat.isFile()) { conflicts.push(`受管顶层路径不是普通文件：${rel}`); continue }
    existing.set(rel, sha256File(abs))
  }
  for (const dir of MANAGED_DIRS) {
    const abs = path.join(targetRoot, dir)
    const stat = lstatOrNull(abs)
    if (!stat) continue
    if (stat.isSymbolicLink() || !stat.isDirectory()) { conflicts.push(`受管目录路径不是目录：${dir}/`); continue }
    const walked = walkDirectory(abs, dir, rel => conflicts.push(`目标受管目录含符号链接或特殊文件：${rel}`))
    for (const rel of walked) existing.set(rel, sha256File(path.join(targetRoot, ...toOsPath(rel))))
  }

  const manifestPaths = new Set(manifestFiles.map(file => file.path))
  const toWrite = []
  const unchanged = []
  for (const file of manifestFiles) {
    const abs = path.join(targetRoot, ...toOsPath(file.path))
    const stat = lstatOrNull(abs)
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) { conflicts.push(`目标路径存在但不是普通文件：${file.path}`); continue }
      if (existing.get(file.path) === file.sha256) unchanged.push(file.path)
      else toWrite.push({ path: file.path, sha256: file.sha256, reason: 'changed' })
      continue
    }
    const ancestor = nonDirectoryAncestor(targetRoot, file.path)
    if (ancestor !== undefined) { conflicts.push(`目标路径的父级不是目录：${ancestor}（需要写 ${file.path}）`); continue }
    toWrite.push({ path: file.path, sha256: file.sha256, reason: 'new' })
  }
  const extras = [...existing.keys()].filter(rel => !manifestPaths.has(rel)).sort()
  return { toWrite, unchanged, extras, conflicts: [...new Set(conflicts)], existing }
}

/** Compares every manifest file across repo, plugins-src and profile. */
export function verifyThreeWay(repo, targets, manifestFiles) {
  const roots = [{ key: 'repo', root: path.resolve(repo) }, ...targets]
  const errors = []
  let checked = 0
  for (const file of manifestFiles) {
    checked++
    const actual = roots.map(({ key, root }) => {
      try { return { key, sha: sha256File(path.join(root, ...toOsPath(file.path))) } }
      catch { return { key, sha: null } }
    })
    if (actual.some(item => item.sha !== file.sha256)) {
      const detail = actual.map(item => `${item.key}=${item.sha === null ? 'missing' : item.sha === file.sha256 ? 'ok' : item.sha}`).join(', ')
      errors.push(`${file.path}: ${detail}（期望 ${file.sha256}）`)
    }
  }
  return { ok: errors.length === 0, checked, errors }
}

export function runBuild(repo) {
  const result = spawnSync('npm', ['run', 'build'], {
    cwd: repo,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: process.env,
  })
  if (result.error) throw new Error(`无法启动 npm run build：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`npm run build 失败（${result.status === null ? `signal ${result.signal}` : `退出码 ${result.status}`}）`)
  }
}

function formatStamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function allocateBackupDir(backupParent) {
  fs.mkdirSync(backupParent, { recursive: true })
  const stamp = formatStamp(new Date())
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const name = attempt === 1 ? `deploy-${stamp}` : `deploy-${stamp}-${attempt}`
    const full = path.join(backupParent, name)
    try { fs.mkdirSync(full); return full } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`无法分配唯一备份目录：${backupParent}/deploy-${stamp}*`)
}

/** Copies the managed subset of both targets into backupRoot and verifies the copy against pre-write hashes. */
function backupTargets(backupRoot, plans, meta) {
  const records = []
  for (const { target, existing } of plans) {
    const destRoot = path.join(backupRoot, target.key)
    fs.mkdirSync(destRoot, { recursive: true })
    for (const dir of MANAGED_DIRS) {
      const srcDir = path.join(target.root, dir)
      const stat = lstatOrNull(srcDir)
      if (stat && stat.isDirectory() && !stat.isSymbolicLink()) {
        fs.cpSync(srcDir, path.join(destRoot, dir), { recursive: true, dereference: false, errorOnExist: false, force: true })
      }
    }
    for (const rel of MANAGED_TOP_FILES) {
      const src = path.join(target.root, rel)
      const stat = lstatOrNull(src)
      if (stat && stat.isFile() && !stat.isSymbolicLink()) fs.copyFileSync(src, path.join(destRoot, rel))
    }
    for (const [rel, expected] of existing) {
      const copied = path.join(destRoot, ...toOsPath(rel))
      let actual
      try { actual = sha256File(copied) } catch { throw new Error(`备份校验失败：${target.key}/${rel} 未复制成功`) }
      if (actual !== expected) throw new Error(`备份校验失败：${target.key}/${rel} 哈希不一致`)
    }
    records.push({
      key: target.key,
      root: target.root,
      files: Object.fromEntries([...existing].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    })
  }
  fs.writeFileSync(path.join(backupRoot, 'manifest.json'), JSON.stringify({
    createdAt: new Date().toISOString(), repo: meta.repo, home: meta.home, targets: records,
  }, null, 2) + '\n')
  return records.map(record => ({ key: record.key, count: Object.keys(record.files).length }))
}

/** Writes the planned files whole, via a temp file in the destination directory + rename. */
function writePlan(plans, repo) {
  for (const plan of plans) {
    for (const item of plan.toWrite) {
      const src = path.join(repo, ...toOsPath(item.path))
      const dest = path.join(plan.target.root, ...toOsPath(item.path))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.deploy-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
      try {
        fs.copyFileSync(src, tmp)
        fs.renameSync(tmp, dest)
      } catch (error) {
        try { fs.unlinkSync(tmp) } catch { /* best-effort cleanup of our own temp file */ }
        throw new Error(`${plan.target.key}: ${item.path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
}

function localSkillsMessage(kind) {
  if (kind === 'present') return '存在，按整树同步'
  if (kind === 'empty') return '存在但为空（无文件可同步）'
  return '不存在，跳过（P4a 才创建）'
}

function printPlan(log, plans) {
  for (const plan of plans) {
    log(`[deploy-local] 目标 ${plan.target.key}: ${plan.target.root}`)
    const added = plan.toWrite.filter(item => item.reason === 'new').length
    const changed = plan.toWrite.length - added
    log(`  计划同步 ${plan.toWrite.length} 个文件（新增 ${added}，更新 ${changed}）；未变 ${plan.unchanged.length} 个`)
    for (const item of plan.toWrite) log(`    ${item.reason === 'new' ? '+' : '~'} ${item.path}`)
    log('  计划删除：0（脚本从不删除；stale 只报告）')
    if (plan.extras.length > 0) {
      log(`  stale / extra ${plan.extras.length} 个（保留，不删除）：`)
      for (const rel of plan.extras) log(`    ! ${rel}`)
    } else {
      log('  stale / extra：无')
    }
  }
}

function printHotReloadHint(log, { targets, indexSha, backupRoot, backupDir }) {
  log('[deploy-local] 以下是必须人工完成的步骤（脚本没有调用 plugin_manager，也没有重启宿主）：')
  log('  1. 手工 hot reload 插件 dsh-superagent，使两个目标副本生效（用宿主的插件重载动作）。')
  if (indexSha) log(`  2. 核对加载日志：出现 dsh-superagent 重载成功且无错误；lib/index.js sha256 = ${indexSha}`)
  else log('  2. 核对加载日志：出现 dsh-superagent 重载成功且无错误。')
  log('  3. 验证功能：查看宿主状态/health 与 Superagent 面板（runtime ready、models ok、front 字段及页面正常）；')
  log(`     并确认宿主加载目录是：${targets.map(target => target.root).join(' 与 ')}`)
  log(`  4. 若重载异常：停止重试，用备份 ${backupRoot ?? backupDir ?? '<deploy 时生成的 deploy-<timestamp>>'} 手工恢复后再次重载（脚本不会自动回滚）。`)
}

function printHelp(emit) {
  for (const line of [
    '用法：node scripts/deploy-local.mjs [--dry-run | --deploy] [--no-build] [--repo <dir>] [--home <dsh-home>] [--backup-dir <dir>]',
    '      node scripts/deploy-local.mjs --write-skills-manifest [--repo <dir>]   # 从 local-skills/ 重新生成固定的 local-skills.manifest.json（升级维护用）',
    '',
    '默认（不写模式参数）是 --dry-run：只计算并打印计划，不构建、不备份、不写任何文件。',
    '--deploy：先运行 npm run build（除非 --no-build），再备份、同步并逐文件校验 sha256。',
    '--home 默认 $DSH_HOME，否则当前用户 ~/.dsh。',
    `--backup-dir 默认 ${SHARED_BACKUP_DIR}（存在时），否则 <repo>/_backup。`,
    '同步白名单：lib/**、prompts/**、cordis.patch.yml、package.json、local-skills.manifest.json、local-skills/**（若存在）。',
    'local-skills 必须在部署前通过 local-skills.manifest.json 的版本+44 文件/126,179 字节整树哈希校验；缺/多/改任一文件即 fail-closed。',
    '目标：<home>/plugins-src/dsh-superagent-0.1.0-20261216 与 <home>/profiles/desktop/node_modules/dsh-superagent。',
    '从不删除目标中的 stale/extra 文件（只报告）；不部署白名单外文件；不调用 plugin_manager、不重启宿主。',
  ]) emit(line)
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? (line => process.stdout.write(`${line}\n`))
  const error = deps.error ?? (line => process.stderr.write(`${line}\n`))
  let args
  try { args = parseArgs(argv) } catch (caught) {
    if (caught instanceof UsageError) {
      error(`[deploy-local] 用法错误：${caught.message}`)
      printHelp(error)
      return 2
    }
    throw caught
  }
  if (args.help) { printHelp(log); return 0 }

  try {
    const repo = path.resolve(args.repo)
    if (!lstatOrNull(repo)?.isDirectory()) throw new Error(`--repo 不是已存在的目录：${repo}`)
    if (args.writeSkillsManifest) {
      const manifest = buildSkillsManifest(repo)
      fs.writeFileSync(path.join(repo, SKILLS_MANIFEST), JSON.stringify(manifest, null, 2) + '\n')
      log(`[deploy-local] 已重新生成 ${SKILLS_MANIFEST}：${Object.entries(manifest.skills).map(([name, s]) => `${name} ${s.fileCount} 文件/${s.totalBytes} 字节 tree=${s.treeSha256}`).join('；')}`)
      return 0
    }
    const home = path.resolve(args.home)
    const backupDir = resolveBackupDir(repo, args.backupDir)
    if (!lstatOrNull(home)?.isDirectory()) throw new Error(`--home 不是已存在的目录：${home}`)
    const targets = TARGETS.map(target => ({ key: target.key, root: path.join(home, ...toOsPath(target.rel)) }))
    for (const target of targets) {
      let stat
      try { stat = fs.lstatSync(target.root) } catch { throw new Error(`目标目录不存在：${target.root}`) }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`目标不是目录：${target.root}`)
    }

    const mode = args.deploy
      ? `DEPLOY（${args.build ? '先 npm run build' : '--no-build，不构建'}；写目标）`
      : 'DRY-RUN（默认；不构建、不备份、不写文件）'
    log(`[deploy-local] 模式：${mode}`)
    log(`[deploy-local] repo: ${repo}`)
    log(`[deploy-local] home: ${home}`)
    log(`[deploy-local] backupDir: ${backupDir}${args.deploy ? '' : '（仅 --deploy 使用）'}`)
    log(`[deploy-local] manifest: lib/**、prompts/**、cordis.patch.yml、package.json、${SKILLS_MANIFEST}、local-skills/**（若存在）`)

    if (args.deploy && args.build) {
      log(`[deploy-local] 构建：npm run build（cwd=${repo}）`)
      ;(deps.runBuild ?? runBuild)(repo)
    }
    const manifest = collectManifest(repo)
    log(`[deploy-local] local-skills: ${localSkillsMessage(manifest.localSkills)}（${manifest.files.length} 个受管文件）`)
    const plans = targets.map(target => ({ target, ...planTarget(target.root, manifest.files) }))
    printPlan(log, plans)

    const conflicts = plans.flatMap(plan => plan.conflicts.map(message => `${plan.target.key}: ${message}`))
    if (conflicts.length > 0) {
      error(`[deploy-local] 目标冲突 ${conflicts.length} 处（未写任何文件、未备份）：`)
      for (const conflict of conflicts) error(`  - ${conflict}`)
      return 1
    }

    const indexFile = manifest.files.find(file => file.path === 'lib/index.js')
    const indexSha = indexFile ? indexFile.sha256 : undefined
    const plannedWrites = plans.reduce((sum, plan) => sum + plan.toWrite.length, 0)
    const plannedExtras = plans.reduce((sum, plan) => sum + plan.extras.length, 0)

    if (!args.deploy) {
      log(`[deploy-local] DRY-RUN 结束：未写任何文件、未备份、未构建。计划同步 ${plannedWrites} 个文件；stale/extra ${plannedExtras} 个（不删除）。`)
      log('[deploy-local] 真正部署需显式加 --deploy（需要人工 hot reload；脚本不会调用 plugin_manager 或重启宿主）。')
      printHotReloadHint(log, { targets, indexSha, backupDir })
      return 0
    }

    const verify = deps.verifyThreeWay ?? verifyThreeWay
    if (plannedWrites === 0) {
      log('[deploy-local] 两个目标已与 repo 一致，无需备份或写入。')
      const verification = verify(repo, targets, manifest.files)
      if (!verification.ok) {
        error(`[deploy-local] sha256 三处校验失败（${verification.errors.length} 处）：`)
        for (const message of verification.errors) error(`  - ${message}`)
        return 1
      }
      log(`[deploy-local] sha256 三处一致：${verification.checked} 个文件（repo、plugins-src、profile）`)
      printHotReloadHint(log, { targets, indexSha, backupDir })
      return 0
    }

    const backupRoot = allocateBackupDir(backupDir)
    let backups
    try {
      backups = backupTargets(backupRoot, plans, { repo, home })
    } catch (caught) {
      error(`[deploy-local] 备份失败：${caught instanceof Error ? caught.message : String(caught)}`)
      error(`[deploy-local] 未写任何目标文件。备份目录：${backupRoot}`)
      return 1
    }
    log(`[deploy-local] 备份完成：${backupRoot}（${backups.map(item => `${item.key} ${item.count} 个文件`).join('；')}；含 manifest.json）`)

    try {
      writePlan(plans, repo)
    } catch (caught) {
      error(`[deploy-local] 写入失败：${caught instanceof Error ? caught.message : String(caught)}`)
      error(`[deploy-local] 已备份到：${backupRoot}（脚本未自动回滚；请按该备份手工恢复）`)
      return 1
    }
    for (const plan of plans) {
      if (plan.toWrite.length > 0) log(`[deploy-local] 已写入 ${plan.target.key}: ${plan.toWrite.length} 个文件`)
    }

    const verification = verify(repo, targets, manifest.files)
    if (!verification.ok) {
      error(`[deploy-local] sha256 三处校验失败（${verification.errors.length} 处）；已备份到 ${backupRoot}，脚本未自动回滚：`)
      for (const message of verification.errors) error(`  - ${message}`)
      return 1
    }
    log(`[deploy-local] sha256 三处一致：${verification.checked} 个文件（repo、plugins-src、profile）`)
    if (plannedExtras > 0) log(`[deploy-local] stale / extra ${plannedExtras} 个未删除（见上方列表）。`)
    printHotReloadHint(log, { targets, indexSha, backupRoot })
    return 0
  } catch (caught) {
    if (caught instanceof UsageError) {
      error(`[deploy-local] 用法错误：${caught.message}`)
      printHelp(error)
      return 2
    }
    error(`[deploy-local] 错误：${caught instanceof Error ? caught.message : String(caught)}`)
    return 1
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  const self = path.resolve(fileURLToPath(import.meta.url))
  const entry = path.resolve(process.argv[1])
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry
}

if (isDirectRun()) process.exitCode = main(process.argv.slice(2))
