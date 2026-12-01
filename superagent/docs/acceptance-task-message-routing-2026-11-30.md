# 任务内普通消息分流验收（2026-11-30）

用户在既有计划任务内发送“和我随便说一句话”，前端依据任务阶段直接调用重规划接口，使这句话成为原任务的规划反馈。

## 修复

- `src/client/task-steering.tsx`：计划任务的普通消息进入总控收件通道，不再按规划失败、已回复等状态直接重新规划。保留显式重试、停止后重新唤起及旧普通 Agent 对话的原生工具续聊路径。
- `src/cluster/orchestrator.ts`：总控回应本条消息，闲聊、问候、进度和故障询问只回复；向其提供已记录的规划错误。空闲的规划失败、故障说明结束、已回复状态仍允许总控依据明确调整指令申请新计划；诊断后的调整恢复原计划类型。排队或正在规划时不开放重复重规划控制。
- 回归测试覆盖截图原句直接回复、任务及计划不变、明确调整后同任务生成待确认的新计划、失败原因询问、显式重试、停止后重新唤起、幂等投递、消息队列、附件和普通聊天。

## 验证

- `runtime-conversation`、`cluster-workspace`、`task-messages`、`queued-messages`、`orchestrator`、`conversation-workspace`、`attachment-workspace`：7 文件 131 项通过，报告为 测试报告 (local evidence excluded from source export)。
- `tsc --noEmit`、`npm run local:build`、`npm run build` 均通过。本机候选在 `.cache/task-message-routing-build/app`。
- 20:43（香港时间）更新本项目 4178 服务。更新前检查任务、记忆、普通聊天及任务收件箱空闲，使用 SQLite 在线备份并保存原资源。更新后核对全部候选文件，20 张业务表及密钥摘要保持，schema 14 不变，见 数据保留检查 (local evidence excluded from source export)。
- 首页与任务 API 返回 200，实际提供的前端脚本与最终候选哈希一致，见 部署复核 (local evidence excluded from source export)。原任务在更新前已停止，更新后保持停止，未重放原句。
- 功能修复收尾时的文档检查为 5 项通过、1 项失败：执行期间于 20:42 新增的 `src/executor/adapters/guidance-inbox.ts` 尚未登记在架构模块索引。该次结果保留为历史记录；后续文档同步已补齐索引，结果单列如下。

测试使用真实 SQLite、Engine、Effects、HTTP 边界及 React 界面，模型响应和原生运行时使用受控替身；未对用户业务任务调用真实模型、重放历史消息或自动确认新计划。浏览器视觉与供应商实际响应不计入本轮验收。

## 文档同步收尾

按用户要求，将已完成的修复同步到[工作区开发文档](../../开发文档.md)、[Windows 开发记录](windows-cluster.md)和[架构说明](007-architecture.md)，校正当前完成情况、消息路由、重规划的可用阶段、失败上下文、重试与重新唤起的兼容行为、HTTP 合同和验证边界。未添加调整计划的操作说明或示例。补齐已有 guidance-inbox 模块的源码索引，未修改该运行时实现。

独立文档检查 6 / 6 通过，见检查报告 (local evidence excluded from source export)；4 份文档的本地链接、代码围栏、冲突标记及源码合同对应关系核对通过，见链接与合同检查 (local evidence excluded from source export)。本次仅同步文档，不重跑 131 项功能组合、不调用模型、不重启服务，也不把历史构建或部署结果计作本次新验收。
