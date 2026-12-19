/**
 * Single role/tool/permission matrix for the Superagent two-layer architecture (P4a).
 *
 * Every runtime policy (front deny mask, worker work-only mask, router allow mask, CUA decision, skill access)
 * derives from this module so a role change cannot silently drift between tools, prompts and docs.
 * `cua` says who *offers/permits* the host CUA tool; the per-application approval gate itself always belongs to
 * the host `dsh-cua` plugin's own `userQuestions` flow, never to a local approval guard.
 */
export type RoleKey = 'front' | 'orchestrator' | 'engineer' | 'research' | 'front-subagent' | 'worker-subagent'
export type CuaPolicy = 'host-per-application-approval' | 'not-offered-and-guard-denied'
export type SkillPolicyKind = 'personal' | 'orchestrator-none' | 'approved-local-allowlist' | 'none'

/** Host CUA registers this single root tool on the Agent's own layer. */
export const CUA_TOOL = 'cua_run_code'
/** What the hidden router is told when it tries to call host CUA: a role difference, never a global CUA ban. */
export const CUA_DENIED = 'CUA is not available in the hidden router session'
/** Host CUA's system-prompt section; only the hidden router withholds its guidance. */
export const CUA_PROMPT_SECTION = 'computer-use:dsh-cua'

/** Approved local skills an engineer worker may discover, load and receive through catalogue injection. */
export const APPROVED_WORKER_SKILLS = ['dsh-doc'] as const
/** Explicitly never granted to background workers, even if installed in a host/user/default root. */
export const WORKER_DENIED_SKILLS = ['dsh-upgrade-plugin'] as const

/** Read-only host MCP-style lookups an engineer worker keeps besides its work tools. */
export const WORKER_READONLY_MCP_TOOLS = ['memory_project', 'memory_search', 'memory_read',
  'bili_status', 'bili_search', 'bili_comments', 'bili_subtitle', 'bili_frames', 'bili_cover', 'bili_whoami'] as const
const READONLY = new Set<string>(WORKER_READONLY_MCP_TOOLS)

/**
 * The work tools an Executor Session keeps when offered by its preset or host: files, search, shell/jobs, web,
 * skills (allowlisted by `src/local/roles/skills.ts`), todo, subagents, host CUA and the 10 read-only lookups.
 * Anything else the profile registers globally is masked for workers. `todo_write` is kept here; the rc.4 host
 * `<tool-todo>` regression is fixed in the preset config by explicitly supplying `reminder: { enabled: false }`.
 */
export const WORK_TOOLS: readonly string[] = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh',
  'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write', 'subagent',
  'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent', CUA_TOOL, ...WORKER_READONLY_MCP_TOOLS]

/** The read-only DSH tools the hidden orchestrator keeps (`dsh-tool-fs` is mounted with write/edit false). */
export const ROUTER_TOOLS = ['read', 'read_image'] as const

/** The eight narrow Superagent control tools the front window gets instead of the official orchestrator_* set. */
export const FRONT_SUPERAGENT_TOOLS = ['superagent_submit', 'superagent_status', 'superagent_inbox', 'superagent_stop',
  'superagent_stop_all', 'superagent_pause', 'superagent_answer', 'superagent_retry'] as const
/** Front controls whose execution asks the owner first (TaskService/owner approval); submit/pause do not. */
export const FRONT_CONFIRMED_SUPERAGENT_TOOLS = ['superagent_stop', 'superagent_stop_all', 'superagent_retry', 'superagent_answer'] as const
/** Official orchestrator_* administration tools the front window never gets. */
export const FRONT_FORBIDDEN_ORCHESTRATOR_TOOLS = ['orchestrator_route', 'orchestrator_eval', 'orchestrator_eval_read',
  'orchestrator_eval_decide', 'orchestrator_reply', 'orchestrator_trigger_requeue', 'orchestrator_settings_save',
  'orchestrator_prompts_save', 'orchestrator_policy_sync', 'orchestrator_thread_unsubscribe', 'orchestrator_ticket_note',
  'orchestrator_ticket_retry', 'orchestrator_ticket_request_status'] as const

/**
 * The front (conversation) window's personal tool whitelist: files, commands, subagents and interaction, goals and
 * the plan, the narrow Superagent controls, memory, research/history, the Bilibili watch, self-checks, scheduling
 * reads, `skill` for personal skills, and host CUA. ComfyUI, estate, audio, image generation, screen reading,
 * workflows, task boards, terminals, doublecheck, document tools and schedule writes stay outside it.
 */
