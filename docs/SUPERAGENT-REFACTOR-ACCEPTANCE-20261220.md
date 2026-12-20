# Superagent 双窗重构：验收对照（2026-12-20 16:15）

> 对照当前 goal objective ①–⑥ 的现场状态；逐条证据在 `docs/SUPERAGENT-REFACTOR-STATUS-20261219.md`（下称 STATUS，§1–§40）、`docs/SUPERAGENT-REFACTOR-DESIGN-20261219.md` 与 `antworks/LOCAL-PATCHES.md`。
> 标记：✅ 已真机通过 / ◐ 单测或部分覆盖、真机未验 / ✗ 未做。**本文件不是完成声明**：⑪–⑯ 的 ◐/✗ 就是还欠的。

## 总览

| Goal 条目 | 状态 | 一句话证据 |
| --- | --- | --- |
| ① 技术债清点、角色/事件/状态/权限契约、官方基线差异 | ✅ 文档 | DESIGN v1.4 + LOCAL-PATCHES.md + 审计（`tmp/rb-*.md`）；PARITY 差异无删除；P1–P4 逐阶段真机门记录 |
| ② 跨窗事件契约（唤醒/摘要/查询/急停/待答/状态） | ✅ | `flow_fact`+`notice`+`wake`+`bridge_cursor` 与 FrontBridge；digest 52ms accepted→consumed；忙碌积压后空闲投递；outbox 140–144 全 sent；S5/S6 真机 |
| ③ 前台窄工具 / API / 面板同源 | ✅ | 8 个 `superagent_*` 仅注册在前台 Agent；面板 §25/§36（停止全部、逐票停止、note、重试）真机通过；HTTP/工具同走 TaskService；command 幂等 |
| ④ 面板可见内部会话、worker 技能、CUA 策略 | ✅ | transcript 查看器（摘要+展开全文）；worker `skill(dsh-doc)`、`todo_write` 真机（S8）；CUA 按窗口审批与 fail-closed 写入 006 P4a S7 补记 |
| ⑤ 本地扩展边界 / 上游合并 / 回滚 | ✅（本机） | LOCAL-PATCHES.md 升级流程 + `scripts/check-local-patches.mjs` 自动校验（237 路径登记在 `scripts/local-patches-boundary.json`，6/6 自测）；`deploy-local.mjs` 三副本 sha 一致；`rollback-local.mjs` 5 自测 + **live 回滚演练**（STATUS §31/§37、006「部署与回滚操作」）；备份 `_backup/deploy-*` |
| ⑥ 真实宿主端到端验收 | ◐ 大部分过，少数待真实外部输入 | 见下「逐项」 |

## ⑥ 逐项（真机）

