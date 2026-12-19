/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RESEARCHER_PRESET, ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'

interface Row { id?: string; name: string; disabled?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
async function patched(): Promise<Row[]> {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (message: string) => void): Row[] }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, options: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
  const warnings: string[] = []
  const rows = applyEntryPatches([], patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  return rows
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with a shell that moves long commands to the background', async () => {
  const rows = await patched()
  expect(rows.map(row => row.id)).toEqual(['dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-feishu', 'dsh-superagent-local',
    'dsh-superagent-bili-comments', 'dsh-superagent-bili-dm', 'dsh-superagent-bili', 'dsh-superagent-worker-preset', 'dsh-superagent-router-preset',
    'dsh-superagent-researcher-preset'])
  // v1.5: the two legacy B站 SourceKinds stay as disabled compatibility code; the single unified `bili` Source is on.
  expect(rows.find(row => row.id === 'dsh-superagent-bili-comments')).toMatchObject({ name: 'dsh-superagent/bili-comments-watch', disabled: true })
  expect(rows.find(row => row.id === 'dsh-superagent-bili-dm')).toMatchObject({ name: 'dsh-superagent/bili-dm-watch', disabled: true })
  expect(rows.find(row => row.id === 'dsh-superagent-bili')).toMatchObject({ name: 'dsh-superagent/bili-watch' })
  expect(rows.find(row => row.id === 'dsh-superagent-bili')?.disabled).toBeFalsy()
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: false })])
  // `excludedSkills` is only an explicit second guard. The real allowlist is the verified `dsh-doc`-only view
  // enforced in src/local/roles/skills.ts (default roots closed, customSkillDirs = this deploy copy's local-skills).
  const workerExcludedSkills = ['archify', 'browser-skill', 'comfyui-admin-ops', 'comfyui-canvas-ops', 'comfyui-dev-ops',
    'comfyui-video-audio-ops', 'computer-use', 'dsh-badge', 'dsh-market-install-card', 'grill-requirements', 'inspector-trace',
    'office', 'official-plugins', 'personalized-pages', 'dsh-upgrade-plugin']
  expect(named('@deepseek-ai/dsh-tool-skill')).toEqual([{ excludedSkills: workerExcludedSkills }])
  const workerKeptSkills = ['aegis-anti-entropy-governance', 'aegis-first-principles-review', 'delivery-proof', 'delivery-review',
    'diagnose-windows-sandbox-acl', 'dsh-superagent-github', 'red-green-tdd', 'safe-plugin-install']
  expect(workerKeptSkills.filter(name => workerExcludedSkills.includes(name))).toEqual([])
  // Spawned subagents run under standard, whose shell moves a command to the background only after 60 s; forked ones, which would run under
  // this preset, are left out.
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: 'standard' })])
  // What a worker needs, and none of what asks a person, presents, plans, changes the profile, schedules, sets goals or runs workflows.
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-agent-instructions']) expect(named(name).length).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

it('defines the router preset the main Session runs under: read-only filesystem tools only, without shell, jobs or skills', async () => {
  const rows = await patched()
  const router = presetOf(rows, ROUTER_PRESET)
  expect(router.order).toBe(91)
  expect(router.plugins.map(row => row.id)).toEqual(['agent-instructions', 'time-context', 'tool-fs', 'compaction'])
  const plugins = flat(router.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  // What the router needs: the prompt guardrails, time, read-only files and compaction; the file tools can only read.
  for (const name of ['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner']) {
    expect(named(name).length, name).toBeGreaterThan(0)
  }
  expect(named('@deepseek-ai/dsh-tool-fs')).toEqual([{ write: false, edit: false }])
  // No shell, background jobs or skills: without tool-skill and skill-filesystem the router's prompt also has no skills catalog.
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill']) expect(named(name), name).toEqual([])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
  expect(names.filter(name => /cua/i.test(name))).toEqual([])
})

it('defines the researcher preset for research tickets: file/search/web tools, with fetch and without shell, jobs or subagents', async () => {
  const rows = await patched()
  const preset = presetOf(rows, RESEARCHER_PRESET)
  expect(preset.id).toBe(RESEARCHER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([{ fetch: true, searchTimeoutMs: 60000 }])
  for (const name of ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-tool-todo']) {
    expect(named(name).length, name).toBeGreaterThan(0)
  }
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-subagent',
    '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
  // Research reads files and the web; it has no skill tool, skill provider or skill catalog in its prompt.
  for (const name of ['@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill']) expect(names, name).not.toContain(name)
  expect(names.filter(name => /cua/i.test(name))).toEqual([])
  const persona = named('@deepseek-ai/dsh-persona')[0] as { prefix?: string }
  expect(persona.prefix).toContain('research worker')
  expect(persona.prefix).toContain('Never change source code, run commands')
  expect(persona.prefix).toContain('file, search, web and todo tools')
  expect(persona.prefix).not.toContain('skill')
})
