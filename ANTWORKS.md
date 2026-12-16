# 蚁坊 Antworks —— 改过的 superagent

本仓是 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的**本地改进叠加（fork）**：上游 MIT，基线是上游 `main` 的 `8c32a9d`（第一个提交 `092f026` 是 vendor 上游原样快照）。上游自己的 `README.md` / `SETUP.md` / `docs/` / `LICENSE` 都保留且仍适用；本文件只记**我们叠加了什么、怎么跑、边界**。

## 相对上游的改动（2026-12-15 ~ 12-16 本机开发）

1. **本地模式 / Windows 补丁**（12 个上游文件被改 + 6 个新增）：
   - 新增 `src/sources/local.ts`（本机信箱触发源）、`src/watchdog.ts`（只读看护扫描）、`src/app/master-session.ts`；
   - 修改 `src/app/runtime.ts`、`sessions.ts`、`setup.ts`、`src/deployment.ts`、`src/policy.ts`、`cordis.patch.yml`、`package.json`、`tsdown.config.ts`、`docs/006-deployment.md`、`docs/007-architecture.md` 及对应 tests（delivery/runtime spec）；
   - 配套新增 tests：`tests/local.spec.ts`、`tests/master-session.spec.ts`、`tests/watchdog.spec.ts`。
2. **B站评论源** `src/sources/bili-comments.ts`（+ `tests/bili-comments.spec.ts`）：
   - 只读：直接调 B站 `/x/v2/reply` 取 `videos.json` 最新 `videos` 支（默认 4）的第一页顶层评论；
   - 首轮只种已见游标不产出 Trigger；一条顶层评论 → 一个 Trigger/Thread（`thread=bv:rpid`）， `actor=评论者`，`human:true`；无 channel（**不自动回评论**）；
   - 配置：`pollSeconds`（60–86400，默认 1800）、`pageSize`（1–20，默认 10）、`videos`（1–36，默认 4）；默认 30 分钟轮询是被 412 风控教训后的保守值，可调低。
   - 路径不写死：`ANTWORKS_BILI_VIDEOS`（默认 `~/.dsh/antworks/videos.json`）、`ANTWORKS_BILI_CREDENTIAL`（默认 `~/.dsh/antworks/bili_credential.json`）。
3. **`ops/`**：watchdog / verifier 独立循环（从作者 `_scratch/superagent` 收进来的 4 个 `.mjs`，导入路径改成相对 `../src/...`；`verifier.mjs` 的声明白名单接受 `handoff.mjs --verify` 且工作区由 `ANTWORKS_VERIFY_WS` 指）。不含任何 `run-*.cmd/vbs` 个人路径包装。

## 依赖 / 构建

- 继承上游 `package.json`：`engines.node = ^22.19.0 || >=24.0.0`、`engines.dsh = ^0.2.1-alpha.2`；本机实际跑在 **DSH 0.3.0-rc.2 + Node 24.21**。
- 上游脚本：`pnpm build`（tsdown）、`pnpm typecheck`（tsc --noEmit）、`pnpm test`（vitest run）、`pnpm check`。
- **本机已验**：改完后 `tsc --noEmit` exit 0；`bili-comments.spec.ts` 6/6；构建并安装副本成功；真实 B站评论 2 条 → Trigger → Eval → Decision（实测 19:18）。
- **干净 clone 实测（2026-12-16 20:17，Windows / Node 24.21，`node_modules` 不入库）**：
  - `npm install` 直接装会因上游 peer 依赖冲突失败；`pnpm install --frozen-lockfile` 在本机报 EPERM；**`npm install --legacy-peer-deps` 成功**（184 packages，11s）。
  - `npx tsc --noEmit` → **exit 0**；`npx vitest run tests/bili-comments.spec.ts` → **6/6 PASS**。
  - `npx vitest run` 全量：**1168 passed / 40 failed / 16 errors（10 个文件）**（66s）；失败集中在 `service-script / commands / bundle-patch / deployment / environment / store` 等 POSIX 假设（`spawn sleep`、路径/权限、`delivery.spec` 3 条旧身份识别等）。**这些失败未在本轮归因**——其中一些是上游测试在 Windows 上的环境问题，也可能含我们改过文件的期望差异，不能当全绿。发布前需要 Windows(或 CI Linux) 上把全量 vitest 弄绿。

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
- `bili-comments` 只读顶层评论一页，不回评论、不抓楼中楼；风控 412 时只是报错等下次轮询；没有退避算法（固定间隔）。
- worker 权限未做最小化（沿用 superagent 的可写工作区设置）。
- 上游 `lib/` 是构建产物不入库；DSH 装载需要先 build（或用 `tsdown` 产出的发布布局）。
- `ops/` 是作者机器流程的抽离，未在干净环境实测。
