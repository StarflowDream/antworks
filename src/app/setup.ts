/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, repositoriesOf, resolveDeployment, resolveFeishuBot, workerProbe, type Deployment, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, scopeWorkerShell, verifyEnvironment, withoutDirectory, workerBin, workerEnvironment as workerEnvironmentOf, writeEnvironment }
  from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => {
    const config = settings.sources[id]?.config as { repository?: string; repositories?: { name: string }[] } | undefined
    // Legacy single-repository and normalized repository-row configs describe the same setup when their lists match.
    if (id === 'github' && key === 'repositories') return JSON.stringify(repositoriesOf(config))
    if (id === 'github' && key === 'repository') return repositoriesOf(config)[0] ?? ''
    return config?.[key as keyof typeof config] ?? ''
  })))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  private warnedUnscopedShell = false
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  /** Environment overrides worker shells and antworks' own worker command subprocesses run with. */
  get workerEnvironment(): Record<string, string | undefined> { return workerEnvironmentOf(this.host.machine.stateDir, this.path) }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const check = block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : resolveDeployment(machine, settings.sources.github?.config, this.probe())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  /**
   * Binds the worker environment to `agent`'s preset-scoped shell executor on DSH hosts that expose
   * `agentPresets.serviceFor` (0.3.0-rc.3 and later): each spec that worker's shell resolves during a worker tool
   * call carries the overlay, and `process.env` stays untouched. Hosts without that seam, by contrast, receive the
   * legacy process-wide environment here so workers still run isolated; `restore()` reverts it on stop.
   * @returns whether the worker environment was bound to a preset-scoped shell executor.
   */
  bindWorkerEnvironment(agent: unknown): boolean {
    const presets = (this.host.context as unknown as { get(name: string): unknown }).get('agentPresets') as
      { serviceFor?: (agent: unknown, name: string) => unknown } | undefined
    if (presets === undefined || typeof presets.serviceFor !== 'function') {
      this.applyLegacyEnvironment()
      return false
    }
    if (scopeWorkerShell(presets.serviceFor(agent, 'shell'))) return true
    if (!this.warnedUnscopedShell) {
      this.warnedUnscopedShell = true
      this.host.context.logger.warn('dsh-superagent could not find the preset-scoped shell executor; worker commands keep the host environment')
    }
    return false
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    const localOnly = settings.sources.github?.enabled !== true
    const deployment = await resolveDeployment(machine, settings.sources.github?.config, probe, undefined, { localOnly })
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
  /** Applies the legacy process-wide worker environment once, for hosts without a preset-scoped shell executor. */
  private applyLegacyEnvironment(): void {
    if (this.restoreEnvironment) return
    this.restoreEnvironment = applyEnvironment(this.variables, this.host.machine.stateDir, this.path)
  }
}
