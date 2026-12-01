# 交付后在原群聊继续工作（2026-12-01）

此前正式交付后的消息仍能发送，但 completed 没有可用控制动作，Engine.requestPlan 也不接受该阶段，总控因此拒绝启动下一项工作。现在总控对明确新工作申请 replan，在原 TaskGroup 创建下一轮待确认计划；普通问候、成果追问及明确先不规划保持 completed。

## 修改范围

- `src/cluster/orchestrator.ts`：completed 的正式任务提供 replan，沿用同一消息回执、输出范围、所有者、版本及幂等校验。
- `src/cluster/engine.ts`：规划入口接受 completed，要求非空新反馈或附件，按原模式创建新轮次；不恢复旧授权。
- `src/cluster/master-prompts.ts`：明确已交付后可在原群聊安排下一轮，区分问候、成果追问与新工作；不允许自行创建其他任务或执行。
- `tests/task-delivery.spec.ts`、`tests/runtime-conversation.spec.tsx`：补齐已交付续接及前端消息路由回归。

旧交付 manifest 从当前交付状态移除，新轮次需要新的计划、范围和验收证据。旧文件版本、检查记录、交付批准事件、工作项 completed 结果与文件卡片快照继续保留。未增加跳过独立验收或 Agent 自行批准交付的功能。

## 验证

功能回归 (local evidence excluded from source export)为 6 文件 180 项全部通过，覆盖交付、消息控制、规划状态机、提示词与群聊界面。新增两组完整流程分别使用“继续修改”及“启动一个任务”：首次完成交付，再从原消息通道生成下一轮计划，确认后启动新工作，并重新进入 awaiting_delivery_approval。旧 Grant 保持撤销，旧工作项不重跑，当前工作使用新 Grant 和 Ticket；旧文件卡片在新工作后保持原字节和绑定。

普通追问、问候与先不规划保持任务和交付状态；空反馈、错误所有者、旧版本拒绝，重复消息不生成第三版计划。completed 前端消息仍经 messages，不将每条消息直接送进 plan-requests。

`npm run typecheck`、隔离目录 `npm run local:build` 及 `npm run build` 通过。文档检查 (local evidence excluded from source export)单独 6/6 通过。构建保留现有动态导入与依赖提示，无新增编译失败。未重跑全仓测试；JSDOM 和受控 Reasoner 回归不作为真实账号或浏览器视觉验收。

经用户明确授权，当前总控配置的真实 AGY（gemini-4-neon-xhigh）完成两条隔离意图检查 (local evidence excluded from source export)：已交付后的成果追问返回 control=null；截图原话中的“启动一个任务”返回 control=replan、forward=null。样本使用一致的合成已交付记录，不执行正式任务控制或创建业务文件。最初复用旧场景时混有 cancelled 历史，该轮另存 `real-model-inconsistent-context.json`，不作为最终验收。

这项真实检查仅验证意图与控制字段。第二条模型正文提到按用户要求跳过验收，这不代表宿主支持该承诺；本次未实现或验证跳过验收，正式计划继续遵循既有独立 verifier 与用户确认流程。其他模型的真实续接及浏览器视觉未新增验收。

## 本机加载

08:44（香港时间）在确认 10 个任务、主控收件、聊天、原生连接、记忆作业及 Effect 队列空闲后，在线备份 SQLite 和运行目录，再次检查空闲后隐藏重启 4178。只替换 `local-host.js` 的 Engine / Orchestrator 模块及当前共享后端文件的 master-prompts 模块；其他模块字节保持。

部署范围 (local evidence excluded from source export)和加载核对 (local evidence excluded from source export)确认：20 张业务表逐表摘要、密钥摘要、前端及其余 97 个构建文件保持，HTTP 200。脚本在源文件或运行文件变化时拒绝更新，失败恢复原后端文件。未重发截图里的旧消息，未改写正式任务、配置或模型选择。

加载后只读观察到真实群聊在 08:47（香港时间）记录成功 replan 回执，并产生 plan.revised / execution.prepared，见后续活动 (local evidence excluded from source export)。后续正常使用已经新增业务记录，因此不能再次把运行库与 08:44 的部署前快照全量比较为“保持”；最初加载时的保全核对仍按对应时间点成立，未恢复或覆盖这些新记录。
