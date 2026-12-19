/**
 * Orchestrator and worker Sessions are created with the durable `side` origin so DeepSeek Harness's workspace
 * browser hides them (`sessionVisible` in @deepseek-ai/dsh-client-ui-workspace), while the ordinary
 * sessionController still resolves and prompts them. Hosts without the rc.3 creation shape keep the old path.
 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RESEARCHER_PRESET, ROUTER_PRESET, Sessions, WORKER_PRESET, workerPreset, type SessionsHost } from '../src/app/sessions.ts'

afterEach(() => { vi.restoreAllMocks() })

interface FakeAgent {
  id: string
  ctx: Context
  status: string
  inbox: { nextTurn: unknown[]; nextStep: unknown[] }
  followup: ReturnType<typeof vi.fn>
  steer: ReturnType<typeof vi.fn>
  inject: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  whenIdle: () => Promise<void>
  session: {
    id: string
    header: Record<string, unknown>
    snapshotEvents: () => never[]
    requestHeader: () => undefined
    append: ReturnType<typeof vi.fn>
  }
}

/** A Session-scoped Cordis context carrying only what Sessions.decorate touches in this test. */
function fakeAgent(id: string, header: Record<string, unknown>): FakeAgent {
  const agentCtx = new Context()
  agentCtx.reflect.provide('tools', {
    register: vi.fn(() => () => {}), get: vi.fn(() => undefined),
    restrict: vi.fn(() => () => {}), guard: vi.fn(() => () => {}),
  })
  agentCtx.reflect.provide('skills', { register: () => () => {} })
  agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
  const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[] }
  return {
    id, ctx: agentCtx, status: 'idle', inbox,
    // Queued and steered messages wait in the inbox, where AgentDelivery looks for a retried request id.
    followup: vi.fn((message: unknown) => { inbox.nextTurn.push(message) }),
    steer: vi.fn((message: unknown) => { inbox.nextStep.push(message) }),
    inject: vi.fn(), cancel: vi.fn(), whenIdle: async () => {},
    session: { id, header, snapshotEvents: () => [], requestHeader: () => undefined, append: vi.fn() },
  }
}

interface HostFixture {
  ctx: Context
  sessions: Sessions
  agents: Map<string, FakeAgent>
  controller: { create: ReturnType<typeof vi.fn>; resolveAgent: ReturnType<typeof vi.fn>; rename: ReturnType<typeof vi.fn> }
  permissionPresets: { set: ReturnType<typeof vi.fn> }
}

/** A host shaped like DSH 0.3.0-rc.3: ctx.agents.create, workspace.attachSession, preset resolve/mount, agentDefaultModel. */
function rc3Host(tickets?: Record<string, { id: string; workerKind?: unknown }>): HostFixture & {
  created: ReturnType<typeof vi.fn>
  attachSession: ReturnType<typeof vi.fn>
  presets: { resolve: ReturnType<typeof vi.fn>; mount: ReturnType<typeof vi.fn> }
  workspace: { id: string; path: string; attachSession: ReturnType<typeof vi.fn> }
  selection: { provider: string; model: string; reasoningEffort?: string }
} {
  const ctx = new Context()
  const agents = new Map<string, FakeAgent>()
  const selection = { provider: 'host-provider', model: 'host-model' } as { provider: string; model: string; reasoningEffort?: string }
  const created = vi.fn(async (options: {
    sessionId: string
    agentOptions?: unknown
    meta: { cwd?: string; origin?: string; agentPreset?: string }
    setup?: (agentCtx: Context) => Promise<void> | void
  }) => {
    const agent = fakeAgent(options.sessionId, { cwd: options.meta.cwd, origin: options.meta.origin, agentPreset: options.meta.agentPreset })
    if (options.setup) await options.setup(agent.ctx)
    agents.set(options.sessionId, agent)
    return { agent, dispose: vi.fn(async () => {}) }
  })
  // Generic routing refuses subagent-owned Sessions (hasApiSessionSubagentOwner), as DSH does; side is resolvable.
  const resolveAgent = vi.fn(async (id: string) => {
    const agent = agents.get(id)
    if (!agent) return { error: { code: 'session/not-found' } }
    if (agent.session.header.origin === 'subagent') return { error: { code: 'session/agent-busy' } }
    return { agent }
  })
  const controller = { create: vi.fn(async () => { throw new Error('ordinary sessionController.create must not be used') }), resolveAgent, rename: vi.fn(async () => {}) }
  const presets = { resolve: vi.fn(async (id: string) => ({ id })), mount: vi.fn(async () => ({ id: ROUTER_PRESET })) }
  const attachSession = vi.fn(async () => {})
  const workspace = { id: 'workspace-1', path: '', attachSession }
  const workspaceRegistry = { create: vi.fn(async (cwd: string) => ({ ...workspace, path: cwd })) }
  const permissionPresets = { set: vi.fn() }
  const reader = { read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }
  const services: Record<string, unknown> = {
    agents: { get: (id: string) => agents.get(id), create: created },
    agentPresets: presets,
    agentDefaultModel: { currentSelection: () => ({ ...selection }) },
    fs: { resolve: vi.fn(async (path: string) => `${path}-resolved`), processPath: (path: string) => `canonical:${path}` },
    sessionController: controller,
    workspaceRegistry,
    permissionPresets,
    sessionPersistence: { flush: vi.fn(async () => {}), open: vi.fn(async () => reader) },
    llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) },
  }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const sessions = makeSessions(ctx, agents, tickets)
  return { ctx, sessions, agents, controller, permissionPresets, created, attachSession, presets, workspace, selection }
}

