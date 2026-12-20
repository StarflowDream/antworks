# LOCAL-PATCHES — 相对官方 vendored 基线 `e27cc1e` 的本地差异与升级对账基线

> 采集时点：2026-12-19。分支 `refactor/superagent-two-layer-20261219` @ `24a06279b7195baa5bbdc3e653cf9079c336cc38`；起点工作树干净，除本文件、`scripts/deploy-local.mjs`、`scripts/deploy-local.test.mjs` 外未新增/未改动（`tmp/rb-scaffold/` 是本次只读取证的临时 diff，收尾清理）。最终复核时另一代理的 P1 flow 改动已出现在共享工作区（未提交），见 §4；本文 §1–§3 的 92 文件计数是 HEAD `24a0627` 的已提交基线。
> 官方基线：`e27cc1e`（`vendor: dsh-superagent-prototype @ 8c32a9d`，MIT）。
> 依据（均为实际读到的 git 输出/文件，不是计划）：`git diff e27cc1e --name-status`、`git diff e27cc1e --stat`、`git diff e27cc1e --name-status --diff-filter=D`、逐文件 `git diff`；以及
> `PA` = `D:/Documents/deepseek-harness/default-workspace/tmp/rb-parity-audit-20261219.md`，
> `FA` = `D:/Documents/deepseek-harness/default-workspace/tmp/rb-flow-audit-20261219.md`，
> `DESIGN` = `D:/Documents/deepseek-harness/default-workspace/docs/SUPERAGENT-REFACTOR-DESIGN-20261219.md` §6/§7。
>
> **这份文件是后续 CI / 升级对账的基线。** 规则：对任意官方基线（当前 `e27cc1e`，升级后为新 upstream）跑 `git diff --name-status <base>`；凡上游路径被改（M/A/D/R）或本地新增文件，都必须在本清单有登记行（或落在已登记的目录组内）。未登记的官方核心路径改动 = CI fail；登记为“待迁出”的条目在迁出后要更新本表，否则同样 fail。P1 尚未落地的计划文件见 §4，**不得**被当作已存在而跳过核对。

## 0. 计数与边界（以 git 为准）

- `git diff e27cc1e --name-status`（HEAD `24a0627` 的已提交差异）：**92 个路径 = 70 M + 22 A，0 D / 0 R**；`git diff e27cc1e --stat`：**92 files changed, 7297 insertions(+), 325 deletions(-)**。工作树后来出现的 P1 未提交改动另列 §4，不混入这 92 个。
  - `src/` 40（32 M + 8 A）；`tests/` 36（27 M + 9 A）；`docs/` 4 M；`prompts/` 3 M；`cordis.patch.yml` 1 M；构建/配置 3 M（`.gitignore`、`package.json`、`tsdown.config.ts`）；`ops/` 4 A；`ANTWORKS.md` 1 A。
  - 注：PA §1.3 写“33 个被改”测试，实际 `git diff e27cc1e -- tests` 是 **36 个路径（27 M + 9 A）**；本文按 git 计数。
- **官方文件未改**：`src/sources/github*.ts`、`src/sources/feishu*.ts` 相对 `e27cc1e` 零差异（`git diff --name-status e27cc1e -- src/sources/github*.ts src/sources/feishu*.ts` 空输出）；`README.md`、`SETUP.md`、`LICENSE` 不在 diff；无上游文件被删除或重命名。GitHub/Feishu 仍按 PA §2.6：保持关闭、源码保留、启用前复验。
- HEAD 采集时无未跟踪的未忽略文件（`package-lock.json`、`lib/`、`node_modules/`、`tmp/` 为 ignored 本地产物，不在 diff，也不进部署白名单）；最终复核时有 §4 的 P1 未提交改动与本次三件脚手架。

**图例**
- 目标归属：`U` = 官方核心 patch（留在上游文件，尽量只留薄 seam）；`L` = 本地业务（目标 `src/local/`、本地脚本或 `prompts/local/`）；`T` = 仅测试/文档/构建非行为；`待` = 计划/迁移中。
- 升级冲突处理：**保留**（该语义继续作为本地 patch 存在）、**上游化**（优先把等价实现推给上游，上游合入后删本地重复）、**重放**（升级时按语义重新贴到新上游并跑列出的测试）、**删除**（按设计退役，不得带进新上游）。

---

## 1. 官方核心语义 patch（上游路径上的 M；每个文件单列）

> P1 的 FlowFact / Question 与 schema 12 改动属于 U 核心：复核时工作树未提交版本已把 flow 词表内联到 `src/core/index.ts`、`flow_fact`/`question` 等表与仓储内联到 `src/app/store.ts`、`migrateTo12` 放进 `src/app/migration.ts`（见 §4.1）；**answer input / 清题规则仍待落到 `src/core/tickets.ts`**（见 §4.2），不得漏登记。

### 1.1 核心领域：`depends_on` / `worker_kind`

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/core/model.ts` | `WORKER_KINDS`/`WorkerKind`/`workerKindOf`；`Ticket.workerKind?`、`dependsOn?`、`waitingOn?`；`dependencyMet`（PA §1.1/§3.3） | U 核心 | **保留 + 重放**；`depends_on` 长期再评估上游化或迁出（DESIGN §9 可后置）；上游若新增同名字段按语义合并 | `tests/core-engine.spec.ts`、`tools.spec.ts`、`cards.spec.ts`；P1 新增 flow 字段测试 |
| `src/core/ports.ts` | `AssessmentOutcome.accept` 增 `workerKind?`、`dependsOn?` | U 核心 | **保留 + 重放**；与上游 accept 形状冲突时手工合并 | `tests/core-engine.spec.ts`、`tools.spec.ts` |
| `src/core/tickets.ts` | `create` 校验依赖（未知 → `unknownDependency`；已结束未成功 → `dependencyUnmet`），未完成依赖记入 `waitingOn` 且不启动首批 Assignment；`startPending` 遵守 `waitingOn`；`end` 清 `waitingOn` 并 `releaseDependents`（成功清依赖并在最后一个清空时启动；失败递归 `dropped`）；持久化 `workerKind`（PA §1.1/§3.3） | U 核心 | **保留 + 重放**；P1 将在此加 answer input / 清题规则（见 §4），落地后必须扩本行与测试 | `tests/core-engine.spec.ts` ticket dependencies；`commands.spec.ts`、`outbox.spec.ts` 回归 |
| `src/core/errors.ts` | `unknownDependency`、`dependencyUnmet` 两条 `USER_ERRORS` | U 核心 | **保留 + 重放** | `core-engine.spec.ts`、`locales.spec.ts` |

### 1.2 评估 / 策略 / 工具 / 投影

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/policy.ts` | `WorkerKindSchema`、`Assessment.worker_kind`、`assessmentOutcome` 透传 `worker_kind`（observe proposal 也带）；P4b 已删 `DSH_SUPERAGENT_LOCAL_ALLOWED` 环境变量兜底，`allowedSender` 只认保存的 settings | U 核心（workerKind） | 拆分：workerKind **保留/重放**；env 兜底**已删除**（DESIGN §5、PA §4 “必须清”），不能带进新上游 | `policy.spec.ts`、`local.spec.ts`（本地成员只来自 settings） |
| `src/app/assessment.ts` | `AssessmentSchema` 增 optional `worker_kind: WorkerKindSchema` | U 核心 | **保留 + 重放** | `assessment.spec.ts` |
| `src/app/tools/main.ts` | `orchestrator_route` 的 `RouteItemSchema`/`FIELDS` 增 `worker_kind`、`depends_on`；`invalid` 对数组只对 string trim；accept 把两字段映射进 `engine.decide` | U 核心 | **保留 + 重放**；上游工具 schema 若重构按字段语义重贴 | `tools.spec.ts`、`core-engine.spec.ts` |
| `src/app/cards.ts` | `ticketCard` 仅在 research 时输出 `worker_kind:'research'`，有等待依赖时输出 `waiting_on` | U 核心 | **保留 + 重放**；P3 typed query 若替换卡片投影，迁到新投影并保测试 | `cards.spec.ts` |
| `src/app/views/records.ts` | `ticketSummary` 输出 `waitingOn` | U 核心 | **保留 + 重放**；P3/P4b 收拢到 TaskQuery 后去重 | 面板/运行时视图测试（`panel-overview.spec.tsx` 等） |
| `src/app/views/tickets.ts` | `executorLoad` 参数由 `Store` 放宽为 `Pick<Store,'tickets'>`，供本地 front-controls 复用（PA §4） | U 微 seam → L 视图 | **保留/重放**，P3 合并 query 投影后可删 | `front-controls.spec.ts`、`runtime.spec.ts` |
| `src/app/resources.ts` | `ResourceHost.masterId` → `orchestratorSessionId`；`readResource`/资源读取用新字段 | U 核心（改名） | **保留 + 重放** | `runtime.spec.ts` 及资源读取测试 |
| `src/kv.ts` | `KV.runtime` 增 `frontSessionId`（key `front-session-id`）；`master-id` 旧 key 保留（PA §4 建议保留 KV key） | U 核心（持久键） | **保留**；`master-id` 键不做删库迁移；上游若改 KV 结构时按旧值兼容重放 | `runtime.spec.ts`、`master-session.spec.ts`、`session-origin.spec.ts` |

