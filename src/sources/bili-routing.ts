/**
 * B站私信三元路由（主人 / 阿箸Azure / 其他）与命令风险元数据（v1.5，2026-12-20）。
 *
 * 主人 2026-12-19 深夜决定（M3，2026-12-20 落地）：
 *   - 主人（B站 uid 3461563925137842）与阿箸Azure（uid 326328736）：提醒主窗（notice）+ 一律接单成 ticket，
 *     由 worker 用自然口语回复（不再由 Source 先发模板 ack，避免双回复）；
 *     消息里有命令要执行；有风险的命令先向主人确认一次，确认后才执行。
 *   - 其他人（朋友/陌生人）：也礼貌简短地回（persona 口吻、不透露路径/配置），但不提醒主窗、不执行命令。
 * 本模块只做**纯分类**：把发件人与消息文本变成策略与元数据；不执行命令、不发请求。
 * 命令风险元数据（`commandDetected / commandRisky / commandAllowed / requiresConfirmation /
 * awaitingConfirmation / confirmWith`）随 Trigger/inbox/notice 透传，worker 按 prompts/work.md 的
 * 「B站私信」一节执行：风险命令动手前先经 human_action → attention → superagent_answer 向主人确认一次。
 */

/** 主人 B站 uid。 */
export const BILI_OWNER_UID = '3461563925137842'
/** 阿箸Azure B站 uid（与主人同级的可信发件人）。 */
export const BILI_AZURE_UID = '326328736'

export interface BiliRouteConfig {
  ownerUid: string
  trustedUids: readonly string[]
}

export type BiliSenderKind = 'owner' | 'azure' | 'trusted' | 'other'

export interface BiliDmRoutePolicy {
  sender: BiliSenderKind
  /** Display label for notices / inbox items. */
  label: string
  /** Send a durable notice to the main conversation window. */
  notice: boolean
  /**
   * Enqueue a short deterministic auto-reply through the unified Bili Outbox.
   * M3: false for owner/Azure/trusted — their reply is the accepted ticket's acknowledgement and the worker's
   * natural-language reply (a canned Source ack would be a second, template-flavoured reply to the same message).
   */
  autoReply: boolean
  /** Whether commands in this sender's message may ever execute. */
  commands: 'allow' | 'deny'
  /** Risky commands require one confirmation from the owner before execution. */
  confirmRisky: boolean
  /** Whom to ask for that confirmation (`owner`), or null when confirmation does not apply. */
  confirmWith: 'owner' | null
}

export interface BiliCommandInfo {
  detected: boolean
  risky: boolean
  /** Same as route.commands === 'allow' && detected. */
  allowed: boolean
  /** Trusted sender + command detected + risky: ask the owner once before executing. */
  requiresConfirmation: boolean
  /** Execution must wait until that confirmation arrives. */
  awaitingConfirmation: boolean
  confirmWith: 'owner' | null
}

/** Classify a DM sender: owner uid, Azure uid, another configured trusted uid, or everyone else. */
export function classifyBiliSender(uid: string, config: BiliRouteConfig): BiliSenderKind {
  const id = String(uid ?? '').trim()
  if (id && id === config.ownerUid) return 'owner'
  if (id && id === BILI_AZURE_UID) return 'azure'
  if (id && config.trustedUids.includes(id)) return 'trusted'
  return 'other'
}

/** Routing policy for a DM sender (see the 2026-12-19 owner decision; M3 removes the trusted template ack). */
export function routeBiliDm(uid: string, config: BiliRouteConfig): BiliDmRoutePolicy {
  const sender = classifyBiliSender(uid, config)
  if (sender === 'other') {
    return { sender, label: '其他人', notice: false, autoReply: true, commands: 'deny', confirmRisky: false, confirmWith: null }
  }
  const label = sender === 'owner' ? '主人' : sender === 'azure' ? '阿箸Azure' : '可信联系人'
  return { sender, label, notice: true, autoReply: false, commands: 'allow', confirmRisky: true, confirmWith: 'owner' }
}

/** Local, deliberately conservative risk keywords. Advisory metadata only; anything uncertain should be treated as risky by an executor. */
const RISKY_PATTERN = /(删除|删掉|删了|清空|格式化|覆盖|清掉|\brm\b|\bdel\b|\brmdir\b|改掉|修改|改一下|改配置|写入|写文件|重启|关机|杀掉|\bkill\b|结束进程|安装|卸载|发布|群发|发送|转账|支付|下单|购买|改密码|提权|\bsudo\b|执行|运行|脚本|\bpush\b|\bdeploy\b|部署|提交|发视频|发动态|回评|回私信|文件|配置)/i

/** Requests/imperatives that read as a command rather than chit-chat. Heuristic; used only to flag metadata. */
const COMMAND_PATTERN = /(帮我|帮忙|麻烦|请你|请帮|你去|给我|你来|赶紧|立刻|马上|能不能|可不可以|可以帮|去把|把.+(删|改|发|写|跑|打开|关|重启|查|看|找|搜|回|整理|总结|更新|创建|安装|部署|提交|处理))|(查一下|看一下|改一下|删掉|删除|重启|执行一下|运行一下|部署一下|回评|回私信|发视频|发动态|回复一下|处理一下|设置一下|整理一下|总结一下|关掉|启动|打开)/

export function detectBiliCommand(text: string): { detected: boolean; risky: boolean } {
  const value = String(text ?? '').trim()
  if (!value) return { detected: false, risky: false }
  const detected = COMMAND_PATTERN.test(value)
  const risky = detected && RISKY_PATTERN.test(value)
  return { detected, risky }
}

/** Combine route policy with command detection into the metadata propagated on Triggers/inbox/notices. */
export function analyzeBiliCommand(text: string, route: BiliDmRoutePolicy): BiliCommandInfo {
  const { detected, risky } = detectBiliCommand(text)
  const allowed = route.commands === 'allow' && detected
  const requiresConfirmation = allowed && risky && route.confirmRisky
  return {
    detected, risky, allowed, requiresConfirmation,
    awaitingConfirmation: requiresConfirmation,
    confirmWith: requiresConfirmation ? route.confirmWith : null,
  }
}

/**
 * Short, bounded persona acknowledgement for the unified Outbox — the deterministic auto-reply line for `other`
 * senders only (M3): colloquial, one or two short clauses, never mentions paths, config, tools, credentials or
 * system internals. Owner/Azure/trusted replies come from the accepted ticket's worker instead; the trusted
 * branches below remain as a fallback should a caller re-enable `autoReply` for them.
 */
export function composeBiliAutoReply(text: string, route: BiliDmRoutePolicy, command: BiliCommandInfo): string {
  if (route.commands === 'allow' && command.detected && command.requiresConfirmation) {
    return '收到，这个有一点风险，我先跟主人确认一下再动。'
  }
  if (route.commands === 'allow' && command.detected) return '收到，我看看～'
  const value = String(text ?? '').trim()
  if (route.sender === 'other') {
    if (/在吗|在不在|在么|你好|嗨|hi|hello/i.test(value)) return '你好呀～'
    if (/谢谢|感谢/.test(value)) return '不客气～'
    return '看到啦～'
  }
  if (/在吗|在不在|在么/.test(value)) return '在的～'
  if (/你好|嗨|hi|hello/i.test(value)) return '嗨～'
  if (/谢谢|感谢/.test(value)) return '不客气～'
  return '看到啦，我回你～'
}
