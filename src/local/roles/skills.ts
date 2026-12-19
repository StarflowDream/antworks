/**
 * Local skill allowlist and deployment-manifest verification for background workers (P4a).
 *
 * `skill-filesystem.includeDefaultRoots:false` + `customSkillDirs:[<deploy>/local-skills]` only limit one discovery
 * root; `tool-skill.excludedSkills` is an exact denylist, not an allowlist. This module is the actual allowlist:
 * it verifies the pinned tree (version + 44 files / 126,179 bytes + per-file sha256 + tree hash) and filters the
 * skills registry view (`snapshot`, `list`, `get`) for worker scopes to approved skills only. A missing, modified
 * or extra file, an extra/unapproved skill directory, or a wrong version fails closed (worker sees zero skills,
 * the skill tool is masked, and Runtime reports the error in the `skills` health entry).
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APPROVED_WORKER_SKILLS, WORKER_DENIED_SKILLS } from './matrix.ts'

export type WorkerSkillRole = 'engineer' | 'research' | 'worker-subagent'
export const SKILLS_DIR_NAME = 'local-skills'
export const SKILLS_MANIFEST_NAME = 'local-skills.manifest.json'
export const EXPECTED_HOST_VERSION = '0.3.0-rc.4'

interface ManifestFile { size: number; sha256: string }
interface ManifestSkill { version: string; source?: string; fileCount: number; totalBytes: number; treeSha256: string; files: Record<string, ManifestFile> }

export interface SkillVerification {
  ok: boolean
  errors: string[]
  root: string
  skillsDir: string
  manifestPath: string
  version?: string
  skills: { name: string; fileCount: number; totalBytes: number; treeSha256: string }[]
}

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
const toPosix = (rel: string): string => rel.replaceAll('\\', '/')

/**
 * Resolve the deployed plugin root from the module URL of `src/index.ts` (source) or `lib/index.js` (bundle).
 * When a source module lives in `src/app/runtime.ts` (vitest imports it directly), the root is two levels up.
 * The returned path is derived from the running copy, so the profile copy and plugins-src copy each verify their own tree.
 */
export function pluginRootFromModule(moduleUrl: string): string {
  const dir = dirname(fileURLToPath(moduleUrl))
  return basename(dir) === 'app' ? resolve(dir, '..', '..') : resolve(dir, '..')
}

/** Canonical tree hash: sha256 over sorted lines `${sha256}  ${size}  ${posixPath}\n`. */
export function treeHashOf(files: Record<string, ManifestFile>): string {
  const lines = Object.keys(files).sort().map(rel => `${files[rel]!.sha256}  ${files[rel]!.size}  ${rel}\n`).join('')
  return sha256(lines)
}

function safeRel(rel: unknown): rel is string {
  return typeof rel === 'string' && rel.length > 0 && !isAbsolute(rel) && !rel.split('/').some(part => part === '..' || part === '.' || part === '')
}

/** List regular files under `dir` as sorted posix paths; symlinks and special files are errors, not followed. */
function listFiles(dir: string, errors: string[], label: string): string[] {
  const out: string[] = []
  const visit = (abs: string, rel: string): void => {
    let entries
    try { entries = readdirSync(abs, { withFileTypes: true }) } catch (error) { errors.push(`${label}: cannot read directory ${rel || '.'}: ${String(error)}`); return }
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const childAbs = join(abs, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) { errors.push(`${label}: symlink not allowed: ${childRel}`); continue }
      if (entry.isDirectory()) { visit(childAbs, childRel); continue }
      if (!entry.isFile()) { errors.push(`${label}: special file not allowed: ${childRel}`); continue }
      out.push(childRel)
    }
  }
  visit(dir, '')
  return out.sort()
}

