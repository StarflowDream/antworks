# 蚁坊 Antworks —— 改过的 superagent

本仓是 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的**本地改进叠加（fork）**：上游 MIT，基线是上游 `main` 的 `8c32a9d`（第一个提交 `092f026` 是 vendor 上游原样快照）。上游自己的 `README.md` / `SETUP.md` / `docs/` / `LICENSE` 都保留且仍适用；本文件只记**我们叠加了什么、怎么跑、边界**。

## 相对上游的改动（2026-12-15 ~ 12-16 本机开发）

1. **本地模式 / Windows 补丁**（12 个上游文件被改 + 6 个新增）：
   - 新增 `src/sources/local.ts`（本机信箱触发源）、`src/watchdog.ts`（只读看护扫描）、`src/app/master-session.ts`；
   - 修改 `src/app/runtime.ts`、`sessions.ts`、`setup.ts`、`src/deployment.ts`、`src/policy.ts`、`cordis.patch.yml`、`package.json`、`tsdown.config.ts`、`docs/006-deployment.md`、`docs/007-architecture.md` 及对应 tests（delivery/runtime spec）；
   - 配套新增 tests：`tests/local.spec.ts`、`tests/master-session.spec.ts`、`tests/watchdog.spec.ts`。
2. **B站评论源** `src/sources/bili-comments.ts`（+ `tests/bili-comments.spec.ts`）：
   - 轮询：直接调 B站 `/x/v2/reply` 取 `videos.json` 最新 `videos` 支（默认 4）的第一页顶层评论；
   - 首轮只种已见游标不产出 Trigger；一条顶层评论 → 一个 Trigger/Thread（`thread=bv:rpid`），actor=评论者，human:true，addressed:'direct'（评论一律视为直接对账号说；只有 `policy.sources['bili-comments'].allowed` 里的评论者会成为 explicit，其余由 `admission.unlistedAddressed` 决定），带 channel（`thread=bili-comments:bv:rpid`，`address={bv,oid,rpid}`）；worker 的回复经 outbox POST `/x/v2/reply/add` 回到该评论（`csrf=bili_jct`、`plat=1`）；
   - 配置：`pollSeconds`（60–86400，默认 1800）、`pageSize`（1–20，默认 10）、`videos`（1–36，默认 4）；默认 30 分钟轮询是被 412 风控教训后的保守值，可调低。
   - 路径不写死：`ANTWORKS_BILI_VIDEOS`（默认 `~/.dsh/antworks/videos.json`）、`ANTWORKS_BILI_CREDENTIAL`（默认 `~/.dsh/antworks/bili_credential.json`）。
3. **B站出站通道**（2026-12-17 补）：`src/sources/bili-api.ts` 是两个 B站源共用的凭据/Cookie 与 WBI 签名（`wbiMixinKey`、`signWbiQuery`、短缓存 nav 密钥）；`src/sources/bili-dm.ts` 的 Trigger 带 channel（`thread=bili-dm:<uid>`），`kind.channel.send` 以 WBI（`w_rid`+`wts`）、`csrf=bili_jct` 发纯文本私信到 `/web_im/v1/web_im/send_msg`，`link` 返回 B站私信 UID 标签。两个源的失败策略一致：412/非 JSON/业务 `code!=0`/目标非法等终态失败抛可读 `BiliOutboundError` 后由 channel 转成 `'gone'`，outbox 结算为 `dropped/channelGone` 并**停止重试**（代价：消息不会自动重发，回执不保留错误文本，只留宿主日志 `console.warn`）；仅超时/网络异常抛给 outbox 按 5s→…→300s 退避。B站接口无幂等键，已成功但响应丢失后的重试可能重复；未做真实外网发送验证。
4. **`ops/`**：watchdog / verifier 独立循环（从作者 `_scratch/superagent` 收进来的 4 个 `.mjs`，导入路径改成相对 `../src/...`；`verifier.mjs` 的声明白名单接受 `handoff.mjs --verify` 且工作区由 `ANTWORKS_VERIFY_WS` 指）。不含任何 `run-*.cmd/vbs` 个人路径包装。
5. **B站回复口吻提示**（2026-12-17 补）：`prompts/replies.md` 末尾新增 `## Human voice on Bilibili comments and DMs` 英文规则节（orchestrator 与 worker 都注入 `runtime/replies`），要求像人回人、短而具体、口语第一人称，禁工作日志、旁白动作与套话；原回复协议段落不变。同节随后追加 `### Cadence: avoid the “鱼八股” pattern` 的 10 条英文节奏规则：去「鱼八股」是改骨架与节奏而非禁词表——别句句落判词或金句、别重复对称或三段排比、别默认「不是…而是…」骨架，别用定调句开场收尾或用短句拆行装主持人腔；允许普通连接、废话、模糊与停顿，句尾不硬甩总结，事实仍须精确。