/**
 * A release without the rc.3 creation shape: a plain agents map and an ordinary sessionController.create.
 * `caps` adds individual rc.3-shaped pieces to prove each missing one keeps the fallback.
 */
function legacyHost(caps: { agentsCreate?: boolean; attachSession?: boolean; presets?: boolean } = {}): HostFixture & {
  attachSession?: ReturnType<typeof vi.fn>
  agentsCreate?: ReturnType<typeof vi.fn>
} {
  const ctx = new Context()
  const agents = new Map<string, FakeAgent>()
  const create = vi.fn(async ({ sessionId, agentPreset }: { sessionId: string; agentPreset?: string }) => {
    if (!agents.has(sessionId)) agents.set(sessionId, fakeAgent(sessionId, { agentPreset }))
  })
  const attachSession = vi.fn(async () => {})
  const agentsCreate = vi.fn(async () => { throw new Error('agents.create must not be used when the rc.3 creation shape is incomplete') })
  const agentsService = agents as unknown as Record<string, unknown>
  if (caps.agentsCreate) agentsService.create = agentsCreate
  const resolveAgent = vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } })
  const controller = { create, resolveAgent, rename: vi.fn(async () => {}) }
  const permissionPresets = { set: vi.fn() }
  const services: Record<string, unknown> = {
    agents: agentsService,
    sessionController: controller,
    workspaceRegistry: { create: async (cwd: string) => ({ id: `workspace:${cwd}`, ...caps.attachSession ? { attachSession } : {} }) },
    permissionPresets,
    sessionPersistence: { flush: vi.fn(async () => {}), open: vi.fn(async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} })) },
    llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) },
  }
  if (caps.presets) services.agentPresets = { select: vi.fn() }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const sessions = makeSessions(ctx, agents)
  return { ctx, sessions, agents, controller, permissionPresets, attachSession, agentsCreate }
}

function makeSessions(ctx: Context, agents: Map<string, FakeAgent>, tickets: Record<string, { id: string; workerKind?: unknown }> = { t1: { id: 't1' } }): Sessions {
  const store = {
    tickets: { get: (id: string) => tickets[id] },
    settings: () => ({ eval: { model: null }, executor: { model: null } }),
    get: vi.fn(() => undefined), set: vi.fn(), keys: vi.fn(() => []),
  }
  const prompts = {
    current: () => ({ revision: 1, config: { skills: {} } }),
    version: () => ({ revision: 1, config: { skills: {} } }),
    compose: () => '', skills: () => new Map(),
  }
  const host = {
    context: ctx, store, prompts,
    effects: { handle: vi.fn(), enqueue: vi.fn(), idle: vi.fn(), pending: vi.fn() },
    health: { set: vi.fn() },
    orchestratorSessionId: 'orchestrator-test',
    lifetime: new AbortController().signal,
    closing: () => false,
    environment: () => [],
    workerEnvironment: () => ({}),
    bindWorkerEnvironment: vi.fn(() => true),
    tools: () => [],
  } as unknown as SessionsHost
  void agents
  return new Sessions(host)
}

