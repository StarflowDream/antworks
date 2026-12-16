/**
 * 选择 superagent 的调度窗口（后台 orchestrator / dispatcher，旧称 main Session）id。
 * 2026-12-15 加：允许指定一个已有窗口（session id）当调度窗口；不指定时沿用旧行为（自动生成 orchestrator-<hash> 或持久化的 masterId）。
 * 优先级：显式配置 orchestratorSessionId（兼容旧别名 masterSessionId）> 环境变量 DSH_SUPERAGENT_MASTER_SESSION_ID > 持久化的 masterId > 自动生成。
 * frontSessionId 是唯一面向主人的对话窗口：它绝不能被选为调度窗口，也绝不能被 adopt 成 ROUTER_PRESET。
 */
export interface MasterChoice {
  id: string
  /** true 表示这个 id 不是自动生成的调度窗口，应尽量保留已有窗口的标题、模型与权限。 */
  adoptExisting: boolean
  /** 当配置/环境/持久化的调度 id 撞上 frontSessionId 时，该 id 被拒绝并退回自动生成；由 runtime 显示警告。 */
  rejectedFrontId?: string
}

export function pickMasterSessionId(input: {
  fallback: string
  configured?: string
  env?: string
  stored?: string
  frontSessionId?: string
}): MasterChoice {
  const clean = (value: string | undefined): string => (value ?? '').trim()
  const explicit = clean(input.configured) || clean(input.env)
  const stored = clean(input.stored)
  const front = clean(input.frontSessionId)
  const id = explicit || stored || input.fallback
  if (front && id === front) return { id: input.fallback, adoptExisting: false, rejectedFrontId: front }
  const adoptExisting = explicit ? explicit !== input.fallback : !!stored && stored !== input.fallback
  return { id, adoptExisting }
}