## 相对上游的改动（续，2026-12-18）

6. **工单前置依赖**（参考 DSHGo 任务板的依赖解锁）：`orchestrator_route` 的 `kind=accept` 可带 `depends_on: ticketId[]`（最多 10 个）。`Ticket` 新增可选 `dependsOn` / `waitingOn`；前置还开着时工单保持 `working/queued`、首派工 pending 不启动、不占 worker 槽，`addInput` 与重启 `resume` 都不提前启动。前置以 `completed`/`merged` 结束后从 `waitingOn` 清除，全部清完自动启动首派工；前置以 `dropped`/`stopped`/`closed` 结束则等待方以 `dropped`（reason `dependency <id> ended <outcome>`）结束并逐级传播。接单时引用不存在或已失败的前置会被拒绝（`unknownDependency` / `dependencyUnmet`）；已成功的前置立即满足。卡片/工单详情带 `waiting_on` / `waitingOn`。不改数据库 schema（JSON 行内的可选字段）。

## 依赖 / 构建

- 继承上游 `package.json`：`engines.node = ^22.19.0 || >=24.0.0`、`engines.dsh = ^0.2.1-alpha.2`；本机实际跑在 **DSH 0.3.0-rc.2 + Node 24.21**。
- 上游脚本：`pnpm build`（tsdown）、`pnpm typecheck`（tsc --noEmit）、`pnpm test`（vitest run）、`pnpm check`。
- **本机已验**：改完后 `tsc --noEmit` exit 0；`bili-comments.spec.ts` 6/6；构建并安装副本成功；真实 B站评论 2 条 → Trigger → Eval → Decision（实测 19:18）。
- **干净 clone 实测（2026-12-16 20:17，Windows / Node 24.21，`node_modules` 不入库）**：
  - `npm install` 直接装会因上游 peer 依赖冲突失败；`pnpm install --frozen-lockfile` 在本机报 EPERM；**`npm install --legacy-peer-deps` 成功**（184 packages，11s）。
  - `npx tsc --noEmit` → **exit 0**；`npx vitest run tests/bili-comments.spec.ts` → **6/6 PASS**。
  - `npx vitest run` 全量：**1168 passed / 40 failed / 16 errors（10 个文件）**（66s）；失败集中在 `service-script / commands / bundle-patch / deployment / environment / store` 等 POSIX 假设（`spawn sleep`、路径/权限、`delivery.spec` 3 条旧身份识别等）。**这些失败未在本轮归因**——其中一些是上游测试在 Windows 上的环境问题，也可能含我们改过文件的期望差异，不能当全绿。发布前需要 Windows(或 CI Linux) 上把全量 vitest 弄绿。
  - （上面是 20:17 的初始基线记录；归因与修复见下面「全量测试归因（2026-12-16 21:15）」。）

## 在 DSH 里用

