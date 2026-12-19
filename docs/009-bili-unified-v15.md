# 009 · B站统一 v1.5：单一 `bili` SourceKind + 单一 Bili Outbox（第一阶段）

> 日期：2026-12-20（Asia/Shanghai）。分支：`refactor/superagent-two-layer-20261219`。
> 依据：审计 `tmp/rb-bili-unify-audit-20261219.md` §3–§4、主人 2026-12-19 深夜决定、lead 派单 `rb-bili-dev`。
> 状态：**本地代码 + 测试落地；未部署、未切 live、未改 profile / DB / 计划任务**。模块与测试清单见 [007-architecture.md](007-architecture.md)。

## 1. 单一 `bili` SourceKind 数据模型

- 代码：`src/sources/bili.ts`（插件入口 `dsh-superagent/bili-watch`，`package.json` 导出 `./bili-watch`，`tsdown.config.ts` 入口）。`cordis.patch.yml` 新增 `dsh-superagent-bili` 启用；旧 `dsh-superagent-bili-comments` / `dsh-superagent-bili-dm` 保留为 `disabled: true` 的兼容入口，不再作为运行路径。
- 一个 SourceKind `bili`，两个 channel：`comment`（`comment:<bv>:<rpid>`）与 `dm`（`dm:<uid>:<msg_key>`）。Trigger id 仍走 `key('bili', <event>)`；Thread key 为 `bili:comment:<bv>:<rpid>` / `bili:dm:<uid>`，`channel.thread` 与 `threadKey(threads[0])` 一致；channel address 带 `kind` 判别（`comment`/`dm`）。
- 单一 poll loop：`pollBiliOnce` 每次按 `bili:polledAt:comment` / `bili:polledAt:dm` 与各自间隔（默认评论 1800s、私信 60s）判断 due，最早到期者先跑；`runBiliLoop` 只有这一个循环，health 条目 `bili`。`pollBiliOnce` 不依赖真实时钟（`deps.now` 可注入）。
- 单一凭据：`resolveCredentialFile`：配置 `credentialFile` > `ANTWORKS_BILI_CREDENTIAL` > `~/.dsh/bili-duty/bili_credential.json`（旧 `~/.dsh/antworks/bili_credential.json` 仅旧模块兼容）。`bili-api.ts` 的 `loadCredential`/`resolveCredentialFile` 是唯一读取入口，日志/错误不输出 cookie。
- 单一状态：全部在 `bili:*` 命名空间：
  - `bili:seen:<event>` 去重；`bili:seeded:<channel>` 首轮只种不见；
  - `bili:cursor:dm:<uid>` 私信 lastTs 游标；`bili:polledAt:<channel>` 调度；
  - `bili:inbox:<uid>:<msg_key>` 私信归档/主人收件项；`bili:notice:<uid>:<msg_key>` 通知幂等标记；
  - `bili:cooldown`、`bili:quota:<day>:<bucket>`、`bili:rate` 见 §3。
- 迁移：首次轮询自动把旧 KV `bili-comments:seen:*` / `bili-dm:seen:*` 复制进 `bili:seen:comment:*` / `bili:seen:dm:*`，并把旧 `bili-comments:seeded` / `bili-dm:seeded` 视为已 seeded；每条事件也实时查询旧 seen key 兜底，旧评论/旧私信不会被重放。旧 `comment-seen.json` 等文件未在本轮迁移（live 数据并集在 M2 做，见 §5）。
- 评论：`videos.json` 目录仍为输入（`videosFile` 配置 > `ANTWORKS_BILI_VIDEOS` > `~/.dsh/antworks/videos.json`）；取最新 `videos` 支第一页顶层评论，确定性过滤：自己（`mid == dedeuserid`）、纯 @、空文本、缺字段；其余按 ctime 升序 `addressed:'direct'` 进既有 Policy/Eval（不绕过 Engine）。`bili-comments` 旧能力（解析/过滤/Channel/link/回评）保留。
- 私信读取：`get_sessions`；首轮 seed 标记已有消息；之后可信发件人按 `unread>0` 或 `lastTs` 变化拉取，其他发件人只在 `unread>0`（或首轮 seed）时拉取；`fromMe`/空文本过滤；`msg_key` 回退 `msg_seqno`/`timestamp`；分享卡片文本化保留。旧 `bili-dm` 能力保留。
- 412：轮询任一步或出站任一步遇 HTTP 412 → `tripBiliCooldown` 置共享 `bili:cooldown`（10→20→40→60 分钟封顶），该 tick 立即停手；冷却期内 `pollBiliOnce` 返回 `skipped:'cooldown'`、不调用任何 B站接口；到期后先用 `biliProbe`（轻量 GET nav）探测，成功才清除 cooldown 并恢复；探测再遇 412 则升级冷却。