export const FRONT_ALLOWED_TOOLS: readonly string[] = [
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'pwsh', 'job_list', 'job_output', 'job_kill',
  CUA_TOOL,
  'subagent', 'subagent_fork', 'list_agents', 'list_subagent_models', 'send_message', 'wait_agent', 'ask_user_question', 'present',
  'get_goal', 'update_goal', 'create_goal', 'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply', 'context_compact',
  ...FRONT_SUPERAGENT_TOOLS,
  'memory_project', 'memory_search', 'memory_read', 'memory_remember', 'memory_update', 'memory_archive', 'memory_feedback',
  'web_search', 'web_fetch', 'github_search', 'github_get', 'history_list', 'history_read', 'history_search',
  'bili_status', 'bili_config', 'bili_search', 'bili_comments', 'bili_subtitle', 'bili_frames', 'bili_cover', 'bili_whoami',
  'plugin_manager', 'cordis_inspect', 'skill', 'schedule_list', 'schedule_view',
]

/** Explicit second-guard denylist for `tool-skill.excludedSkills`. It is NOT the allowlist. */
export const WORKER_SKILL_EXCLUDED_SECOND_GUARD = ['archify', 'browser-skill', 'comfyui-admin-ops', 'comfyui-canvas-ops',
  'comfyui-dev-ops', 'comfyui-video-audio-ops', 'computer-use', 'dsh-badge', 'dsh-market-install-card', 'grill-requirements',
  'inspector-trace', 'office', 'official-plugins', 'personalized-pages', ...WORKER_DENIED_SKILLS] as const

export interface RoleRow {
  readonly role: RoleKey
  readonly preset: 'standard' | 'dsh-superagent-router' | 'dsh-superagent-worker' | 'dsh-superagent-researcher' | 'inherits'
  /** Tools the role is allowed to hold; for workers the preset offer is intersected with WORK_TOOLS by workOnly. */
  readonly tools: 'front-whitelist' | 'router-readonly' | 'work-tools' | 'research-readonly' | 'inherits' | 'worker-limits'
  readonly skills: SkillPolicyKind
  readonly cua: CuaPolicy
  readonly notes: string
}

/** The frozen P4a role matrix (design §5). Tests and runtime derive their expectations from this table. */
export const ROLE_MATRIX: Readonly<Record<RoleKey, RoleRow>> = {
  front: {
    role: 'front', preset: 'standard', tools: 'front-whitelist', skills: 'personal',
    cua: 'host-per-application-approval',
    notes: 'Personal whitelist + cua_run_code + 8 superagent_*; no official orchestrator_* management tools; no local CUA guard or prompt hiding.',
  },
  orchestrator: {
    role: 'orchestrator', preset: 'dsh-superagent-router', tools: 'router-readonly', skills: 'orchestrator-none',
    cua: 'not-offered-and-guard-denied',
    notes: 'Hidden dispatcher: read/read_image + 14 orchestrator_* + read/read_image only; no shell/jobs/skills; CUA not offered and guard-denied.',
  },
  engineer: {
    role: 'engineer', preset: 'dsh-superagent-worker', tools: 'work-tools', skills: 'approved-local-allowlist',
    cua: 'host-per-application-approval',
    notes: 'WORK_TOOLS ∩ preset offers; approved local skill allowlist (dsh-doc only); host CUA approval; todo_write expected in header.',
  },
  research: {
    role: 'research', preset: 'dsh-superagent-researcher', tools: 'research-readonly', skills: 'none',
    cua: 'host-per-application-approval',
    notes: 'Read-only files/search/web/todo + host CUA; no shell/jobs/subagent/skill tool or skill provider; zero skills.',
  },
  'front-subagent': {
    role: 'front-subagent', preset: 'standard', tools: 'inherits', skills: 'personal',
    cua: 'host-per-application-approval',
    notes: 'Front child runs under standard; no local CUA-lineage guard (design: host per-application approval decides).',
  },
  'worker-subagent': {
    role: 'worker-subagent', preset: 'standard', tools: 'worker-limits', skills: 'approved-local-allowlist',
    cua: 'host-per-application-approval',
    notes: 'Worker-tree child: workOnly mask + ticket-liveness guard + worker skill lineage filter; host CUA kept.',
  },
}

/** Whether the role gets host CUA at all (still subject to host CUA per-application approval). */
export const cuaOffered = (role: RoleKey): boolean => ROLE_MATRIX[role].cua !== 'not-offered-and-guard-denied'
/** Whether the role may receive a skill by name; only the approved worker allowlist roles allow `dsh-doc`. */
export const skillAllowedForRole = (role: RoleKey, name: string): boolean => {
  const kind = ROLE_MATRIX[role].skills
  if (kind === 'approved-local-allowlist') return (APPROVED_WORKER_SKILLS as readonly string[]).includes(name)
    && !(WORKER_DENIED_SKILLS as readonly string[]).includes(name)
  // Front and its subagents keep the host's personal skill catalogue; the policy only governs worker scopes.
  return kind === 'personal'
}
export const isWorkerRole = (role: RoleKey): boolean => role === 'engineer' || role === 'research' || role === 'worker-subagent'
export const isReadOnlyMcpTool = (name: string): boolean => READONLY.has(name)
