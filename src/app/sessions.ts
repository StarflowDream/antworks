/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import { withWorkerEnvironment } from '../infra/environment.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import { CUA_DENIED, CUA_PROMPT_SECTION, CUA_TOOL, CUA_TOOL as CUA_TOOL_NAME, ROUTER_TOOLS, WORK_TOOLS, cuaOffered } from '../local/roles/matrix.ts'
import type { SkillPolicy, WorkerSkillRole } from '../local/roles/skills.ts'

export { CUA_DENIED, CUA_PROMPT_SECTION, CUA_TOOL, ROUTER_TOOLS, WORK_TOOLS }

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  /** 后台调度（orchestrator）窗口 id；它不是主人的对话窗口（对话窗口只标记为 frontSessionId，不在这里装饰）。 */
  readonly orchestratorSessionId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Environment overrides worker shell commands run with, applied only while a worker-tree tool call dispatches. */
  workerEnvironment(): Record<string, string | undefined>
  /** Binds the worker environment to `agent`'s preset-scoped shell executor; false when the host has none. */
  bindWorkerEnvironment(agent: Agent): boolean
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /** Verified worker skill allowlist; absent in narrow unit fixtures that do not exercise skills. */
  readonly skillPolicy?: SkillPolicy
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', RESEARCHER_PRESET = 'dsh-superagent-researcher', ROUTER_PRESET = 'dsh-superagent-router'
/** The Executor preset for a ticket's worker kind: only `research` selects the researcher preset; absent or unknown uses the default worker. */
export const workerPreset = (kind: unknown): string => kind === 'research' ? RESEARCHER_PRESET : WORKER_PRESET
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list,
 * subagents, host CUA's `cua_run_code` (whose per-application approval belongs to the host CUA plugin), and read-only
 * memory and Bilibili lookups. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
/**
 * The role/tool matrix lives in `src/local/roles/matrix.ts`. Host CUA registers `cua_run_code` in each Agent's own
 * tool layer, which `tools.restrict` never masks; only the hidden router (cuaOffered false) gets the monotonic guard.
 * Workers and their subagents keep host CUA's own per-application approval gate.
 */
const forbidCua = (execution?: { name?: string }): string | undefined => execution?.name === CUA_TOOL_NAME && !cuaOffered('orchestrator') ? CUA_DENIED : undefined
/**
 * Withholds host CUA's system-prompt guidance from one Agent without changing the host plugin or any sibling Agent.
 * The supported per-scope `system-prompt/assemble` waterfall runs on every assembly, whatever order host CUA registers
 * its section in. Returning the section with empty text keeps every other section and withdraws instructions already
 * committed to the Session (DSH's system-prompt contract: an uncommitted empty section is not sent, an admitted one is
 * retracted). The listener is scoped by `agent.ctx` and disposed with it; the returned disposer restores the host text.
 */
export function hideCuaPrompt(agent: Agent): () => void {
  return agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next()
    return {
      ...result,
      sections: result.sections.map(section => {
        const candidate = section as typeof section & { retire?: boolean }
        return candidate.name === CUA_PROMPT_SECTION && candidate.retire !== true ? { ...section, text: '' } : section
      }),
    }
  }, { prepend: true })
}
/**
 * DSH 0.3.0-rc.3's lower-level Agent creation inputs this plugin composes for a managed Session. Its ordinary
 * sessionController.create only creates an ordinary Session; `ctx.agents.create` takes the durable `side` origin the
 * workspace browser hides (`sessionVisible`), while generic routing (resolveAgent/prompt) still accepts it.
 */
interface HiddenAgentCreateOptions {
  sessionId: SessionId
  agentOptions?: unknown
  meta: { cwd: string; origin: 'side'; agentPreset: string }
  setup: (agentCtx: Context) => Promise<void>
}

/** The rc.3 host services the ordinary creation path composes: ctx.agents.create, preset resolve/mount, workspace attach, host model default. */
interface HiddenSessionComposer {
  create(options: HiddenAgentCreateOptions): Promise<{ agent: Agent }>
  attach(sessionId: SessionId): Promise<void> | void
  resolvePreset(agentPreset: string): Promise<{ id: string }>
  mountPreset(agentCtx: Context, id: string): Promise<unknown>
  canonical(path: string): Promise<string>
  agentOptions(): unknown
}