### 1.3 运行时 / 会话 / 前端接线（双窗与 front/orchestrator 配置）

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/app/runtime.ts` | 双窗 id：`orchestratorSessionId`、`frontSessionId`、`frontBackWarning`、`adoptMaster`；用 `pickMasterSessionId` 选调度窗；resources/Sessions/HTTP host/stop 全用新 id；`ensure(..., {preserveExisting})`；启动时 `installFrontPolicy(ctx, frontSessionId)` 与 `installFrontControls(...)`（PA §1.1/§3.3，DESIGN §6）。P4b 已删 `masterId` getter、`masterSessionId`/环境变量读取，HTTP host 暴露 `sessionPersistence` 供面板只读 transcript | U 核心 + L 安装点 | 保留 id/配置/ensure 的薄 patch；**把两个 `install*` 调用与 import 迁到 `src/local/` 的插件入口**（DESIGN §6、PA §3.2）后删除；冲突时守“orchestrator 与 front 分离”不变量 | `runtime.spec.ts`、`session-origin.spec.ts`、`master-session.spec.ts`、`front-wake.spec.ts`、`front-policy.spec.ts`、`front-controls.spec.ts` |
| `src/app/sessions.ts` | 最大本地侵入（PA §1.1/§3.3；FA D1–D18、§3.7）：`WORK_TOOLS` 加 3 个只读 memory + 7 个只读 bili 工具并导出 `WORK_TOOLS`/`ROUTER_TOOLS`；`CUA_TOOL`/`CUA_DENIED`/`forbidCua`/`hideCuaPrompt`；rc.3 hidden composer（`agents.create` + preset resolve/mount + workspace attach，`origin:'side'`，建后删 workspace 注册，无该 shape 时回退普通 create）；`workerPreset`→researcher；`relay()` 额外 enqueue `front` + `wakeFront(queue)`；`orchestratorSessionId`/`frontSessionId`；`tools/execute` 包 `withWorkerEnvironment`、`bindWorkerEnvironment`、`limitSubagent`；`workOnly` 改动态 deny mask（`tools.getAll`/`tools.change`/`agent/status`）；router 仅 `read/read_image` + guard；CUA 提示隐藏；`preserveExisting` 不改名/不提权 | U 核心 + L seam | **保留并拆薄**：① front notice/wake 分支（`relay` front 段、`wakeFront`、`FrontNotice` import）→ P2 由 FrontBridge 接管后 **删除**（FA §3.7）；② worker-env hook → `src/local/compat` seam；③ memory/bili 工具表 → `src/local/roles/matrix`；④ hidden side / preset / CUA / worker_kind 留 U 或上游化。升级按 rc.3 API 重放并跑全部相关测试 | `runtime.spec.ts`、`session-origin.spec.ts`、`model-surface.spec.ts`、`front-wake.spec.ts`、`front-policy.spec.ts`、`environment.spec.ts`、`background.spec.ts`、`front-controls.spec.ts` |
| `src/app/effects.ts` | `EffectPayloads` 增 `front: {text, requestId}` | U 过渡 | 保留到 P2；FrontBridge 接管后**删除** front effect 类型（FA §3.7） | `front-wake.spec.ts`、`runtime.spec.ts` |
| `src/app/notices.ts` | 增 `FrontNotice` 与 `frontNotice(relay)`：`JSON.parse(relay.text)` → 中文短通知（只 ready/blocked/failed/dropped + attention，截 300；progress/waiting/answers/follow_up 不发）（FA D2/D3） | L → `src/local/front/notice.ts` | 保留过渡；P2 **删除**（不再解析 relay 文本，FA §3.7）；迁出前仍在官方文件清单，重放 `front-wake.spec.ts` | `front-wake.spec.ts` |
| `src/app/http.ts` | `HttpHost` 增 `orchestratorSessionId`/`frontSessionId`/`frontBackWarning`；`stateView`/`promptsView` 输出新字段；控制路由（`stop`/`stop-all`/`retry`/`note`/`answer`/pause）薄调 TaskService；P4b 新增 `GET sessions/:id/transcript` 调 `readTranscript`（先 flush、只读 handle、摘要默认、`full=1` 显式）并删除 `masterId` 旧字段 | U（id/路由）+ L（控制/transcript 业务） | id 字段**保留/重放**；控制与 transcript 路由留核心或本地插件自注册；不得恢复 `masterId` 输出 | `http.spec.ts`、`task-service.spec.ts`、`transcript.spec.ts`、`client.spec.tsx`、`panel-execution.spec.tsx` |
| `src/app/api.ts` | `Api` 增 `POST tickets/stop-all`，类型引用 `front-controls.ts` 的 `StopAllResult` | U 过渡 | 同 `http.ts`；类型随 TaskService/客户端同步移动，**重放** | `http.spec.ts`、`client.spec.tsx`、`npm run typecheck` |

### 1.4 Executor / 兼容 / 部署（部分是可移出的 compat，见 §2）

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/app/setup.ts` | ① `workerEnvironment` getter；`bindWorkerEnvironment(agent)` 用 `agentPresets.serviceFor(agent,'shell')` + `scopeWorkerShell`，无该 seam 时 legacy `applyEnvironment` 一次并 warn；去掉 setup 时 eager `applyEnvironment`；② `resolveDeployment(..., {localOnly: settings.sources.github?.enabled !== true})` 跳过 repo/gh 探测（PA §2.6/§4） | L compat + U 产品策略 | 保留 seam、迁 `src/local/compat/`；`localOnly` 保留到 GitHub 源重新启用；若上游提供等价的 per-call env / preset shell seam，则删本地兼容并重放 | `environment.spec.ts`、`deployment.spec.ts`、`runtime.spec.ts`、`background.spec.ts` |
| `src/deployment.ts` | ① `absolute` 正则接受盘符 `C:/`/`C:\` 与 UNC `\\server`（Windows 兼容）；② `Config`/`Machine`/`machineOf` 增 `orchestratorSessionId`、`frontSessionId` 及撞 front 校验（P4b 已删 `masterSessionId` 别名，旧键按未知键拒绝）；③ `workerProbe` 传 worker overlay；④ `resolveDeployment` 增 `opts.localOnly` 返回空 repo + 占位 GitHub 身份 | U 配置 + L compat | 配置字段**保留**（仅 `orchestratorSessionId`/`frontSessionId`）；路径正则/workerProbe/localOnly 迁 `src/local/compat` 或**上游化**；重放 `deployment.spec.ts`、`environment.spec.ts`、`runtime.spec.ts` | `deployment.spec.ts`、`environment.spec.ts`、`runtime.spec.ts` |
| `src/executor/dsh.ts` | ① prepare 命令 env 合并 `workerEnvironment(stateDir)`；`verifyDirectory` 传 `stateDir`；② `startPending` 在 assignment 结束时加 `!ticket.waitingOn?.length`（依赖未清不启动） | L compat + U 核心 | ①迁 `src/local/compat` 或上游化；② waitingOn 随 `depends_on` **保留/重放**；冲突按测试语义合并 | `runtime.spec.ts`、`core-engine.spec.ts`、`environment.spec.ts` |
| `src/executor/background.ts` | `Subagents` 接口兼容 DSH 0.2.x（`waitForChildren/listChildren/drainChildren`）与 0.3.x（`waitForTreeWork/listDescendants/drainDescendants`），按方法存在性分支，缺方法抛 TypeError（PA §1.1/§4） | L compat → `src/local/compat/background.ts`；上游化候选 | **保留/上游化**；迁出后官方文件只留 import/call；升级按 `background.spec.ts` 的 rc.3 用例重放 | `background.spec.ts`、`environment.spec.ts` |
| `src/infra/environment.ts` | `workerEnvironment` 显式 overlay；`withWorkerEnvironment`（AsyncLocalStorage）+ `scopeWorkerShell` 包装 `shell.resolve` 仅作用 worker 调用；legacy `applyEnvironment` 保留作 fallback；`runAsWorker` env 接受 `undefined`（tombstone）；`verifyEnvironment`/`verifyDirectory` 显式传 worker env | L compat → `src/local/compat/worker-env.ts`（DESIGN §6 的 `compat/environment`）；上游化候选 | **保留/上游化**；迁出后官方只留 import/call；升级重放 `environment.spec.ts`（worker env scope 三例）、`runtime.spec.ts` | `environment.spec.ts`、`background.spec.ts`、`runtime.spec.ts` |
| `src/infra/paths.ts` | `packagePath` 由 `join` 改 `resolve`，绝对 path part 在 Windows 跨盘生效（PA §1.1） | L compat → `src/local/compat/paths.ts`；上游化候选 | **保留/上游化**；冲突极小 | `deployment.spec.ts`、`environment.spec.ts` 及构建/打包冒烟 |

### 1.5 官方客户端（随官方 client bundle 构建；目标仍 U，后续可考虑本地 UI 插件）

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/client/app.tsx` | Header 删 `openMaster` 按钮 / `openSession` / `masterId` 入参；Settings key 用 `orchestratorSessionId`；状态栏显示 `frontBackWarning`（PA §2.1） | U client | **保留/重放**；不得恢复 `openSession` 入口（DESIGN §5、PA §2.1） | `client.spec.tsx`、`panel-overview.spec.tsx` |
| `src/client/execution.tsx` | 增 “Stop all” `ConfirmButton` → `POST tickets/stop-all`，随后同时刷新 state 与 tickets 列表 | U client | **保留/重放**；P3 可接 `stopStatus`，但按钮/确认语义保留 | `panel-execution.spec.tsx`、`front-controls.spec.ts` |
| `src/client/locales.ts` | “主 Session”→“调度窗口”中英文文案；新增 `health.front`、`stopAll*`、`userError.unknownDependency/dependencyUnmet`；P4b 删除死 locale `openMaster`/`openMasterHint`/`openSession`/`sessionListNotReady`/`sessionNotListed`，新增 note 与只读 transcript 文案 | U client | **保留/重放**；死 locale 清理时按 PA §4 同步删测试引用 | `locales.spec.ts`、`client.spec.tsx` |
| `src/client/prompts.tsx` | draft key 由 `view.masterId` → `view.orchestratorSessionId` | U client | **保留/重放** | `panel-prompts.spec.tsx`、`client.spec.tsx` |
| `src/client/rows.tsx` | Ticket 行删 `SessionButton`（不再从列表直达 worker Session） | U client | **保留/重放** | `panel-overview.spec.tsx`、`client.spec.tsx` |
| `src/client/settings-kit.tsx` | draft key 由 `state.masterId` → `state.orchestratorSessionId` | U client | **保留/重放** | `panel-source.spec.tsx` |
| `src/client/ticket.tsx` | Assignments 区块与页头删 `SessionButton` 与相关 import；P4b 在工单详情加结构化 note 表单与只读 transcript 查看器（默认摘要、点开单条才 `full=1`、Load more、刷新），只调面板路由，不打开 Session | U client | **保留/重放**；不得恢复 `openSession` 入口 | `panel-execution.spec.tsx`、`client.spec.tsx` |
| `src/client/widgets.tsx` | 删除 `SessionButton`（内部调 `openSession`） | U client | **保留/重放**；不要恢复 | `client.spec.tsx`、`panel-*.spec.tsx` |

