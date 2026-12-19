/**
 * Runtime tool policy for the human-facing conversation window (front Session): the one Agent DSH cannot narrow by
 * preset because an already-started Session is locked to the preset it began with (`standard`). Only the tools its
 * conversation runs on stay visible; host CUA's own-layer tool is denied by a monotonic guard because `restrict`
 * never masks an Agent's own registrations. Its unusable host CUA system-prompt section is withdrawn for this Agent.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CUA_TOOL, hideCuaPrompt } from './sessions.ts'

/**
 * The tools the conversation window keeps: files and commands, subagents and interaction, goals and the plan, memory,
 * research and history, the Bilibili watch, the narrow Superagent controls, and self-checks and schedules. Everything else the profile offers
 * (ComfyUI, estate, audio, image generation/upscaling, screen reading, workflows, task boards, terminals, doublecheck,
 * documents, and schedule creation/editing) is denied for this Session only.
 */
export const FRONT_ALLOWED_TOOLS: readonly string[] = [
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'pwsh', 'job_list', 'job_output', 'job_kill',
  'subagent', 'subagent_fork', 'list_agents', 'list_subagent_models', 'send_message', 'wait_agent', 'ask_user_question', 'present',
  'get_goal', 'update_goal', 'create_goal', 'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply', 'context_compact',
  'superagent_status', 'superagent_stop', 'superagent_stop_all', 'superagent_pause', 'superagent_answer',
  'memory_project', 'memory_search', 'memory_read', 'memory_remember', 'memory_update', 'memory_archive', 'memory_feedback',
  'web_search', 'web_fetch', 'github_search', 'github_get', 'history_list', 'history_read', 'history_search',
  'bili_status', 'bili_config', 'bili_search', 'bili_comments', 'bili_subtitle', 'bili_frames', 'bili_cover', 'bili_whoami',
  'plugin_manager', 'cordis_inspect', 'skill', 'schedule_list', 'schedule_view',
]

/** Why a front-window CUA call is refused: CUA runs in the Agent's own tool layer, which `restrict` never masks. */
export const FRONT_CUA_DENIED = 'CUA is not available in the conversation window; delegate computer-use work to a Superagent worker'

const ALLOWED = new Set(FRONT_ALLOWED_TOOLS)
/** The reserved PTC program entry is not a restrictable tool: naming it in a mask throws, and it is never a target. */
const PTC_TRANSPORT = 'run_code'

/** Process-wide (shared across plugin copies): each Agent mapped to the disposer of the policy left on it. */
const FRONT_POLICY = Symbol.for('dsh-superagent.front-policy')
type FrontPolicies = WeakMap<object, () => void>
function frontPolicies(): FrontPolicies {
  const global = globalThis as unknown as Record<symbol, FrontPolicies | undefined>
  return global[FRONT_POLICY] ??= new WeakMap()
}

interface ToolEntry { readonly name: string }
/** The parts of DSH's per-Agent ToolsService this policy uses; the installed peer typings predate `getAll`. */
interface FrontTools {
  getAll?(scope?: unknown): readonly ToolEntry[]
  schemas?(scope?: unknown): readonly ToolEntry[]
  get(name: string, scope?: unknown): unknown
  restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void
  guard(guard: (execution?: { name?: string }) => string | undefined): () => void
}

interface ActiveFront { agent: Agent; sync: () => void; dispose: () => void }

/**
 * Installs the conversation window's tool whitelist for `frontSessionId`: now for an existing front Agent and on every
 * later `agent/created` for that Session id. A deny mask is computed from the tools the Agent actually sees
 * (`getAll(agent)`, or `schemas(agent)` on hosts without it): every visible name outside `FRONT_ALLOWED_TOOLS` is
 * denied, so a tool that is not offered yet is never named by an allow list and a whitelisted tool that arrives later
 * stays visible. The mask refreshes on `tools/change` and when the Agent starts a turn, because a per-Agent tool
 * registry can change availability without that event. It never addresses worker or router Agents; their own masks and
 * guards are left untouched. Re-installing on the same Agent (a repeated `agent/created`, or a reload overlapping the
 * previous plugin copy) first disposes what is already there, so restrictions never stack. It also hides host CUA's
 * `computer-use:dsh-cua` prompt section for this Agent only, through the same per-scope assembly hook, and restores it
 * with the rest of the policy.
 *
 * @param ctx the host context whose `agents` service and events are observed
 * @param frontSessionId `Runtime.frontSessionId`; an empty value disables the policy
 * @returns an idempotent disposer that removes the listeners, mask, CUA guard and prompt override this call installed
 */