1. 上游 `SETUP.md` / `docs/006-deployment.md` 的 profile 配置：独立 profile `~/.dsh/profiles/superagent/package.json` 依赖 `"dsh-superagent": "link:<本仓路径>"`，`bundles` 里加 `dsh-superagent`（外加 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`）。首次装依赖先 `npm install --legacy-peer-deps`（或你在 Linux 上可试 pnpm）。
2. 启动：`dsh --profile superagent --no-open`（本机端口 3082）。
3. 启用 `bili-comments` 源：在 orchestrator 设置里给 `bili-comments` 设 `enabled:true` 与配置；或用它的 HTTP 设置 API（`PUT /orchestrator/api/settings/source:bili-comments`，需同源头 `x-orchestrator-request: 1`）。
4. 观测：`GET /orchestrator/api/state`（health/runtime ready）、`/orchestrator/api/overview`、`/orchestrator/api/settings`。数据在 `$DSH_HOME/state/superagent/orchestrator.sqlite`（`DSH_HOME` 默认 `~/.dsh`）。
5. `ops/` 可以直接 `node ops/watchdog-loop.mjs`（每 60s 扫一次）与 `node ops/verifier-loop.mjs`；它们读 `$DSH_HOME/state/superagent/`。作者机器上用计划任务/`.vbs` 常驻。

## 数据 / 凭据（绝不入库）

- `videos.json`、`bili_credential.json`（cookie）、`orchestrator.sqlite`、`*.log`、`*.jsonl` 状态——全部在数据目录（默认 `~/.dsh/...`），不在仓库。`.gitignore` 排除 `node_modules/`、`lib/`、`.artifacts/`、`.env`、`coverage/`。
- 要接你自己的 B站号：把 `videos.json`（`[{bv, oid}]` 或 `{videos:[...]}`）与 `bili_credential.json`（`{sessdata, bili_jct, dedeuserid}`）放好即可；没配时该 Source 轮询会报错，不影响别的源。
- 上游许可：MIT（根 `LICENSE`，版权归 upstream 作者）；本仓对上游的修改同样以 MIT 放出，保留上游署名。

## 已知限制

- 仅本机 Windows 验证；Linux/macOS 未测（补丁里有 Windows 适配）。
- `bili-comments` 轮询顶层评论一页、不抓楼中楼；评论/私信出站只发纯文本、没有幂等键（超时重试可能重复）；412/非 JSON/code!=0 为防撞风控直接丢弃不自动重发；出站签名与请求格式仅对照参考库与 mock 测试，未真实外网发送验证。
- worker 权限未做最小化（沿用 superagent 的可写工作区设置）。
- 上游 `lib/` 是构建产物不入库；DSH 装载需要先 build（或用 `tsdown` 产出的发布布局）。
- `ops/` 是作者机器流程的抽离，未在干净环境实测。

## 全量测试归因与 Windows 修复记录（2026-12-16 21:15，Windows / Node 24.21）

复跑命令：`npm install --legacy-peer-deps`、`npx vitest run --reporter=default --reporter=json --outputFile.json=.artifacts/vitest-round2.json`、`npx tsc --noEmit`。
本地证据（`.artifacts/` 不入库）：`.artifacts/vitest-baseline.json` / `vitest-round2.json`、对应 `.log` 与 `.artifacts/tsc-round2.log`。

| 口径 | 测试文件 | Tests | pass | fail | errors | skipped |
| --- | --- | --- | --- | --- | --- | --- |
| 初始基线（20:55） | 63（53 passed / 10 failed） | 1208 | 1168 | 40 | 16（`spawn sleep ENOENT`，全来自 service-script） | 0 |
| 修复后（21:15） | 63（62 passed / 1 skipped） | 1221 | **1203** | **0** | **0** | **18** |

`npx tsc --noEmit`：**exit 0**。基线里 `tests/environment.spec.ts` 整个文件在 import 阶段就失败（缺 `@deepseek-ai/dsh-http-proxy`），其 13 条测试未计入 1208；补依赖后终态为 10 pass + 3 skipped。因此终态总数 1221 = 1208 + 13，不是删了测试。

### 按根因分类

| 根因 | 基线失败 | 文件 | 处理与结果 |
| --- | --- | --- | --- |
| 可选/必需 peer 依赖未在根 `package.json` 声明。`npm install --legacy-peer-deps` 不装 peer，pnpm 会自动装 | bundle-patch 2 条（缺 `cordis-plugin-include`）；environment 整文件（缺 `dsh-http-proxy`） | `package.json`、`tests/bundle-patch.spec.ts` | devDependencies 加 `@deepseek-ai/cordis-plugin-include@1.0.10-alpha.1`、`@deepseek-ai/dsh-http-proxy@0.2.1-alpha.2`（`npm install --legacy-peer-deps` 成功，+3 packages）。bundle-patch 补上本地 `cordis.patch.yml` 新增的 `dsh-superagent-local`、`dsh-superagent-bili-comments` 两行期望；2/2 pass |
| 本地误改 legacy 用例，不是生产 bug | delivery 3 条 | `tests/delivery.spec.ts:59` | 相对上游 `092f026` 该行被改成不存在的 `source.kind='plugin:dsh-superagent'`；生产 `src/app/delivery.ts` 按上游 legacy `{kind:'plugin', plugin:'dsh-superagent'}` 识别。恢复上游用例，15/15 pass |
| 测试直接 spawn POSIX 命令（`env` / `sh` / `echo` / `sleep`） | commands 4 条 | `tests/commands.spec.ts` | 改用 `process.execPath -e ...` 跑真实子进程，保留环境覆盖/undefined 删除、退出码、不泄漏参数、Abort 中断与超时语义；Windows 无 POSIX 信号，`SIGKILL` 文案用 Node 信号错误形状检查。19/19 pass |
| Windows 跨盘 `path.join` 把绝对路径当相对路径拼 | prompts 1 条 | `src/infra/paths.ts` | 生产 `packagePath` 由 `join` 改为 `resolve`，后段绝对路径在任意盘符/平台都生效（prompt/skill 文件读取）；prompts 18/18 pass |
| 测试把 POSIX `/` 与 Windows `\` 混比，且 docs/007 表未列本地新增文件 | docs 3 条 | `tests/docs.spec.ts`、`docs/007-architecture.md` | `files()` / `listed()` 统一为 `/`，`basename()` 解析链接；补 `master-session.ts`、`watchdog.ts`、`bili-comments.ts` 及对应 3 个 spec 的模块/测试表行，更新插件数量描述。6/6 pass |
| 测试的 POSIX 假设：symlink 需管理员、PATH 用 `:`、`git --show-origin` 路径引号、`sh -c`、执行 `#!/bin/sh` 假 CLI | deployment 5 条（symlink EPERM 在 beforeEach 拦住全部）；environment 8 条 | `tests/deployment.spec.ts`、`tests/environment.spec.ts` | deployment：目录符号链接改 Windows junction，PATH 用 `path.delimiter`，Windows 上假 CLI 以 Git for Windows 的 `bash.exe` 执行（默认安装路径探测）；5/5 pass。environment：git 输出加 `-z` 避免平台引号；`sh -c` 改 `process.execPath`；symlink 测试改 junction，非普通文件拒绝用例在 Windows 用目录（文件符号链接需 SeCreateSymbolicLinkPrivilege）；3 条 shim 执行测试在 win32 显式 skip（见下） |
| POSIX-only 服务管理套件 | service-script 15 条 + 16 uncaught errors | `tests/service-script.spec.ts` | `scripts/dsh-superagent` 是 Python 脚本，`import fcntl` 并使用 `tmux`、`ps`、`sleep`；本机 `python3` 只是 Microsoft Store 占位符（`9009`），无 tmux/ps。整个套件用 `describe.skip` 限 win32（非 win32 原样运行）。15 skipped；16 个 `spawn sleep` 异常消失 |
| 假 CLI 用 `/bin/sh` 脚本（`$$`/`sleep`/`touch`/`%` 等），Windows execFile 不能执行 shebang | sources 6 条 | `tests/sources.spec.ts` | 把 feishu event consumer 夹具改成跨平台 Node 预加载假 CLI（`process.execPath` + `NODE_OPTIONS=--require=.../fake-lark.cjs`，模拟 ready/warn/never/flaky/events/late 与 runs/pid 文件）；`runFeishu` 的 consumer spawn 读 `process.env`，测试临时注入并在 afterEach 还原。6 条失败 + 原 1 条共 7/7 pass |
| Windows 无 POSIX mode bits | store 1 条 | `tests/store.spec.ts` | win32 上 `chmodSync` 不改 `stat.mode`（读回 0o666）；win32 仅断言目录存在且为目录、db 存在且为文件，非 win32 仍断言 `0o700/0o600`。1 条 pass；ACL 加固属未修限制（见下） |

