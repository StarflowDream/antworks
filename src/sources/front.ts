/**
 * The internal `front` Source: the only Source the conversation window's `superagent_submit` uses to start new work.
 * It is a real SourceKind (schema, scope and a Policy part) with a fixed owner actor and its own per-request owner
 * thread; it has no Channel, no outbox receipts and no polling loop, and is never shown as a configurable Source.
 */
import { z } from 'zod'
import { AllowedSchema } from '../policy.ts'
import type { ActorRef, Trigger } from '../core/index.ts'
import type { SourceKind } from './kind.ts'

/** Stable kind/id of the internal front Source. */
export const FRONT_SOURCE = 'front'
/** The fixed owner identity on the front Source; it is never mapped to an actor on another Source. */
export const FRONT_OWNER_ID = 'owner'
/** Prefix of the per-request owner thread (`<prefix><request_id>`); a new submit never joins an existing ticket's thread. */
export const FRONT_THREAD_PREFIX = 'owner:'
/** The fixed owner actor a front Trigger carries. */
export const frontOwner: ActorRef = { source: FRONT_SOURCE, id: FRONT_OWNER_ID }
/** The Policy entry that lets the fixed owner submit through the front Source. */
export const FRONT_OWNER_ENTRY = { id: FRONT_OWNER_ID, name: 'Owner' } as const

/** The front Source's part of the Policy: only `allowed`, validated like any other Source's part. */
const FrontPolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]) }).strict()
type FrontPolicy = { allowed: { id: string; name?: string }[] } & Record<string, unknown>

/** The SourceKind registered in every Runtime: no channel, no polling, no thread context reader. */
export const frontKind: SourceKind<Record<string, never>> = {
  kind: FRONT_SOURCE,
  internal: true,
  title: { zh: '前台对话窗', en: 'Conversation window' },
  description: { zh: '主人在前台对话窗提交的任务请求；内部来源，没有外部渠道，不轮询也不发外部回复。',
    en: 'Task requests the owner submits from the conversation window; an internal Source with no external channel, polling or outbound replies.' },
  schema: z.object({}).strict(),
  fields: [],
  health: [],
  scope: () => ({ listened: true, observed: false }),
  policy: {
    schema: FrontPolicySchema,
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的窗口/人', en: 'Who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '名字', en: 'Name' } }, { key: 'name', type: 'text', label: { zh: '备注', en: 'Note' }, optional: true }] },
    ],
    explicit: {
      zh: '前台对话窗里的固定主人身份直接提交的请求（addressed=direct）是明确的请求。',
      en: 'A request the fixed owner identity submits from the conversation window (addressed=direct) is explicit.',
    },
  },
}

/**
 * Returns `sources` with the built-in `front` Policy part present and its fixed owner allowed. Existing entries are
 * kept; the owner is prepended when missing. Used by the Runtime migration and by `Settings.save('policy', …)` so a
 * saved Policy never drops the internal Source's allow rule.
 */
export function withFrontPolicy<T extends Record<string, unknown>>(sources: T): T & Record<string, unknown> {
  const existing = (sources[FRONT_SOURCE] ?? {}) as Record<string, unknown>
  const allowed = Array.isArray(existing.allowed) ? existing.allowed as { id?: unknown }[] : []
  const hasOwner = allowed.some(entry => !!entry && typeof entry === 'object' && (entry as { id?: unknown }).id === FRONT_OWNER_ID)
  const part: FrontPolicy = { ...existing, allowed: hasOwner ? allowed as FrontPolicy['allowed'] : [FRONT_OWNER_ENTRY, ...allowed as FrontPolicy['allowed']] }
  return { ...sources, [FRONT_SOURCE]: part }
}

/** The deterministic Trigger id of a front submit request; repeated requests with the same id are the same Trigger. */
export const frontTriggerId = (requestId: string): string => `${FRONT_SOURCE}:${requestId}`
/** The deterministic internal owner thread of a front submit request. */
export const frontThreadId = (requestId: string): string => `${FRONT_THREAD_PREFIX}${requestId}`

/**
 * Builds the internal front Trigger of one submit: fixed owner actor, `addressed: 'direct'`, a per-request owner
 * thread, no Channel. `id` derives from the request id so a replayed submit is the same Trigger.
 */
export function frontTrigger(requestId: string, text: string, at: string): Trigger {
  return {
    id: frontTriggerId(requestId), source: FRONT_SOURCE, threads: [{ source: FRONT_SOURCE, id: frontThreadId(requestId) }],
    actor: { ...frontOwner }, human: true, addressed: 'direct', at, text, meta: { request_id: requestId },
  }
}
