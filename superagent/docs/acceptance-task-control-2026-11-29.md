# 群聊统一控制当前任务（2026-11-29）

群聊消息保持 TaskGroup.mode。总控在当前消息调用中选择回复、固定活动接收方或宿主列出的任务动作；宿主核对动作、版本与原权限，再由 Engine 执行。普通进度询问保持任务状态；运行中和 waiting_input 可以调整计划、暂停、按原范围恢复或终止。待确认时也可明确确认 / 退回当前计划或执行范围，不会同时批准两个阶段。

重新规划继续使用同一 TaskGroup，保留旧文件和报告，向主控保存 execution.snapshot，撤销旧授权并停止旧执行；新计划等待确认。暂停保存 paused 标记并保留原授权，不再自动调度。原生进程退出前不能恢复，原进程迟到结果不写为完成；恢复沿用已保存会话，只重试未完成的受阻工作项。

## 验证

- 受控测试通过真实 SQLite / Engine / Effects / HTTP 与原生协议进程检查任务生命周期；JSDOM 从实际群聊输入框发送跳过要求，验证同任务新计划、回执和消息去重。
- 覆盖纯询问不改变授权、运行中重规划 / 暂停 / 终止、原会话恢复、进程退出前禁止恢复、已完成报告保存、版本变化 / 授权撤销 / 会话缺失拒绝、阶段确认不越级，以及原有转交 / 幂等 / 取消流程。
- 最终定向检查为 10 文件 180 项全部通过，命令覆盖 task-messages、runtime-conversation、steering-workspace、native-execution、cluster-workspace、cluster-memory、cluster-history、orchestrator、chat-approvals 和 docs；报告见 task-control-tests.json (local evidence excluded from source export)。`npm run typecheck`、`npm run local:build`、`npm run build` 均通过。之前的 170 / 171 项及收尾复查为重复子集，不相加为全仓结果。
- 使用当前已配置的 AGY / gemini-4-neon-high，在隔离 SQLite 及合成工作项中实际验证：“只解释原因”保持 waiting_input，不恢复或调整；“跳过报错分析步骤，复用成果继续验证”返回 replan，并生成只含剩余验证步骤、引用本任务已有成果的新计划，停在 awaiting_plan_approval。分别见 询问实测 (local evidence excluded from source export)和跳过后重规划实测 (local evidence excluded from source export)。前者约 28.3 秒；后者含任务控制及正式规划两次模型调用，合计约 72.7 秒。未修改实际 Agent 配置或真实业务任务，没有让真实工作项执行工具。
- 真实模型检查曾发现同任务引用被旧历史校验拒绝，现已修复：主控本轮已经收到的 memory_context.recent 原文可以作为选定步骤引用，计划保存和派发时再次核对所属任务；其他任务仍要求同项目同所有者，未读取原文和伪造来源仍拒绝。受控测试已核对批准后仅派发剩余 verifier，并携带选定成果说明。
- 暂停 / 恢复、终止、阶段确认与异常边界使用受控原生进程验证；上述真实 AGY 用例不代表全部动作、全部供应商或自然语言表达都已实测。没有浏览器视觉验收或全仓回归。

## 本机后台

2026-11-29 22:51（香港时间）最终更新并核验本机 4178。更新前检查任务、执行、消息、Effects 与记忆作业空闲，并通过 steering 注册表确认没有真实活动句柄，再在线备份 SQLite、核对实际项目进程路径并隐藏重启。遗留 blocked 工作项的 Assignment.state 仍可能为 running，空闲判断以 native 状态、持久队列及实际活动句柄联合核对，未停止该业务任务或改写其记录。

最终更新前后的全部 20 张表逐表内容哈希一致，项目密钥哈希保持；首页、网页脚本与任务 API 返回 200，实际网页脚本和最终构建哈希一致。证据见 host-preserved.json (local evidence excluded from source export)，检查脚本及备份位于 `.cache/task-control/`。

不会自动重发历史消息或替用户批准 / 继续当前业务任务。已有受阻任务在更新后收到新消息时使用修复后的入口。

## 文档同步

后续按用户要求仅同步根开发文档、windows-cluster 与架构说明，补齐群聊动作及阶段门槛、主控排队和子 Agent 直接引导的区别、paused 状态与真实进程退出的区别、同任务成果引用、控制回执和当前验收索引。历史章节保留当时证据，当前正文中的“暂停未实现”“群聊不能控制执行”等旧描述已按源码更正。本次文档检查与以上 180 项功能回归、两项真实 AGY 用例和 22:51 部署证据分别记录，不再次调用模型或重启后台。

独立运行 `npx vitest run tests/docs.spec.ts`，6 项全部通过，报告见 task-control-docs-sync.json (local evidence excluded from source export)。根开发文档、windows-cluster、007-architecture 与本验收记录的本地链接、代码围栏和冲突标记检查均通过，记录见 task-control-doc-links.json (local evidence excluded from source export)。