### 跳过项与未修限制（明确边界，不当作通过）

- `tests/service-script.spec.ts` **15 skipped**（win32）：证据 `scripts/dsh-superagent` 头部 `#!/usr/bin/env python3`，`import fcntl`、调用 `tmux`/`ps`；本机 `python3 --version` 返回 “Python was not found… Store” 占位符，`where tmux/ps` 无。Windows 未移植该服务脚本；要在 Windows 上运行需另写原生服务管理实现，本轮未做。
- `tests/environment.spec.ts` **3 skipped**（win32）：3 条 `worker shims` 执行测试（run wrapper / fail unavailable/blocked / keep gh+lark-cli）。证据 `src/infra/environment.ts:89-101` 生成的是 `#!/bin/sh` 脚本并以 shell `exec` 执行，Windows `execFile`/PATH 无法执行无扩展名 shebang 脚本。文件落盘、foreign/legacy 标记拒绝、git 配置隔离、PATH 去目录等其余环境用例已通过；**Windows 原生 shim 未实现**。
- `src/app/store.ts` 的 `chmodSync` 在 Windows 不设置 POSIX 权限位，也不收紧 NTFS ACL（继承父目录 ACL）。测试在 win32 只验证类型/存在性，不等于“owner alone”已被代码强制；若要 Windows owner-only 安全属性需另做 ACL 加固。
- deployment 的 Windows 假 CLI 依赖 Git for Windows 自带的 `usr/bin/bash.exe`（或 `bin/bash.exe`）；若 CI 的 Windows 没装 Git Bash，那 3 条 setup 测试不能执行假 CLI，需要改夹具或平台判定。
- 基线里需要外部网络/账号/管理员权限的用例：本轮全量中没有把联网/账号/管理员权限用例记为通过；管理员权限缺失只影响需要创建文件符号链接的用例，已用 junction/目录替代或在 win32 跳过并记录。`npm install --legacy-peer-deps` 需要可访问 npm registry（本机成功）。