/**
 * Returns the rc.3 creation composer when the host exposes its shape, else undefined so `ensure` falls back to the
 * ordinary sessionController.create. `agentPresets.resolve/mount` is required: without it a Session would be created
 * without its preset's tools and prompt.
 */
function hiddenSessionComposer(ctx: Context, workspace: unknown): HiddenSessionComposer | undefined {
  const get = (name: string): unknown => (ctx as unknown as { get(name: string): unknown }).get(name)
  const agents = ctx.agents as unknown as { create?: unknown }
  const attach = (workspace as { attachSession?: unknown } | undefined)?.attachSession
  const presets = get('agentPresets') as { resolve?: unknown; mount?: unknown } | undefined
  if (typeof agents?.create !== 'function' || typeof attach !== 'function' || presets === undefined
    || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') return undefined
  const defaults = get('agentDefaultModel') as { currentSelection?: () => { provider?: string; model?: string; reasoningEffort?: unknown } } | undefined
  return {
    create: options => (agents.create as (options: HiddenAgentCreateOptions) => Promise<{ agent: Agent }>).call(agents, options),
    attach: sessionId => (attach as (sessionId: SessionId) => Promise<void> | void).call(workspace, sessionId),
    resolvePreset: agentPreset => (presets.resolve as (id: string) => Promise<{ id: string }>).call(presets, agentPreset),
    mountPreset: (agentCtx, id) => (presets.mount as (agentCtx: Context, id: string) => Promise<unknown>).call(presets, agentCtx, id),
    // The ordinary path canonicalizes through the host fs; keep the workspace's spelling when that service is absent.
    canonical: async path => {
      const fs = get('fs') as { resolve?: (path: string) => Promise<string>; processPath?: (path: string) => string } | undefined
      if (typeof fs?.resolve !== 'function' || typeof fs?.processPath !== 'function') return path
      try { return fs.processPath(await fs.resolve(path)) } catch { return path }
    },
    agentOptions: () => defaults !== undefined && typeof defaults.currentSelection === 'function'
      ? {
        // Live accessors, as the rc.3 controller passes them: a Session without a recorded selection follows the host default.
        get provider() { return defaults.currentSelection!().provider },
        get model() { return defaults.currentSelection!().model },
        get reasoningEffort() { return defaults.currentSelection!().reasoningEffort },
      }
      : undefined,
  }
}
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.orchestratorSessionId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ticket = ticketId !== undefined ? this.host.store.tickets.get(ticketId) : undefined
        const ours = sessionId === this.host.orchestratorSessionId ? ROUTER_PRESET : ticket ? workerPreset(ticket.workerKind) : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
    // DSH's model-facing shell tools do not accept ordinary environment entries, but a worker's tool call runs
    // inside this waterfall. Mark worker-tree calls so the shell executors bound in `decorate`/`limitSubagent`
    // add the worker overlay to their resolved specs; other agents' calls keep the host environment.
    ctx.on('tools/execute', (exec, next) => {
      const agent = exec.agent
      if (agent === undefined || this.workerTicketOf(agent) === undefined) return next()
      return withWorkerEnvironment(this.host.workerEnvironment(), next)
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', options: { preserveExisting?: boolean } = {}): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    let created = false
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      const ticketId = role === 'worker' ? ticketOfSession(id) : undefined
      const workerKind = ticketId !== undefined ? this.host.store.tickets.get(ticketId)?.workerKind : undefined
      const agentPreset = role === 'worker' ? workerPreset(workerKind) : ROUTER_PRESET
      const hidden = hiddenSessionComposer(ctx, workspace)
      if (hidden) {
        // DSH 0.3.0-rc.3's sessionController.create has no origin request field; compose the same public lower-level
        // creation (ctx.agents.create + the preset's resolve/mount + workspace attach) with `origin: 'side'`. The workspace
        // browser's sessionVisible hides side Sessions, while sessionController.resolveAgent/prompt keep routing them.
        // rc.3's controller also installs a presentation-only model-switch notice in setup (installModelSelection); its
        // signature differs in older hosts and the live agentOptions + initializeRoleModel already route models, so it is omitted.
        // Existing Sessions are never rewritten: their origin is durable and they stay ordinary (see docs/006-deployment.md).
        const resolved = await hidden.resolvePreset(agentPreset)
        await hidden.create({
          sessionId: id as SessionId,
          agentOptions: hidden.agentOptions(),
          meta: { cwd: await hidden.canonical((workspace as { path?: string }).path ?? cwd), origin: 'side', agentPreset: resolved.id },
          setup: async agentCtx => { await hidden.mountPreset(agentCtx, resolved.id) },
        })
        await hidden.attach(id as SessionId)
        // 2026-12-17: a hidden internal Session (origin:'side') is invisible, but its freshly created workspace
        // registration still shows up as an empty group in the sidebar / workspace picker. Keep the directory and
        // Session log; drop only the workspace registration so dispatcher/worker runs leave no visible trace.
        try {
          const registry = ctx.workspaceRegistry as unknown as { delete?: (id: unknown) => Promise<boolean> }
          if (typeof registry.delete === 'function') await registry.delete(workspace.id)
        } catch { /* cleanup best-effort: never block an internal Session on registry hygiene */ }
      } else {
        // A host without that creation shape keeps the previous ordinary path: the Session is visible, but it still works.
        await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id, agentPreset })
      }
      result = await ctx.sessionController.resolveAgent(id as SessionId)
      created = true
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    // 2026-12-15 加：显式选已有窗口做调度员时（preserveExisting），保留它原来的标题、权限（不把它提成 danger-full-access）；
    // 只挂上 router 的提示词/工具。新开的窗口仍按旧行为设权限和改名。
    const adopt = !created && options.preserveExisting === true
    if (!adopt) {
      ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
      await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    }
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. It never notifies the front window. */
  relay(requestId: string, text: string): void {
    this.host.effects.enqueue('relay', requestId, { text })
  }
  /**
   * Delivers one FrontBridge digest to the human-facing Agent through AgentDelivery's queue path (DSH `followup`), at
   * most once per request id. Only FrontBridge calls this for front wakes.
   */
  async deliverWake(agent: Agent, requestId: string, text: string): Promise<void> {
    await this.agentDelivery.send(agent, requestId, text, 'queue', this.host.lifetime)
  }
  /** Host consumption state of `requestId` for `agent`: consumed only after a host user/message, never for pending inbox. */
  deliveryState(agent: Agent, requestId: string): Promise<'consumed' | 'pending' | 'absent'> {
    return this.agentDelivery.state(agent, requestId)
  }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.orchestratorSessionId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /**
   * The worker skill role of an Agent in a worker tree (worker root or one of its subagents), else undefined.
   * Research workers (and any subagent below them) always get zero skills; engineer workers and their subagents are
   * restricted to the verified approved allowlist by `installSkillAllowlist`.
   */
  workerRoleOf(agent: Agent): WorkerSkillRole | undefined {
    const ticketId = this.workerTicketOf(agent)
    if (ticketId === undefined) return undefined
    const kind = this.host.store.tickets.get(ticketId)?.workerKind === 'research' ? 'research' : 'engineer'
    if (ticketOfSession(agent.id) === ticketId) return kind
    return kind === 'research' ? 'research' : 'worker-subagent'
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const orchestrator = agent.id === host.orchestratorSessionId
    const ticket = orchestrator ? undefined : this.ticketOf(agent)
    if (!orchestrator && !ticket) { this.limitSubagent(agent); return }
    // A research worker has no shell tools, so it needs no worker-shell environment binding.
    if (ticket && ticket.workerKind !== 'research') this.host.bindWorkerEnvironment(agent)
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, orchestrator ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(orchestrator ? { complete: true } : {}) }))
    // Only the hidden router withholds host CUA's program guidance (its call is guard-denied there). Workers keep it.
    if (orchestrator) binding.disposers.push(hideCuaPrompt(agent))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (orchestrator) {
      // The router preset mounts only the read-only filesystem tools; both allowed names are inherited from its tool-fs plugin.
      // Host CUA's `cua_run_code` is the Agent's own tool, so restrict cannot mask it; the monotonic guard denies the call.
      binding.disposers.push(agent.ctx.tools.restrict({ allow: ROUTER_TOOLS }),
        agent.ctx.tools.guard(forbidCua),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read the tools the Agent can see through its own scope: `tools.get(name, agent)` and
   * `tools.getAll(agent)` resolve the Agent's inherited preset and host tools through the host's `ToolsService`. Do not
   * address a parent scope with `scopeParentOf(agent)`: a plugin's own `@deepseek-ai/dsh-scope` copy can be a different
   * module instance from the host's (its parent map has no link for the Agent), which once produced a partial allow list
   * and hid every preset tool. `deny` accepts names not offered yet and masks only inherited tools (the Agent's own
   * registrations and inclusions stay visible), so mask every non-work tool visible to the Agent and refresh the mask
   * when tools change and before each turn. A per-Agent tool registry announces availability asynchronously without
   * emitting `tools/change`, hence the turn-start check; `agent/status` running fires before a step captures its tools.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const guard = agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })
    // Host CUA's cua_run_code stays callable for workers and their subagents: host CUA owns its approval gate. Only an ended
    // ticket is refused here; `WORK_TOOLS` includes cua_run_code so the deny mask never hides it.
    const disposers: (() => void)[] = [guard]
    // The installed peer typings predate `getAll`; hosts with the per-Agent tool model expose it at runtime.
    const tools = agent.ctx.tools as unknown as {
      getAll?: (scope?: unknown) => readonly { name: string }[]
      get(name: string, scope?: unknown): unknown
      restrict(filter: { allow?: string[]; deny?: string[] }): () => void
    }
    let current: { allow?: string[]; deny?: string[] } = {}
    let restore: (() => void) | undefined
    let syncing = false
    // A failed skill manifest/hash verification disables the engineer skill tool as well as its catalogue: workOnly masks
    // `skill` even though it is a nominal work tool, while host CUA and every other work tool stay untouched.
    const skillBlocked = (): boolean => {
      const policy = this.host.skillPolicy
      const role = this.workerRoleOf(agent)
      return policy !== undefined && !policy.available() && role !== undefined && role !== 'research'
    }
    const isAllowed = (name: string): boolean => WORK_TOOLS.includes(name) && !(name === 'skill' && skillBlocked())
    const apply = (filter: { allow?: string[]; deny?: string[] }): void => {
      const previous = restore
      previous?.()
      restore = undefined
      try {
        restore = tools.restrict(filter)
        current = filter
      } catch {
        // A concurrent registry change can reject the new mask; keep the previous one and retry on the next signal.
        if (previous !== undefined) {
          try { restore = tools.restrict(current) } catch { /* the ticket guard still applies */ }
        }
      }
    }
    const sync = (): void => {
      if (syncing) return
      syncing = true
      try {
        if (typeof tools.getAll === 'function') {
          let visible: readonly { name: string }[]
          try { visible = tools.getAll(agent) } catch { return }
          const denied = current.deny ?? []
          const added = visible.map(tool => tool.name).filter(name => !isAllowed(name) && !denied.includes(name))
          if (added.length > 0) apply({ deny: [...denied, ...added] })
        } else {
          // Older host without `getAll`: keep only the work tools the Agent can see; the Agent scope resolves inherited ones.
          const allow = WORK_TOOLS.filter(name => (name !== 'skill' || !skillBlocked()) && tools.get(name, agent) !== undefined)
          const known = current.allow ?? []
          if (allow.length > 0 && allow.some(name => !known.includes(name))) apply({ allow })
        }
      } finally { syncing = false }
    }
    sync()
    disposers.push(() => { restore?.(); restore = undefined })
    // Tools registered or removed after decoration, a restriction or root change: refresh the inherited mask.
    disposers.push(this.ctx.on('tools/change', () => { sync() }))
    disposers.push(this.ctx.on('agent/status', ({ agent: subject, status }) => { if (subject === agent && status === 'running') sync() }))
    return disposers
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    const ticketId = this.workerTicketOf(agent)
    if (ticketId === undefined) return
    // A worker's subagent may run under DSH's `standard` preset rather than the worker preset. Binding the
    // environment there wraps that preset's shared shell executor, which only applies the overlay while this
    // worker-tree tool call is active, so other Sessions using `standard` keep the host environment.
    this.host.bindWorkerEnvironment(agent)
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /**
   * The ticket id when `agent` is a worker Session or a subagent below one (up to eight levels, while they are
   * loaded); undefined for the orchestrator, an unrelated Session, or a worker whose ticket is gone.
   */
  private workerTicketOf(agent: Agent): string | undefined {
    const own = ticketOfSession(agent.id)
    if (own !== undefined) return this.host.store.tickets.get(own) ? own : undefined
    // Up the subagents' parents to the worker, which are loaded while their subagents run (at most eight levels).
    let parent: string | undefined = agent.session.header.parentSession
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent as SessionId)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    return ticketId !== undefined && this.host.store.tickets.get(ticketId) ? ticketId : undefined
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
