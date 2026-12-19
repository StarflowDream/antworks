// Self-tests for scripts/deploy-local.mjs. Run: node --test scripts/deploy-local.test.mjs
// Uses only temporary directories (os.tmpdir) and cleans them up; never touches the real profile,
// plugins-src copy, repo lib/, or the real backup directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'deploy-local.mjs')
const TARGET_REL = ['plugins-src/dsh-superagent-0.1.0-20261216', 'profiles/desktop/node_modules/dsh-superagent']
const TARGET_KEYS = ['plugins-src', 'profile']
const SYNCED = ['lib/index.js', 'lib/nested/util.js', 'prompts/work.md', 'prompts/team/notes.md', 'cordis.patch.yml', 'package.json']

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
function read(file) { return fs.readFileSync(file, 'utf8') }
function sha(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
/** Write a valid pinned manifest for the fixture's local-skills/dsh-doc tree (the default 0.3.0-rc.4 aggregation). */
function writeSkillsManifest(repo, mutate) {
  const dir = path.join(repo, 'local-skills', 'dsh-doc')
  const files = {}
  let totalBytes = 0
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, ent.name), childRel = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(childAbs, childRel)
      else { const buf = fs.readFileSync(childAbs); files[childRel] = { size: buf.length, sha256: sha(childAbs) }; totalBytes += buf.length }
    }
  }
  walk(dir, '')
  const sorted = Object.keys(files).sort()
  const treeSha256 = createHash('sha256').update(sorted.map(rel => `${files[rel].sha256}  ${files[rel].size}  ${rel}\n`).join('')).digest('hex')
  const manifest = {
    schema: 1, allowlist: ['dsh-doc'],
    source: { host: 'DeepSeek Harness desktop', hostVersion: '0.3.0-rc.4', package: '@deepseek-ai/dsh-agent-preset', packageVersion: '0.3.0-rc.4', pathInAsar: 'dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc', asarSha256: 'unknown' },
    skills: { 'dsh-doc': { version: '0.3.0-rc.4', fileCount: sorted.length, totalBytes, treeSha256, files } },
  }
  if (mutate) mutate(manifest)
  write(path.join(repo, 'local-skills.manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
}
function treeHashes(root) {
  const out = {}
  const walk = dir => {
    if (!fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(abs)
      else if (ent.isFile()) out[path.relative(root, abs).replaceAll('\\', '/')] = sha(abs)
    }
  }
  walk(root)
  return out
}
function runCli(args, options = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', ...options })
}
function deployArgs(fx, extra = []) {
  return ['--repo', fx.repo, '--home', fx.home, '--backup-dir', fx.backupDir, ...extra]
}

function makeFixture(t, { localSkills = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-deploy-local-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo')
  const home = path.join(root, 'home')
  const backupDir = path.join(root, 'backups')
  fs.mkdirSync(repo)
  fs.mkdirSync(backupDir)

  // Repo: the only files that should ever be synced are §6 deploy-manifest files.
  const packageJson = JSON.stringify({ name: 'fixture-superagent', version: '0.1.0', scripts: { build: 'node build.mjs' } }, null, 2) + '\n'
  write(path.join(repo, 'package.json'), packageJson)
  write(path.join(repo, 'build.mjs'), "import fs from 'node:fs'\nfs.mkdirSync('lib', { recursive: true })\nfs.writeFileSync('lib/built.js', '// built marker v1\\n')\n")
  write(path.join(repo, 'cordis.patch.yml'), 'new cordis\n')
  write(path.join(repo, 'lib/index.js'), 'new index v2\n')
  write(path.join(repo, 'lib/nested/util.js'), 'export const util = 2\n')
  write(path.join(repo, 'prompts/work.md'), 'new work\n')
  write(path.join(repo, 'prompts/team/notes.md'), 'team notes\n')
  if (localSkills) {
    write(path.join(repo, 'local-skills/dsh-doc/SKILL.md'), '---\nname: dsh-doc\n---\nlocal skill\n')
    write(path.join(repo, 'local-skills/dsh-doc/references/guide.md'), 'guide\n')
    writeSkillsManifest(repo)
  }
  // Must never be synced.
  write(path.join(repo, 'docs/internal.md'), 'must not sync\n')
  write(path.join(repo, 'tests/x.spec.ts'), 'must not sync\n')
  write(path.join(repo, 'tmp/scratch.txt'), 'must not sync\n')
  write(path.join(repo, 'node_modules/pkg/index.js'), 'must not sync\n')
  write(path.join(repo, 'src/main.ts'), 'must not sync\n')

  const targets = TARGET_REL.map((rel, i) => ({ key: TARGET_KEYS[i], root: path.join(home, ...rel.split('/')) }))
  const old1 = {
    'lib/index.js': 'old1 index\n',
    'lib/stale-old.js': 'old1 stale\n',
    'prompts/work.md': 'old1 work\n',
    'cordis.patch.yml': 'old1 cordis\n',
    'package.json': 'old1 package\n',
    'local-skills/old.md': 'old1 skill\n',
    'README.md': 'keep readme\n',
    'locale/en.json': '{}\n',
  }
  const old2 = {
    'lib/index.js': 'old2 index\n',
    'lib/stale-two.js': 'old2 stale\n',
    'prompts/work.md': 'old2 work\n',
    'cordis.patch.yml': 'old2 cordis\n',
    'package.json': 'old2 package\n',
    'README.md': 'readme2\n',
  }
  for (const [rel, text] of Object.entries(old1)) write(path.join(targets[0].root, ...rel.split('/')), text)
  for (const [rel, text] of Object.entries(old2)) write(path.join(targets[1].root, ...rel.split('/')), text)
  return { root, repo, home, backupDir, targets, old1, old2, root1: targets[0].root, root2: targets[1].root }
}

test('默认（无参数模式）是 dry-run：只打印计划，不构建、不备份、不写目标', t => {
  const fx = makeFixture(t)
  const beforeHome = treeHashes(fx.home)
  const res = runCli(deployArgs(fx))
  assert.equal(res.status, 0, res.stderr + res.stdout)
  assert.match(res.stdout, /DRY-RUN/)
  assert.match(res.stdout, /lib\/index\.js/)
  assert.match(res.stdout, /lib\/stale-old\.js/)
  assert.match(res.stdout, /local-skills: 不存在/)
  assert.match(res.stdout, /计划删除：0/)
  assert.deepEqual(treeHashes(fx.home), beforeHome, 'dry-run must not change either target')
  assert.equal(fs.existsSync(path.join(fx.repo, 'lib', 'built.js')), false, 'dry-run must not build')
  assert.deepEqual(fs.readdirSync(fx.backupDir), [], 'dry-run must not create a backup')
})

test('--deploy --no-build：同步白名单、保留 stale/未管理文件、完整备份、三处 sha256 一致', t => {
  const fx = makeFixture(t)
  const repoBefore = treeHashes(fx.repo)
  const res = runCli(deployArgs(fx, ['--deploy', '--no-build']))
  assert.equal(res.status, 0, res.stderr + res.stdout)
  assert.match(res.stdout, /模式：DEPLOY/)
  assert.match(res.stdout, /sha256 三处一致/)
  assert.match(res.stdout, /stale \/ extra/)
  assert.match(res.stdout, /! lib\/stale-old\.js/)
  assert.match(res.stdout, /hot reload/)
  assert.match(res.stdout, /plugin_manager/)

  for (const rel of SYNCED) {
    assert.equal(read(path.join(fx.root1, ...rel.split('/'))), read(path.join(fx.repo, ...rel.split('/'))), `plugins-src ${rel}`)
    assert.equal(read(path.join(fx.root2, ...rel.split('/'))), read(path.join(fx.repo, ...rel.split('/'))), `profile ${rel}`)
  }
  // Manifest-external files are never copied to either target.
  for (const rel of ['docs/internal.md', 'tests/x.spec.ts', 'tmp/scratch.txt', 'node_modules/pkg/index.js', 'src/main.ts', 'build.mjs']) {
    assert.equal(fs.existsSync(path.join(fx.root1, ...rel.split('/'))), false, `must not sync ${rel}`)
    assert.equal(fs.existsSync(path.join(fx.root2, ...rel.split('/'))), false, `must not sync ${rel}`)
  }
  // Stale extras and unmanaged files stay in place (never deleted by the script).
  for (const [rel, text] of Object.entries(fx.old1)) {
    if (SYNCED.includes(rel)) continue
    assert.equal(read(path.join(fx.root1, ...rel.split('/'))), text, `kept ${rel}`)
  }
  for (const [rel, text] of Object.entries(fx.old2)) {
    if (SYNCED.includes(rel)) continue
    assert.equal(read(path.join(fx.root2, ...rel.split('/'))), text, `kept ${rel}`)
  }
  assert.deepEqual(treeHashes(fx.repo), repoBefore, '--no-build deploy must not change the repo')

  // Backup: one deploy-<timestamp>/ with complete managed content of both targets before the write.
  const dirs = fs.readdirSync(fx.backupDir).filter(name => name.startsWith('deploy-'))
  assert.equal(dirs.length, 1, `expected one backup dir, got ${dirs.join(',')}`)
  const backup = path.join(fx.backupDir, dirs[0])
  for (const [rel, text] of Object.entries(fx.old1)) {
    if (rel === 'README.md' || rel.startsWith('locale/')) continue
    assert.equal(read(path.join(backup, 'plugins-src', ...rel.split('/'))), text, `backup plugins-src ${rel}`)
  }
  for (const [rel, text] of Object.entries(fx.old2)) {
    if (rel === 'README.md' || rel.startsWith('locale/')) continue
    assert.equal(read(path.join(backup, 'profile', ...rel.split('/'))), text, `backup profile ${rel}`)
  }
  assert.equal(fs.existsSync(path.join(backup, 'plugins-src', 'README.md')), false, 'backup is limited to the managed set')
  assert.ok(fs.existsSync(path.join(backup, 'manifest.json')))

  // Three copies (repo, plugins-src, profile) agree for every manifest file.
  for (const rel of SYNCED) {
    assert.equal(sha(path.join(fx.repo, ...rel.split('/'))), sha(path.join(fx.root1, ...rel.split('/'))))
    assert.equal(sha(path.join(fx.repo, ...rel.split('/'))), sha(path.join(fx.root2, ...rel.split('/'))))
  }
})

test('--deploy --no-build：local-skills 存在时整树同步到两个目标', t => {
  const fx = makeFixture(t, { localSkills: true })
  const res = runCli(deployArgs(fx, ['--deploy', '--no-build']))
  assert.equal(res.status, 0, res.stderr + res.stdout)
  assert.doesNotMatch(res.stdout, /local-skills: 不存在/)
  for (const root of [fx.root1, fx.root2]) {
    assert.equal(read(path.join(root, 'local-skills/dsh-doc/SKILL.md')), read(path.join(fx.repo, 'local-skills/dsh-doc/SKILL.md')))
    assert.equal(read(path.join(root, 'local-skills.manifest.json')), read(path.join(fx.repo, 'local-skills.manifest.json')))
  }
  assert.equal(read(path.join(fx.root1, 'local-skills/old.md')), fx.old1['local-skills/old.md'], 'stale local skill is kept')
  const backup = path.join(fx.backupDir, fs.readdirSync(fx.backupDir).find(name => name.startsWith('deploy-')))
  assert.equal(read(path.join(backup, 'plugins-src/local-skills/old.md')), fx.old1['local-skills/old.md'])
  assert.equal(fs.existsSync(path.join(backup, 'plugins-src/local-skills/dsh-doc/SKILL.md')), false, 'backup is the pre-deploy tree')
})

test('local-skills manifest/整树校验 fail-closed：缺文件、改文件、多出文件/未批准目录或版本不符均不写目标', t => {
  for (const tamper of [
    fx => fs.rmSync(path.join(fx.repo, 'local-skills/dsh-doc/references/guide.md')),
    fx => write(path.join(fx.repo, 'local-skills/dsh-doc/SKILL.md'), 'tampered\n'),
    fx => write(path.join(fx.repo, 'local-skills/dsh-doc/references/extra.md'), 'extra\n'),
    fx => write(path.join(fx.repo, 'local-skills/dsh-upgrade-plugin/SKILL.md'), 'never\n'),
    fx => { const p = path.join(fx.repo, 'local-skills.manifest.json'); const m = JSON.parse(read(p)); m.skills['dsh-doc'].version = '0.3.0-rc.3'; write(p, JSON.stringify(m)); },
  ]) {
    const fx = makeFixture(t, { localSkills: true })
    tamper(fx)
    const before = treeHashes(fx.home)
    const res = runCli(deployArgs(fx, ['--deploy', '--no-build']))
    assert.notEqual(res.status, 0, res.stdout)
    assert.deepEqual(treeHashes(fx.home), before, 'fail-closed must not write targets')
    assert.deepEqual(fs.readdirSync(fx.backupDir), [], 'fail-closed must not create a backup')
  }
})

test('--deploy 默认先运行 npm run build；dry-run 不构建', t => {
  const fx = makeFixture(t)
  const dry = runCli(deployArgs(fx))
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.equal(fs.existsSync(path.join(fx.repo, 'lib', 'built.js')), false)
  const res = runCli(deployArgs(fx, ['--deploy']))
  assert.equal(res.status, 0, res.stderr + res.stdout)
  assert.match(res.stdout, /npm run build/)
  assert.ok(fs.existsSync(path.join(fx.repo, 'lib', 'built.js')), 'build script should have run in the fake repo')
  assert.equal(read(path.join(fx.root1, 'lib/built.js')), '// built marker v1\n')
  assert.equal(read(path.join(fx.root2, 'lib/built.js')), '// built marker v1\n')
  assert.match(res.stdout, /lib\/built\.js/)
})

test('错误：目标目录缺失时非零退出，不写任何目标也不备份', t => {
  const fx = makeFixture(t)
  fs.rmSync(fx.root2, { recursive: true, force: true })
  const before = treeHashes(fx.root1)
  const res = runCli(deployArgs(fx, ['--deploy', '--no-build']))
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /目标目录不存在/)
  assert.deepEqual(treeHashes(fx.root1), before)
  assert.deepEqual(fs.readdirSync(fx.backupDir), [])
})

test('错误：目标有目录冒充文件等冲突时非零退出，且在写任何目标前就停下', t => {
  const fx = makeFixture(t)
  fs.rmSync(path.join(fx.root1, 'lib', 'index.js'))
  write(path.join(fx.root1, 'lib', 'index.js', 'inner.txt'), 'a directory where the manifest expects a file\n')
  const before2 = treeHashes(fx.root2)
  const res = runCli(deployArgs(fx, ['--deploy', '--no-build']))
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /目标冲突/)
  assert.deepEqual(treeHashes(fx.root2), before2, 'second target must be untouched when the first has conflicts')
  assert.deepEqual(fs.readdirSync(fx.backupDir), [])
})

