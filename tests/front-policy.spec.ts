/**
 * Conversation-window (front Session) runtime tool policy: only `FRONT_ALLOWED_TOOLS` stay visible through a per-Agent
 * deny mask computed from the tools the Agent sees; `cua_run_code` is whitelisted with no local guard or prompt hiding
 * (host CUA owns its per-application approval), and no other Session (standard, router, worker, researcher) is touched.
 * Installs for an existing or a later front Agent, refreshes the mask when tools appear, and replaces/releases its own
 * installation without stacking masks.
 */
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it, vi } from 'vitest'
import { FRONT_ALLOWED_TOOLS, installFrontPolicy } from '../src/app/front-policy.ts'
import { CUA_DENIED } from '../src/app/sessions.ts'

interface FakeTool { name: string }
type Guard = (execution?: { name?: string; arguments?: unknown }) => string | undefined

/**
 * Models the parts of DSH's ToolsService the front policy uses: global, preset and per-Agent registry tools are
 * inherited and maskable (allow names must be inherited, deny accepts any name); the Agent's own registrations stay
 * visible. Restrictions intersect and lifting one restores what the others admit.
 */
function scopedTools(ctx: Context, owner: object) {
  const globalTools = new Map<string, FakeTool>()
  const presetTools = new Map<string, FakeTool>()
  const registryTools = new Map<string, FakeTool>()
  const registryVisible = new Set<string>()
  const own = new Map<string, FakeTool>()
  const rules: { allow?: Set<string>; deny?: Set<string> }[] = []
  const guards: Guard[] = []
  const admits = (name: string) => rules.every(rule => (rule.allow === undefined || rule.allow.has(name)) && !(rule.deny?.has(name) ?? false))
  const registered = (name: string) => globalTools.has(name) || presetTools.has(name) || (registryTools.has(name) && registryVisible.has(name))
  const visibleNames = (): string[] => {
    const names = new Set(own.keys())
    for (const name of new Set([...globalTools.keys(), ...presetTools.keys()])) if (admits(name)) names.add(name)
    for (const name of registryTools.keys()) if (registryVisible.has(name) && admits(name)) names.add(name)
    return [...names]
  }
  const emit = ctx.emit.bind(ctx) as (name: string, ...args: unknown[]) => void
  const change = () => { emit('tools/change') }
  const service = {
    register: vi.fn((tool: FakeTool) => { own.set(tool.name, tool); change(); return () => { own.delete(tool.name); change() } }),
    get: vi.fn((name: string, scope?: object) => {
      // The unscoped view lists global tools and registry entries even before an Agent sees them.
      if (scope === undefined) return globalTools.has(name) || registryTools.has(name) ? { name } : undefined
      if (scope !== owner) return globalTools.has(name) || presetTools.has(name) ? { name } : undefined
      return own.has(name) || (registered(name) && admits(name)) ? { name } : undefined
    }),
    getAll: vi.fn((scope?: object) => {
      if (scope === undefined) return [...new Set([...globalTools.keys(), ...registryTools.keys()])].map(name => ({ name }))
      if (scope !== owner) return [...new Set([...globalTools.keys(), ...presetTools.keys()])].map(name => ({ name }))
      return visibleNames().map(name => ({ name }))
    }),
    restrict: vi.fn((filter: { allow?: string[]; deny?: string[] }) => {
      if (filter.allow !== undefined) {
        if (filter.allow.length === 0) throw new Error('tools.restrict() needs a non-empty filter')
        const known = new Set([...globalTools.keys(), ...presetTools.keys(), ...registryTools.keys()])
        const unknown = filter.allow.filter(name => !known.has(name))
        if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tool ${unknown.join(', ')}`)
      }
      const rule = { ...filter.allow === undefined ? {} : { allow: new Set(filter.allow) }, ...filter.deny === undefined ? {} : { deny: new Set(filter.deny) } }
      rules.push(rule)
      change()
      return () => {
        const at = rules.indexOf(rule)
        if (at >= 0) rules.splice(at, 1)
        change()
      }
    }),
    guard: vi.fn((guard: Guard) => { guards.push(guard); return () => { const at = guards.indexOf(guard); if (at >= 0) guards.splice(at, 1) } }),
  }
  return {
    service, rules, guards, visible: visibleNames,
    addGlobal: (name: string) => { globalTools.set(name, { name }); change() },
    addPreset: (name: string) => { presetTools.set(name, { name }); change() },
    /** A per-Agent registry tool that is offered to `owner` now, without emitting `tools/change` (as DSH's set() does). */
    revealRegistry: (name: string) => { registryTools.set(name, { name }); registryVisible.add(name) },
    registerOwn: (name: string) => { own.set(name, { name }); change() },
  }
}
type ToolScope = ReturnType<typeof scopedTools>

interface FakeAgent { id: string; ctx: Context; status: string; session: { id: string; header: Record<string, unknown>; snapshotEvents: () => never[] } }

/** A fake host with an `agents` registry and a real Context for agent/tool events. */
function host() {
  const ctx = new Context()
  const agents = new Map<string, FakeAgent>()
  ctx.reflect.provide('agents' as never, { get: (id: string) => agents.get(id) } as never)
  const make = (id: string, agentPreset = 'standard') => {
    const agentCtx = new Context()
    const agent: FakeAgent = { id, ctx: agentCtx, status: 'idle', session: { id, header: { agentPreset }, snapshotEvents: () => [] } }
    const tools = scopedTools(ctx, agent)
    agentCtx.reflect.provide('tools', tools.service as never)
    agents.set(id, agent)
    return { agent, tools }
  }
  const parallel = ctx.parallel.bind(ctx) as (name: string, ...args: unknown[]) => Promise<unknown>
  const emit = ctx.emit.bind(ctx) as (name: string, ...args: unknown[]) => void
  return {
    ctx, agents, make, tools: scopedTools,
    created: async (agent: FakeAgent) => { await parallel('agent/created', { agent }) },
    status: (agent: FakeAgent, status: string) => { agent.status = status; emit('agent/status', { agent, status }) },
  }
}

const ALLOWED = [...FRONT_ALLOWED_TOOLS]
/** Tools outside the whitelist, spanning the families it removes (ComfyUI, estate, audio, images, screen reading, workflows, boards, terminals, doublecheck, documents, schedule writes). */
const EXTRA = ['comfy_draw', 'estate_status', 'audio_analyze', 'draw_image', 'upscale_image', 'see_now', 'workflow',
  'task_board_create', 'team_task_create', 'terminal_open', 'doublecheck_report', 'document_convert', 'schedule_create', 'schedule_edit',
  'create_skill', 'inpaint_image', 'list_available_models', 'load_workspace_dependencies', 'sidebar_open', 'check_acceleration',
  'doubao_status', 'enter_worktree', 'bili_login_start', 'anysearch_search']

/** Offer `allowed` across every layer an Agent resolves (global, preset, per-Agent registry, own) and `extra` in maskable layers only. */
function offer(tools: ToolScope, allowed: readonly string[] = ALLOWED, extra: readonly string[] = EXTRA): void {
  allowed.forEach((name, index) => {
    const layer = index % 4
    if (layer === 0) tools.addGlobal(name)
    else if (layer === 1) tools.addPreset(name)
    else if (layer === 2) tools.revealRegistry(name)
    else tools.registerOwn(name)
  })
  extra.forEach((name, index) => {
    if (index % 3 === 0) tools.addGlobal(name)
    else if (index % 3 === 1) tools.addPreset(name)
    else tools.revealRegistry(name)
  })
}

describe('front window tool whitelist', () => {
  it('denies exactly the visible tools outside FRONT_ALLOWED_TOOLS, keeping every whitelisted tool and no other', () => {
    const h = host()
    expect(FRONT_ALLOWED_TOOLS).toContain('cua_run_code')
    const front = h.make('front')
    offer(front.tools)
    expect(front.tools.visible()).toHaveLength(ALLOWED.length + EXTRA.length)
    const off = installFrontPolicy(h.ctx, 'front')
    // One deny rule, never an allow rule; its names are the visible diff (allowed tools are never denied).
    expect(front.tools.rules).toHaveLength(1)
    expect(front.tools.rules[0]!.allow).toBeUndefined()
    expect([...front.tools.rules[0]!.deny!].sort()).toEqual([...EXTRA].sort())
    expect([...front.tools.rules[0]!.deny!].filter(name => FRONT_ALLOWED_TOOLS.includes(name))).toEqual([])
    expect(new Set(front.tools.visible())).toEqual(new Set(ALLOWED))
    expect(front.tools.visible()).toHaveLength(ALLOWED.length)
    off()
    expect(front.tools.rules).toEqual([])
    expect(new Set(front.tools.visible())).toEqual(new Set([...ALLOWED, ...EXTRA]))
  })

  it('leaves non-front standard, router, worker and researcher Agents and their existing guards untouched', async () => {
    const h = host()
    const front = h.make('front')
    const standard = h.make('session-standard')
    const router = h.make('orchestrator-1', 'dsh-superagent-router')
    const worker = h.make('worker-t1', 'dsh-superagent-worker')
    const researcher = h.make('worker-t2', 'dsh-superagent-researcher')
    for (const each of [front, standard, router, worker, researcher]) offer(each.tools)
    // A pre-existing role guard (synthetic; Sessions installs its CUA guard on the router only): its own reason and scope must survive.
    const workerGuard = worker.tools.service.guard(() => CUA_DENIED)
    const off = installFrontPolicy(h.ctx, 'front')
    // Late agent/created, tools/change and turn-start signals for the other roles do nothing to them.
    await h.created(standard.agent)
    await h.created(router.agent)
    await h.created(worker.agent)
    await h.created(researcher.agent)
    for (const each of [standard, router, worker, researcher]) {
      expect(each.tools.rules).toEqual([])
      expect(each.tools.service.restrict).not.toHaveBeenCalled()
      expect(new Set(each.tools.visible())).toEqual(new Set([...ALLOWED, ...EXTRA]))
    }
    h.status(standard.agent, 'running')
    standard.tools.addGlobal('late_tool')
    expect(standard.tools.rules).toEqual([])
    expect(standard.tools.visible()).toContain('late_tool')
    // The worker's existing guard still returns its own reason; the router and researcher gain no guard.
    expect(worker.tools.guards).toHaveLength(1)
    expect(worker.tools.guards[0]!({ name: 'cua_run_code', arguments: {} })).toBe(CUA_DENIED)
    expect(router.tools.guards).toEqual([])
    expect(researcher.tools.guards).toEqual([])
    expect(front.tools.rules).toHaveLength(1)
    off()
    expect(worker.tools.guards).toHaveLength(1)
    expect(worker.tools.guards[0]!({ name: 'cua_run_code', arguments: {} })).toBe(CUA_DENIED)
    workerGuard()
    expect(worker.tools.guards).toEqual([])
  })

  it('installs on a front Agent created after startup, refreshing the deny mask for late tools before a turn', async () => {
    const h = host()
    const off = installFrontPolicy(h.ctx, 'front')
    // A non-front Session created after the listener is not masked.
    const other = h.make('session-other')
    offer(other.tools)
    await h.created(other.agent)
    expect(other.tools.rules).toEqual([])
    // The front Session is created/restored later: 'present' is not offered yet, while every `EXTRA` tool is.
    const front = h.make('front')
    offer(front.tools, ALLOWED.filter(name => name !== 'present'))
    await h.created(front.agent)
    expect(front.tools.rules).toHaveLength(1)
    expect(new Set(front.tools.visible())).toEqual(new Set(ALLOWED.filter(name => name !== 'present')))
    const denied = () => [...front.tools.rules.flatMap(rule => [...rule.deny ?? []])]
    expect(denied().filter(name => FRONT_ALLOWED_TOOLS.includes(name))).toEqual([])
    // A whitelisted tool offered later stays visible (it is never in the deny list).
    front.tools.addPreset('present')
    expect(front.tools.visible()).toContain('present')
    expect(new Set(front.tools.visible())).toEqual(new Set(ALLOWED))
    // A non-whitelisted tool added later is denied on `tools/change`, with the old mask replaced rather than stacked.
    front.tools.addGlobal('late_forbidden')
    expect(front.tools.visible()).not.toContain('late_forbidden')
    expect(denied()).toContain('late_forbidden')
    expect(front.tools.rules).toHaveLength(1)
    // A per-Agent registry provider can make a tool visible without `tools/change`: the turn-start refresh denies it.
    front.tools.revealRegistry('late_registry_forbidden')
    expect(front.tools.visible()).toContain('late_registry_forbidden')
    h.status(front.agent, 'running')
    expect(front.tools.visible()).not.toContain('late_registry_forbidden')
    expect(denied()).toContain('late_registry_forbidden')
    expect(denied().filter(name => FRONT_ALLOWED_TOOLS.includes(name))).toEqual([])
    expect(front.tools.rules).toHaveLength(1)
    off()
    expect(front.tools.rules).toEqual([])
    expect(front.tools.visible()).toContain('late_registry_forbidden')
    expect(front.tools.visible()).toContain('late_forbidden')
  })

  it('replaces its mask on reinstall/overlapping reload instead of stacking, and releases its mask on dispose', async () => {
    const h = host()
    const front = h.make('front')
    offer(front.tools)
    const off1 = installFrontPolicy(h.ctx, 'front')
    expect(front.tools.rules).toHaveLength(1)
    // Overlapping reload: a second installation starts before the first plugin copy has stopped.
    const off2 = installFrontPolicy(h.ctx, 'front')
    expect(front.tools.rules).toHaveLength(1)
    expect(front.tools.guards).toEqual([])
    expect([...front.tools.rules[0]!.deny!].sort()).toEqual([...EXTRA].sort())
    expect(new Set(front.tools.visible())).toEqual(new Set(ALLOWED))
    // The old copy stopping later must not lift the new copy's mask.
    off1()
    expect(front.tools.rules).toHaveLength(1)
    expect(front.tools.guards).toEqual([])
    expect(new Set(front.tools.visible())).toEqual(new Set(ALLOWED))
    // Plugin stop releases everything; a second call is harmless.
    off2()
    off2()
    expect(front.tools.rules).toEqual([])
    expect(front.tools.guards).toEqual([])
    expect(new Set(front.tools.visible())).toEqual(new Set([...ALLOWED, ...EXTRA]))
    // A repeated agent/created for the same Agent also replaces, rather than stacking, the mask.
    const off3 = installFrontPolicy(h.ctx, 'front')
    await h.created(front.agent)
    await h.created(front.agent)
    expect(front.tools.rules).toHaveLength(1)
    expect(front.tools.guards).toEqual([])
    expect([...front.tools.rules[0]!.deny!].sort()).toEqual([...EXTRA].sort())
    off3()
    expect(front.tools.rules).toEqual([])
    expect(front.tools.guards).toEqual([])
  })

  it('whitelists cua_run_code for the front Agent: visible on its own or inherited layer, never masked, and no local guard', () => {
    const h = host()
    const front = h.make('front')
    offer(front.tools, ALLOWED.filter(name => name !== 'present'))
    // Host CUA registers on the Agent's own layer; also offer an inherited registration to prove the whitelist covers both.
    front.tools.registerOwn('cua_run_code')
    front.tools.addGlobal('cua_run_code')
    const off = installFrontPolicy(h.ctx, 'front')
    expect(front.tools.visible()).toContain('cua_run_code')
    expect(front.tools.rules).toHaveLength(1)
    expect([...front.tools.rules[0]!.deny!]).not.toContain('cua_run_code')
    const cua = { name: 'cua_run_code', arguments: {} }
    // No local guard stands in for host CUA's own per-application approval; every tool, cua_run_code included, passes here.
    expect(front.tools.guards).toEqual([])
    for (const name of ['read', 'plugin_manager', 'pwsh', 'present', 'some_other_tool']) {
      expect(front.tools.guards.every(guard => guard({ name, arguments: {} }) === undefined), name).toBe(true)
    }
    expect(front.tools.guards.every(guard => guard(cua) === undefined)).toBe(true)
    off()
    expect(front.tools.guards).toEqual([])
    expect(front.tools.rules).toEqual([])
    expect(front.tools.visible()).toContain('cua_run_code')
  })

  it('never names the reserved run_code PTC transport in its deny mask', () => {
    const h = host()
    const front = h.make('front')
    offer(front.tools)
    front.tools.addGlobal('run_code')
    const off = installFrontPolicy(h.ctx, 'front')
    expect(front.tools.rules).toHaveLength(1)
    expect([...front.tools.rules[0]!.deny!]).not.toContain('run_code')
    expect(front.tools.visible()).toContain('run_code')
    off()
  })
})

interface PromptAgent { agent: FakeAgent; scope: ReturnType<typeof createScope> }

/**
 * A real DSH system-prompt registry with scoped Agent contexts shaped like the Agent loop and host CUA: the Agent's
 * context carries the Agent's scope key, and CUA registers `computer-use:dsh-cua` through another scope carrying the
 * same key. Agents are created from a context that has `systemPrompt` injected, as the Agent loop's context does.
 */
async function promptHost() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  let driver: Context | undefined
  await ctx.inject(['systemPrompt'], pluginCtx => { driver = pluginCtx })
  const agents = new Map<string, FakeAgent>()
  ctx.reflect.provide('agents' as never, { get: (id: string) => agents.get(id) } as never)
  // The front policy also installs its tool mask and guard; this fixture exercises the prompt hook in isolation.
  driver!.reflect.provide('tools', { getAll: () => [], get: () => undefined, restrict: () => () => {}, guard: () => () => {} } as never)
  const make = (id: string, agentPreset = 'standard', withCua = true): PromptAgent => {
    const agent: FakeAgent = { id, ctx: undefined as unknown as Context, status: 'idle', session: { id, header: { agentPreset }, snapshotEvents: () => [] } }
    const scope = createScope(driver!, agent)
    agent.ctx = scope.ctx
    agent.ctx.systemPrompt.section({ name: 'other:section', order: 200, text: `other guidance for ${id}` })
    if (withCua) {
      const cua = createScope(agent.ctx, agent)
      cua.ctx.systemPrompt.section({ name: 'computer-use:dsh-cua', order: 15000, text: `CUA program guidance for ${id}` })
    }
    agents.set(id, agent)
    return { agent, scope }
  }
  const sections = async (agent: FakeAgent): Promise<Record<string, string>> => Object.fromEntries(
    (await ctx.systemPrompt.assemble({ scope: agent })).sections.map(section => [section.name, section.text]))
  const parallel = ctx.parallel.bind(ctx) as (name: string, ...args: unknown[]) => Promise<unknown>
  const created = async (agent: FakeAgent): Promise<void> => { await parallel('agent/created', { agent }) }
  const disposed = async (agent: FakeAgent): Promise<void> => { await parallel('agent/disposed', { agent }) }
  return { ctx, make, sections, created, disposed }
}

describe('conversation-window CUA prompt section', () => {
  it('keeps computer-use:dsh-cua for the existing front Agent and other roles across install and dispose', async () => {
    const h = await promptHost()
    const front = h.make('front')
    const others = [h.make('session-standard'), h.make('session-ptc', 'ptc'), h.make('worker-t1', 'dsh-superagent-worker'),
      h.make('worker-t2', 'dsh-superagent-researcher'), h.make('orchestrator-1', 'dsh-superagent-router')]
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('CUA program guidance for front')
    const off = installFrontPolicy(h.ctx, 'front')
    const frontSections = await h.sections(front.agent)
    expect(frontSections['computer-use:dsh-cua']).toBe('CUA program guidance for front')
    expect(frontSections['other:section']).toBe('other guidance for front')
    expect(frontSections['harness:identity']).toBe('You are an AI agent powered by DeepSeek Harness.')
    for (const other of others) {
      const sections = await h.sections(other.agent)
      expect(sections['computer-use:dsh-cua'], other.agent.id).toBe(`CUA program guidance for ${other.agent.id}`)
      expect(sections['other:section']).toBe(`other guidance for ${other.agent.id}`)
    }
    off()
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('CUA program guidance for front')
  })

  it('keeps a late CUA section for a front Agent created after startup and leaves another late standard Session alone', async () => {
    const h = await promptHost()
    const off = installFrontPolicy(h.ctx, 'front')
    const other = h.make('session-late')
    await h.created(other.agent)
    expect((await h.sections(other.agent))['computer-use:dsh-cua']).toBe('CUA program guidance for session-late')
    const front = h.make('front', 'standard', false)
    await h.created(front.agent)
    // Host CUA registers its section after the policy attached its assembly hook (a preset or program resync).
    const cua = createScope(front.agent.ctx, front.agent)
    cua.ctx.systemPrompt.section({ name: 'computer-use:dsh-cua', order: 15000, text: 'late CUA program guidance' })
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('late CUA program guidance')
    expect((await h.sections(front.agent))['other:section']).toBe('other guidance for front')
    off()
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('late CUA program guidance')
  })

  it('never hides the CUA section on overlapping installs, dispose of an older copy, or Agent disposal', async () => {
    const h = await promptHost()
    const front = h.make('front')
    const off1 = installFrontPolicy(h.ctx, 'front')
    const off2 = installFrontPolicy(h.ctx, 'front')
    off1()
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('CUA program guidance for front')
    await h.disposed(front.agent)
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('CUA program guidance for front')
    off2()
    expect((await h.sections(front.agent))['computer-use:dsh-cua']).toBe('CUA program guidance for front')
  })
})