## DSH 0.3.0-rc.3 桌面宿主兼容补丁（2026-12-16 22:40）

桌面端 `desktop` profile 装入本包后，真实执行“从本窗口发只读任务 → Trigger → Decision(accept, explicitRouted) → Ticket → Assignment → worker → 回执”成功；但 worker 提交 `ready` 结束工单时，面板出现 `AggregateError: Stopping the background work of worker-<ticket> failed`。

- 根因：本包 `src/executor/background.ts` 调用 0.2.x 的 `subagents.listChildren/drainChildren/waitForChildren`；DSH 0.3.0-rc.3 的 `SubagentRuntime` 已移除这些方法，改为 `listDescendants/drainDescendants/waitForTreeWork`。旧调用被 `stopBackground` 捕获进 `AggregateError`；本次工单已完成且无 stuck（open=0/active=0），但会持续报假红并影响真实子代理清理。
- 修复：`src/executor/background.ts` 按方法存在性兼容两代 API；0.3.x 用 `waitForTreeWork(root)`，`listDescendants(rootSessionId)` 过滤 live child，存在 live child 时 `drainDescendants([agent])`；0.2.x 旧分支保留。
- 新增测试：`tests/background.spec.ts` +3 条（rc.3 waitForTreeWork、drainDescendants、仅 inactive 不 drain），共 8/8。全套在清理掉宿主注入 env 的子进程环境（见下）后：**1224 tests = 1206 pass / 0 fail / 18 skip**；`npx tsc --noEmit` exit 0；`npm run build` exit 0。
- 安装落位：rc.3 的版本闸对本包 `engines.dsh=^0.2.1-alpha.2` 不自动放行，桌面 profile `compatibility.json` 对该精确版本加了 `0.3.0-rc.3` 豁免（并已用隔离 rc.3 `--dump-config` 验证）。安装/升级前仍应先做隔离预检与 profile 备份。
- 已知宿主副作用（2026-12-17 已修，见文末「Worker 环境改为 per-worker 作用域」）：`Setup` 的 `applyEnvironment()` 曾把 worker git 隔离变量与 `worker-bin` 前缀直接写进宿主 `process.env`（`GIT_CONFIG_GLOBAL`、`PATH` 等），并入桌面共享宿主后主会话的 shell 子进程也会继承。现已改为 per-worker scope，仅旧宿主保留回退。
- 当前安全档：桌面 `eval.mode=observe`（仅可信明确请求进入工单；其余只记 `would_accept`），`dsh-superagent-bili-comments` 禁用、`dsh-superagent-github` 禁用，local 白名单为 `watchdog-test` 与 `本窗口`；待可信链路稳定后再决定是否扩大来源。

