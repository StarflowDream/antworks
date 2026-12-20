// Self-tests for scripts/rollback-local.mjs. Run: node --test scripts/rollback-local.test.mjs
// Uses only temporary directories; never touches the real profile, plugins-src copy or backups.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rollback-local.mjs')

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
function read(file) { return fs.readFileSync(file, 'utf8') }
function sha(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') }

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rollback-local-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const backupDir = path.join(root, 'backup')
  const targets = [
    { key: 'plugins-src', root: path.join(root, 'plugins-src') },
    { key: 'profile', root: path.join(root, 'profile') },
  ]
  // Pre-deploy ("old") state, captured in the backup.
  const old = {
    'lib/index.js': 'old index\n',
    'lib/old-only.ts.js': 'old only\n',
    'prompts/work.md': 'old work\n',
    'cordis.patch.yml': 'old cordis\n',
    'package.json': 'old package\n',
  }
  const manifest = { createdAt: '2026-12-20T05:59:26.807Z', repo: path.join(root, 'repo'), home: path.join(root, 'home'), targets: [] }
  for (const target of targets) {
    const files = {}
    for (const [rel, text] of Object.entries(old)) {
      write(path.join(backupDir, target.key, ...rel.split('/')), text)
      files[rel] = sha(path.join(backupDir, target.key, ...rel.split('/')))
      // What the later deploy left behind in the target: changed files.
      write(path.join(target.root, ...rel.split('/')), `NEW ${rel}\n`)
    }
    // A file only the new deploy added.
    write(path.join(target.root, 'lib', 'new-chunk.js'), 'new chunk\n')
    // Files deploy-local never manages must stay untouched.
    write(path.join(target.root, 'README.md'), 'keep readme\n')
    write(path.join(target.root, 'locale', 'en.json'), '{}\n')
    manifest.targets.push({ key: target.key, root: target.root, files })
  }
  write(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return { root, backupDir, targets, old, manifest }
}

test('默认是 dry-run：验证备份并列出还原/多余文件，不写任何目标', t => {
  const fx = makeFixture(t)
  const before = fx.targets.map(target => sha(path.join(target.root, 'lib', 'index.js')))
  const res = runCli([fx.backupDir])
  assert.equal(res.status, 0, res.stderr + res.stdout)
  assert.match(res.stdout, /DRY-RUN/)
  assert.match(res.stdout, /write lib\/index\.js/)
  assert.match(res.stdout, /extra lib\/new-chunk\.js/)
  assert.equal(sha(path.join(fx.targets[0].root, 'lib', 'index.js')), before[0])
  assert.equal(fs.existsSync(path.join(fx.targets[0].root, 'lib', 'new-chunk.js')), true)
  assert.equal(fs.existsSync(path.join(fx.backupDir, 'rollback-extras')), false)
})

test('--apply：按 manifest sha 还原两目标；不在备份里的受管文件移到 rollback-extras（不删）；非受管文件不动', t => {
  const fx = makeFixture(t)
  const res = runCli([fx.backupDir, '--apply'])
  assert.equal(res.status, 0, res.stderr + res.stdout)
  assert.match(res.stdout, /已回滚/)
  for (const target of fx.targets) {
    for (const [rel, text] of Object.entries(fx.old)) {
      assert.equal(read(path.join(target.root, ...rel.split('/'))), text, `${target.key}/${rel} restored`)
    }
    assert.equal(fs.existsSync(path.join(target.root, 'lib', 'new-chunk.js')), false, 'extra removed from target')
    const moved = path.join(fx.backupDir, 'rollback-extras', target.key, 'lib', 'new-chunk.js')
    assert.equal(read(moved), 'new chunk\n', 'extra moved into backup extras (not deleted)')
    assert.equal(read(path.join(target.root, 'README.md')), 'keep readme\n', 'unmanaged file untouched')
    assert.equal(read(path.join(target.root, 'locale', 'en.json')), '{}\n', 'unmanaged file untouched')
  }
  // The backup copies themselves must remain intact for a second rollback / audit.
  for (const target of fx.manifest.targets) {
    for (const [rel, expected] of Object.entries(target.files)) {
      assert.equal(sha(path.join(fx.backupDir, target.key, ...rel.split('/'))), expected)
    }
  }
})

test('备份文件被篡改时验证失败：退出 1，不写目标任何文件', t => {
  const fx = makeFixture(t)
  const target = fx.targets[0]
  const before = read(path.join(target.root, 'lib', 'index.js'))
  write(path.join(fx.backupDir, target.key, 'lib', 'index.js'), 'tampered\n')
  const res = runCli([fx.backupDir, '--apply'])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /哈希不符/)
  assert.equal(read(path.join(target.root, 'lib', 'index.js')), before)
  assert.equal(fs.existsSync(path.join(fx.backupDir, 'rollback-extras')), false)
})

test('manifest 含越界路径时拒绝执行', t => {
  const fx = makeFixture(t)
  const manifest = JSON.parse(read(path.join(fx.backupDir, 'manifest.json')))
  manifest.targets[0].files['../escape.js'] = '0'.repeat(64)
  write(path.join(fx.backupDir, 'manifest.json'), JSON.stringify(manifest))
  const res = runCli([fx.backupDir])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /不安全路径/)
})

test('缺少 backup-dir 参数时显示用法并退出 2', t => {
  const res = runCli([])
  assert.equal(res.status, 2)
  assert.match(res.stderr, /缺少 <backup-dir>/)
  const help = runCli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /rollback-local\.mjs/)
})
