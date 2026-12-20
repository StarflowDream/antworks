/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { pickMasterSessionId } from './master-session.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { BiliOutbox } from './bili-outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { FrontBridge, type FrontBridgeAdapter, type FrontTarget } from './front-bridge.ts'
import { Watchdog } from './watchdog.ts'
import { Recall, liveRecallSink, searchTicketRecall } from './recall.ts'
import { Speculator, prefetchRunner } from './speculate.ts'
import { SkillPolicy, installSkillAllowlist, pluginRootFromModule, type SkillsRegistryLike } from '../local/roles/skills.ts'
import { installFrontPolicy } from './front-policy.ts'
import { installFrontControls } from './front-controls.ts'
import { TaskService } from './task-service.ts'
import { frontKind, withFrontPolicy } from '../sources/front.ts'
import type { BiliConfig } from '../sources/bili.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * The real host seam for FrontBridge: resolves only the configured front Agent from `ctx.agents` (never the
 * dispatcher or a worker), re-checks its live `idle | running` status right before queue delivery, sends through the
 * shared AgentDelivery (`followup` in queue mode), and reports consumption strictly from host history (`user/message`).
 */
function frontBridgeAdapter(ctx: Context, sessions: Sessions, frontId: string): FrontBridgeAdapter {
  const current = (): { agent: Agent; target: FrontTarget } | undefined => {
    if (!frontId) return undefined
    const agent = ctx.agents.get(frontId as SessionId)
    if (!agent || agent.id !== frontId) return undefined
    return { agent, target: { sessionId: agent.id, status: agent.status } }
  }
  return {
    target: () => current()?.target,
    send: async (target, input) => {
      const found = current()
      if (!found || found.target.sessionId !== target.sessionId) return 'unavailable'
      if (found.target.status !== 'idle') return 'busy'
      try {
        await sessions.deliverWake(found.agent, input.requestId, input.text)
      } catch (error) {
        // A front Agent disposed during the handoff is a missing window, not a failed wake; other failures retry.
        if (!current()) return 'unavailable'
        throw error
      }
      return 'accepted'
    },
    messageState: async (target, requestId) => {
      const found = current()
      if (!found || found.target.sessionId !== target.sessionId) return 'absent'
      return sessions.deliveryState(found.agent, requestId)
    },
    subscribe: listener => {
      if (!frontId) return () => {}
      const offs = [
        ctx.on('agent/status', ({ agent }) => { if (agent.id === frontId) listener() }),
        ctx.on('agent/created', ({ agent }) => { if (agent.id === frontId) listener() }),
        ctx.on('agent/disposed', ({ agent }) => { if (agent.id === frontId) listener() }),
        ctx.on('session/event', (session, event) => { if (session.id === frontId && event.type === 'user/message') listener() }),
      ]
      return () => { for (const off of offs) { try { off() } catch { /* plugin unloading */ } } }
    },
  }
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  /** The only owner of front-window notices, wakes and delivery consumption tracking. */
  readonly bridge: FrontBridge
  /** Periodic read-only observation of stalled, uncovered work; it only appends watchdog flow facts (no recovery in v1). */
  readonly watchdog: Watchdog
  /** Ticket recall v1: concludes completed/merged tickets into Honeykeep long-term memory and retries failed writes. */
  readonly recall: Recall
  /** Speculative read-only preparation (`rb-speculate` v1): KV-only drafts for would-accept ignored Decisions; never wakes the front window. */
  readonly speculate: Speculator
  /** The single control/query implementation shared by the front window tools, HTTP routes and dispatcher tools. */
  readonly taskService: TaskService
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  /** Concrete unified Bilibili outbox sharing this Runtime's Effects/'reply' queue. */
  readonly biliOutbox: BiliOutbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  /** Pinned local-skills allowlist for worker scopes (dsh-doc only); a failed manifest/hash check fails closed. */
  private readonly skillPolicy: SkillPolicy
  /** 后台调度窗口（orchestrator）id，旧称 main Session / masterId。它不是主人的对话窗口。 */
  readonly orchestratorSessionId: string
  /** 唯一面向主人的对话窗口 id（默认空）；只做标记与展示，绝不被 adopt 为调度窗口或 ROUTER_PRESET。 */
  readonly frontSessionId: string
  /** 调度窗口 id 误撞 frontSessionId 时，被拒绝并退回自动生成的可见警告。 */
  readonly frontBackWarning: string | undefined
  /** true: the dispatcher window was explicitly chosen (config/env), so adopting an existing window must not overwrite its model/title/permission. */
  readonly adoptMaster: boolean
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const fallback = `orchestrator-${key(machine.stateDir)}`
      const clean = (value: string | undefined): string => (value ?? '').trim()
      // frontSessionId：显式配置 > 持久化 > ''；仅记录与展示，绝不参与调度窗口选择。
      const frontSessionId = this.frontSessionId = clean(machine.frontSessionId) || clean(store.get(KV.runtime.frontSessionId))
      store.set(KV.runtime.frontSessionId, frontSessionId)
      const choice = pickMasterSessionId({
        fallback,
        configured: machine.orchestratorSessionId,
        stored: store.get(KV.runtime.masterId),
        frontSessionId,
      })
      const orchestratorSessionId = this.orchestratorSessionId = choice.id
      this.adoptMaster = choice.adoptExisting
      if (choice.rejectedFrontId) {
        this.frontBackWarning = `Ignoring dispatcher session id ${choice.rejectedFrontId}: it is frontSessionId, the human-facing conversation window. Keeping the generated dispatcher ${choice.id}.`
        ctx.logger.warn('dsh-superagent: %s', this.frontBackWarning)
      }
      store.set(KV.runtime.masterId, orchestratorSessionId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      // Verify this deployed copy's local-skills tree against the pinned manifest before any worker can see skills.
      this.skillPolicy = new SkillPolicy(pluginRootFromModule(import.meta.url))
      const skillHealth = this.skillPolicy.health()
      board.claim('skills', { state: skillHealth.state, detail: skillHealth.detail, at: now() })
      if (skillHealth.state === 'error') ctx.logger.warn('dsh-superagent worker skills disabled: %s', skillHealth.detail)
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      // The built-in front Source: registered for real (schema/scope/Policy part) but never listed as a configurable Source.
      this.disposers.push(sources.register(frontKind))
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, orchestratorSessionId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link, recallSearch: query => searchTicketRecall(query) }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), orchestratorSessionId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        skillPolicy: this.skillPolicy,
        workerEnvironment: () => setup.workerEnvironment, bindWorkerEnvironment: agent => setup.bindWorkerEnvironment(agent),
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket, agent) : mainTools(this.toolHost, agent) })
      this.bridge = new FrontBridge({
        store, adapter: frontBridgeAdapter(ctx, sessions, this.frontSessionId),
        health: board.claim('front', { state: 'ready', detail: 'Nothing waiting', at: now() }),
        now: () => Date.now(),
        logger: (message, error) => ctx.logger.warn('dsh-superagent front bridge: %s%s', message, error !== undefined ? ` (${String(error)})` : ''),
      })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.watchdog = new Watchdog({
        store, health: board.claim('watchdog', { state: 'starting', detail: 'Watchdog has not observed yet', at: now() }),
        quiescence: ticketIds => this.executor.quiescence(ticketIds),
        configured: () => setup.configured(), closing: () => this.closing(), now: () => Date.now(),
        logger: (message, error) => ctx.logger.warn('dsh-superagent watchdog: %s%s', message, error !== undefined ? ` (${String(error)})` : ''),
      })
      this.recall = new Recall({
        store, health: board.claim('recall', { state: 'starting', detail: 'Recall has not observed yet', at: now() }),
        sink: liveRecallSink(), configured: () => setup.configured(), closing: () => this.closing(), now: () => Date.now(),
        logger: (message, error) => ctx.logger.warn('dsh-superagent recall: %s%s', message, error !== undefined ? ` (${String(error)})` : ''),
      })
      this.speculate = new Speculator({
        store, health: board.claim('speculate', { state: 'starting', detail: 'Speculator has not observed yet', at: now() }),
        runner: prefetchRunner(store), configured: () => setup.configured(), closing: () => this.closing(), now: () => Date.now(),
        logger: (message, error) => ctx.logger.warn('dsh-superagent speculate: %s%s', message, error !== undefined ? ` (${String(error)})` : ''),
      })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(orchestratorSessionId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const biliOutbox = this.biliOutbox = new BiliOutbox({
        store, effects, paused: () => this.paused(),
        config: () => { const instance = sources.instance<BiliConfig>('bili'); return instance?.enabled ? instance.config : undefined },
      })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(), bili: biliOutbox })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, flow: store.flow, questions: store.questions,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repositories?.[0] ?? setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.taskService = new TaskService({ store, engine, settings: this.settings, executor: this.executor,
        configured: () => setup.configured(), requestPass: () => { this.passes.request() } })
      this.sourceDeps = { store, engine, outbox, commands, sources, notifyMain: (name, value, summary) => sessions.notify(name, value, summary), get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, taskService: this.taskService,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, repositories: resolved.repositories ?? [resolved.repository], ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Migration: the built-in front Source's Policy part always allows the fixed owner, even on settings saved before it existed.
    const current = this.store.settings()
    const policySources = withFrontPolicy(current.policy.sources as Record<string, Record<string, unknown>>)
    if (JSON.stringify(policySources) !== JSON.stringify(current.policy.sources)) {
      this.store.saveSettings({ ...current, policy: { ...current.policy, sources: policySources as typeof current.policy.sources } })
    }
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    // The human-facing conversation window keeps its locked preset (e.g. standard); narrow its tool surface at
    // runtime, both for a front Agent that already exists (plugin reload) and for one created/restored later.
    this.disposers.push(installFrontPolicy(this.ctx, this.frontSessionId))
    // Worker skill allowlist: wraps the shared skills registry view for engineer/research scopes only.
    try {
      const skills = (this.ctx as unknown as { get?: (name: string) => unknown }).get?.('skills')
      this.disposers.push(installSkillAllowlist(skills as SkillsRegistryLike | undefined, this.skillPolicy,
        agent => agent === undefined ? undefined : this.sessions.workerRoleOf(agent as Agent)))
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not install the worker skill allowlist: %s', String(error))
    }
    // Narrow Superagent controls for the conversation window only, all thin adapters over the single TaskService.
    this.disposers.push(installFrontControls(this.ctx, this.frontSessionId,
      { taskService: this.taskService, health: () => this.health, speculate: () => this.speculate.status() }))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.orchestratorSessionId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator', { preserveExisting: this.adoptMaster })
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.bridge.start()
    this.watchdog.start()
    this.recall.start()
    this.speculate.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, orchestratorSessionId, frontSessionId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, orchestratorSessionId,
      sessionPersistence: this.ctx.sessionPersistence,
      frontSessionId, ...(this.frontBackWarning ? { frontBackWarning: this.frontBackWarning } : {}), ready, sourceLinks, taskService: this.taskService,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); const bridgeStopping = this.bridge.stop(); const watchdogStopping = this.watchdog.stop()
    const recallStopping = this.recall.stop(); this.stopped.abort()
    const speculateStopping = this.speculate.stop()
    try {
      this.assessor.stop()
      const ids = [this.orchestratorSessionId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), bridgeStopping, watchdogStopping, recallStopping, speculateStopping, ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
