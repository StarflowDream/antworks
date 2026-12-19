/**
 * P4a role matrix, worker skill allowlist and todo_write configuration contract.
 * Runtime skill tests use temporary copies of the pinned local-skills tree; no profile/state is touched.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { Sessions, type SessionsHost } from '../../src/app/sessions.ts'
import {
  APPROVED_WORKER_SKILLS, CUA_DENIED, CUA_PROMPT_SECTION, CUA_TOOL, FRONT_ALLOWED_TOOLS, FRONT_CONFIRMED_SUPERAGENT_TOOLS,
  FRONT_FORBIDDEN_ORCHESTRATOR_TOOLS, FRONT_SUPERAGENT_TOOLS, ROLE_MATRIX, ROUTER_TOOLS, WORKER_DENIED_SKILLS,
  WORKER_READONLY_MCP_TOOLS, WORKER_SKILL_EXCLUDED_SECOND_GUARD, WORK_TOOLS, cuaOffered, isWorkerRole, skillAllowedForRole,
} from '../../src/local/roles/matrix.ts'
import { SkillPolicy, installSkillAllowlist, pluginRootFromModule, type SkillsRegistryLike } from '../../src/local/roles/skills.ts'

const ROOT = resolve(import.meta.dirname, '..', '..')
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Copy the pinned repo local-skills + manifest into a fresh root so mutations never touch the real tree. */
function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'p4a-skills-'))
  dirs.push(root)
  cpSync(join(ROOT, 'local-skills'), join(root, 'local-skills'), { recursive: true })
  cpSync(join(ROOT, 'local-skills.manifest.json'), join(root, 'local-skills.manifest.json'))
  return root
}

function fakeRegistry() {
  const awards = [
    { name: 'dsh-doc', description: 'approved docs' },
    { name: 'dsh-upgrade-plugin', description: 'never for workers' },
    { name: 'dsh-superagent-github', description: 'runtime prompt skill' },
    { name: 'forged-project-skill', description: 'forged in project root' },
  ]
  const calls: string[] = []
  const registry: SkillsRegistryLike = {
    async snapshot(options) { calls.push(`snapshot:${String((options as { scope?: { id?: string } })?.scope?.id)}`); return { skills: awards.map(a => ({ ...a })), complete: true } },
    async list(options) { return (await this.snapshot(options)).skills },
    async get(name, options) { calls.push(`get:${name}`); const found = awards.find(a => a.name === name); return found ? { ...found, name: found.name, content: `body of ${name}` } : undefined },
  }
  return { registry, awards, calls }
}

type WorkerRole = 'engineer' | 'research' | 'worker-subagent'
const engineer = { id: 'engineer-scope' }, research = { id: 'research-scope' }, front = { id: 'front-scope' }, child = { id: 'child-scope' }
const roleOf = (scope: unknown): WorkerRole | undefined =>
  scope === engineer ? 'engineer' : scope === research ? 'research' : scope === child ? 'worker-subagent' : undefined