export function installFrontPolicy(ctx: Context, frontSessionId: string): () => void {
  if (frontSessionId === '') return () => {}
  let active: ActiveFront | undefined

  const release = (): void => {
    const current = active
    active = undefined
    if (current === undefined) return
    current.dispose()
  }

  const install = (agent: Agent): void => {
    if (agent.id !== frontSessionId) return
    release()
    // Another plugin copy (an overlapping reload) may have left a mask/guard on this Agent in the process-wide map;
    // dispose it before reading the visible tools, or the new deny list would be computed through the old mask and
    // hide only what the old one missed, lifting the rest once the old copy stops.
    const policies = frontPolicies()
    const previous = policies.get(agent)
    if (previous !== undefined) {
      policies.delete(agent)
      try { previous() } catch { /* an earlier plugin copy may already have released its scope */ }
    }
    const tools = agent.ctx.tools as unknown as FrontTools
    let restoreMask: (() => void) | undefined
    let restoreGuard: (() => void) | undefined
    let restorePrompt: (() => void) | undefined
    let denied: string[] = []
    let syncing = false
    let disposed = false

    const sync = (): void => {
      if (syncing || disposed) return
      syncing = true
      try {
        let visible: string[] | undefined
        try {
          if (typeof tools.getAll === 'function') visible = tools.getAll(agent).map(tool => tool.name)
          else if (typeof tools.schemas === 'function') visible = tools.schemas(agent).map(tool => tool.name)
        } catch { return }
        if (visible === undefined) {
          // An older host with neither enumeration: keep only the whitelist tools it can already resolve.
          if (restoreMask !== undefined) return
          const allow = FRONT_ALLOWED_TOOLS.filter(name => tools.get(name, agent) !== undefined)
          if (allow.length === 0) return
          try { restoreMask = tools.restrict({ allow }) } catch { /* retried on the next signal */ }
          return
        }
        const next = [...new Set([...denied, ...visible.filter(name => name !== PTC_TRANSPORT && !ALLOWED.has(name))])]
        if (next.length === denied.length) return
        const previousMask = restoreMask
        previousMask?.()
        restoreMask = undefined
        try {
          restoreMask = tools.restrict({ deny: next })
          denied = next
        } catch {
          // A concurrent registry change can reject the new mask; keep the previous one and retry on the next signal.
          if (previousMask !== undefined) { try { restoreMask = tools.restrict({ deny: denied }) } catch { /* the CUA guard still applies */ } }
        }
      } finally { syncing = false }
    }

    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (active?.dispose === dispose) active = undefined
      if (policies.get(agent) === dispose) policies.delete(agent)
      const mask = restoreMask, guard = restoreGuard, prompt = restorePrompt
      restoreMask = undefined
      restoreGuard = undefined
      restorePrompt = undefined
      try { mask?.() } catch (error) { ctx.logger.warn('dsh-superagent could not release the conversation-window tool mask: %s', String(error)) }
      try { guard?.() } catch (error) { ctx.logger.warn('dsh-superagent could not release the conversation-window CUA guard: %s', String(error)) }
      try { prompt?.() } catch (error) { ctx.logger.warn('dsh-superagent could not release the conversation-window CUA prompt override: %s', String(error)) }
    }

    try {
      restoreGuard = tools.guard(execution => execution?.name === CUA_TOOL ? FRONT_CUA_DENIED : undefined)
    } catch (error) {
      ctx.logger.warn('dsh-superagent could not install the conversation-window CUA guard: %s', String(error))
    }
    try {
      restorePrompt = hideCuaPrompt(agent)
    } catch (error) {
      ctx.logger.warn('dsh-superagent could not hide CUA guidance in the conversation window: %s', String(error))
    }
    active = { agent, sync, dispose }
    policies.set(agent, dispose)
    sync()
  }

  const off = [
    ctx.on('agent/created', ({ agent }) => { if (agent.id === frontSessionId) install(agent) }),
    ctx.on('agent/disposed', ({ agent }) => { if (active?.agent === agent) release() }),
    ctx.on('tools/change', () => { active?.sync() }),
    ctx.on('agent/status', ({ agent, status }) => { if (status === 'running' && active?.agent === agent) active.sync() }),
  ]
  const existing = ctx.agents.get(frontSessionId as SessionId)
  if (existing !== undefined) install(existing)

  return () => {
    for (const dispose of off) { try { dispose() } catch { /* plugin unloading: the context drops its listeners anyway */ } }
    release()
  }
}