## 隐藏后台 orchestrator/worker 会话（2026-12-17，DSH 0.3.0-rc.3）

需求：Superagent 的 orchestrator 与 worker Session 不出现在 DSH 普通侧栏/会话列表，但后台继续运行、`sessionController.resolveAgent`/`prompt` 可用。

- **rc.3 可行性（安装包 `app.asar` 源码核对）**：`@deepseek-ai/dsh-client-ui-workspace/lib/client.js` 的 `sessionVisible` 无条件隐藏 `origin === 'side'` 与 `'subagent'`；`@deepseek-ai/dsh-agent/src/index.ts` 的 `CreateAgentOptions.meta.origin?: SessionOrigin`；`@deepseek-ai/dsh-session/src/validation.ts` 允许 `'subagent' | 'side' | 'rewind'`，且没有要求 `side` 必须带 `parentSession`；`@deepseek-ai/dsh-api-session-controller/lib/index.js` 的 `hasApiSessionSubagentOwner` 只拒 `'subagent'`，因此 `'side'` 下 `resolveAgent`/`prompt` 仍走普通路由。`sessionController.create`（`src/commands.ts`）没有 origin 入参，只有 `fork` 接受 `origin:'side'`（且 fork 需要 source 与会话前缀，不适合新建空会话）；`command.create` 的 `agent_controller.createSession` 最终调 `ctx.agents.create({sessionId, agentOptions, meta:{cwd, agentPreset}, setup})`。
- **实现**：`src/app/sessions.ts` 的 `Sessions.ensure` 对新建会话调用 `hiddenSessionComposer`：复刻 rc.3 controller 的 `agentPresets.resolve(agentPreset)` + `setup` 里 `presets.mount(agentCtx, resolved.id)`、`agentDefaultModel.currentSelection()` 活 getter 作为 `agentOptions`、`meta:{cwd: canonical(workspace.path), origin:'side', agentPreset: resolved.id}`，再 `workspace.attachSession(sessionId)`；之后照旧 `resolveAgent`、`initializeRoleModel`、装饰、`danger-full-access`、改名。降级：只有宿主同时提供 `ctx.agents.create`、`agentPresets.resolve`+`mount`、`workspace.attachSession` 才走 side 路径，否则继续旧的 `sessionController.create`（会话保持可见、功能不变）。未改宿主 asar/数据库；未用 `archiveSession`（会触发 gate wake）。rc.3 controller 在 setup 里还装了一个仅展示用的 model-switch notice（`installModelSelection`），它在新旧 DSH 的签名不同，本适配器省略；模型路由由活 `agentOptions` + `initializeRoleModel` 保证。
- **旧会话处理（不迁移）**：`origin` 是创建时固定的持久 `SessionHeader` 元数据，rc.3 没有受支持的修改 API；本插件不改写 header/log、不删历史、不自动迁移。升级前已有的 orchestrator/worker 会话仍是普通可见会话，可继续 resolve/prompt/续跑；只有升级后新建的会话隐藏。可选人工办法：给 dispatcher 配一个**新的、未使用过的** session id（profile `orchestratorSessionId` 或 env `DSH_SUPERAGENT_MASTER_SESSION_ID`），下次启动会新建隐藏 orchestrator，旧会话留在历史里；旧工单的 `worker-<ticketId>` 仍可见，新工单的 worker 隐藏。没有自动迁移命令。
- **测试**：新增 `tests/session-origin.spec.ts` 5 条（orchestrator/worker 以 side 创建并挂载预设/关联 workspace/可 resolve+prompt、缺 rc.3 形状时降级、有 `agents.create` 但缺 preset resolve/mount 时不调用它而降级、既有普通会话不迁移）。先红（2 failed / 3 passed）后绿 5/5。`npx tsc --noEmit` exit 0；清理宿主注入 env（`GIT_ASKPASS`、`GIT_CONFIG_GLOBAL`、`GIT_CONFIG_NOSYSTEM`、`GIT_TERMINAL_PROMPT`、PATH 里的 `~/.dsh/state/superagent/worker-bin`）后 `npx vitest run`：**64 files = 63 passed / 1 skipped；1237 tests = 1219 passed / 0 failed / 18 skipped**（比 d53e5c5 记录的 1224 多 13：9ca33d3 自带的测试 + 本次 5 条）；`npm run build` exit 0。
- **未做/边界**：未重启或重装桌面端，因此真实 rc.3 桌面里的运行时效果与“旧列表是否立刻消失”未在本轮实测；可行性依据为安装包 `app.asar` 内 rc.3 源码 + 单测模拟（含 `resolveAgent` 对 subagent 拒绝、对 side 放行的语义）。未做客户端过滤（B 方案），因为 A 对新会话可行且不改宿主 UI。