describe('local skill allowlist and pinned manifest', () => {
  it('ships the full rc.4 dsh-doc tree (44 files, 126,179 bytes) pinned by version, file hashes and tree hash', () => {
    const policy = new SkillPolicy(ROOT)
    expect(policy.verification.ok).toBe(true)
    expect(policy.verification.errors).toEqual([])
    expect(policy.verification.version).toBe('0.3.0-rc.4')
    expect(policy.verification.skills).toEqual([{ name: 'dsh-doc', fileCount: 44, totalBytes: 126179, treeSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    expect(policy.approved()).toEqual(['dsh-doc'])
    expect(policy.allowedFor('engineer')).toEqual(['dsh-doc'])
    expect(policy.allowedFor('research')).toEqual([])
    expect(policy.allowedFor('worker-subagent')).toEqual(['dsh-doc'])
    // The manifest carries per-file size + sha256 for every relative path including references/ and templates/.
    const manifest = JSON.parse(readFileSync(join(ROOT, 'local-skills.manifest.json'), 'utf8')) as { allowlist: string[]; source: { packageVersion: string; pathInAsar: string; asarSha256: string }; skills: Record<string, { files: Record<string, { size: number; sha256: string }> }> }
    expect(manifest.allowlist).toEqual(['dsh-doc'])
    expect(manifest.source.packageVersion).toBe('0.3.0-rc.4')
    expect(manifest.source.pathInAsar).toContain('dsh-agent-preset/skills/dsh-doc')
    expect(manifest.source.asarSha256).toMatch(/^[0-9a-f]{64}$/)
    const files = Object.keys(manifest.skills['dsh-doc']!.files).sort()
    expect(files).toHaveLength(44)
    expect(files).toContain('SKILL.md')
    expect(files).toContain('references/plugin-development.md')
    expect(files).toContain('templates/decoration/locale/en.json')
    expect(files).toContain('templates/mcp/package.json')
    expect(readFileSync(join(ROOT, 'local-skills', 'dsh-doc', 'SKILL.md'), 'utf8')).toContain('dsh-doc')
  })

  it('resolves the deploy root from lib/index.js and from a source/app module, never a hard-coded home path', () => {
    expect(pluginRootFromModule('file:///C:/Users/example/.dsh/profiles/desktop/node_modules/dsh-superagent/lib/index.js').replaceAll('\\', '/')).toBe('C:/Users/example/.dsh/profiles/desktop/node_modules/dsh-superagent')
    expect(pluginRootFromModule('file:///D:/repo/antworks/src/app/runtime.ts')).toMatch(/antworks$/)
  })

  it('filters catalogue, list and get at the registry view for worker scopes only (real allowlist, not excludedSkills)', async () => {
    const policy = new SkillPolicy(fixtureRoot())
    const { registry } = fakeRegistry()
    const off = installSkillAllowlist(registry, policy, roleOf)
    // Engineer sees only dsh-doc, not dsh-upgrade-plugin, runtime skills or forged skills from other providers.
    expect((await registry.snapshot({ scope: engineer })).skills.map(s => s.name)).toEqual(['dsh-doc'])
    expect((await registry.list({ scope: engineer })).map(s => s.name)).toEqual(['dsh-doc'])
    expect((await registry.get('dsh-doc', { scope: engineer }))?.content).toBe('body of dsh-doc')
    expect(await registry.get('dsh-upgrade-plugin', { scope: engineer })).toBeUndefined()
    expect(await registry.get('forged-project-skill', { scope: engineer })).toBeUndefined()
    // Worker subagents inherit the same allowlist.
    expect((await registry.snapshot({ scope: child })).skills.map(s => s.name)).toEqual(['dsh-doc'])
    // Research workers get zero skills, even from runtime providers/default roots.
    expect((await registry.snapshot({ scope: research })).skills).toEqual([])
    expect(await registry.list({ scope: research })).toEqual([])
    expect(await registry.get('dsh-doc', { scope: research })).toBeUndefined()
    // Front and other personal scopes are untouched.
    expect((await registry.snapshot({ scope: front })).skills.map(s => s.name)).toEqual(['dsh-doc', 'dsh-upgrade-plugin', 'dsh-superagent-github', 'forged-project-skill'])
    expect(await registry.get('dsh-upgrade-plugin', { scope: front })).toBeDefined()
    off()
    expect((await registry.snapshot({ scope: engineer })).skills).toHaveLength(4)
  })

  it('fails closed with empty worker skills for a missing file, modified file, extra file, extra skill dir, or extra root entry', async () => {
    const cases: { name: string; tamper: (root: string) => void; match: RegExp }[] = [
      { name: 'missing', tamper: root => rmSync(join(root, 'local-skills/dsh-doc/references/artwork.md')), match: /missing/i },
      { name: 'modified', tamper: root => writeFileSync(join(root, 'local-skills/dsh-doc/SKILL.md'), 'tampered'), match: /sha256|size|hash/i },
      { name: 'extra file in approved skill', tamper: root => writeFileSync(join(root, 'local-skills/dsh-doc/references/extra.md'), 'extra'), match: /extra|unexpected/i },
      { name: 'extra unapproved skill dir', tamper: root => { mkdirSync(join(root, 'local-skills/dsh-upgrade-plugin')); writeFileSync(join(root, 'local-skills/dsh-upgrade-plugin/SKILL.md'), 'x') }, match: /unapproved|unexpected/i },
      { name: 'extra root entry', tamper: root => writeFileSync(join(root, 'local-skills/README.md'), 'x'), match: /unapproved|unexpected/i },
    ]
    for (const each of cases) {
      const root = fixtureRoot()
      each.tamper(root)
      const policy = new SkillPolicy(root)
      expect(policy.verification.ok, each.name).toBe(false)
      expect(policy.verification.errors.join('\n'), each.name).toMatch(each.match)
      expect(policy.allowedFor('engineer'), each.name).toEqual([])
      const { registry } = fakeRegistry()
      const off = installSkillAllowlist(registry, policy, roleOf)
      expect((await registry.snapshot({ scope: engineer })).skills, each.name).toEqual([])
      expect(await registry.get('dsh-doc', { scope: engineer }), each.name).toBeUndefined()
      off()
    }
  })

  it('rejects manifest attempts to approve dsh-upgrade-plugin, another skill name, a wrong version or a bad tree hash', () => {
    for (const mutate of [
      (m: any) => { m.allowlist.push('dsh-upgrade-plugin'); m.skills['dsh-upgrade-plugin'] = { ...m.skills['dsh-doc'], files: {} } },
      (m: any) => { m.skills['dsh-doc'].version = '0.3.0-rc.3' },
      (m: any) => { m.skills['dsh-doc'].treeSha256 = '0'.repeat(64) },
      (m: any) => { m.source.packageVersion = '9.9.9' },
      (m: any) => { delete m.skills['dsh-doc'].files['SKILL.md'] },
    ]) {
      const root = fixtureRoot()
      const path = join(root, 'local-skills.manifest.json')
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      mutate(manifest)
      writeFileSync(path, JSON.stringify(manifest))
      const policy = new SkillPolicy(root)
      expect(policy.verification.ok, JSON.stringify(manifest.allowlist)).toBe(false)
      expect(policy.allowedFor('engineer')).toEqual([])
    }
  })
})

describe('role matrix, presets and CUA policy', () => {
  it('is the single source for the front whitelist: 8 superagent controls + cua_run_code, no orchestrator_* management tools', () => {
    expect(FRONT_SUPERAGENT_TOOLS).toHaveLength(8)
    expect(FRONT_CONFIRMED_SUPERAGENT_TOOLS).toEqual(['superagent_stop', 'superagent_stop_all', 'superagent_retry', 'superagent_answer'])
    for (const name of [...FRONT_SUPERAGENT_TOOLS, CUA_TOOL, 'subagent', 'subagent_fork', 'skill']) expect(FRONT_ALLOWED_TOOLS).toContain(name)
    for (const name of FRONT_FORBIDDEN_ORCHESTRATOR_TOOLS) expect(FRONT_ALLOWED_TOOLS, name).not.toContain(name)
    expect(FRONT_ALLOWED_TOOLS.filter(name => name.startsWith('orchestrator_'))).toEqual([])
  })

  it('pins engineer/research/orchestrator tool surfaces and the CUA policy per role', () => {
    expect([...ROUTER_TOOLS]).toEqual(['read', 'read_image'])
    for (const name of [CUA_TOOL, 'todo_write', 'skill', 'subagent', 'bash', 'pwsh', 'web_search', 'web_fetch', ...WORKER_READONLY_MCP_TOOLS]) expect(WORK_TOOLS, name).toContain(name)
    for (const name of ['ask_user_question', 'present', 'plugin_manager', 'schedule_create', 'memory_remember', 'bili_config', 'bili_reply']) expect(WORK_TOOLS, name).not.toContain(name)
    expect(WORKER_READONLY_MCP_TOOLS).toHaveLength(10)
    // Host CUA is offered to front, workers, researchers and their subagents; only the hidden router lacks it and is guard-denied.
    for (const role of ['front', 'engineer', 'research', 'front-subagent', 'worker-subagent'] as const) {
      expect(ROLE_MATRIX[role].cua, role).toBe('host-per-application-approval')
      expect(cuaOffered(role), role).toBe(true)
    }
    expect(ROLE_MATRIX.orchestrator.cua).toBe('not-offered-and-guard-denied')
    expect(cuaOffered('orchestrator')).toBe(false)
    expect(ROLE_MATRIX.research.skills).toBe('none')
    expect(ROLE_MATRIX.engineer.skills).toBe('approved-local-allowlist')
    expect(isWorkerRole('engineer') && isWorkerRole('research') && isWorkerRole('worker-subagent')).toBe(true)
    expect(isWorkerRole('front')).toBe(false)
    expect(skillAllowedForRole('engineer', 'dsh-doc')).toBe(true)
    expect(skillAllowedForRole('engineer', 'dsh-upgrade-plugin')).toBe(false)
    expect(skillAllowedForRole('engineer', 'forged-project-skill')).toBe(false)
    expect(skillAllowedForRole('research', 'dsh-doc')).toBe(false)
    expect(skillAllowedForRole('front', 'dsh-upgrade-plugin')).toBe(true)
    expect(CUA_DENIED).toContain('hidden router')
    expect(CUA_PROMPT_SECTION).toBe('computer-use:dsh-cua')
    expect([...APPROVED_WORKER_SKILLS]).toEqual(['dsh-doc'])
    expect([...WORKER_DENIED_SKILLS]).toEqual(['dsh-upgrade-plugin'])
  })

  type Row = { id?: string; name: string; disabled?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] | any }
  async function patched(): Promise<Row[]> {
    const require = createRequire(import.meta.url)
    const include = require.resolve('@deepseek-ai/cordis-plugin-include')
    const { entryListSchema, applyEntryPatches } = await import(pathToFileURL(include).href) as { entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (m: string) => void): Row[] }
    const yaml = await import(pathToFileURL(createRequire(include).resolve('js-yaml')).href) as { load(text: string, options: { schema: unknown }): unknown }
    const patches = yaml.load(readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
    const warnings: string[] = []
    const rows = applyEntryPatches([], patches, m => { warnings.push(m) })
    expect(warnings).toEqual([])
    return rows
  }
  const presetOf = (rows: Row[], id: string) => rows.find(row => row.config?.id === id)!.config as { plugins: Row[] }
  const flat = (rows: Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config as Row[]) : []])
  const named = (rows: Row[], name: string) => flat(rows).filter(row => row.name === name)

  it('configures engineer skill-filesystem to close default roots and point customSkillDirs at this deploy copy via baseUrl', async () => {
    const rows = await patched()
    const worker = presetOf(rows, 'dsh-superagent-worker')
    const skillFs = named(worker.plugins, '@deepseek-ai/dsh-skill-filesystem')
    expect(skillFs).toHaveLength(1)
    const config = skillFs[0]!.config as { includeDefaultRoots: unknown; customSkillDirs: unknown[]; bundledSkillDir?: unknown }
    expect(config.includeDefaultRoots).toBe(false)
    expect(config.bundledSkillDir).toBeUndefined()
    expect(Array.isArray(config.customSkillDirs)).toBe(true)
    expect(config.customSkillDirs).toHaveLength(1)
    const expr = JSON.stringify(config.customSkillDirs[0])
    expect(expr).toContain('baseUrl')
    expect(expr).toContain('local-skills')
    // Evaluate the deploy-relative expression for two different deploy copies: each resolves to its own absolute local-skills dir.
    const source = (config.customSkillDirs[0] as { __jsExpr?: string }).__jsExpr
    expect(typeof source).toBe('string')
    for (const name of ['fake-copy-a', 'fake-copy-b']) {
      // Simulate a deployed copy outside the repo (the repo package itself is named dsh-superagent and could self-reference).
      const deployRoot = mkdtempSync(join(tmpdir(), `p4a-${name}-`))
      dirs.push(deployRoot)
      mkdirSync(join(deployRoot, 'node_modules', 'dsh-superagent'), { recursive: true })
      writeFileSync(join(deployRoot, 'node_modules', 'dsh-superagent', 'package.json'), JSON.stringify({ name: 'dsh-superagent', version: '0.1.0' }))
      mkdirSync(join(deployRoot, 'local-skills'), { recursive: true })
      const baseUrl = `${pathToFileURL(deployRoot).href.replace(/\/?$/, '/')}`
      const evaluated = new Function('baseUrl', `return (${source})`)(baseUrl) as string
      expect(resolve(evaluated)).toBe(resolve(deployRoot, 'node_modules', 'dsh-superagent', 'local-skills'))
    }
    // tool-skill.excludedSkills is only the explicit second guard: it excludes dsh-upgrade-plugin and never dsh-doc.
    const toolSkill = named(worker.plugins, '@deepseek-ai/dsh-tool-skill')
    expect(toolSkill).toHaveLength(1)
    const excluded = (toolSkill[0]!.config as { excludedSkills: string[] }).excludedSkills
    expect(excluded).toEqual([...WORKER_SKILL_EXCLUDED_SECOND_GUARD])
    expect(excluded).not.toContain('dsh-doc')
    expect(excluded).toContain('dsh-upgrade-plugin')
  })

  it('keeps research without skill providers/tools and configures both workers with explicit rc.4 todo reminder=off', async () => {
    const rows = await patched()
    const worker = presetOf(rows, 'dsh-superagent-worker')
    const researchPreset = presetOf(rows, 'dsh-superagent-researcher')
    const router = presetOf(rows, 'dsh-superagent-router')
    for (const preset of [worker, researchPreset]) {
      const todo = flat(preset.plugins).filter(row => row.name === '@deepseek-ai/dsh-tool-todo')
      expect(todo).toHaveLength(1)
      const cfg = todo[0]!.config as { allowParallelInProgress: boolean; reminder?: { enabled?: boolean } }
      expect(cfg.allowParallelInProgress).toBe(true)
      // rc.4 dsh-tool-todo's raw apply reads config.reminder.enabled after registering todo_write; omitting reminder throws
      // (Cannot read properties of undefined) and rolls the registration back, which is why live headers lack todo_write.
      expect(cfg.reminder).toEqual({ enabled: false })
    }
    for (const preset of [researchPreset, router]) {
      const names = flat(preset.plugins).map(row => row.name)
      expect(names).not.toContain('@deepseek-ai/dsh-skill-filesystem')
      expect(names).not.toContain('@deepseek-ai/dsh-tool-skill')
    }
    const researchNames = flat(researchPreset.plugins).map(row => row.name)
    for (const name of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control']) expect(researchNames, name).not.toContain(name)
    const routerNames = flat(router.plugins).map(row => row.name)
    expect(routerNames.filter(name => /cua/i.test(name))).toEqual([])
    expect(routerNames).not.toContain('@deepseek-ai/dsh-tool-bash')
    expect(routerNames).not.toContain('@deepseek-ai/dsh-tool-pwsh')
    expect(routerNames).not.toContain('@deepseek-ai/dsh-tool-jobs')
  })
})

/** Minimal worker fixture for Sessions.decorate: offered preset tools + global ask_user_question. */
async function sessionsHarness(policy: SkillPolicy, kind: 'engineer' | 'research') {
  const ctx = new Context()
  const ticket: { id: string; ended?: unknown; workerKind?: string } = { id: 't1', workerKind: kind }
  const agentCtx = new Context()
  const agent = { id: 'worker-t1', ctx: agentCtx, status: 'idle',
    session: { id: 'worker-t1', header: { agentPreset: kind === 'research' ? 'dsh-superagent-researcher' : 'dsh-superagent-worker' }, snapshotEvents: () => [] } }
  const agents = new Map<string, typeof agent>([['worker-t1', agent]])
  ctx.reflect.provide('agents' as never, { get: (id: string) => agents.get(id) } as never)
  const offered = ['read', 'todo_write', 'skill', 'ask_user_question', 'orchestrator_report']
  const rules: { allow?: string[]; deny?: string[] }[] = []
  let own = new Map<string, { name: string }>(offered.map(name => [name, { name }]))
  const admits = (name: string) => rules.every(rule => (rule.allow === undefined || rule.allow.includes(name)) && !(rule.deny ?? []).includes(name))
  const visible = () => [...own.keys()].filter(admits)
  const tools = {
    register(tool: { name: string }) { own.set(tool.name, tool); return () => { own.delete(tool.name) } },
    get(name: string) { return visible().includes(name) ? { name } : undefined },
    getAll() { return visible().map(name => ({ name })) },
    restrict(filter: { allow?: string[]; deny?: string[] }) {
      const rule = { ...(filter.allow ? { allow: [...filter.allow] } : {}), ...(filter.deny ? { deny: [...filter.deny] } : {}) }
      rules.push(rule); return () => { const at = rules.indexOf(rule); if (at >= 0) rules.splice(at, 1) }
    },
    guard() { return () => {} },
  }
  agentCtx.reflect.provide('tools', tools as never)
  agentCtx.reflect.provide('skills', { register: () => () => {} } as never)
  agentCtx.reflect.provide('systemPrompt', { section: () => () => {} } as never)
  const store = { tickets: { get: (id: string) => id === ticket.id ? ticket : undefined },
    settings: () => ({ eval: { model: null }, executor: { model: null } }), get: () => undefined, set: () => {}, keys: () => [] }
  const host = { context: ctx, store,
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => ({ revision: 1, config: { skills: {} } }), compose: () => '', skills: () => new Map() },
    effects: { handle: () => {}, enqueue: () => {}, idle: async () => {}, pending: () => false },
    health: { set: () => {} }, orchestratorSessionId: 'orchestrator-test', lifetime: new AbortController().signal,
    closing: () => false, environment: () => [], workerEnvironment: () => ({}), bindWorkerEnvironment: () => true, skillPolicy: policy,
    tools: (_agent: unknown, ticketArg?: unknown) => ticketArg === undefined ? []
      : [{ name: 'orchestrator_report', description: 'report', schema: z.object({}), execute: async () => ({}) }],
  } as unknown as SessionsHost
  const sessions = new Sessions(host)
  sessions.install()
  const parallel = ctx.parallel.bind(ctx) as (name: string, ...args: unknown[]) => Promise<unknown>
  return { agent, agents, tools, rules, sessions, visible, created: async () => { await parallel('agent/created', { agent }) } }
}

