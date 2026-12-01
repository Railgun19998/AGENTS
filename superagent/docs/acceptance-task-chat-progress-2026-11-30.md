# 项目群聊总控状态提示修复（2026-11-30）

项目群聊的 `chatOnly` 展示过滤了 `planning.queued` / `planning.started` 等历史状态事件，而实时提示此前只覆盖独立普通聊天和 `conversation.running` 留言。任务首次规划、重新规划、自检、故障说明以及旧任务续聊进入规划路径时，页面因而可能只有用户气泡，看不到总控正在处理的提示。

`TaskConversation` 现在每秒读取当前任务状态，在消息列表末尾显示实时提示。排队显示“总控已接收 · 等待处理”，运行中按类型显示“总控正在规划／回复／自检／分析故障”及现有三点动画。仅 `stage=planning` 且 planning 状态为 queued / running 时显示；完成、失败、取消或离开规划阶段后移除。重新打开会话仍读取持久化状态，不根据历史开始事件补造进度。刷新和主动发送同步刷新状态，自动滚动继续遵守原有跟随与历史阅读位置。

改动限于 `src/client/agents.tsx`、`src/client/fluent.css` 和相应回归测试。普通消息与重规划的路由调整由同时进行的 1.50 工作独立记录，本次未修改消息路由或重新触发用户任务。

验证结果：

- 先新增四类任务状态回归，原实现四项均因缺失提示失败，证据为 `.cache/task-chat-progress-repro.json`。
- 当前最终定向组合 `runtime-conversation`、`conversation-workspace`、`theme` 共 3 文件 52 项通过，证据为 `.cache/task-chat-progress-tests.json`。早期运行曾与并行消息路由及测试更新交叠；最终结果以此通过报告为准。
- `npm run typecheck` 和隔离 `CLUSTER_BUILD_DIR=.cache/task-chat-progress/app` 的 `npm run local:build` 通过。
- 候选与当前发布文件分别在隔离 HTTP / SQLite / 无头 Edge 中完成同一套 15 项检查，两轮不相加。覆盖四类运行状态、静止排队、重新打开、结束／失败／停止后移除、减少动态效果及 1197 / 390 / 320px 布局；无浏览器错误，无写入请求或真实模型调用。证据为 `.cache/task-chat-progress/visual.json`、`visual-live.json` 及同目录截图。
- 20:44（香港时间）只读确认当前 4178 宿主属于本项目，实际 HTTP 返回文件与磁盘一致，`TaskConversation` 与本轮验证构建逐字一致且样式存在；修复已随并行更新进入现有服务，本轮未额外覆盖服务资源或重启宿主。证据为 `.cache/task-chat-progress/live.json`。

上述检查验证界面与状态读取，不代表真实供应商推理或原业务任务已经完成。
