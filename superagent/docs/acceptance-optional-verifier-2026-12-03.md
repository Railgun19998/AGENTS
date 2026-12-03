# 按已确认计划选择独立验收

日期：2026-12-03。对应主开发文档 1.85 功能。没有新增真实模型调用或 QQ 测试消息。

## 当前行为

总控规划验收规则仅保留一句：

> 根据任务需要决定是否安排独立 verifier，并在计划中体现。

用户通过原计划与执行范围确认流程审阅分工，可退回要求增加 verifier。网页计划、任务详情和 QQ 计划概览 / 详情显示本轮是否安排独立验收，不增加审批阶段。宿主读取已确认计划中的 verifier 步骤，不根据模型报告临时豁免。

| 已确认计划 | 完成条件与记录 |
| --- | --- |
| 包含 verifier | 保留原独立验收门槛；所有本轮候选成果独立 passed 才完成。缺少证据、failed、pending、not_applicable、自验、过期版本及文件变化继续阻止完成 |
| 不包含 verifier | 所有工作项结束、成果来源有效且当前文件摘要一致后自动完成；清单 verification=not_requested、check_ids=[]、completed_at，界面显示“任务已完成 · 未独立验收” |

两条路径均保留不可变字节、SHA-256、版本、来源和计划绑定，完成前重新核对文件，撤销 Grant 并安排总控收尾。自检结论仅依据实际工作报告，不凭 ready 或缺少 verifier 自动记录已自检。历史已验收清单没有 verification 字段时按原语义兼容。已安排验收不能在执行中自动取消；重新规划仍需用户确认新计划及范围。

完成事务保存宿主 delivery.status 记忆原文，区分 stage=completed 与 verification；该原文进入任务抽取，项目回顾头部保留 verification。记忆流程不能产生授权或修改交付状态。

## 验证

新增回归覆盖无 verifier 的文件 / 纯文字任务完成、快照与哈希、完成前文件变化、禁止绕过已安排验收、状态持久化及记忆抽取、网页真实状态和 QQ 计划说明。相关证据位于 `.cache/optional-verifier/`。

最终定向检查 8 文件 **143/143 通过**，包括 6 项文档检查，完整结果为 `final-tests.json`。规划验收规则由 196 缩为 32 字符，收尾规则由 231 缩为 208 字符，两处共减少 187 个 JavaScript 字符串长度单位。

扩展回归 10 文件 244 项为 238 通过 / 6 失败；六项分别为四种 AGY ACP 审批、一次故障重试和一次原生转发断言。在项目内隔离副本恢复原强制验收门槛后，六项均以相同原因复现；未修改这些无关协议实现或降低断言。对照为 `regression-final.json` 与 `baseline-tests.json`，不是全仓回归。

类型检查、本机及插件隔离构建已通过。浏览器工具返回 `The browser access host is unavailable`；本轮没有截图、各尺寸或目测验收，网页行为由 JSDOM 回归覆盖。受控工作项及隔离 HTTP 验证不代表真实总控选择 verifier 的质量已经验收。

隔离候选检查 `candidate-smoke.json` 已通过：直接执行编译后的可选 / 必需验收门槛，确认文件变化阻止完成、HTTP 返回真实状态、冻结文件下载哈希一致、QQ 计划说明正确，服务实际前端摘要匹配候选。`prepared.json` 核对函数外文本及其余 101 个应用文件保持；候选不打包加载其他并行开发。

16:14:56（香港时间）已完成本机 4178 加载复核。空闲检查、在线 SQLite / 应用备份及加载前复核通过，仅替换四个应用文件中的指定函数 / 常量。105 个候选文件、首页 / 会话接口和实际前端摘要匹配；19 张业务表完全一致，全部 1,053 条原 KV 保持，密钥摘要保持。启动新增一条 master-chat-memory-index 派生索引；只读对照核实其会话已存在、值等于原会话版本。初次全库不变断言因此失败，随后复用加载器对已核实派生索引的逐行白名单检查通过；没有恢复或改写原业务数据。

正式证据为 `.cache/input-output-upgrade/optional-verifier-loaded.json`，备份为 `.cache/input-output-upgrade/optional-verifier-backup-1796285647673/`。未重放原任务，隔离服务已关闭。本轮加载只涵盖 1.85 可选验收；主文档中并行的 1.86 规划探查功能仍按其自身加载记录判断。

## 修改文件

- [master-prompts.ts](../src/cluster/master-prompts.ts)：规划一句规则，收尾按真实验收状态答复。
- [delivery.ts](../src/cluster/delivery.ts)、[delivery-model.ts](../src/cluster/delivery-model.ts)：按计划执行门槛，持久化验收状态，保留版本及哈希。
- [engine.ts](../src/cluster/engine.ts)、[project-memory.ts](../src/cluster/project-memory.ts)：宿主完成状态原文与项目任务回顾标记。
- [task-delivery.tsx](../src/client/task-delivery.tsx)、[task-approvals.tsx](../src/client/task-approvals.tsx)、[cluster.tsx](../src/client/cluster.tsx)：完成结果及计划审阅说明。
- [qq-approval-card.ts](../src/cluster/qq-approval-card.ts)：QQ 概览及完整计划说明。
- [交付回归](../tests/task-delivery.spec.ts)、[交付网页回归](../tests/task-delivery-ui.spec.tsx)、[计划审阅回归](../tests/chat-approvals.spec.tsx)、[总控提示回归](../tests/master-prompts.spec.ts)、[项目记忆回归](../tests/project-memory.spec.ts)、[QQ 卡片回归](../tests/qq-approval-card.spec.ts)、[原生派发回归](../tests/native-execution.spec.ts)：验证行为与新完成状态。
- [主开发文档](../../开发文档.md)、[README](../README.md)、[架构](007-architecture.md)、[项目记忆](project-memory.md)、[Windows 开发记录](windows-cluster.md)：当前合同及验证边界。
- [加载器](../scripts/load-input-output-upgrade.mjs)、[加载入口](../scripts/load-input-output-upgrade.ps1)：增加 optional-verifier 阶段及严格派生索引复核。
