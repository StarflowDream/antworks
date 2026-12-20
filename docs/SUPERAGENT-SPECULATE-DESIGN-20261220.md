# rb-speculate 投机执行 v1：设计稿（2026-12-20，只设计未实现）

> 需求：`docs/SUPERAGENT-OFFICIAL-IDEAS-20261219.md:49`（低风险可丢弃的后台预备；不外部发送/不提交/无不可逆副作用；规则显式开启、预算上限、主人能看丢弃率；先做 1 个明确场景）。
> 依据：只读侦察 `rb-speculate-scout`（read-only，行号以 a8fe098 为准）。**状态：提案，未写代码、未改设置。**

## 0. 结论（边界先说清）

- **能做，但 v1 只能是「决定落盘之后的只读定位 + KV 草稿」**。仓库**没有**可强制只读的 worker preset/角色，也**没有** token/费用计量；真复现（跑命令）无沙箱基础（`DESIGN §12.7` 明说 Session 仍 `danger-full-access`）。
- 落点：**新 app 组件 `Speculator`**（形态照 `Watchdog`/`Recall`）轮询 `decision` 表，找 `kind==='ignore' && audit.would_accept===true` 的决策；独立 spec Session 只带只读工具，把结论只写 **KV**，**不建 Ticket、不写 flow_fact/notice/wake、不进 outbox、不调 TaskService**。
- 不可复用 `DshExecutor`/Ticket worker：worker 有全量 `WORK_TOOLS`（write/edit/pwsh/job_*/subagent/web_search/CUA，`matrix.ts:36-38`，`sessions.ts:489-518`）且 `orchestrator_ack` 会经 `engine.reply→outbox` 对外发信（`tools/executor.ts:31-43`）——投机若走 ticket worker 就既不「只读」也不「可丢弃」。
- 只读是**工具注册层**强制（新 preset + `tools.restrict` allowlist + `forbidCua` guard），不是 OS 沙箱；全局后注册的新工具可能漏网（需与 workOnly 一样刷新 deny 同步并测）。不能宣称「副作用严格为零」之外的更强保证。

## 1. 触发点（为什么在 Decision 之后）

- 候选链：`Source.receive → Intake.receive`（`src/core/intake.ts:19-61`）→ `Engine.evaluateDue`（`engine.ts:77-87`）→ `Evals.start`（`evals.ts:71-119`）→ `MasterAssessor.request`（`assessment.ts:106`）→ 候选卡送达编排窗后才起算 120s deadline（`assessment.ts:102`，`evals.ts:47-55`），重排 2 次后 `unavailable`（`evals.ts:19,57-69`）。
- `would_accept` 只在 **inferred** 强度且 `eval.mode !== 'auto'` 时写入 ignored 决策的 `audit.would_accept:true` + `proposal{title,scope,worktree_name?,worker_kind?}`（`src/policy.ts:58-61`）。explicit 直接 accept，不产 would_accept。**唯一持久痕迹是 `decision` 行 audit**；没有对应 flow_fact kind、`decision.recorded` 的 `eventNotice` 不管它。
- 把投机放在 Decision 之后：不抢编排窗 Session（`sessions.prompt(orchestratorSessionId,…,'steer')`，`runtime.ts:248-250`）、不消耗 Eval deadline、不依赖 120s 窗口。
- v1 谓词（从严）：`decision.kind==='ignore'`、`audit.would_accept===true`、`triggerIds.length===1`、命中的 rule 在 `speculate.rules` 白名单且该 rule 仍 enabled、source 在白名单、settings.speculate.enabled===true、`eval.mode==='observe'`、预算未满。

## 2. 可丢弃的状态与丢弃率