## Worker 环境改为 per-worker 作用域（2026-12-17，DSH 0.3.0-rc.3）

- **根因**：`src/app/setup.ts` 的 `Setup.resolve()` 调 `applyEnvironment()`，把 `agentVariables()` 与 `worker-bin` 前缀永久写进桌面共享宿主 `process.env`（`GIT_CONFIG_GLOBAL`、`GIT_CONFIG_NOSYSTEM`、`GIT_ASKPASS`、`GIT_TERMINAL_PROMPT`、`PATH` 等），仅 stop 时还原；主对话的 shell、测试子进程和其他插件全部继承。直接跑 vitest 时 `runtime.spec.ts` 的 undefined 断言因此失败。
- **rc.3 机制核对**（`app.asar` 解包到 `.artifacts/env-scope` 的 rc.3 源码）：`dsh-shell-env` 的 `ctx.shellEnv.register` 只接受 `DSH_*` 键，不能设 `GIT_CONFIG_GLOBAL`/`PATH`；模型侧 `dsh-tool-pwsh`/`dsh-tool-bash` 的 `execute` 把 `ShellExecRequest` 交给 `ctx.shell.resolve()`，不暴露普通 `env`。可行的公开 seam 是 `ShellExecRequest.env`/`ShellExecSpec.env`：`dsh-pwsh-local`/`dsh-bash-local` 的 `spawnSpec` 把 `spec.env`（含 `undefined` tombstone）交给 `ctx.subprocess.spawn`，`dsh-subprocess-local` 的 `childEnv` 把它叠在 `scrubbedParentEnv()` 之上。worker preset（`cordis.patch.yml`）把 `shell` 组设为 `isolate: { shell: true }`，这组 `tool-pwsh`/`tool-bash` 使用的是该 preset 自己的 `ctx.shell` 实例；rc.3 `AgentPresetRegistry.serviceFor(agent, 'shell')`（`dsh-agent-preset-registry/src/index.ts:371-379`）能取到这个隔离实例，主会话的 `standard`/router 实例不受影响。`tools/execute` waterfall（`dsh-tools/src/events.ts:29`）提供对每次工具分发的 agent 上下文，可在不分发时设置 `AsyncLocalStorage`。
- **实现**：`src/infra/environment.ts` 新增 `workerEnvironment(stateDir, path)`（纯 overlay：`agentVariables` + `PATH=worker-bin:<host PATH 去掉 worker-bin>`）、`withWorkerEnvironment`（`AsyncLocalStorage`）和 `scopeWorkerShell`（包装 `resolve()`；仅 ALS 激活且处于 worker 树工具调用时把 overlay 合并进 `spec.env`，worker 值覆盖 request 自带 env）。`Setup.bindWorkerEnvironment(agent)` 在 worker 的 `Sessions.decorate` 与 worker 子代理的 `limitSubagent` 时调用：rc.3 走 `ctx.agentPresets.serviceFor(agent,'shell')` 绑定（子代理共享的 `standard` preset shell 实例也可绑定，靠 ALS 只在 worker 后代调用时生效，宿主/其它角色调用不受影响）；老宿主（没有 `agentPresets.serviceFor`）首次绑定时才应用旧 `applyEnvironment()`，stop 时 `restore()`（兼容回退）。`Sessions.install()` 注册 `tools/execute` waterfall，以 worker/子代理树判断进入 ALS scope；`Setup.resolve()` 不再写全局 env。antworks 自己的 worker 命令（`workerProbe`、`verifyEnvironment`、`verifyDirectory`、`prepare`）全部显式把 `workerEnvironment()` 作为 DSH subprocess 的 `env` 传入，`verifyDirectory` 签名加 `stateDir`。
- **测试**：`tests/environment.spec.ts` +3（overlay 值/PATH 去重/tombstone 与不改 `process.env`；同一共享 shell 的 worker/host 调用与异步间隔隔离；git 检查显式传 worker env）；`tests/runtime.spec.ts` 改 2 条 + 新增 2 条（setup/worker/stop 前后 `process.env` 完全相等且只 worker shell 拿到 overlay；`tools/execute` waterfall 下 worker 与 worker 子代理的 shell 得到 overlay、orchestrator/无关会话不得；无 `serviceFor` 宿主回退到全局 env 并在 stop 还原）；夹具 `tests/fixtures/host.ts`、`tests/runtime.spec.ts` 默认提供 `agentPresets.serviceFor` 假 shell，`tests/session-origin.spec.ts` 的 `SessionsHost` 补字段。
- **验证**：`npx tsc --noEmit` exit 0；`npm run build` exit 0；清空宿主注入的 `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_NOSYSTEM`/`GIT_ASKPASS`/`SSH_ASKPASS`/`GIT_TERMINAL_PROMPT`/`GIT_CONFIG_*`/`GIT_AUTHOR_*`/`GIT_COMMITTER_*`/`GH_TOKEN`/`GITHUB_TOKEN` 并把 `worker-bin` 从 PATH 去掉后 `npx vitest run`：**64 files = 63 passed / 1 skipped；1242 tests = 1224 passed / 0 failed / 18 skipped**（比上次 1237 多 5：environment +3、runtime +2；首次全量时 `tests/migration.spec.ts` 出现过一次 5s 超时，单独重跑 19/19 通过、第二次全量绿）。`tests/docs.spec.ts` 6/6。
- **未解决边界**：overlay 只覆盖 (a) worker Session 经 preset 隔离 shell 执行的 `pwsh`/`bash` 工具调用（含其子代理与后台 job）与 (b) antworks 自己的 worker 子进程；其它不经该 `ctx.shell` 的 DSH 能力（终端会话、MCP 服务器、第三方插件、工作流内直接 spawn）仍继承宿主环境（`scrubbedParentEnv()` 会去掉 KEY/PASSWORD/SECRET/TOKEN 形状变量及 `DSH_*`），绝对路径程序也可绕过 `worker-bin`。DSH 无 `agentPresets.serviceFor` 的旧宿主回退期间仍是进程级注入，只在 stop 还原。未重启或重装桌面端；真实 rc.3 宿主上 `serviceFor(agent,'shell')` 的行为按解包源码 + 单测模拟核对，部署后的桌面验证由 lead 完成。
