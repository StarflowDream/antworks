/** 选择 superagent 的调度员（main Session）id。
 * 2026-12-15 加：允许主人指定任意一个已有窗口（session id）当调度员；不指定时沿用旧行为（自动生成 orchestrator-<hash> 或持久化的 masterId）。
 * 优先级：显式配置 masterSessionId > 环境变量 DSH_SUPERAGENT_MASTER_SESSION_ID > 持久化的 masterId > 自动生成。
 */
export interface MasterChoice {
  id: string
  /** true 表示这个 id 不是自动生成的主会话，应尽量保留已有窗口的标题、模型与权限。 */
  adoptExisting: boolean
}

export function pickMasterSessionId(input: {
  fallback: string
  configured?: string
  env?: string
  stored?: string
}): MasterChoice {
  const clean = (value: string | undefined): string => (value ?? '').trim()
  const explicit = clean(input.configured) || clean(input.env)
  const stored = clean(input.stored)
  const id = explicit || stored || input.fallback
  const adoptExisting = explicit ? explicit !== input.fallback : !!stored && stored !== input.fallback
  return { id, adoptExisting }
}