- 触发去重：KV `speculate:job:<decisionId>`（决定后不再重跑）；首启不补历史（记 cursor/从启用时刻起）。
- 结果：KV `speculate:job:<decisionId>` = `{decision_id, trigger_id, status: active|useful|discarded|expired|timeout|failed, title, draft(截断 ≤ 数 KB), files[], created_at, expires_at, run_ms}`；TTL 自己在 tick 里清扫 → `expired` 计 `discarded`。
- `useful` 口径（建议）：草稿存活期内同一 thread 后来出现 accept 成 Ticket → 标 useful（只计数；可选把草稿作为参考附给新票）。到期未被引用 → discarded。observe-only 下几乎全是 discarded，**丢弃率就是真实读数**（这也是要主人接受的事）。
- 计数 KV `speculate:stats`：`launched / useful / discarded(expired+timeout+superseded+aborted+restart)`；`discarded_rate = discarded/(useful+discarded)`（active 不入分母）。
- 可见性：`superagent_status` 的 `task.view()` 增加 `speculate` 段（`TaskView`，`task-service.ts:94-103`）；`board.claim('speculate')` health 条目（detail 含统计）；面板 overview 现有 health 展示自动可见。v1 不唤前窗、不发 digest/notice。

## 3. 设置与预算（显式开启 + 硬封顶）

- 新增严格 zod 块 `speculate`（默认关闭）：`{enabled:false, rules:string[], sources:string[], maxPerDay:5, maxConcurrent:1, timeoutSeconds:90}`，挂进 `SettingsSchema`（`policy.ts:102-111`）。
- 需要改 `SettingsBlock`/`Settings.save`（`settings.ts:33-55,151-198`）、`view/block`（114-141）、`views/settings.ts:23-30`、`settings-history.ts`（10-13,65-70）与 `policyVersion`（只哈希 rules/mode/sources，`policy.ts:121-123`——加 speculate 不应作废现有 Mandate）。仅 panel 可改 enabled/rules（照 `panelOnlyEnvironment`，`settings.ts:46-47`；HTTP `PUT settings/:block` 的 origin 为 `panel`）。客户端面板控件（`client/eval.tsx:192-223` 式块表单、`settings.tsx:12,20`、locales）为可选后续；没有它时可用 HTTP settings 接口显式开启。
- 预算：**次数**按本地日界 KV 配额（仿 `bili-outbox.ts:195-240` reserve/release，原子检查）；**并发**自管 ≤maxConcurrent（WorkerSlots 只数 ticket worker，管不到 spec session）；**墙钟** `AbortSignal.timeout(timeoutSeconds)` + 到点 cancel；**没有 token/费用计量**（`context.ts:28` 明确不保留 usage）→ v1 不承诺 token 上限。`paused`/未 configured/`eval.mode!=='observe'`/连续失败 ≥3 熔断 → 不跑并 health paused/error。

## 4. 只读 spec Session 的最少限制组合（要新写）

1. 新 preset（`cordis.patch.yml`）：`tool-fs write:false edit:false` + fs-search + 时间/上下文；**不要** shell、jobs、subagent、tool-web、skill、todo/executor 工具；自己的 persona。
2. 代码层再套 `tools.restrict({allow:['read','read_image','glob','grep']})` 等价 deny 同步（照 `sessions.ts:490-526` 的 getAll + `tools/change` 刷新）、`tools.guard(forbidCua)`，以及「无活跃 spec job 就拒绝」guard（照 workOnly 的 ticket 存活 guard，`sessions.ts:466-469`）。
3. 不给 spec session 注册 `executorTools`/`mainTools`（无 `orchestrator_ack/report/reply`、无 outbox 路径）；不挂 skill。
4. 结果从该 session 的持久 transcript 只读抓最后 assistant 文本（`sessionPersistence` 读法，同 design §5）。
5. 模型：`Sessions` 的 `initializeRoleModel` 目前只分 orchestrator→eval.model / 其它→executor.model（`sessions.ts:281-282`）；spec 走 executor.model 或另设。
6. Runtime shutdown 必须 cancel/await spec agents（现在只列 orchestrator + worker，`runtime.ts:383-388`）。

## 5. 首个场景（live 配置已核）