## 2. 路由：主人 / 阿箸Azure / 其他人

`src/sources/bili-routing.ts` 纯函数；默认 `ownerUid = 3461563925137842`，`trustedUids = ['326328736']`（阿箸Azure）。

| 发件人 | sender | notice 主窗 | autoReply | commands | 触发 Trigger？ |
|---|---|---|---|---|---|
| 主人 `3461563925137842` | `owner` | 是 | 是 | `allow`；风险命令先 `confirmWith:'owner'` | 是 |
| 阿箸Azure `326328736` | `azure` | 是 | 是 | `allow`；风险命令先 `confirmWith:'owner'` | 是 |
| 其他 `trustedUids` | `trusted` | 是 | 是 | `allow`；风险命令先 `confirmWith:'owner'` | 是 |
| 其他所有人（朋友/陌生人） | `other` | **否** | 是（礼貌简短） | `deny`；不确认、不执行 | **否**（结构上不进 Engine） |

- 命令元数据：`analyzeBiliCommand` → `commandDetected`、`commandRisky`、`commandAllowed`、`requiresConfirmation`、`awaitingConfirmation`、`confirmWith`（风险命令且可信发件人时为 `'owner'`）。这些字段同时写进 Trigger `meta`、threadContext `body`、`bili:inbox:*` 记录与主窗 notice payload。**本轮不执行命令、不弹确认卡**；执行器/一次确认流程是 M2/M3。
- 主窗 notice：`SourceContext.notifyMain`（新增可选方法；Runtime 接到 `sessions.notify` → 既有持久 `notice` effect → 注入调度主窗，不打断）。同时落 `bili:inbox:<uid>:<msg_key>` 持久记录（含 route/command 元数据）。审计原设想的 FrontBridge 原生 owner-inbox 行 / `superagent_inbox` 原生 topic 需要扩展 FlowFact/FrontBridge，留到 M2，不在本切片硬塞。
- 自动回复：所有路由的 `autoReply` 都由 Source 通过 `ctx.notify` 入**同一个 Bili Outbox**（`purpose:'auto_dm_reply'`、`reply_kind:'acknowledgement'`、`inbound_event_id:'dm:<uid>:<msg_key>'`）。文案由 `composeBiliAutoReply` 生成：确定性、短、口语 persona 风格，不含路径/配置/凭据；风险命令回答「我先跟主人确认一下再动」。这是本切片的**有限自动确认回复**；主人/可信发件人的深入拟人对话由 agent 流水线/主窗承担（见 §6 取舍）。
- 同一入站事件的「Source 自动 ack」与「Engine 接受后的 acknowledgement」按 `inbound_event_id + reply_kind` 收敛为同一条 Outbox 记录；worker 的实质 reply 是不同 `reply_kind`，各最多一条。
- 审计 §3.4 的「owner DM 只通知不自动回、其他用户私信只归档不回」已被主人 2026-12-19 深夜决定覆盖：按上表实现。

## 3. 单一 Bili Outbox

`src/app/bili-outbox.ts`（`BiliOutbox`）是既有 `Outbox` 的协作者，不是第二套引擎：

- 记录仍在既有 `outbox` 表（`Receipt` 增加 `purpose/inboundEventId/replyKind/clientRequestId/delivery/attempts/remoteReceipt/lastError/quota*/backlog*` 等可选字段），仍由有序 `reply` effect 驱动；`Outbox.send` 遇 `channel.source==='bili'` 交给 `BiliOutbox.enqueueFromOutbound`，`Outbox.deliver` 遇之调用 `BiliOutbox.deliver`。核心 `status` 保持 `pending|sent|dropped`，明细 `delivery` 为 `queued|sending|backlog|sent|failed|gone|unknown`。
- 幂等键（记录 id）：
  - 自动评论/私信回复：`sha256(ticket_id + inbound_event_id + reply_kind)`（私信忽略 ticket_id 以便 Source 自动 ack 与 Engine ack 收敛；评论沿用审计公式）→ `bili-out:c:<hash>` / `bili-out:d:<hash>`；
  - 主人人工回复：`bili-out:o:` + `sha256(client_request_id)`（`BiliOutbox.enqueueOwnerReply` 接缝；TaskService reply 命令待 M2）；
  - 每日推荐私信：`bili-out:duty:` + `sha256(day)`，且 `dutyDmPerDay` 默认 0（待定，默认不启）。
  - 每条外部消息 id 通过 `bili:out:alias:<message_id>` 指向记录 id，`Store.replyStatus`/`Outbox.status` 可解析（Engine 的 ack/reply 状态查询与 UI 不悬空）。