describe('Sessions worker skill policy wiring', () => {
  it('masks the engineer skill tool when the manifest check failed, while keeping todo_write/read/CUA-era work tools', async () => {
    const ok = new SkillPolicy(ROOT)
    expect(ok.health().state).toBe('ready')
    const valid = await sessionsHarness(ok, 'engineer')
    await valid.created()
    expect(valid.sessions.workerRoleOf(valid.agent as never)).toBe('engineer')
    expect(valid.visible()).toContain('skill')
    expect(valid.rules.flatMap(rule => rule.deny ?? [])).not.toContain('skill')
    expect(valid.visible()).toContain('todo_write')
    // A forged/unapproved skill name is still filtered by the registry allowlist, not by this mask;
    // a failed manifest disables the tool even though `skill` is nominally a WORK_TOOLS member.
    const badRoot = fixtureRoot()
    rmSync(join(badRoot, 'local-skills/dsh-doc/references/artwork.md'))
    const bad = new SkillPolicy(badRoot)
    expect(bad.health().state).toBe('error')
    expect(bad.health().detail).toMatch(/failed closed|disabled/)
    expect(bad.health().detail).toMatch(/missing file/)
    const invalid = await sessionsHarness(bad, 'engineer')
    await invalid.created()
    expect(invalid.visible()).not.toContain('skill')
    expect(invalid.visible()).toContain('read')
    expect(invalid.visible()).toContain('todo_write')
    expect(invalid.rules.flatMap(rule => rule.deny ?? [])).toEqual(expect.arrayContaining(['skill', 'ask_user_question']))
  })

  it('classifies research workers and worker subagents: research gets zero skills, children inherit the worker allowlist', async () => {
    const policy = new SkillPolicy(ROOT)
    const research = await sessionsHarness(policy, 'research')
    await research.created()
    expect(research.sessions.workerRoleOf(research.agent as never)).toBe('research')
    expect(policy.allowedFor(research.sessions.workerRoleOf(research.agent as never)!)).toEqual([])
    // A child below the engineer worker uses the worker-subagent role and the same registry allowlist.
    const engineer = await sessionsHarness(policy, 'engineer')
    await engineer.created()
    const childCtx = new Context()
    const child = { id: 'child-1', ctx: childCtx, status: 'idle',
      session: { id: 'child-1', header: { agentPreset: 'standard', parentSession: 'worker-t1' }, snapshotEvents: () => [] } }
    childCtx.reflect.provide('tools', engineer.tools as never)
    childCtx.reflect.provide('skills', { register: () => () => {} } as never)
    childCtx.reflect.provide('systemPrompt', { section: () => () => {} } as never)
    engineer.agents.set('child-1', child as never)
    await (engineer.sessions as unknown as { decorate(agent: unknown): Promise<void> }).decorate(child)
    expect(engineer.sessions.workerRoleOf(child as never)).toBe('worker-subagent')
    expect(policy.allowedFor('worker-subagent')).toEqual(['dsh-doc'])
  })
})