describe('hidden managed Sessions', () => {
  it('creates the orchestrator as a side Session through the rc.3 agent factory, keeps it resolvable, and delivers prompts', async () => {
    const host = rc3Host()
    const cwd = 'work/state-dir'
    const agent = await host.sessions.ensure('orchestrator-test', cwd, 'dsh-superagent orchestrator', 'orchestrator')

    // It is not created through the ordinary sessionController.create request, which cannot set an origin.
    expect(host.controller.create).not.toHaveBeenCalled()
    expect(host.created).toHaveBeenCalledTimes(1)
    const options = host.created.mock.calls[0]![0] as {
      sessionId: string
      agentOptions: { provider: string; model: string; reasoningEffort?: string }
      meta: { cwd: string; origin: string; agentPreset: string }
      setup: (agentCtx: Context) => Promise<void> | void
    }
    expect(options.sessionId).toBe('orchestrator-test')
    expect(options.meta).toEqual({ cwd: `canonical:${cwd}-resolved`, origin: 'side', agentPreset: ROUTER_PRESET })
    // The rc.3 controller's live route fallback is kept: reading the options follows the current host default.
    expect(options.agentOptions.provider).toBe('host-provider')
    expect(options.agentOptions.model).toBe('host-model')
    host.selection.provider = 'changed-provider'
    expect(options.agentOptions.provider).toBe('changed-provider')

    // The preset is resolved and mounted in setup, as the rc.3 session controller composes a new Agent.
    expect(host.presets.resolve).toHaveBeenCalledWith(ROUTER_PRESET)
    expect(host.presets.mount).toHaveBeenCalledWith(agent.ctx, ROUTER_PRESET)
    // The workspace association is kept.
    expect(host.attachSession).toHaveBeenCalledWith('orchestrator-test')
    expect(host.permissionPresets.set).toHaveBeenCalledWith(agent.session, 'danger-full-access')
    expect(host.controller.rename).toHaveBeenCalledWith({ sessionId: 'orchestrator-test', title: 'dsh-superagent orchestrator' })

    // The stored header is a side Session, and generic routing resolves it for decoration and prompt delivery.
    expect(agent.session.header).toMatchObject({ cwd: `canonical:${cwd}-resolved`, origin: 'side', agentPreset: ROUTER_PRESET })
    expect(host.controller.resolveAgent).toHaveBeenCalledWith('orchestrator-test')
    await host.sessions.prompt('orchestrator-test', 'relay-1', 'hello there', 'queue')
    expect(agent.followup).toHaveBeenCalledTimes(1)
    expect((agent as unknown as FakeAgent).followup.mock.calls[0]![0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hello there' }] })
    // A retried delivery is still deduplicated.
    await host.sessions.prompt('orchestrator-test', 'relay-1', 'hello there', 'queue')
    expect(agent.followup).toHaveBeenCalledTimes(1)

    // A second ensure finds the live side Session and does not create it again.
    const again = await host.sessions.ensure('orchestrator-test', cwd, 'dsh-superagent orchestrator', 'orchestrator')
    expect(again).toBe(agent)
    expect(host.created).toHaveBeenCalledTimes(1)
    expect(host.attachSession).toHaveBeenCalledTimes(1)
  })

  it('creates a worker as a side Session with the worker preset, attached to its workspace and resolvable for prompts', async () => {
    const host = rc3Host()
    const cwd = 'work/ticket-1'
    const agent = await host.sessions.ensure('worker-t1', cwd, 'Fix the bug', 'worker')

    expect(host.controller.create).not.toHaveBeenCalled()
    expect(host.created).toHaveBeenCalledTimes(1)
    const options = host.created.mock.calls[0]![0] as { sessionId: string; meta: { cwd: string; origin: string; agentPreset: string } }
    expect(options.sessionId).toBe('worker-t1')
    expect(options.meta).toEqual({ cwd: `canonical:${cwd}-resolved`, origin: 'side', agentPreset: WORKER_PRESET })
    expect(host.presets.resolve).toHaveBeenCalledWith(WORKER_PRESET)
    expect(host.presets.mount).toHaveBeenCalledWith(agent.ctx, WORKER_PRESET)
    expect(host.attachSession).toHaveBeenCalledWith('worker-t1')
    expect(agent.session.header).toMatchObject({ origin: 'side', agentPreset: WORKER_PRESET })

    await host.sessions.prompt('worker-t1', 'assignment:t1', 'do the work', 'queue')
    expect(agent.followup).toHaveBeenCalledTimes(1)
  })

  it('keeps the ordinary sessionController.create path on a host without the rc.3 creation shape', async () => {
    const host = legacyHost()
    const agent = await host.sessions.ensure('orchestrator-legacy', 'work/legacy', 'dsh-superagent orchestrator', 'orchestrator')
    expect(host.controller.create).toHaveBeenCalledTimes(1)
    expect(host.controller.create).toHaveBeenCalledWith({ sessionId: 'orchestrator-legacy', workspaceId: 'workspace:work/legacy', agentPreset: ROUTER_PRESET })
    // An older host keeps its previous (visible) behavior: no origin is set and nothing throws.
    expect(agent.session.header.origin).toBeUndefined()
    await host.sessions.prompt('orchestrator-legacy', 'relay-1', 'hello', 'queue')
    expect(agent.followup).toHaveBeenCalledTimes(1)

    const worker = await host.sessions.ensure('worker-t1', 'work/legacy-worker', 'Fix', 'worker')
    expect(host.controller.create).toHaveBeenLastCalledWith({ sessionId: 'worker-t1', workspaceId: 'workspace:work/legacy-worker', agentPreset: WORKER_PRESET })
    expect(worker.session.header.origin).toBeUndefined()
  })

  it('falls back instead of calling agents.create when the host lacks preset resolve/mount', async () => {
    // agents.create and workspace.attachSession exist, but agentPresets only has select (not rc.3's resolve/mount).
    const host = legacyHost({ agentsCreate: true, attachSession: true, presets: true })
    const agent = await host.sessions.ensure('orchestrator-test', 'work/partial', 'dsh-superagent orchestrator', 'orchestrator')
    expect(host.agentsCreate).not.toHaveBeenCalled()
    expect(host.attachSession).not.toHaveBeenCalled()
    expect(host.controller.create).toHaveBeenCalledWith({ sessionId: 'orchestrator-test', workspaceId: 'workspace:work/partial', agentPreset: ROUTER_PRESET })
    expect(agent.session.header.origin).toBeUndefined()
  })

  it('leaves an already existing ordinary Session untouched and does not pretend its origin was migrated', async () => {
    const host = rc3Host()
    const existing = fakeAgent('orchestrator-existing', { agentPreset: 'standard' })
    host.agents.set('orchestrator-existing', existing)
    const agent = await host.sessions.ensure('orchestrator-existing', 'work/state', 'dsh-superagent orchestrator', 'orchestrator', { preserveExisting: true })
    expect(agent).toBe(existing)
    expect(host.created).not.toHaveBeenCalled()
    expect(host.controller.create).not.toHaveBeenCalled()
    expect(host.attachSession).not.toHaveBeenCalled()
    expect(existing.session.header).toEqual({ agentPreset: 'standard' })
    expect(existing.session.header.origin).toBeUndefined()
    // preserveExisting keeps the human's title and permission preset.
    expect(host.controller.rename).not.toHaveBeenCalled()
    expect(host.permissionPresets.set).not.toHaveBeenCalled()
  })

  it('selects the researcher preset by ticket workerKind, with legacy and unknown kinds falling back to the worker preset', async () => {
    expect(workerPreset('research')).toBe(RESEARCHER_PRESET)
    for (const kind of ['engineer', undefined, 'mystery', 'RESEARCH']) expect(workerPreset(kind)).toBe(WORKER_PRESET)
    const host = rc3Host({ t1: { id: 't1' }, research: { id: 'research', workerKind: 'research' }, odd: { id: 'odd', workerKind: 'mystery' } })
    const research = await host.sessions.ensure('worker-research', 'work/research', 'Research notes', 'worker')
    expect(host.created).toHaveBeenCalledTimes(1)
    expect(host.created.mock.calls[0]![0].meta).toEqual({ cwd: 'canonical:work/research-resolved', origin: 'side', agentPreset: RESEARCHER_PRESET })
    expect(host.presets.resolve).toHaveBeenCalledWith(RESEARCHER_PRESET)
    expect(host.presets.mount).toHaveBeenCalledWith(research.ctx, RESEARCHER_PRESET)
    expect(research.session.header).toMatchObject({ origin: 'side', agentPreset: RESEARCHER_PRESET })
    for (const [sessionId, cwd, title] of [['worker-t1', 'work/legacy', 'Legacy'], ['worker-odd', 'work/odd', 'Odd']] as const) {
      const agent = await host.sessions.ensure(sessionId, cwd, title, 'worker')
      expect(agent.session.header).toMatchObject({ origin: 'side', agentPreset: WORKER_PRESET })
    }
    expect(host.created.mock.calls.slice(1).map(call => (call[0] as { meta: { agentPreset: string } }).meta.agentPreset))
      .toEqual([WORKER_PRESET, WORKER_PRESET])
  })
})
