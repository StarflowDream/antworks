/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin, workerEnvironment } from './infra/environment.ts'
import { sameName } from './infra/text.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
// 2026-12-11 改（本地适配，不改上游语义）：原来的正则只收 POSIX 绝对路径 `/…`，
// 在 Windows 上无论写 `C:/…` 还是 `C:\\…` 都会被拒（实测启动即 ValidationError）。
// 现在同时接受盘符路径 `C:/…` 与 UNC `\\\\server\\…`，其余行为不变。
const absolute = (description: string) => s.string().pattern(/^(\/|[A-Za-z]:[\\/]|\\\\)/).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
  // 2026-12-17 本地加：调度窗口（后台值班/orchestrator 会话）的正式配置名。留空 = 自动生成 orchestrator-<hash>。
  // 调度窗口不是主人的对话窗口；改这一个字段需要重启 dsh-superagent（非 volatile）。
  orchestratorSessionId: s.string().pattern(/^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/).default('')
    .description('Session id of the background orchestrator (dispatcher) window. This is not the human-facing chat window; empty keeps the generated orchestrator-<hash>. Restart required.'),
  // 2026-12-15 本地加，2026-12-17 保留为兼容别名：masterSessionId 指调度窗口，不是对话窗口。
  masterSessionId: s.string().pattern(/^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/).default('')
    .description('Deprecated alias of orchestratorSessionId: the background dispatcher window, not the human chat window. Use orchestratorSessionId. Restart required.'),
  // 2026-12-17 本地加：唯一面向主人的对话窗口。只是标记，绝不用于替换调度窗口或接管预设；留空 = 未固定。
  frontSessionId: s.string().pattern(/^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/).default('')
    .description('Session id of the single human-facing conversation window. Never adopted as the orchestrator or given the router preset; empty leaves it unset. Restart required.'),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  /** 后台调度（orchestrator）窗口 id；留空时由 runtime 自动生成 orchestrator-<hash>。 */
  orchestratorSessionId?: string
  /** @deprecated 兼容旧配置的别名，指的是调度窗口而非对话窗口；新配置请用 orchestratorSessionId。 */
  masterSessionId?: string
  /** 唯一面向主人的对话窗口 id；仅是标记，不参与调度窗口选择。 */
  frontSessionId?: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, orchestratorSessionId, masterSessionId, frontSessionId, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  const canonical = (orchestratorSessionId ?? '').trim(), legacy = (masterSessionId ?? '').trim(), front = (frontSessionId ?? '').trim()
  if (canonical && legacy && canonical !== legacy) {
    throw new Error('dsh-superagent configuration sets orchestratorSessionId and its deprecated alias masterSessionId to different ids; keep only orchestratorSessionId')
  }
  const orchestrator = canonical || legacy
  if (front && orchestrator === front) {
    throw new Error(`dsh-superagent frontSessionId (${front}) is the human-facing conversation window and cannot also be the dispatcher window (orchestratorSessionId/masterSessionId); leave the dispatcher unset to keep the generated orchestrator-<hash>`)
  }
  return { stateDir, ...(orchestrator ? { orchestratorSessionId: orchestrator } : {}), ...(legacy && !canonical ? { masterSessionId: legacy } : {}),
    ...(front ? { frontSessionId: front } : {}), promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

const RepositoryField = z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name')
/** One configured repository row; the first row is the primary repository. */
export const GithubRepositorySchema = z.object({ name: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/name') }).strict()
/** Input shape of the GitHub Source account fields; `repository` is the deprecated single-repo alias. */
export const GithubAccountsSchema = z.object({
  repository: RepositoryField.default(''),
  repositories: z.array(GithubRepositorySchema).optional(),
  cli: z.string().trim().default(''),
})
export interface GithubAccounts { repository: string; repositories?: { name: string }[]; cli: string }
/** Returns why a configured repository list is unusable, or undefined when it is valid. */
export function githubRepositoryProblem(value: Pick<GithubAccounts, 'repository' | 'repositories'>): string | undefined {
  const listed = value.repositories
  if (!listed?.length) return undefined
  const names = listed.map(row => row.name)
  for (let index = 0; index < names.length; index++) {
    if (names.findIndex(name => sameName(name, names[index]!)) !== index) return `Duplicate repository: ${names[index]}`
  }
  if (value.repository && !sameName(names[0]!, value.repository)) return `The first repository must be the primary repository ${value.repository}`
  return undefined
}
/** Normalizes a legacy single `repository` into `repositories`; an explicit `repositories` list wins (including an empty list, which clears both). */
export function normalizeGithubAccounts<T extends GithubAccounts>(value: T): Omit<T, 'repositories'> & { repository: string; repositories: { name: string }[] } {
  const repositories = value.repositories !== undefined ? value.repositories : value.repository ? [{ name: value.repository }] : []
  return { ...value, repository: repositories[0]?.name ?? '', repositories }
}
/** Canonical repository names of a normalized or legacy GitHub Source/deployment configuration. */
export const repositoriesOf = (value: { repository?: string; repositories?: readonly { name: string }[] } | undefined): string[] => {
  if (!value) return []
  if (value.repositories !== undefined) return value.repositories.map(row => row.name).filter(Boolean)
  return value.repository ? [value.repository] : []
}
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }

export interface Deployment extends Machine {
  /** Primary repository (kept as an alias for older single-repository readers). */
  repository: string
  /** Every configured repository, in configuration order; repositories[0] is primary (optional only for legacy fixtures). */
  repositories?: string[]
  github: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  const env = workerEnvironment(stateDir, path)
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), env)
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to every configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? '', opts: { localOnly?: boolean } = {}): Promise<Deployment> {
  const { stateDir } = machine
  const raw = GithubAccountsSchema.parse(github ?? {})
  const problem = githubRepositoryProblem(raw)
  if (problem) throw new SetupError('repositoryInvalid', { output: problem })
  const accounts = normalizeGithubAccounts(raw)
  const remotes = accounts.repositories.map(row => row.name)
  // 2026-12-11 本地适配：没有启用的 GitHub Source 时，不要求仓库与 gh CLI。
  // 这台机器只用本地信箱 Source；仓库为空不影响 Eval 与本地执行。
  if (opts.localOnly) return { ...machine, repository: '', repositories: [], github: { cli: '', login: 'dsh-superagent', noreply: 'dsh-superagent@users.noreply.github.com' } }
  if (!remotes.length) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository names returned by GitHub so renamed repositories match incoming notifications.
  const canonical: string[] = []
  for (const remote of remotes) {
    const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
      throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
    }))
    if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
    if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository: access.name })
    if (!canonical.some(name => sameName(name, access.name))) canonical.push(access.name)
  }
  return { ...machine, repository: canonical[0]!, repositories: canonical, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