### 1.6 官方配置与提示词文本

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `cordis.patch.yml` | 新增 3 个本地 Source 行（`dsh-superagent-local`/`bili-comments`/`bili-dm`，均 `disabled: true`）；worker preset 的 `tool-skill` 加 14 项 `excludedSkills`；router preset 改为只读（`tool-fs` `write:false/edit:false` + compaction/toolResultPruner，删 shell/job/skill 组）；新增 `dsh-superagent-researcher-preset`；相关注释（PA §1.1/§3.3） | U（preset 裁剪/新增）+ L（3 个 Source 行后续迁本地 bundle） | preset 语义**保留/重放**（P4a 再改 skills/白名单）；3 个 Source 行以后移出官方 patch（PA §3.2）；重放 `bundle-patch.spec.ts`、`model-surface.spec.ts`、`front-policy.spec.ts`、`docs.spec.ts`；不得回退 router 只读、worker skill 隔离或 researcher preset | `bundle-patch.spec.ts`、`model-surface.spec.ts`、`front-policy.spec.ts` |
| `prompts/dispatch.md` | +2 行：accept 可用 `worker_kind`（engineer/research）与 `depends_on`（完成的依赖才启动，否则 dropped） | U prompt（核心语义说明） | **保留/重放**；新增长段后续可放 `prompts/local/` 并以组合生成，当前直接改官方文本必须在清单登记 | `docs.spec.ts`、`model-surface.spec.ts`、`tools.spec.ts` |
| `prompts/work.md` | +progress 阶段边界规则（约 2 分钟以上工作在每个主要阶段边界报 progress，不发心跳） | U/L prompt | **保留/重放**（可迁 `prompts/local/` overlay） | `docs.spec.ts`、`model-surface.spec.ts` |
| `prompts/replies.md` | +40 行：B 站评论/私信“像人说话”与反“鱼八股”节奏规则（PA §1.1） | L prompt（目标 `prompts/local/replies` 或 overlay） | **保留/重放**；尽量以本地增量文件管理，减少对官方全文的冲突面 | `docs.spec.ts`、提示词相关测试 |

---

## 2. 可移出到 `src/local/` 的业务（本地新增 A 与兼容/角色组）

这些新增文件不在官方基线中，PA §3.3 明确列为“可移出官方核心、无需 patch”。当前仍有一部分安装在官方文件里（front 安装点、worker-env、presets），见 §1 对应行。目标布局按 DESIGN §6：`src/local/{flow,task,front,roles,sources,compat,index.ts,watchdog.ts}`。