- 出站语义：`sendCommentReply` / `sendDmMessage` 的错误新增 `outcome`：`terminal`（412/非 JSON/code!=0/目标非法 → `gone`，412 同时置冷却）、`unknown`（超时/连接中断/可能已到达 → `delivery:'unknown'`，**不重试**，配额保留）、`retryable`（仅 ECONNREFUSED/ENOTFOUND/EAI_AGAIN/ENETUNREACH/EHOSTUNREACH/ERR_INVALID_URL 等确定发送前失败 → 有限重试至 `maxSendAttempts`，之后 `failed` 并退回配额）。旧 `BiliOutboundError.retryable` 布尔保留给旧模块兼容。
- 配额：入队前按 `(day, bucket)` 预占（`comment` 默认 10/日、`dm` 默认 50/日、`duty_dm` 默认 0、`owner_reply` 不占）；`day` 按 `timeZone`（默认 Asia/Shanghai）；`gone/failed` 或撤回释放；超配额/限额 0 的记录持久化在 `backlog`（`status:'pending'`、无请求），`promoteBacklog()` 在配额可用/跨日时提升。不再在 spawn 子进程或“准备发送”时记成功。
- 限速：`bili:rate` 全局间隔（默认 3s）+ 评论 5s / 私信 2s 分频道间隔；不满足时抛 `Later` 由 effects 重排，不占记录尝试次数。
- 冷却：出站前查共享 `bili:cooldown`；active 时不发请求（`Later`）；到期且 `streak>0` 时先 `biliProbe`（nav），成功才清冷却继续发；探测 412 升级冷却。

## 4. 与 Policy / Eval / 工具面的关系

- 评论仍是既有链路：Trigger（`addressed:'direct'`）→ Policy `allowed`/admission 行 `bili` → Eval（observe/auto 语义不变）→ Ticket → worker `orchestrator_reply` → Outbox → Bili Outbox。Policy schema 仍是 `allowed:[{id,name?}]`，id 可为评论者用户名或私信 UID；admission 行 id 为 `bili`。
- 可信私信才产 Trigger；政策 `allowed` 需列 `3461563925137842`、`326328736` 才成为 explicit 请求（live policy 迁移见 §5）。其他人永不产 Trigger，因此即使 Policy 误配也不可能驱动 worker 执行其命令。私信所产 Trigger 从普通过程进入 Engine/Eval（命令执行尚未实现，仅携带元数据）。
- 工具面：`bili_reply`/`bili_send_message` 等旧 MCP 写工具退出自动 worker 白名单、`dm_io.py` 写子命令封存属于 M3（live `bili-duty/mcp_server.py` 未改）；本仓库只保证出站统一走 Outbox。
- `dsh-bili-scroll` 的读数据/发布/字幕/稍后再看/日记工具均不改；只是其 `commentWatch`/`dmWatch`/`peakValley` 值班计划退役（外部插件，本轮不动 live 配置）。12:00 每日推荐私信：**待定，默认不启**（`dutyDmPerDay: 0`，本轮未恢复 `peakValley`）。07/12/18 三槽 schedule 只做内容/数据/diary 派活（另案，本轮未改任何 schedule）。

## 5. 剩余步骤（M1/M2/M3）

M1（本地实现已完成；live 卫生待 lead 在部署窗口做）：
- 部署（`scripts/deploy-local.mjs --deploy`，本轮未跑）；部署前备份 DB / profile / bili 状态。
- live DB 最新 settings：`sources['bili-dm'].enabled=false`、旧 `sources['bili-comments'].enabled=false`（或按 M2 退役）；新增 `sources['bili']` 启用 + 配置（凭据/视频目录/间隔/配额）；`policy.sources.bili.allowed` 纳入主人 UID、Azure UID 及评论白名单（如 `OnlyClaws-ESP框架`）；admission 行按既有策略配置。
- desktop 与 superagent profile 的 `cordis.patch.yml`：旧 `dsh-superagent-bili-comments`（当前两个 profile 里仍是 `disabled:false`）改 `disabled:true`/移除；确保 `dsh-superagent-bili-dm`（若写入）显式 `disabled:true`；新增/启用 `dsh-superagent-bili`（默认 schema 即可，或带配置）。
- `dsh-bili-scroll`：确认 `commentWatch`、`dmWatch` 为关且回读 `duty.log` 不再出现 10 分钟评论扫描/412 风暴；`peakValley` 主人未定前不恢复、不打开；`config.json` 里 `commentWatch` 近期已是 false，但部署时需再回读确认，不能凭旧审计/旧文件值。
- `~/.dsh/antworks/videos.json` 更新到最新已发布（含 P37 `BV1ErUYzPESR`）或指定 canonical 目录；M2 首次切 `bili` 前做一次影子/observe 对账（旧 `bili-comments` 与 `bili` 并集比较、旧 KV seen 并集）。
- 07/12/18 `schedule-6519…` prompt 改为内容/数据/diary 派活模板（另案，本轮未改）。

