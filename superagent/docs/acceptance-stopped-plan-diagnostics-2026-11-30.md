# 已停止计划任务消息与失败诊断修复（2026-11-30）

## 范围与行为

本轮只修复已停止计划任务的消息分流，以及规划失败原因被通用提示覆盖的问题。记忆整理的门槛、压缩、上下文组织和后台调度由另一个 Agent 处理，本轮不修改。

- 已停止的正式计划任务，后续普通消息进入 `POST task-groups/:id/messages`。闲聊、问候、否定规划和故障询问默认只回复，保留 TaskGroup 的 cancelled 阶段、旧计划和已撤销授权。
- 总控只有依据本条消息明确要求重新启动或重新安排时，才申请 replan。Engine 仍核对推理时版本，创建同任务待确认计划，不恢复旧授权。已停止版本在推理期间改变时，迟到回复和控制丢弃；停止前已经取消的收件不会重放。
- 终止中的任务仍等待原调用退出；旧普通 Agent 对话的原生工具续聊入口保留，不把普通 Agent 续聊升级为正式计划。
- 新增 `planning-error.ts`，记录 prepare / runtime / output / save 阶段、运行时、异常类型、错误码、有界 cause 链及输出校验字段。消息、事件和任务上下文保留脱敏诊断；不保存原始模型响应、stdout / stderr、请求头或工具输出。
- `PlanningJob.diagnostic` 和 `planning.failed.data.diagnostic` 复用现有 JSON / SQLite 存储，schema 14 不变。总控获得当前 planning_diagnostic，界面显示保存的阶段、类型、错误码及可读原因。不能将此功能视为恢复历史已丢弃的异常。

## 验证

- 定向组合 6 文件 145 项：144 通过，1 个历史分页用例在 5 秒内超时，见组合报告 (local evidence excluded from source export)。停止后聊天、截图原句、幂等收件、明确重新安排、迟到控制、原授权和执行保留、输出校验、嵌套错误码及凭据脱敏相关用例均通过。
- 分页用例单独复核通过，随后完整聊天界面文件单独运行 53 / 53 通过，未修改断言或放宽超时，见界面复核 (local evidence excluded from source export)。组合与复核结果分别保留，不相加为一次测试。
- TypeScript、本机构建和插件构建通过。模型与原生执行使用受控夹具，未将其描述为真实供应商验收。

## 本机部署

22:51（香港时间）在任务、记忆、普通聊天及任务收件箱空闲时，备份本项目 SQLite 与应用文件并更新 4178。候选只改变 `cluster/engine.ts`、`core/engine.ts`、`cluster/orchestrator.ts` 对应的后台模块并新增 `cluster/planning-error.ts`，前端更新输入分流及失败诊断展示。构建候选中另一个 Agent 的 `project-memory.ts` 变化已排除；记忆与项目记忆模块均与更新前运行版本逐字节一致，见范围核对 (local evidence excluded from source export)。

20 张业务表和密钥摘要保持，schema 14，见数据保留核对 (local evidence excluded from source export)。不在用户任务上重放历史消息，不自动重试已失败规划或确认新计划。记忆检查本身仍按既有逻辑运行，其阻塞问题不计入本轮修复完成范围。

之后另一轮服务更新修改了 AGY 适配器和项目记忆模块，本轮没有覆盖或回滚它。最终复核确认本轮 4 个后台模块及实际提供的前端仍完整保留，首页和任务接口返回 200，原任务保持 cancelled / version 43、没有重放旧消息，见当前部署复核 (local evidence excluded from source export)。独立文档检查 6 / 6 通过，见文档报告 (local evidence excluded from source export)；4 份文档的链接和围栏核对见链接检查 (local evidence excluded from source export)。

## 正式开发文档同步

按用户要求，把上述两项问题的修复进一步同步到工作区开发文档的完成情况、任务消息路由、HTTP 合同、源码映射、失败存储和验收表，并同步 Windows 开发记录及架构模块说明。此次只记载停止后消息误触发规划及失败原因被覆盖的修复，不加入界面提示精简或记忆整理改动，也不添加调整计划的操作教程。功能及部署数字沿用对应已完成轮次，本次文档核对不重跑功能组合、不调用模型、不修改业务源码或重启服务。

本次独立文档检查 6 / 6 通过，见文档同步报告 (local evidence excluded from source export)；4 份文档的本地链接、围栏、冲突标记与源码合同对应核对通过，见合同与链接核对 (local evidence excluded from source export)。