| 文件 / 组 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/app/front-policy.ts`（A，177 行） | `FRONT_ALLOWED_TOOLS`（60 项白名单）+ `installFrontPolicy`：按 Agent 计算 deny mask、刷新 late tools、CUA guard 与 CUA prompt 隐藏、`Symbol.for` 防重叠 reload（PA §1.2、FA §3.7） | L → `src/local/front/policy.ts` | **保留并迁出**（不经上游）；与 `sessions.ts` 的 role guard/prompt-hide 共享来源，P4a 扩到 front 家族；重放 `front-policy.spec.ts` | `tests/front-policy.spec.ts` |
| `src/app/front-controls.ts`（A，355 行） | 5 个窄工具：`superagent_status`、`superagent_stop`、`superagent_stop_all`、`superagent_pause`、`superagent_answer`；业务函数 `ticketStatus`/`superagentStatus`/`stopTicket`/`stopAllOpen`/`answerTicket`；`answerTicket` 直接 append local mailbox（FA D11–D15） | L → `src/local/front/{tools,inbox}.ts`（P3 再改薄为 TaskService/TaskQuery adapter） | **保留，P3 改写/重放**：不再直接写 mailbox，answer 走 Engine 的 Question/answer input；迁出后 `api/http` 只依赖新服务接口 | `tests/front-controls.spec.ts`、`http.spec.ts`、`outbox.spec.ts` |
| `src/app/master-session.ts`（A，30 行） | `pickMasterSessionId`：config/stored/fallback 优先级、`adoptExisting`、拒绝把 `frontSessionId` 选作调度窗（PA §4）；P4b 已删 `env` 入参 | L → `src/local/roles/dispatcher-selection.ts` | **保留并迁出**（保留 front 保护）；环境变量不再读取 | `tests/master-session.spec.ts`、`runtime.spec.ts` |
| `src/sources/local.ts`（A，438 行） | 本地信箱 Source + 插件入口（`./local-watch`）：每收件人一个 `.jsonl`；触发器/线程映射、fs.watch 防抖 + reconcile fallback、回信幂等、scope（PA §1.2/§2.6）；P4b 已修出站 `re` 挂原线程 root，并删除 `DSH_SUPERAGENT_LOCAL_ALLOWED` schema 默认兜底 | L → `src/local/sources/local.ts` | **保留并迁出**；保持 local 源启用；成员只来自保存的 settings | `tests/local.spec.ts`、`outbox.spec.ts`、`sources.spec.ts` |
| `src/app/transcript.ts`（A，P4b 新文件） | 面板只读 transcript：所有权白名单（调度窗/Ticket worker）、`sessionPersistence.flush()` + `open(read)` + 分页 `read` + `close`、摘要字段白名单与凭据脱敏、`full=1` 显式全文、400/404/409/503 显式错误；不调用 `openSession`/`resolveAgent` | L → `src/app/`（或后续 `src/local/view/transcript.ts`） | **保留**；不改官方 `context.ts` 的 `transcriptEntry` 用途 | `tests/transcript.spec.ts`、`tests/panel-execution.spec.tsx` |
| `src/sources/bili-api.ts`（A，182 行） | 凭据读取（`~/.dsh/antworks/bili_credential.json`，可 env 覆盖）、Cookie/UA、WBI mixin/sign、`BiliOutboundError` 分级（PA §1.2/§2.6） | L → `src/local/sources/bili-api.ts` | **保留并迁出**；禁止把真实凭据/视频列表入库；错误分级重放 | `tests/bili-comments.spec.ts`、`bili-dm.spec.ts`、`outbox.spec.ts` |
| `src/sources/bili-comments.ts`（A，329 行） | B 站评论 Source 入口（`./bili-comments-watch`）：最近视频最新评论→Trigger（`addressed:direct`、可回评 channel）、首轮 seed、412/非 JSON 终态；profile 当前启用（PA §2.6） | L → `src/local/sources/bili-comments.ts` | **保留并迁出**；保持启用；外网回评只在明确真实任务里验（PA §2.6）；重放 `bili-comments.spec.ts` | `tests/bili-comments.spec.ts`、`policy.spec.ts`、`outbox.spec.ts` |
| `src/sources/bili-dm.ts`（A，388 行） | B 站私信 Source（`./bili-dm-watch`）：会话/消息轮询、首轮 seed、`uid:msg_key` 去重、fromMe/空消息过滤、WBI `send_msg`（PA §1.2/§2.6）；**保持显式关闭**（profile 无行默认禁用；DB rev17 仍 `enabled:true` 属漂移，需清理为 false/disabled:true） | L → `src/local/sources/bili-dm.ts` | **保留代码但显式禁用**；禁止默认启用；清理 DB/profile 不一致并重放 `bili-dm.spec.ts` 全跑（不调用真实外网） | `tests/bili-dm.spec.ts`、`policy.spec.ts`；profile reload 后状态断言 |
| `src/watchdog.ts`（A，99 行） | `scanWatchdog`/`summarizeWatchdog` 只读扫描（eval-overdue、question-waiting、stale assignment、delivery error 等），无副作用 | L → `src/local/watchdog.ts` | **保留并迁出**；`ops/` 的导入路径随之改；重放 `watchdog.spec.ts` | `tests/watchdog.spec.ts` |
| `ops/verifier.mjs`、`ops/verifier-loop.mjs`、`ops/watchdog-run.mjs`、`ops/watchdog-loop.mjs`（A，137/37/58/48 行） | 作者机个人运维脚本：独立 verifier 只读重跑、watchdog 只读循环/心跳，`node:sqlite` 直读 `orchestrator.sqlite`；未在干净环境验收（PA §4） | L → `ops/` 保留，标注“个人运维，非官方核心，不进 bundle/部署清单” | **不上游化**；不随部署同步；`ANTWORKS.md` 注明局限；迁移 `src/watchdog.ts` 时同步改相对 import；必要测试：`ops/watchdog-run.mjs --json` 冒烟 + `watchdog.spec.ts`（当前无 verifier 专用单测，属已知缺口） | `watchdog.spec.ts`；脚本手工 smoke |
| **compat 组**（当前散在官方文件，见 §1.4）：`src/app/setup.ts`（worker env 部分）、`src/deployment.ts`（路径正则/localOnly/workerProbe）、`src/executor/dsh.ts`（prepare env）、`src/executor/background.ts`、`src/infra/environment.ts`、`src/infra/paths.ts`、`src/app/sessions.ts`（`tools/execute`/`bindWorkerEnvironment`/`limitSubagent`） | DSH 0.3.0-rc.3 兼容与 Windows 适配：preset-scoped worker env（AsyncLocalStorage）、rc.3 subagent tree API、跨盘 `resolve`、盘符/UNC 路径、`localOnly` 跳过 gh 探测（PA §1.1/§4、DESIGN §6） | L → `src/local/compat/{environment,background,paths,deployment}.ts`（DESIGN §6） | **优先上游化**（background/env/paths 是可上游的兼容修复）；`localOnly` 保留到 GitHub 源启用；迁出后官方文件只留 import/call seam；每迁一个重放对应测试并更新 §1.4 | `environment.spec.ts`、`background.spec.ts`、`deployment.spec.ts`、`runtime.spec.ts`、`session-origin.spec.ts` |
| **roles 组**（当前在 `src/app/sessions.ts`、`cordis.patch.yml`、`src/app/master-session.ts`；新增计划目录） | worker/router/researcher preset 映射与角色工具矩阵、CUA guard/prompt-hide、hidden side session、只读 memory/bili 工具清单、presets/visibility（PA §3.3、DESIGN §6 `roles/{matrix,cua,skills,presets}.ts`） | L（`src/local/roles/*`）与 U（hidden side/preset 选择/CUA guard 留核心或上游化） | **保留语义，分阶段迁**：P1 先登记，P4a 扩 CUA guard/front 家族与 skill allowlist；不改回 router 的 shell/job/skill 或 worker 的 CUA；重放 `model-surface.spec.ts`、`front-policy.spec.ts`、`session-origin.spec.ts`、`front-wake.spec.ts`、`bundle-patch.spec.ts` | 同上所列 |

---

## 3. 仅测试 / 文档 / 构建等非行为差异

### 3.1 构建 / 打包 / 仓库配置（T）

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `.gitignore` | 增 `package-lock.json`（本机用 pnpm / 不让 npm 临时锁文件入库） | T | **保留/重放** | 无行为测试；`git status` 检查 |
| `package.json` | `exports` 增 `./local-watch`、`./bili-comments-watch`、`./bili-dm-watch`；devDependencies 增 `@deepseek-ai/cordis-plugin-include@1.0.10-alpha.1`、`@deepseek-ai/dsh-http-proxy@0.2.1-alpha.2`（PA §1.1） | T/packaging（部分随本地 bundle 迁出） | **重放**；上游 package 变化时合并 exports/devDeps，确保三个 watch 入口在 `lib/` 生成；新增本地 bundle 时把入口迁去 | `bundle-patch.spec.ts`、`npm run build`、`node --check`；部署三处 sha |
| `tsdown.config.ts` | node 构建增 `local-watch`、`bili-comments-watch`、`bili-dm-watch` 三个 entry（源在 `src/sources/*`，迁 `src/local/sources/*` 时同步更新） | T/packaging | **重放**；与 `package.json` exports 成对修改 | 构建产物存在 + `bundle-patch.spec.ts` |

### 3.2 文档（T / 本地资料；官方 `docs/001..007` 在基线内）

| 文件 | 当前改动目的 / 来源 | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `docs/001-domain.md`（+1/−1） | 增 Ticket dependencies 一节（`depends_on`/`waitingOn`/成功与失败传播语义） | T 官方文档本地增补 | **重放/上游化**（依赖语义稳定后推上游）；冲突以 DESIGN §3 为准 | `docs.spec.ts` |
| `docs/003-execution.md`（+9/−1） | 更新 worker/router/researcher 角色、worker env overlay、hidden side session 说明 | T 官方文档本地增补 | **重放**；与 DESIGN 冲突时以 DESIGN 为准 | `docs.spec.ts` |
| `docs/006-deployment.md`（+42/−5） | 新配置键（`orchestratorSessionId`/`masterSessionId` 别名/`frontSessionId`）、双窗分离、hidden session、worker env scope、localOnly 说明 | T 官方文档本地增补 | **保留/重放**；文档去具体机器路径；上游文档结构变化时按段落重贴 | `docs.spec.ts` |
| `docs/007-architecture.md`（+36/−12） | 模块/文件表加 `front-policy`/`front-controls`/`master-session`/`watchdog`/本地 sources 等说明；**有旧“主 Session”措辞漂移**（PA §4） | T 官方文档本地增补 | **保留/重写**：以 DESIGN 为唯一入口清理旧说法（PA §4 “必须清”）；不把漂移文档当验收依据 | `docs.spec.ts` |
| `ANTWORKS.md`（A，119 行） | 本地开发/修改史、依赖、运行、已知限制、Windows 测试归因、rc.3 兼容记录（PA §1.2/§4） | T/L 本地历史文档 | **保留**（顶部标注部分过时）；不上游；按 PA §4 清理与 DESIGN 冲突的旧说法 | `docs.spec.ts`、`README`/文档链接检查 |

### 3.3 测试（36 个路径 = 27 M + 9 A；全部是本地/上游测试，不在运行 bundle 里）

**新增 9 个本地 spec（A）** — 目标迁 `tests/local/`（DESIGN §6；当前先在 `tests/`）：

- `tests/bili-comments.spec.ts`、`tests/bili-dm.spec.ts`、`tests/local.spec.ts`、`tests/watchdog.spec.ts`、`tests/master-session.spec.ts`、`tests/session-origin.spec.ts`、`tests/front-controls.spec.ts`、`tests/front-policy.spec.ts`、`tests/front-wake.spec.ts`。
- 处理：**保留/重放**，随对应实现迁目录；`front-*`/`session-origin` 的部分旧断言把旧缺陷或 interim 行为当契约（FA D11/D17，尤其 `front-wake.spec.ts` 的 pending=false 与 fake-agent 场景），P2/P3 改契约后必须更新而不是保旧绿灯。

**修改的官方 spec（27 个 M）** — 升级时先跑官方新测试，再按下面分组重放；不得把 skipped 当通过：

| 组（改动原因） | 文件 | 处理 |
|---|---|---|
| 核心语义：依赖 / worker_kind / preset / 双窗 / 投影 | `tests/core-engine.spec.ts`（+116：ticket dependencies）、`tests/tools.spec.ts`（+53：`worker_kind`/`depends_on` 工具字段与推理）、`tests/cards.spec.ts`（+2：`worker_kind` 卡片）、`tests/assessment.spec.ts`（+3：research/unknown worker_kind）、`tests/commands.spec.ts`（+18/−9：Windows 用 node 替代 sh/sleep）、`tests/http.spec.ts`（+19：双窗 id 与 warning）、`tests/outbox.spec.ts`（+37/−1：`gone` 终态/重试）、`tests/policy.spec.ts`（+32：bili-comments direct/list 策略）、`tests/store.spec.ts`（+6/−1）、`tests/sources.spec.ts`（+49/−19：Windows 假 CLI / 策略）、`tests/runtime.spec.ts`（+409/−28：双窗配置、router/worker env、worker_kind preset、hidden side session、waitingOn 等）、`tests/deployment.spec.ts`（+53/−5：新配置键、别名/冲突、localOnly）、`tests/policy.spec.ts` 等 | **重放**；语义测试是 §1/§2 的回归门；上游新增同名/相邻用例时合并，不移除官方断言（Windows 例外见兼容组） |
| 工具面 / 技能 / CUA guard / env / rc.3 兼容 | `tests/model-surface.spec.ts`（+438/−3：router 只读面、worker/researcher 工具面、memory/bili 只读、CUA guard 与提示隐藏、子代理）、`tests/environment.spec.ts`（+100/−14：worker overlay scope、legacy fallback、subagent shell、git 检查）、`tests/background.spec.ts`（+36：rc.3 `waitForTreeWork`/`listDescendants`/`drainDescendants`）、`tests/service-script.spec.ts`（+6/−1：POSIX service 脚本在 Windows 整组 `describe.skip`） | **重放**；`service-script` 的 skip 保留为平台限制并如实报告，不当作通过 |
| 面板 / 文案 / 夹具 | `tests/client.spec.tsx`（+12/−16：无 openMaster 按钮、frontBackWarning）、`tests/locales.spec.ts`（+1/−1：`health.front` 等文案键）、`tests/panel-execution.spec.tsx`（+63/−2：Stop all）、`tests/panel-overview.spec.tsx`（+3/−3）、`tests/panel-panel.spec.tsx`（+1/−1）、`tests/panel-prompts.spec.tsx`（+1/−1）、`tests/panel-source.spec.tsx`（+1/−1）、`tests/fixtures/host.ts`（+23/−6：front Agent/shell executor/agentPresets serviceFor 夹具）、`tests/fixtures/panel-server.ts`（+9/−2：state 字段与 stop-all 路由） | **重放**；随 §1.5 客户端改动和双窗字段同步；P3/P4b 重写面板时保这些回归点 |
| 文档 / 打包校验 | `tests/bundle-patch.spec.ts`（+56/−14：preset 行/enum/excludedSkills/router 只读/researcher）、`tests/docs.spec.ts`（+4/−4：Windows 路径分隔符归一） | **重放**；P4a 改 skill/allowlist 时同步更新 bundle 断言；docs.spec 的路径归一保留 |

---

## 4. P1 落地情况（工作树，另一代理进行中，未提交）与仍待落地项

> 复核时点：2026-12-19 19:17–19:18 左右。另一代理的 P1 flow 改动在共享工作树里持续变动：19:14 复核时曾出现独立未跟踪文件 `src/core/flow.ts`、`src/app/flow-store.ts`、`tests/flow-store.spec.ts`、`tests/questions.spec.ts`；19:17 再核时已合并进现有文件（独立文件消失，词汇进入 `src/core/index.ts`，表/仓储进入 `src/app/store.ts`，测试进入 `tests/migration.spec.ts`）。以下按**19:17–19:18 实际 `git status` / `git diff e27cc1e` 读到的合并后状态**登记；未提交、可能继续变化，一律以最新 `git status` / `git diff e27cc1e` 为准。提交后它们进入对账 diff，**自动 manifest 必须校验每个实际落地路径都已登记**。

### 4.1 已落地的 P1 flow 改动（工作树未提交；合并后为 4 个 M 文件）

| 文件（状态） | 实际内容 / 目的（DESIGN §3.2、§6、§7.1；FA §3.2/§3.7） | 目标归属 | 升级冲突处理 | 必要测试 |
|---|---|---|---|---|
| `src/core/index.ts`（M，+216/−1） | 在 core 入口内联 P1 flow 词表（原先曾单独为 `src/core/flow.ts`）：`FLOW_FACT_SCHEMA_VERSION=1`、`FLOW_FACT_KINDS`、`FlowFact`/`FlowFactInput`、`FLOW_FACT_WAKES`/`FLOW_FACT_PRIORITIES`/`FLOW_SUMMARY_MAX`、`FlowSourceRef`/`FlowCausedBy`/`FlowPayload`；`QUESTION_STATUSES`/`TERMINAL_QUESTION_STATUSES`/`NON_TERMINAL_QUESTION_STATUSES`、`isTerminalQuestionStatus`、`ANSWER_CHANNELS`、`QuestionRecord`；`FlowRepository`/`QuestionRepository` 接口与 `FlowValidationError`/`FlowConflictError`；`NoticeRecord`/`WakeRecord`/`BridgeCursorRecord`/`CommandRecord` 记录类型等（snake_case 契约） | U 核心（仍在 `src/core/`，后续可迁 `src/local/flow/facts.ts`） | **保留/重放**；若再拆成独立文件（`src/core/flow.ts` 等）必须同步改 import 并更新本行；迁移到 `src/local` 时同样登记 | `tests/migration.spec.ts`（flow/Question 用例）、`tests/store.spec.ts`、typecheck |
| `src/app/store.ts`（M，+286/−? 级） | `Store` 新增 `flow: FlowRepository`、`questions: QuestionRepository`（由同文件内 `createFlowRepository`/`createQuestionRepository` 构造——原先曾单独为 `src/app/flow-store.ts`）；打开事务内 `FLOW_SCHEMA` 建表：`flow_fact`（append-only，含 `flow_fact_ticket/kind/question` 索引）、`question`（含 `question_one_live_per_ticket` 唯一索引，最多一个非终态 Question/票）、`notice`、`wake`、`bridge_cursor`、`command`；`schema 12` 时先建表并跑迁移；`SCHEMA_VERSION` 12。注释范围：只提供同步仓储，不含桥/投递/answer-claim 行为 | U 核心 patch（后续可迁 `src/local/flow/{store,projector}`） | **保留/重放**；升级先跑新上游 `store.spec.ts`/`migration.spec.ts` 再合本地 schema 12；冲突按“事务内建表 + 一次迁移 + 最多一个非终态 Question”语义合并；若再拆 `flow-store.ts` 需更新本行 | `tests/migration.spec.ts`、`tests/store.spec.ts` |
| `src/app/migration.ts`（M，+54 级） | `SCHEMA_VERSION` 11→12；`migrateTo12(store)`：只对 open 且有 legacy `ticket.attention` 的票回填一个 `status:'open', version:1` 的 Question（复用 attention id，冲突时稳定 `migrated-question:<ticketId>`/`:n`；`asked_at` 优先最新 report.at，否则 updatedAt/createdAt）；已有 Question 的票跳过（幂等）；不碰 closed 票、`ticket.attention`、facts/notices/wakes；旧 front effect 不重放（测试名明确 “leaves front effects unreplayed”，代码未改写 effect） | U 核心 patch | **保留/重放**；`ticket.version`/notice/wake/旧 front effect 标记等后续迁移项落地后扩展本行与测试 | `tests/migration.spec.ts` |
| `tests/migration.spec.ts`（M，+483 级） | 在既有迁移测试上新增：新库直建 schema 12 + flow 表/索引；schema 11→12 只回填 open attention 一次、closed 不动、front effects 不重放；schema 10→12 直升级；11→12 失败整事务回滚；10→12 在 Question 回填失败时整体回滚；以及 flow_fact append/seq 幂等/事务回滚/校验、Question CRUD/唯一非终态槽位/校验（原本的 `tests/flow-store.spec.ts`、`tests/questions.spec.ts` 已并入） | T 测试（本地扩展） | **保留/重放**；迁移/仓储语义变更必须同步此 spec；若再拆出本地 spec 仍登记 | 自身 |

### 4.2 仍待落地（复核时未见；不得当作已有，出现时必须自动纳入 manifest）

- **`src/core/tickets.ts`（已登记 §1.1，需扩行）**：**answer input / 清题规则**、report/answer/end/pause/retry 同事务写 fact、Question 状态机联动（DESIGN §7 P1 行）；以及 report_id / ticket.version 的写路径（若落到这些文件）。
- 可能扩展的 P1 接线文件：`src/core/model.ts`（Question/FlowFact 字段，如落此处）、`src/core/ports.ts`（flow/answer 端口）、`src/core/assignments.ts`、`src/core/replies.ts`、`src/app/tools/executor.ts`、`src/app/tools/main.ts`、`src/app/runtime.ts`、`src/executor/dsh.ts`；其中已在 §1 登记的按 §1 重放，出现的新路径由 CI 自动抓出并补登记。
- P1 剩余测试（FA §3.7 建议名，仅供参考，以实际落地为准）：`tests/flow-model.spec.ts`、`tests/front-bridge.spec.ts`、`tests/task-control.spec.ts`、`tests/front-e2e.host.spec.ts`；answer input/清题/迁移 fixture 的剩余测试。
- **P1 新增文件待 manifest 自动校验加入**：截至复核，P1 flow 词汇/仓储已并入 `src/core/index.ts`、`src/app/store.ts` 与 `tests/migration.spec.ts`（当时无新增未跟踪 flow 文件）；后续若拆回独立新文件（`src/core/flow.ts`、`src/app/flow-store.ts`、`tests/flow-store.spec.ts`、`tests/questions.spec.ts` 等）同样必须登记；自动对账（§5 第 3 条）要覆盖所有实际出现的路径，当前仍靠本表人工维护。

### 4.3 脚手架与后续目标

- **P1 脚手架（本次已落地的三件）**：`LOCAL-PATCHES.md`、`scripts/deploy-local.mjs`、`scripts/deploy-local.test.mjs`。它们不是官方文件、不进运行 bundle、不在部署白名单；升级时保留/重放（见 §5）。
- **后续阶段（DESIGN §6/§7，仅登记目标不当作已有）**：`src/local/{flow,task,front,roles,sources,compat}/…`、`src/local/index.ts`（P2/P3/P4 迁出目标）、`local-skills/`（P4a 才创建，当前**不存在**）、`prompts/local/`、`tests/local/`。P1 只要求脚手架先就位，后续迁出后每项都要回写本表归属与删除旧行。
- **未纳入 v1 部署清单的现有本地文件**：`locale/`、`skills/`、`LICENSE`、`README.md` 等不随 `scripts/deploy-local.mjs` 同步（见 §5 脚本限制）；它们是官方/已安装静态文件，不是本地 diff，除非后续明确列入 DESIGN §6 的完整 manifest。

### 4.3 P3 TaskService 落地（工作树未提交；交付 commit 时按 `git diff --name-status` 重新计数）

- **新增本地文件（L）**：`src/app/task-service.ts`（唯一 Control/Query：view/inbox/stopStatus、submit/stop/stopAll/pause/answer/retry/note、command 审计与幂等）、`src/app/front-confirm.ts`（`ctx.userQuestions.ask(intent:'approval')` 确认 + 严格答案校验 + 每 front agent 单飞）、`src/sources/front.ts`（内部 `front` SourceKind、固定 owner、per-request owner thread、`withFrontPolicy`）、`tests/task-service.spec.ts`、`tests/front-confirm.spec.ts`；`tests/front-controls.spec.ts` 改为 8 工具与审批契约。均为 L/T，目标在 P5 迁往 `src/local/`。
- **官方核心 patch（U，保留/重放）**：`src/core/tickets.ts`（answerQuestion 接受 delivery_failed 重答、清旧 delivered/read；P1 的 answer input/清题规则已在）、`src/core/assignments.ts`（deliveryFailed 携带 inputId，answer 投递失败 → Question `delivery_failed` + must `answer.delivery_failed` fact）、`src/core/engine.ts`（deliveryFailed inputId）、`src/core/replies.ts`（front 无 Channel 的 ack/answer/attention 为 `noChannel` 结构化 no-op，不抛 `ackNoChannel/noChannel`）、`src/executor/dsh.ts`（WorkerSlots.startingTicket；`quiescence(ticketIds)`/`awaitQuiet(ticketIds,timeoutMs)` 公开门面；停止失败不吞为静默）、`src/app/front-bridge.ts`（导出 `noticeLiveness` 供 inbox 复用，pump/protocol 未改）、`src/app/settings.ts`（保存 policy 时保留内置 front 允许项、allowed 计数隐藏内部源、`pause(..., afterSave)` 同事务写 pause.changed/command）、`src/app/http.ts`+`src/app/api.ts`（控制路由全部 TaskService 薄适配；新增 note/answer/commands 状态路由）、`src/app/runtime.ts`（注册 frontKind、迁移 front Policy、构造 TaskService 并注入三处适配）、`src/app/tools/main.ts`（调度窗 retry/note/pause 也经 TaskService；front accept 免 acknowledgement，front reply → `{frontNoReply:true}`）、`src/policy.ts`（`INTERNAL_SOURCE_KINDS`；`anyoneAllowed` 忽略内部 front）、`src/sources/kind.ts`+`registry.ts`（`internal` SourceKind 不出现在可配置实例列表）、`prompts/dispatch.md`（front 源不回复外部；为保 model-surface 预算压缩了同文件一处重复措辞）。
- **P3 未做（不冒充）**：S2/S4/S5/S6 的真机/真实宿主验证仍由 lead 在部署后执行（本阶段只做临时库单测）；`Ticket.version` 字段仍未加入（retry 的 `expected_version` 暂以 `assignments.length` 即尝试次数为乐观版本）；`superagent_note` 未列为第 9 个前台工具（按设计 8 工具，note 经 HTTP/面板与调度窗工具）；P4b 的只读 transcript 查看器不在本阶段。

---

## 5. 对账、升级与本次部署脚手架

- **升级流程（按 PA §3.4 / DESIGN §6）**：冻结并备份三处（repo tag、profile config、DB、两份安装副本）→ fetch 官方并核 SHA → 建 upgrade 分支 → 先跑官方新测试 → 以本清单 §1 的官方 patch 逐项解冲突/重放（保留/上游化/删除依各行）→ §2 本地文件迁到 `src/local/` 后只保留 import/call seam → 构建 → 部署检查 → 真实加载 sha/header/health → 失败回滚。禁止改 git config / force push。
- **CI/自动 manifest 应检查**（DESIGN §6 “LOCAL-PATCHES 自动对账”）：
  1. 对基线 `git diff --name-status <base>` 的每个路径，必须在 `LOCAL-PATCHES.md` 的 §1/§2/§3 有登记（路径精确或落在已声明目录组）；未登记 fail。
  2. §1 登记的官方文件若在某次升级后不再出现在 diff（已上游化/已删除/已迁出）→ 提醒更新本表并 fail 至复核，避免“幽灵 patch”。
  3. §4 的 P1 flow 文件（复核时已合并于 `src/core/index.ts`、`src/app/store.ts`、`src/app/migration.ts`、`tests/migration.spec.ts`，当时未提交）及未来可能拆出的 `src/core/flow.ts`、`src/app/flow-store.ts`、`tests/flow-store.spec.ts`、`tests/questions.spec.ts` 等新文件，一旦进入 diff 必须自动核对登记（工作树未提交阶段靠提交前检查兜底）；这是当前手工文档覆盖不到的动态部分。
  4. 测试门：`npx tsc --noEmit`、`npx vitest run`（skipped 不当通过；Windows 上 `service-script.spec.ts` 整组 skip、`environment.spec.ts` 的 shim 用例 skip 等平台限制需如实报告）、构建后三处 sha 门；P1 另外加迁移 fixture。
- **部署脚本 v1（`scripts/deploy-local.mjs`）**：
  - 白名单同步（整文件）：`lib/**`、`prompts/**`、`cordis.patch.yml`、`package.json`、`local-skills/**`（若存在；当前不存在 → 跳过并报告，P4a 才创建）。
  - 目标：`<home>/plugins-src/dsh-superagent-0.1.0-20261216` 与 `<home>/profiles/desktop/node_modules/dsh-superagent`；默认 `--dry-run`，只有 `--deploy` 才先 `npm run build`（除非 `--no-build`）再写；写前备份到 `<backup-dir>/deploy-<timestamp>/`，写后三处 sha256 校验；stale/extra 只报告不删（不 `rm -rf`）；不调用 `plugin_manager`、不重启宿主，结束打印手工 hot reload 与验证提示。
  - **当前限制（P5 固化时要补）**：不管理 `locale/`、`skills/`、`README.md`、`LICENSE` 等 manifest 外文件（客户端 `lib/client.js` 在 `lib/**` 中会同步；目标里的 `README.md`/`locale`/`skills` 原样不动）；不管理 profile 顶层 `cordis.patch.yml`/`compatibility.json`/DB/`dsh-self-brief` 等 DESIGN §6 的完整部署层；不删除 stale；不刷宿主加载日志/health；不做版本/整树 `local-skills` 哈希（P4a）；构建只跑 `npm run build`，不自动跑测试（按 DESIGN 门应另行 `tsc`/vitest）；两个目标目录必须已存在（缺失报错，不替用户创建 profile）；dry-run 也要求 repo 的 `lib/`、`prompts/`、`cordis.patch.yml`、`package.json` 已就绪。
- **本次新增的三个脚手架文件**（均属 T/L，非官方文件、不部署）：`LOCAL-PATCHES.md`（本文件）、`scripts/deploy-local.mjs`、`scripts/deploy-local.test.mjs`（`node:test`，临时目录自测，不放在 `tests/` 以免 vitest 扫到）。升级/迁移时保留；若未来 CI manifest 形成数据文件，本 markdown 的人类可读表与之必须同源。

---

*覆盖核对（HEAD `24a0627` 已提交的 92 个路径）：§1 官方核心 36 个（32 src M + `cordis.patch.yml` + 3 个 prompts M）；§2 本地业务 12 个（8 个 src A：`front-policy.ts`、`front-controls.ts`、`master-session.ts`、`local.ts`、`bili-api.ts`、`bili-comments.ts`、`bili-dm.ts`、`watchdog.ts`；4 个 ops A）；§3.1 构建配置 3 个（3 M）；§3.2 文档 5 个（4 docs M + `ANTWORKS.md` A）；§3.3 测试 36 个（27 M + 9 A）。合计 M = 32 + 1 + 3 + 4 + 27 + 3 = 70，A = 8 + 4 + 1 + 9 = 22，共 92，无遗漏。工作树后来出现的 P1 flow 改动不在这个 92 计数里，另见 §4。*

## 7. P4a（2026-12-19，基于 f05e17e；未 build/deploy/提交）

| 改动 | 归属/判定 | 说明与升级策略 |
| --- | --- | --- |
| `src/local/roles/matrix.ts`（A） | L 本地角色单一来源 | `ROLE_MATRIX`、`FRONT_ALLOWED_TOOLS`（个人白名单+`cua_run_code`+8 `superagent_*`）、`WORK_TOOLS`、`ROUTER_TOOLS`、CUA 政策（front/engineer/research/子代理=宿主按应用审批；隐藏 orchestrator 不提供+guard）、技能批准/拒绝集合 |
| `src/local/roles/skills.ts`（A） | L 本地技能 allowlist | `SkillPolicy`/`verifyLocalSkillsRoot`/`pluginRootFromModule`/`installSkillAllowlist`：固定 manifest 版本+44 文件/126,179 字节+逐文件/整树 sha256；失败 worker 0 技能+`skills` health error+`skill` 工具被 workOnly 屏蔽；在 worker scope 包装 `ctx.skills.snapshot/list/get`，research 0 技能，非 worker 不受影响 |
| `local-skills/dsh-doc/**`（44 文件）+ `local-skills.manifest.json` | L 本地随包官方技能 | 来源桌面端 `0.3.0-rc.4` `resources/app.asar` 的 `dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc`；44 文件 126,179 字节；treeSha256 `e6dff3a4f4b3eeb1b6a660bc9e29db5c3a99854eb63fb77b72334c745ff8ede9`，asar sha256 `027428d8f64dee22170ab782af96322358345a7fec0e1b81430fc730b3bf9e02`；升级时从新版宿主包重新提取并用 `--write-skills-manifest` 重钉 |
| `cordis.patch.yml`（M） | 官方核心 bundle patch | engineer `skill-filesystem` 加 `includeDefaultRoots:false` + `customSkillDirs`（`baseUrl` 解析本副本 `local-skills`，多副本各自解析）；`tool-skill.excludedSkills` 原 14 项加 `dsh-upgrade-plugin`（仅二道黑名单）；engineer/research `tool-todo.config` 显式 `reminder:{enabled:false}` 修 rc.4 `todo_write` 注册回滚（真机 header 复验待下次部署） |
| `src/app/sessions.ts`（M，官方核心） | 官方核心 patch（保留） | 移除重复的 `WORK_TOOLS`/`ROUTER_TOOLS`/CUA 常量定义，改 import/re-export 自 `src/local/roles/matrix.ts`；`SessionsHost.skillPolicy?`、`workerRoleOf` 角色分类、`workOnly` 在 manifest 失败时屏蔽 engineer `skill`；CUA 仅 hidden router 仍 `forbidCua`/`hideCuaPrompt`（角色差异，不是全禁） |
| `src/app/front-policy.ts`（M，官方核心） | 官方核心 patch（保留） | `FRONT_ALLOWED_TOOLS` 定义移至 matrix，本文件 import/re-export；前台 CUA 本就已白名单+无本地 guard/隐藏（P3 已恢复），P4a 不改行为只固化来源 |
| `src/app/runtime.ts`（M，官方核心） | 官方核心 patch（保留） | 启动时按 `pluginRootFromModule(import.meta.url)` 建 `SkillPolicy`，claim `skills` health（ready/error），失败日志告警；注册 `installSkillAllowlist` 到共享 skills 服务并把 policy 传入 Sessions |
| `scripts/deploy-local.mjs` + `.test.mjs`（M） | L 部署脚手架 | `MANAGED_TOP_FILES` 加 `local-skills.manifest.json`；`collectManifest` 在任何写盘/备份前调用 `verifyLocalSkills`（缺/多/改/版本/未批准目录 fail-closed）；新增 `buildSkillsManifest` 与 `--write-skills-manifest` 生成入口；node:test 新增篡改矩阵自测 |
| `tests/local/p4a-roles-skills.spec.ts`（A） | T 本地测试 | manifest 固定值与整树哈希、多副本 root 解析、registry allowlist（engineer/research/子代理/front）、缺失/修改/多出/未批准目录/manifest 伪造、matrix+CUA 政策、preset 解析（skill-fs、excludedSkills、todo reminder）、Sessions 接线（失败屏蔽 skill、todo/read 保留、research 0 技能、子代理角色） |
| `tests/bundle-patch.spec.ts`（M） | T 官方测试 | `excludedSkills` 期望加 `dsh-upgrade-plugin`；注释改为“二道黑名单，非 allowlist” |
| `package.json`（M） | 打包清单 | `files` 加 `local-skills` 与 `local-skills.manifest.json` |
| `docs/006`、`docs/005`、`docs/007`、`SETUP.md`（M） | 文档 | P4a 角色/技能/CUA 口径、部署校验、health、Modules/Tests 表登记；修正 006 中前台 CUA 旧 guard 表述；标注真机 S7/S8 待验 |


---

## 8. 2026-12-20 定稿补充：`f05e17e..5f4386c` 的本地改动登记（P4a 落地 → P4b/P5/P6）

> 采集时点：2026-12-20 18:45（Asia/Shanghai），分支 `refactor/superagent-two-layer-20261219` @ `5f4386c`（工作树干净）。依据：`git log --oneline f05e17e..HEAD`（22 个提交）与 `git diff --name-status f05e17e..HEAD`；对官方基线 `e27cc1e` 的总差异为 232 个路径（`git diff --name-status e27cc1e..HEAD`）。§7 标题所写「P4a 未 build/deploy/提交」已过时：P4a 实际以 `d003d70`/`d257dbc` 提交，之后 S8 真机通过（`5ca4940`、`8a989a8`）；本节为后续增量登记，旧 §1–§7 保留作历史对账底稿。
>
> 归属口径沿用图例：U = 留在上游文件的薄 seam/核心扩展（升级需重放）；L = 本地业务/扩展边界；T = 测试/文档/构建。**`LOCAL-PATCHES.md` 是唯一差异清单**：升级时以 `git diff --name-status <upstream>..HEAD` 与本节 + §1–§7 联合核对；未登记的官方路径改动视为 CI fail。

### 8.1 提交序列（f05e17e 之后）

| 提交 | 主题 | 归属要点 |
|---|---|---|
| `d003d70`、`d257dbc`、`5ca4940`、`8a989a8` | P4a 技能/角色矩阵落地、dsh-doc 路径修正、worker 本地 todo_write、S8 文档 | L（`src/local/roles/*`、`local-skills/**`）+ U 薄 patch（`cordis.patch.yml`、`runtime.ts`、`sessions.ts`） |
| `fa126f6`、`08dd1da`、`c51907c`、`23019af`、`91f5a75`、`d859a59` | 统一 B 站 Source/Bili Outbox、首轮 seed 守卫、M3 可信私信成票/自然回复/一次性风险确认与修复 | L 业务（`src/sources/bili*.ts`、`src/app/bili-outbox.ts`）+ 少量 U seam（`sources/host.ts`、`app/outbox.ts`、`app/runtime.ts`、`client/*`、`prompts/*`） |
| `313af1b` | P4b：只读 transcript 查看器、面板 note 表单、源卫生（删旧环境变量/`masterSessionId`/`masterId` HTTP 别名/客户端 `openSession` 管道、修 local outbox re 根） | L（`app/transcript.ts`、`client/ticket.tsx`）+ U seam；**旧别名退役已完成** |
| `79b0113`、`3aaa8e6`、`8e95f65` | 回滚脚本 `rollback-local.mjs`、Watchdog v1 接线、`superagent_status.health` | L（watchdog 业务）+ T/L 脚本 + U 接线点（`core/model.ts` 的 flow kind、`app/runtime.ts`、`app/front-bridge.ts`） |
| `648b191`、`1db06fd` | CUA 按窗口审批语义文档；结束工单状态通知不再提示停票/答复 | 文档 + L（front-bridge 文案/投影） |
| `6ac6b16` | Recall v1：完工记忆写入 Honeykeep 与 `recall/<query>` 资源 | L（`app/recall.ts`、`app/resources.ts`、`runtime.ts`、`kv.ts`） |
| `a8fe098`、`cb65a00`、`b1a0b7d` | 验收矩阵/运维节、Speculate 设计、Speculator v1（默认关闭、确定性只读预取、KV/TTL/配额/熔断、面板设置块） | L（`app/speculate.ts`、`stores`/settings/policy/client 扩展、tests） |
| `800b381`、`5f4386c` | Watchdog v2（progress-stalled/repeated-failure/question-reminder + FrontBridge 存活判定）；验收矩阵更新与旧 `_scratch` 值守退役记录 | L（`src/watchdog.ts`、`app/watchdog.ts`、`app/front-bridge.ts`）+ 文档 |

### 8.2 变更路径登记（f05e17e..5f4386c，按目录组）

| 路径组（均已在本区间改动/新增） | 归属 | 改动摘要 / 升级策略 |
|---|---|---|
| `docs/005-panel.md`、`docs/006-deployment.md`、`docs/007-architecture.md`、`docs/009-bili-unified-v15.md`、`docs/SUPERAGENT-REFACTOR-ACCEPTANCE-20261220.md`、`docs/SUPERAGENT-SPECULATE-DESIGN-20261220.md`、`ANTWORKS.md`、`SETUP.md`、`examples/profile.cordis.patch.yml`、`package.json`、`cordis.patch.yml`、`prompts/dispatch.md`、`prompts/work.md`、`tsdown.config.ts`、`vitest.config.ts` | T/U/L 文档与构建 | 文档/面板/提示词/部署配置随阶段更新；`package.json` 加 local-skills 与 manifest 文件清单；`tsdown`/`vitest` 配置扩展；升级时保留本地配置键（`worker_kind`、skills allowlist、todo reminder、speculate 默认关）并重放 |
| `scripts/deploy-local.mjs`、`scripts/deploy-local.test.mjs`、`scripts/rollback-local.mjs`、`scripts/rollback-local.test.mjs` | L 运维脚本 | 部署三副本 sha/备份/manifest 校验/local-skills 校验；回滚从备份恢复两目标并保留 extras；升级后重跑 `node --test scripts/deploy-local.test.mjs scripts/rollback-local.test.mjs` |
| `src/local/roles/matrix.ts`、`src/local/roles/skills.ts` | L 本地业务 | 角色工具/技能矩阵与 dsh-doc allowlist；升级时重验宿主 preset/tool API 并重跑 `tests/local/p4a-roles-skills.spec.ts`、`tests/bundle-patch.spec.ts` |
| `local-skills/dsh-doc/**`（44 文件）、`local-skills.manifest.json` | L 随包资源 | 从桌面宿主 `0.3.0-rc.4` 提取的 dsh-doc 技能树（treeSha256 `e6dff3a4…`）；升级用 `--write-skills-manifest` 重钉，不得手改单个文件 |
| `src/core/errors.ts`、`src/core/model.ts`、`src/kv.ts`、`src/limits.ts`、`src/policy.ts`、`src/executor/dsh.ts` | U 核心 seam | 新增错误码、flow/question/watchdog 模型、KV 键、limits、policy 的 speculate 设置块与 preset 解析；升级按语义重放并跑 core/policy/limits/executor 测试 |
| `src/sources/bili-api.ts`、`src/sources/bili-comments.ts`、`src/sources/bili-dm.ts`、`src/sources/bili-control.ts`、`src/sources/bili-routing.ts`、`src/sources/bili.ts`、`src/sources/host.ts`、`src/sources/local.ts` | L 业务 + U seam | 统一 B 站源（评论/私信托管、Bili Outbox、首轮 seed、M3 私信）；`host.ts`/`local.ts` 为宿主接口与本地信箱适配 seam。旧 `bili-comments`/`bili-dm` 文件仅作兼容导出与凭据/发送复用，保留；升级后跑 `tests/bili.spec.ts`、`bili-comments.spec.ts`、`bili-dm.spec.ts`、`sources.spec.ts`、`local.spec.ts` |
| `src/app/api.ts`、`src/app/front-bridge.ts`、`src/app/front-controls.ts`、`src/app/front-policy.ts`、`src/app/http.ts`、`src/app/links.ts`、`src/app/master-session.ts`、`src/app/notices.ts`、`src/app/outbox.ts`、`src/app/resources.ts`、`src/app/runtime.ts`、`src/app/sessions.ts`、`src/app/settings-history.ts`、`src/app/settings.ts`、`src/app/source-context.ts`、`src/app/store.ts`、`src/app/tools/executor.ts`、`src/app/views/settings.ts` | U 接线点 + L 业务混合 | FrontBridge 为唯一 front 通知/唤醒出口；TaskService/HTTP/面板工具薄接；settings/policy 加 speculate 块与历史；runtime 启停 Watchdog/Recall/Speculator；source-context/links 指向统一 bili；升级逐文件保留本地语义、重放对应 tests（front-bridge/front-controls/front-policy/runtime/settings/http/links 等） |
| `src/app/bili-outbox.ts`、`src/app/recall.ts`、`src/app/speculate.ts`、`src/app/transcript.ts`、`src/app/watchdog.ts`、`src/app/tools/todo.ts` | L 本地业务（新增） | 四个本地 effect（B 站出站、Recall、Speculator、Watchdog）与 transcript 只读、worker todo_write；升级保留为独立本地模块，依赖的宿主 API 变了只改接线并在上表登记 |
| `src/watchdog.ts` | L 本地业务（原已存在，v1/v2 扩展） | 纯函数扫描：eval-overdue/assignment-not-started/worker-stuck/delivery-error/question-waiting/worker-lost/progress-stalled/repeated-failure/question-reminder；无副作用、零自动恢复 |
| `src/client/api.ts`、`src/client/app.tsx`、`src/client/eval.tsx`、`src/client/index.tsx`、`src/client/locales.ts`、`src/client/provider.tsx`、`src/client/ticket.tsx` | L 面板业务 + U 薄接 | 只读 transcript/note 表单/重试等面板入口、speculate 设置 UI、locales；升级按 client 测试重放 |
| `tests/bili.spec.ts`、`tests/recall.spec.ts`、`tests/speculate.spec.ts`、`tests/transcript.spec.ts`、`tests/watchdog-effect.spec.ts`、`tests/watchdog-flow.spec.ts`、`tests/watchdog-v2.spec.ts`、`tests/watchdog-v2-flow.spec.ts`、`tests/local/p4a-roles-skills.spec.ts`、`tests/local/todo-write-tool.spec.ts`、`tests/fixtures/honeykeep-env.ts` | T 新增测试 | 统一 B 站、Recall、Speculate、transcript、Watchdog v1/v2、P4a 角色技能与 todo_write；`honeykeep-env.ts` 为 vitest setup 隔离测试记忆库 |
| `tests/bundle-patch.spec.ts`、`tests/client.spec.tsx`、`tests/deployment.spec.ts`、`tests/fixtures/host.ts`、`tests/fixtures/panel-server.ts`、`tests/fixtures/panel.tsx`、`tests/followups.spec.ts`、`tests/front-bridge.spec.ts`、`tests/front-controls.spec.ts`、`tests/front-wake.spec.ts`、`tests/health.spec.ts`、`tests/http.spec.ts`、`tests/local.spec.ts`、`tests/master-session.spec.ts`、`tests/model-surface.spec.ts`、`tests/panel-execution.spec.tsx`、`tests/policy.spec.ts`、`tests/queue.spec.ts`、`tests/runtime-concurrency.spec.ts`、`tests/runtime.spec.ts`、`tests/settings.spec.ts`、`tests/task-service.spec.ts`、`tests/tools.spec.ts`、`tests/watchdog.spec.ts` | T 回归测试改动 | 随新契约/新设置/新工具面同步的官方及本地测试；升级冲突时以测试语义为准重放 |

### 8.3 定稿结论与未迁出项

- **一次性桥/旧别名**：`DSH_SUPERAGENT_LOCAL_ALLOWED`、`DSH_SUPERAGENT_MASTER_SESSION_ID`、HTTP `masterId`、`masterSessionId` 配置键、客户端 `openSession` 管道已在 `313af1b` 移除（`tests/master-session.spec.ts`、`tests/local.spec.ts` 断言忽略/拒绝）；`KV.runtime.masterId` 的旧存储键按 §1.2 保留用于兼容已有 DB，不是对外别名。`_scratch/superagent` 旧 watchdog/verifier 常驻与 `self/brief.mjs` 旧 watchdog-run 桥已在 2026-12-20 18:44 退役（详见 `default-workspace/docs/SUPERAGENT-REFACTOR-STATUS-20261219.md` §45）；旧脚本保留在 `_scratch` 供手工用，不再有自动调用者。
- **剩余本地化边界债**：`src/app/runtime.ts` 仍是 U 核心 + L 安装点混合（DESIGN §6 目标把 `install*` 调用迁出）；`src/app/sessions.ts`、`src/app/http.ts`、`src/app/front-controls.ts` 仍是较厚的 U patch；`src/sources/bili-comments.ts`/`bili-dm.ts` 仍旧兼容模块（发送/凭据函数被统一源复用），未删除。这些属于已登记的「保留/后续迁出」项，不是未登记改动。
- **已明确不做/另立决定**：Watchdog 的语义偏离评估与 Phase 2 自动恢复（主人 2026-12-20 19:12 同意保持只读观察现状）、GitHub 第二账号三仓 e2e、B 站 M3 等真实外部消息触发的盲区（见 `docs/SUPERAGENT-REFACTOR-ACCEPTANCE-20261220.md` 与 STATUS §44–§50）。**Speculate v1 已于 2026-12-20 19:37 验收后移除（见 §9），不再保留。**
- **边界自动校验（2026-12-20 加）**：`scripts/check-local-patches.mjs` 读取 `scripts/local-patches-boundary.json`（version 1，`upstreamBaseline: e27cc1e`，`registered`: `e27cc1e..HEAD` 的 234 个路径 + 校验器/清单自身 3 个文件 = 237；§9 移除 Speculate 后当前为 230），把「未登记的官方路径改动 = 失败」从文字规矩变成代码检查：`node scripts/check-local-patches.mjs [--worktree] [--strict] [--json]`——任一 changed path 不在 registered → 打印清单并 exit 1；registered 中已不再差异的 stale 项默认 WARN、`--strict` 时 FAIL；`--base` 指向不存在 revision 时报错（不静默通过）。`node --test scripts/check-local-patches.test.mjs` **6/6 通过**（纯函数拦截未登记改动、解析 CRLF/重复行、真实仓库差异 0 未登记、CLI exit 0、未知 baseline 拒绝）。升级上游时：更新 manifest 的 `upstreamBaseline` 与 `registered`，并与本节/LOCAL-PATCHES 同步。
- **测试基线**：最新 lead 复跑 `tsc --noEmit` exit 0；`vitest run --maxWorkers=2` → **82 passed | 1 skipped files（83），1493 passed | 18 skipped（1511）**（2026-12-20 19:45，移除 Speculator v1 后；含 `tests/fault-injection.spec.ts` 2 例）；`node scripts/fault-injection.mjs` 五场景 83 passed；另有 `tests/docs.spec.ts`、`tests/class-docs.spec.ts` 定向通过。


---

## 9. 2026-12-20 19:37：移除 Speculate v1（回滚 `b1a0b7d`；不采用）

- **决定**：主人 19:37 原话「按你的想法来吧，不过auto模式有可能用上吗？你觉得可能性比较大就留下冻结，不大就移除吧」。判断：auto 模式与当前刻意保持的 `eval.mode='observe'` 方向相反、近期启用可能性低；且 v1 谓词本身要求 `eval.mode==='observe'`，即使未来切 auto 也不会运行；live 限时验收（STATUS §49）只证明管线能生成 KV 草稿，`useful` 在 observe/local 路径不可达、草稿无消费者（1,288B draft 留在 KV 等 24h 过期）。因此**移除 v1**，不保留冻结实验件。
- **代码回滚**：`git revert --no-commit b1a0b7d` 干净应用（19 files changed, 13 insertions(+), 1447 deletions(-)）：删除 `src/app/speculate.ts`（665 行）与 `tests/speculate.spec.ts`（588 行）；还原 `src/app/front-controls.ts`、`src/app/http.ts`、`src/app/runtime.ts`、`src/app/settings-history.ts`、`src/app/settings.ts`、`src/app/store.ts`、`src/app/views/settings.ts`、`src/client/eval.tsx`、`src/client/locales.ts`、`src/core/errors.ts`、`src/kv.ts`、`src/limits.ts`、`src/policy.ts`、`tests/fixtures/panel-server.ts`、`tests/policy.spec.ts`、`tests/settings.spec.ts`，以及 `docs/007-architecture.md` 的 Speculate 模块/测试两行。`docs/007-architecture.md` revert 后检出为 CRLF 导致 `docs.spec` 表解析为空，已规范回 LF 并复测通过。
- **备份**：`default-workspace/_backup/speculate-removed-20261220/` 保存 `src__app__speculate.ts`、`tests__speculate.spec.ts`、`SUPERAGENT-SPECULATE-DESIGN-20261220.md` 及关键被改文件副本；设计稿已从仓库删除（保留在备份作历史）。完整版本可从 git `b1a0b7d` 恢复。
- **边界清单**：`scripts/local-patches-boundary.json` 删除 3 条已不存在的路径（`src/app/speculate.ts`、`tests/speculate.spec.ts`、`docs/SUPERAGENT-SPECULATE-DESIGN-20261220.md`），并移除回滚后与上游 `e27cc1e` 再次一致的 4 条 stale 路径（`src/app/settings-history.ts`、`src/app/views/settings.ts`、`src/client/eval.tsx`、`src/limits.ts`），registered **237→230**；`node scripts/check-local-patches.mjs --strict` 复验 230 条全登记、无 stale。
- **live 数据清理**（与部署同一窗口执行）：备份 live 库到 `_backup/orchestrator-pre-speculate-removal-20261220.sqlite`；追加 `settings-version:25`（从 rev24 复制 settings 并删除 `speculate` 键，写 `settings-revision=25`），删除 KV `settings-block-revision:speculate` 与 `speculate:*`（cursor/job/quota/stats；历史 settings-version:23/24 保留不动）。新构建加载后 `superagent_status` 不再含 speculate 字段；旧 `settings-version:23/24` 仅作历史快照，不参与当前设置解析。
- **归属更新**：原 §8.2 中 `src/app/speculate.ts`、`tests/speculate.spec.ts`、设计稿等行按本节作废（§8 保留为当时快照，不再代表当前树）；Speculator 不再是本地模块，`src/app` 的本地 effect 为 Bili Outbox / Recall / Watchdog 三类（+ transcript、todo_write）。`docs/SUPERAGENT-REFACTOR-ACCEPTANCE-20261220.md` 的 rb-speculate 行改为「已验收并移除」，「接下来」第 3 项标为已处置；Watchdog 仍按主人 19:12 同意保持只读观察现状。
