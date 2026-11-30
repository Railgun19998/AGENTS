# 群聊审批验收（2026-11-29）

主 Agent 对话与项目运行时群聊在当前任务需要计划确认、执行授权或原生权限答复时自动打开请求弹窗。旧计划没有建议执行范围时，也可在群聊弹窗准备执行范围，然后单独确认执行。原生补充问题继续通过总控整理，再在弹窗填写并回复。

关闭或按 Escape 只表示稍后处理，群聊保留“查看请求”，同一请求不会因轮询反复弹出。原生请求已回答、过期或任务停止后关闭弹窗。任务切换卸载旧审批状态。任务中心保留原审批入口，主对话不重复显示旧审批控件。

计划 / 执行确认绑定打开弹窗时的版本和指纹，原生答复绑定原请求、任务版本及幂等键；任务变化或刷新失败时禁止确认。复用现有后端接口，后端执行范围检查不变。共享范围、执行范围表单和原生答复组件集中在 `src/client/task-approvals.tsx`。

## 验证

- `npx vitest run tests/chat-approvals.spec.tsx tests/runtime-conversation.spec.tsx tests/panel-cluster.spec.tsx tests/docs.spec.ts tests/native-execution.spec.ts tests/cluster-workspace.spec.ts --reporter=json --outputFile=.cache/chat-approvals-tests.json`：6 个文件、117 项全部通过。
- 覆盖计划 / 执行分别批准、旧计划准备范围、退回修改、稍后处理和重开、冻结旧版本、丢失确认回执后的幂等重试、新原生请求轮询出现、允许 / 拒绝原请求、问题整理与答复、请求过期 / 任务取消、提交答复时过期、刷新失败、会话隔离，以及主 Agent 对话入口。
- `npm run typecheck`、`npm run local:build`、`npm run build` 均通过。受限测试启动首次遇到 `spawn EPERM`；允许在项目目录启动测试子进程后完成回归。
- 计划和范围使用隔离 SQLite / Engine / HTTP；新增原生弹窗测试使用受控原生请求响应，既有原生执行套件继续验证运行时请求及授权合同。没有新增真实模型调用、完整生产会话或浏览器视觉验收；未重跑全仓。

## 本地网页

2026-11-29（香港时间）只读核对 4178：API 与 `local-ui.js` 均返回 200，实际脚本 SHA-256 与本轮构建一致，并含群聊权限弹窗代码。核对时 4 个运行任务均无活动执行 / 总控调用。只更新构建资源，不重启后台、不调用审批接口或修改运行任务；原生执行调用继续由现有宿主处理。刷新网页即可载入新界面。

证据为 `.cache/chat-approval-live-bundle.json`，核对脚本为 `.cache/verify-chat-approval-bundle.mjs`。开发说明同步到[工作区文档](../../开发文档.md)及[Windows 运行记录](windows-cluster.md)，源文件与测试目录已登记到架构清单。