live `settings-version:22`：`sources.local={enabled:true, config:{dir:"D:/Documents/deepseek-harness/default-workspace/self/mailbox", recipients:[{id:"夜间窗口",listen:"all"}], pollSeconds:15}}`；`policy.local.allowed=[watchdog-test, 本窗口]`；`eval.mode='observe'`；paused=false。
- local 线程回复无 `addressed`（`local.ts:98-115`）→ listed unaddressed 默认 `inferred`（`admission.ts:13`）→ observe 下若 assessor 判 accept，成 `would_accept` ignore——正合投机入口。不要为验收改 admission/listen。
- 流程：往 `self/mailbox/夜间窗口.jsonl` 追加来自 `本窗口` 的 `re:<root>` 一条小请求 → 编排窗评估出 would_accept → Speculator 启动只读 spec session 定位文件/行并写 ≤N 字「定位+建议草稿」入 KV → 24h 过期记 discarded；之后同线程被 accept 则 useful。
- 验收：临时库集成测试（照 `tests/runtime.spec.ts:321-339` 的 observe→would_accept）：开启前零 session/零 KV；开启后仅白名单 would_accept 触发；前后 `ticket/outbox/flow_fact/notice/wake/command` 增量全 0、effect 无 reply/launch/notice、local 信箱文件 sha 不变、假 B站 transport 请求计数 0；spec session header 工具有且仅有只读集合（照 `tests/local/p4a-roles-skills.spec.ts` 断言）；直接调 write/edit/pwsh/ack/report/cua 被拒或不在列；`superagent_status.speculate` 计数与 discarded_rate 正确，无新票/无 notice/wake/digest、前台 transcript 无新 user 消息。

## 6. 最小实现清单与风险

- 实现：`src/app/speculate.ts`(新) + `kv.ts`(speculate keys) + `policy.ts`(SpeculateConfigSchema/SettingsSchema) + `settings.ts`(BLOCKS/view) + `views/settings.ts` + `settings-history.ts` + `sessions.ts`(role 'speculator'、preset、只读 decorate、model) + `cordis.patch.yml`(spec preset) + `runtime.ts`(构造/start/stop/shutdown cancel) + `task-service.ts`/`front-controls.ts`(status speculate 段) + `store.ts` 只读 decisions 查询（by cursor/rowid） + 可选 client 面板块 + docs/007 表行。
- 测试：`tests/speculate.spec.ts`（默认关/谓词/单 trigger/日额度/并发/超时/暂停/未配置/到期 discarded_rate/useful/重启 active→discarded/去重/熔断）；settings/policy 测试（默认值、旧设置兼容、仅 panel 改、history 码）；p4a-roles-skills（spec header 白名单、越权调用被拒）；runtime observe→would_accept 集成；front-bridge/flow-domain 断言无 notice/wake；tsc。
- 风险：① 非 ticket spec session 不受 WorkerSlots，需自管并发且 shutdown 要 cancel/await，否则关停留孤儿 turn/DB close 后回调；② 别复用编排窗 Session（会抢 turn/触发 120s unavailable）；③ `useful` 语义未定（observe 下几乎全 discarded）；④ `Sessions.ensure` 对 workspace create/delete 的副作用（可能闪 workspace/残留）；spec cwd/读绝对路径权限未 spike；transcript 持久化要保留期/清理；⑤ 只读仅工具层；⑥ 模型未定、无 token 上限；⑦ 失败/停止须自己处理 active/超时/熔断，别卡普通工单；⑧ 若要求「真复现/跑测试」，先补只读沙箱/独立 OS 账号（DESIGN §12.7），在那之前不做。

## 7. 下一步（实现顺序建议）

1. 先把 Speculator 骨架 + 谓词 + KV/统计 + 预算 + 假 sink 测通（不启真 session）。
2. 再加 spec session role/preset/只读工具面 + guard 测试（需先 spike `cwd`/tool-fs 权限）。
3. 再做 live 场景（local 信箱 re: 回复）与面板/状态可见性；最后才考虑 client 设置 UI。