test('错误：repo 缺必需的白名单文件时非零退出，不备份', t => {
  const fx = makeFixture(t)
  fs.rmSync(path.join(fx.repo, 'cordis.patch.yml'))
  const res = runCli(deployArgs(fx, ['--deploy', '--no-build']))
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /cordis\.patch\.yml/)
  assert.deepEqual(fs.readdirSync(fx.backupDir), [])
})

test('用法错误退出码 2：--deploy 与 --dry-run 互斥，未知参数被拒绝，缺参数被拒绝', t => {
  const fx = makeFixture(t)
  const base = ['--repo', fx.repo, '--home', fx.home, '--backup-dir', fx.backupDir]
  for (const args of [['--deploy', '--dry-run'], ['--bogus']]) {
    const res = runCli([...base, ...args])
    assert.equal(res.status, 2, `${args.join(' ')} → ${res.status}: ${res.stderr}`)
  }
  const missing = runCli(['--repo'])
  assert.equal(missing.status, 2, missing.stderr)
})

test('verifyThreeWay：发现某处被篡改时返回失败并指出文件/位置；main 在写入后校验失败时返回 1', async t => {
  const mod = await import(pathToFileURL(SCRIPT).href)
  const fx = makeFixture(t)
  const manifest = mod.collectManifest(fx.repo)
  const deployed = runCli(deployArgs(fx, ['--deploy', '--no-build']))
  assert.equal(deployed.status, 0, deployed.stderr + deployed.stdout)
  let check = mod.verifyThreeWay(fx.repo, fx.targets, manifest.files)
  assert.equal(check.ok, true)
  assert.equal(check.checked, manifest.files.length)

  fs.writeFileSync(path.join(fx.root2, 'package.json'), 'tampered\n')
  check = mod.verifyThreeWay(fx.repo, fx.targets, manifest.files)
  assert.equal(check.ok, false)
  assert.ok(check.errors.some(err => err.includes('package.json') && err.includes('profile')), check.errors.join('\n'))

  // Simulate a post-write verification failure through the exported main(): must exit non-zero.
  const lines = []
  const errs = []
  const code = mod.main(deployArgs(fx, ['--deploy', '--no-build']), {
    verifyThreeWay: () => ({ ok: false, checked: manifest.files.length, errors: ['simulated mismatch: lib/index.js'] }),
    log: line => lines.push(line),
    error: line => errs.push(line),
  })
  assert.equal(code, 1)
  assert.ok(errs.join('\n').includes('sha256 三处校验失败'), errs.join('\n'))
  assert.ok(lines.join('\n').includes('备份'), 'deploy printed its backup step')
})

test('resolveBackupDir：显式目录 > 共享默认目录（若存在）> repo/_backup', async () => {
  const mod = await import(pathToFileURL(SCRIPT).href)
  assert.equal(mod.resolveBackupDir('/some/repo', '/explicit/backup'), path.resolve('/explicit/backup'))
  assert.equal(mod.resolveBackupDir('/some/repo', undefined, { exists: () => true }), path.resolve(mod.SHARED_BACKUP_DIR))
  assert.equal(mod.resolveBackupDir('/some/repo', undefined, { exists: () => false }), path.resolve('/some/repo', '_backup'))
})