/** Verify `<root>/local-skills` against the pinned `<root>/local-skills.manifest.json`. Never throws; returns errors. */
export function verifyLocalSkillsRoot(root: string): SkillVerification {
  const base = resolve(root)
  const skillsDir = join(base, SKILLS_DIR_NAME)
  const manifestPath = join(base, SKILLS_MANIFEST_NAME)
  const errors: string[] = []
  const result: SkillVerification = { ok: false, errors, root: base, skillsDir, manifestPath, skills: [] }
  let raw: unknown
  try { raw = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch (error) {
    errors.push(`skill manifest unreadable: ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  const manifest = raw as { schema?: unknown; allowlist?: unknown; source?: { packageVersion?: unknown; hostVersion?: unknown }; skills?: Record<string, ManifestSkill> }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) { errors.push('skill manifest must be an object'); return result }
  if (manifest.schema !== 1) errors.push(`skill manifest schema must be 1, got ${JSON.stringify(manifest.schema)}`)
  const required: string[] = [...APPROVED_WORKER_SKILLS]
  const allowlist = Array.isArray(manifest.allowlist) ? manifest.allowlist as unknown[] : []
  if (JSON.stringify(allowlist) !== JSON.stringify(required)) errors.push(`skill manifest allowlist must equal ${JSON.stringify(required)}, got ${JSON.stringify(manifest.allowlist)}`)
  for (const name of allowlist) {
    if (typeof name !== 'string' || !required.includes(name) || (WORKER_DENIED_SKILLS as readonly string[]).includes(name)) errors.push(`skill manifest lists unapproved skill: ${JSON.stringify(name)}`)
  }
  if (manifest.source?.packageVersion !== EXPECTED_HOST_VERSION) errors.push(`skill manifest source packageVersion must be ${EXPECTED_HOST_VERSION}, got ${JSON.stringify(manifest.source?.packageVersion)}`)
  if (manifest.source?.hostVersion !== undefined && manifest.source.hostVersion !== EXPECTED_HOST_VERSION) errors.push(`skill manifest source hostVersion must be ${EXPECTED_HOST_VERSION}, got ${JSON.stringify(manifest.source.hostVersion)}`)
  const entries = manifest.skills
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) { errors.push('skill manifest skills must be an object'); return result }
  for (const name of Object.keys(entries)) {
    if (!required.includes(name) || (WORKER_DENIED_SKILLS as readonly string[]).includes(name)) errors.push(`skill manifest contains unapproved skill: ${name}`)
  }
  // Root entry hygiene: local-skills may contain only approved skill directories, nothing else.
  let rootEntries: import('node:fs').Dirent[] = []
  try { rootEntries = readdirSync(skillsDir, { withFileTypes: true }) } catch (error) { errors.push(`local-skills directory unreadable: ${skillsDir}: ${String(error)}`) }
  for (const entry of rootEntries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (entry.isSymbolicLink()) { errors.push(`unapproved local-skills entry (symlink): ${entry.name}`); continue }
    if (!entry.isDirectory()) { errors.push(`unapproved local-skills entry (file): ${entry.name}`); continue }
    if (!required.includes(entry.name)) errors.push(`unapproved local-skills directory: ${entry.name}`)
  }
  for (const name of required) {
    const entry = entries[name]
    if (entry === undefined || entry === null || typeof entry !== 'object') { errors.push(`missing approved skill in manifest: ${name}`); continue }
    const label = `skill ${name}`
    if (entry.version !== EXPECTED_HOST_VERSION) errors.push(`${label}: version must be ${EXPECTED_HOST_VERSION}, got ${JSON.stringify(entry.version)}`)
    const skillDir = join(skillsDir, name)
    let stat
    try { stat = lstatSync(skillDir) } catch { errors.push(`${label}: missing directory ${skillDir}`); continue }
    if (stat.isSymbolicLink() || !stat.isDirectory()) { errors.push(`${label}: directory is not a regular directory: ${skillDir}`); continue }
    const actualFiles = listFiles(skillDir, errors, label)
    const declared = entry.files !== null && typeof entry.files === 'object' && !Array.isArray(entry.files) ? entry.files : {}
    const declaredNames = Object.keys(declared).sort()
    for (const rel of Object.keys(declared)) if (!safeRel(rel)) errors.push(`${label}: unsafe path in manifest: ${JSON.stringify(rel)}`)
    for (const rel of declaredNames) if (!actualFiles.includes(rel)) errors.push(`${label}: missing file ${rel}`)
    for (const rel of actualFiles) if (!declaredNames.includes(rel)) errors.push(`${label}: unexpected extra file ${rel}`)
    const computed: Record<string, ManifestFile> = {}
    for (const rel of actualFiles) {
      let data: Buffer
      try { data = readFileSync(join(skillDir, ...rel.split('/'))) } catch (error) { errors.push(`${label}: unreadable file ${rel}: ${String(error)}`); continue }
      const actual = { size: data.length, sha256: sha256(data) }
      computed[rel] = actual
      const expected = declared[rel]
      if (expected === undefined) continue
      if (expected.size !== actual.size) errors.push(`${label}: size mismatch ${rel}: expected ${String(expected.size)}, got ${actual.size}`)
      if (expected.sha256 !== actual.sha256) errors.push(`${label}: sha256 mismatch ${rel}: expected ${String(expected.sha256)}, got ${actual.sha256}`)
    }
    const declaredComputed: Record<string, ManifestFile> = {}
    for (const rel of declaredNames) {
      const item = declared[rel]
      if (item && typeof item === 'object' && typeof item.size === 'number' && typeof item.sha256 === 'string') declaredComputed[rel] = { size: item.size, sha256: item.sha256 }
      else errors.push(`${label}: malformed manifest file entry ${rel}`)
    }
    const declaredTree = treeHashOf(declaredComputed)
    if (entry.treeSha256 !== declaredTree) errors.push(`${label}: manifest treeSha256 mismatch: expected ${String(entry.treeSha256)}, computed ${declaredTree}`)
    const actualTree = treeHashOf(computed)
    if (entry.treeSha256 !== actualTree) errors.push(`${label}: actual treeSha256 mismatch: expected ${String(entry.treeSha256)}, computed ${actualTree}`)
    if (entry.fileCount !== declaredNames.length) errors.push(`${label}: manifest fileCount mismatch: ${String(entry.fileCount)} vs ${declaredNames.length}`)
    if (entry.fileCount !== actualFiles.length) errors.push(`${label}: actual fileCount mismatch: ${String(entry.fileCount)} vs ${actualFiles.length}`)
    const totalBytes = actualFiles.reduce((sum, rel) => sum + (computed[rel]?.size ?? 0), 0)
    if (entry.totalBytes !== totalBytes) errors.push(`${label}: totalBytes mismatch: expected ${String(entry.totalBytes)}, got ${totalBytes}`)
    result.skills.push({ name, fileCount: actualFiles.length, totalBytes, treeSha256: actualTree })
  }
  result.version = typeof manifest.source?.packageVersion === 'string' ? manifest.source.packageVersion : undefined
  result.ok = errors.length === 0 && result.skills.length === required.length
  if (!result.ok) result.skills = []
  return result
}

/** Runtime skill policy: verified allowlist + per-role visibility. */
export class SkillPolicy {
  readonly verification: SkillVerification
  constructor(root: string) { this.verification = verifyLocalSkillsRoot(root) }
  /** Master switch for the engineer `skill` tool: false when the pinned tree or manifest failed verification. */
  available(): boolean { return this.verification.ok }
  approved(): readonly string[] { return this.verification.ok ? [...APPROVED_WORKER_SKILLS] : [] }
  allowedFor(role: WorkerSkillRole): readonly string[] {
    if (!this.verification.ok) return []
    if (role === 'research') return []
    return [...APPROVED_WORKER_SKILLS]
  }
  allowed(name: string, role: WorkerSkillRole): boolean { return this.allowedFor(role).includes(name) }
  /** Human-readable health detail: ready state lists the approved set; error state keeps every verification error. */
  health(): { state: 'ready' | 'error'; detail: string } {
    if (this.verification.ok) {
      const skill = this.verification.skills[0]!
      return { state: 'ready', detail: `Approved worker skills: ${skill.name} (${skill.fileCount} files, ${skill.totalBytes} bytes, ${EXPECTED_HOST_VERSION}, tree ${skill.treeSha256})` }
    }
    return { state: 'error', detail: `skill allowlist failed closed; background worker skills disabled: ${this.verification.errors.slice(0, 8).join('; ')}` }
  }
}

/** Minimal structural view of DSH's skill registry used by the allowlist wrapper. */
export interface SkillsRegistryLike {
  snapshot(options?: unknown): Promise<{ skills: { name: string; [key: string]: unknown }[]; [key: string]: unknown }>
  list(options?: unknown): Promise<{ name: string; [key: string]: unknown }[]>
  get(name: string, options?: unknown): Promise<{ name: string; [key: string]: unknown } | undefined>
}

const installed = new WeakMap<object, { snapshot: unknown; list: unknown; get: unknown }>()

/**
 * Wrap the shared skills registry so worker scopes (`roleOf(options.scope)` returns a WorkerSkillRole) only see
 * approved skills through `snapshot`, `list` and `get`. This is the tool-skill catalogue/call/user-injection
 * visibility boundary: tool-skill calls these methods, so an unapproved provider, project root, runtime skill or
 * `dsh-upgrade-plugin` never reaches a worker's catalog or loader. Non-worker scopes pass through untouched.
 * Failed verification makes every worker scope see zero skills. Restores the original methods on dispose.
 */
export function installSkillAllowlist(skills: SkillsRegistryLike | undefined, policy: SkillPolicy, roleOf: (scope: unknown) => WorkerSkillRole | undefined): () => void {
  if (!skills || typeof skills.snapshot !== 'function' || typeof skills.list !== 'function' || typeof skills.get !== 'function') return () => {}
  const existing = installed.get(skills as object)
  if (existing) return () => { /* an overlapping copy owns the wrappers */ }
  const original = { snapshot: skills.snapshot, list: skills.list, get: skills.get }
  const allowedFor = (options: unknown): { role: WorkerSkillRole; allowed: readonly string[] } | undefined => {
    const role = roleOf((options as { scope?: unknown } | undefined)?.scope)
    return role === undefined ? undefined : { role, allowed: policy.allowedFor(role) }
  }
  const wrappedSnapshot = async function (this: unknown, options?: unknown) {
    const gate = allowedFor(options)
    if (gate === undefined) return original.snapshot.call(this ?? skills, options)
    if (gate.allowed.length === 0) return { skills: [], complete: true }
    const result = await original.snapshot.call(this ?? skills, options)
    return { ...result, skills: (result.skills ?? []).filter(skill => gate.allowed.includes(skill.name)) }
  }
  const wrappedList = async function (this: unknown, options?: unknown) {
    const gate = allowedFor(options)
    if (gate === undefined) return original.list.call(this ?? skills, options)
    return (await wrappedSnapshot.call(this, options)).skills
  }
  const wrappedGet = async function (this: unknown, name: string, options?: unknown) {
    const gate = allowedFor(options)
    if (gate !== undefined && !gate.allowed.includes(name)) return undefined
    return original.get.call(this ?? skills, name, options)
  }
  skills.snapshot = wrappedSnapshot as SkillsRegistryLike['snapshot']
  skills.list = wrappedList as SkillsRegistryLike['list']
  skills.get = wrappedGet as SkillsRegistryLike['get']
  installed.set(skills as object, original)
  return () => {
    if (installed.get(skills as object) !== original) return
    installed.delete(skills as object)
    skills.snapshot = original.snapshot as SkillsRegistryLike['snapshot']
    skills.list = original.list as SkillsRegistryLike['list']
    skills.get = original.get as SkillsRegistryLike['get']
  }
}