| 验收项 | 状态 | 证据 |
| --- | --- | --- |
| 唤醒时延、合并/过期、状态 | ✅ | P2 探针 `bfe925db…`；P3 submit→front trigger→票 completed；digest accepted→consumed ~52ms；notice 合并/过期/重消费单测 + live 多次 digest（含 15:03 积压后投递） |
| 提问往返（待答-答复） | ✅ | S5 真机（`ef8f08f0…` 暗号青灯）；S2 审批卡真人（`93dfe699…`）；retry 审批卡 |
| 单票与全部急停 | ✅ | 停止全部（票 83 `60ebb3a6…`）；逐票停止（票 87 `01dad5d2…` 05:17:42Z `actor=panel/tool=stop/succeeded`，ended by human stopped） |
| 面板可达 / 只读与操作 | ✅ | P4b 全部：transcript、note 往返（note-1016）、停止全部、逐票停止、**重试**（票 `e7ec1e2a…` 07:35:39Z command #35 `tool=retry actor=panel succeeded` → 新 assignment ready → completed） |
| worker 工具/技能面 | ✅ | S8：worker header 36 工具含 `skill`/`todo_write`；`skill(dsh-doc)` 返回文档；`todo_write` 落事件（探针四/六/七/八） |
| CUA 按应用审批策略 | ✅（策略） | 按窗口记住：前台批准 `哔哩哔哩.exe` 后无卡通过；worker 不继承→超时未授权（fail-closed）；隐藏调度无 CUA。写入 006 P4a S7 补记 |
| B 站统一 v1.5 / M3 主人私信闭环 | ✅ | 4 条主人 DM → 5 条 outbox（OB140–144）全 sent；补发「你是谁呀」「C盘」两条；dropped 报告不再提示「必须 reply」；重复 fanout 票 dropped 不重发 |
| B 站旧值守退役 | ✅（配置级） | `peakValley:false`、`dmMode:off`、旧两源 settings off；`_scratch` mtime 未动 |
| Watchdog v1 | ✅ v1 | 上线 3aaa8e6；真机 `health.watchdog` ready（0 findings；last tick 每次重启后 ~60s 更新）；**未在 live 制造 raised 场景**（单测+真实 Store/FrontBridge 集成覆盖） |
| Recall v1 | ✅ | 6ac6b16：票 `e85e56a2…` completed → Honeykeep `own-229b4f73…`（project `superagent-tickets`, observed, evidence pointer）→ `memory_search` 命中；`health.recall` ready；测试临时 DB 不碰生产 |
| 部署/回滚 | ✅ | 见 006「部署与回滚操作」；live 回滚→旧构建重载（starting/ready）→重新部署当前构建（watchdog ready 07:40:47Z） |
| 自动化回归 | ✅（负载下有抖动） | 最新全量 **1476 passed / 18 skipped**（79 passed | 1 skipped files）、tsc 0（`6ac6b16`）；多次全量在机器高负载时出现 0–4 例 5s 超时失败，单独复跑均通过 |
| 飞书路径不回归 | ◐ | feishu source 单测（`sources.spec.ts` 71 例）过；**未做真机外部飞书消息回归** |
| GitHub 三仓 issue/PR 端到端 | ✗ 暂缓 | allowed 仅 `StarflowDream`＝agent 自己（Source 跳过自己）；三仓 open issue/PR＝0；主人 14:2x 指示「第二个账号暂时用不上，先不测」（STATUS §29） |
| B 站 M3 其余真机盲区 | ✗ 待真实消息 | 阿箸Azure 私信、普通用户私信（礼貌回复/不执行命令）、评论 Policy、风险命令先向主人确认一次——均需真实对应账号来信/评论，live 无人可造 |
| Watchdog v2 | ◐ 观察规则上线；语义偏离/自动恢复明确未做 | progress-stalled（仅 running + 无 parked report/无 attention/无 undelivered + agent idle 且无 job/subagent/pending effect + 超过 progressStaleMs）、repeated-failure（failureWindowMs 内 ≥failureThreshold 次 failed 且最新仍 failed）、question-reminder（Question 仍 open 且超过 questionRemindMs 只提醒一次）已上线（STATUS §44；单测 11 + 集成测 4；live health.watchdog ready、0 finding）。旧 `_scratch` 常驻值守已退役（STATUS §45：两个计划任务 Disabled、旧 loop 进程已停、`self/brief.mjs` 旧桥移除；脚本/日志/状态保留并备份）。**未做**：偏离 mandate 的语义评估（确定性 Watchdog 不判语义）、Phase 2 自动恢复（需新 actor/审计/限额/canRetry，保持零自动恢复）、live 制造 raised 场景；旧 `_scratch` verifier 有独立重跑价值但当前无消费者，已停常驻，可作手工入口 |
| rb-speculate 投机执行 | ◐ live 验收完成，收益未证明，已关闭 | v1 已落地并部署（b1a0b7d，STATUS §42/§49）。2026-12-20 19:21–19:27 限时 live：probe1 显式 accept 意外造内部工单 31210efd 并完成/回信本机信箱（非 Speculator 所为，已如实记 STATUS §49）；probe2 经 watchdog-test 无票线程 inferred→would_accept(copy)→Speculator 生成 job 91783e62（active, draft 1288B, run_ms 3, files[]），status launched1 active1 useful0 discarded0 failed0。已写回 enabled:false（settings rev24）。未证明真实收益：observe 下 local 无同线程 accept→useful 不可达，草稿只写 KV 无消费者；建议按不采用处理另立清理项移除 v1 或明确冻结。未做真 LLM runner。 |
| rb-verify 收尾 | ✅ 文档/清理 | 本文件 + 006 运维/回滚节 + 007 模块表已定稿；旧 `_scratch` watchdog/verifier 常驻值守退役、`self/brief.mjs` 旧 watchdog 桥移除（STATUS §45）；旧别名（`DSH_SUPERAGENT_LOCAL_ALLOWED`、`masterSessionId`/`masterId` HTTP 字段、`DSH_SUPERAGENT_MASTER_SESSION_ID`、客户端 `openSession` 管道）已在 313af1b 核验移除，仅保留内部 KV 键兼容；`LOCAL-PATCHES.md` §8 已登记 `f05e17e..5f4386c` 全部本地改动、升级策略与剩余迁出债。宿主级故障注入脚本仍见下一行（◐） |
| 故障注入回归（宿主级） | ✅ 脚本化进程/存储级 | `node scripts/fault-injection.mjs` 五场景矩阵 83 passed（exit 0）：真实子进程在 `BEGIN IMMEDIATE` 中被 SIGKILL 后重开 Store 无半写行、原提交完好、`PRAGMA integrity_check=ok`、可继续写；子进程提交 `watchdog.raised` flow_fact 后投影前退出，重启 Store+FrontBridge 恰好折叠/投递一次，二次重启不重复；FrontBridge 重启/租约/queued_host/双连接（4 passed）；runtime 并发（57 passed）；Watchdog tick 失败回滚（1 passed）。另有自然真机证据：宿主重启中断 assignment→`endedReason:hostRestarted`→恢复 assignment 带提示继续（05:43Z 票 86）、重复 fanout（148/149）、412→blocked→人工 retry、broker 拒收/模块缺失/写失败重试单测。未在 live DSH 宿主上故意杀进程（会打断真实会话），也未模拟整机断电 |