M2（切换）：
- shadow/observe 后：停旧 Source 配置 → 启 `bili`；核对单循环、owner DM→主窗 notice + 自动回复且 0 worker ticket、其他→仅礼貌回复/归档且 0 notice/0 Trigger、评论走 Policy/Eval。
- 先一次性导入 relay 当前 `lastTs/lastKey` 到 `bili:cursor:dm:<owner>` / seen，再停 Windows `\DSH-Bili-Owner-DM-Relay` 计划任务与进程，保留脚本/状态备份；`self/mailbox` 的 relay 不再作为运行路径。
- 实现 TaskService `reply` 命令 / 主窗人工回复入口（调用 `BiliOutbox.enqueueOwnerReply`，以 `client_request_id` 幂等）；把 owner/Azure inbox item 接到 FrontBridge 原生收件项或 `superagent_inbox` 可读列表（当前是 `bili:inbox:*` KV + `notice` effect）。
- 实现命令执行与一次确认：当前 Trigger/notice 已带 `commandDetected/commandRisky/commandAllowed/requiresConfirmation/awaitingConfirmation/confirmWith:'owner'`，执行器需在 `awaitingConfirmation` 时先向主人确认一次，确认后再执行；其他路由永久 `deny`。
- 私信自动回复目前是确定性 bounded persona ack；如需主人/Azure 的完整人格对话自动生成，另接 agent 流水线或 persona 生成器（不改变通知/命令/outbox 边界）。

M3（收口）：
- `bili-duty/mcp_server.py` 自动 worker 工具白名单移除 `bili_reply`/`bili_send_message`；`_scratch/bili-fish/dm_io.py reply/comment` 写子命令封存，仅留只读；`dsh-bili-scroll` 内部 `commentWatch`/`dmWatch`/`peakValley`/`runDuty` 定时器与自动 spawn 退役；若主人日后要保留 12:00 推荐私信，走统一 Outbox `duty_dm`（配额 1/日，`dutyDmPerDay` 改 1），当前默认 0。
- 旧 `src/sources/bili-comments.ts`/`bili-dm.ts` 在兼容窗口后删除，旧 KV 前缀只读；旧状态文件 `comment-seen.json` / `dm-seen.json` / `comment-watch.json` / `dm-lock.json` 等归档；Windows 只读日任务 `bili-daily-scan` / `dsh-bili-daily` 决定纳入共享冷却/凭据或由内容任务替代；清理未加载的 `dsh-bilibili` 包与旧 `.sessdata.json` 引用。
- 文档：`SUPERAGENT-REFACTOR-STATUS`、`OWNER-DM-ROUTE-20261218` 标注被 v1.5 替代；`AGENTS.md` 规则已一致无需改。

## 6. 取舍与限制（诚实记账）

- 主人 2026-12-19 深夜决定（owner/Azure 提醒+自动回复+风险命令先确认；其他人礼貌回复不提醒不执行）优先于审计 §3.4 的旧建议；代码按主人决定。
- owner inbox 本轮用持久 `notice` effect + KV 归档，未改 FrontBridge/FlowFact schema；原生 inbox 行和 TaskService.reply 是 M2 剩余项。
- 自动回复文本是本切片内置的确定性 persona 短句（避免无 LLM 调用和串台旧上下文）；不是完整生成式对话。
- 命令检测/风险判定是启发式，只作为元数据与后续执行器的门；本轮不执行命令。
- 旧 `bili-comments`/`bili-dm` 模块仍在仓库（disabled），其旧 channel 超时仍按旧 `retryable` 语义（但 live 不应再启用它们）；新 `bili` 路径全部走 `BiliOutbox` 的 unknown/terminal/retryable 分类。
- live 未验证：未部署、未重启、未调用 B站外网、未改 DB/profile/计划任务；真实 B站 412 状态与凭据有效性未测。