## 现场

- 仓库 `D:/Documents/deepseek-harness/dsh-own/antworks`，分支 `refactor/superagent-two-layer-20261219`，HEAD `6ac6b16` = 远端 = live 构建。
- live `lib/index.js` sha256 `b0314cbab4c42d4aea38db8fa2e184a21aed9a1e571305540dd36fbfa8223379`（三处一致）；备份 `_backup/deploy-20261220-160524`（最近）。
- 最近一次 `superagent_status`（08:07:15Z）：open=0；health 全 ready（recall「1 ticket conclusion(s) remembered, last write 08:06:58.968Z」；watchdog `0 finding(s)` last tick 08:06:56Z；bili `dm sessions 17; fetched 10; new 0`）。
- 测试：`node node_modules/vitest/vitest.mjs run` → 79 passed | 1 skipped files、1476 passed | 18 skipped；`node node_modules/typescript/bin/tsc --noEmit` → 0。
- 数据：orchestrator `tickets 89 / triggers 150 / outbox 144`；Honeykeep 1 条 `superagent-tickets` active（own-229b4f73…，验收记录）。

## 接下来（未完成，按优先级）

1. **真机外部输入类**：等真实消息/评论触发后验阿箸Azure 私信、普通用户私信、评论 Policy、风险命令确认；飞书真机回归。
2. **Watchdog 后续**：一次 live raised 场景验收；若要做偏离 mandate 的语义评估或 Phase 2 自动恢复（明确规则/新 actor/审计/限额/`canRetry`），需另立决定；旧 verifier 若要恢复自动复核需补消费者与解析器修正。
3. **rb-speculate 后续**：live 限时验收已完成（STATUS §49）：管线可触发但收益未证明（observe 下 useful 不可达、草稿无消费者），已恢复关闭；待主人决定「移除 v1 / 明确冻结为实验件」，真 LLM 只读定位 runner 未做。
4. **rb-verify**：文档/清理与故障注入矩阵已完成；无必须项。剩余为环境中性可选项（真实宿主杀进程演练、旧 verifier 重启用等），需另立决定。
5. 18:00 B 站值班轮（自动触发）。
