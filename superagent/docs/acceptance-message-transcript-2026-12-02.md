# 聊天记录内即时发送验收

日期：2026-12-02。开发文档 1.73，数据库 schema 14。

## 当前行为

用户指出 1.70 的临时气泡固定在输入框上方，滑动聊天记录时仍占据输入区，且确认后还要等待串行刷新才释放输入框。本次删除该独立组件与高度样式，将待确认消息直接合入聊天列表。

- 点击发送立即插入一条正常用户气泡，在正文下显示「发送中」；普通对话、首次创建、任务总控消息、原生续接与直接引导均使用原列表。
- 消息随同一滚动容器移动。只有主动提交时恢复跟随底部；之后上翻历史，发送确认和后台刷新均保留用户阅读位置。
- 服务端确认后，立即释放输入框，队列、任务状态及聊天记录读回改为后台刷新。状态仍区分排队、运行时接收、回复处理及未知结果。
- 以服务端消息 ID、引导回执 ID 或任务记忆键匹配持久记录，沿用原 React key；不按正文匹配。确认与读回不会同时显示两份，用户主动发送两次相同文字仍保留两条。
- 失败与重试位于原消息行。显式重试固定原正文、附件、模式、接收方与幂等键；重试旧消息时不覆盖新草稿，不自动重投。
- 既有排队卡片的引导和删除操作继续保留；本次不改变模型调用、授权或数据库。

## 文件

- `src/client/message-outbox.ts`：按会话保存待确认行、绑定服务端身份、合并持久记录。
- `src/client/agents.tsx`：任务列表合入待确认行，保留滚动位置，原行显示状态与重试。
- `src/client/workspace.tsx`：普通聊天与首次创建直接使用列表，确认与刷新分开。
- `src/client/task-steering.tsx`：固定原请求的任务消息、续接、引导与行内反馈。
- `src/client/cluster-actions.tsx`：允许显式重试沿用固定命令键，其他命令默认行为保留。
- `src/client/cluster.tsx`：独立任务详情发送入口接入同一消息状态。
- `src/client/chat-status.tsx`、`fluent.css`：删除旧独立气泡及其专属样式。
- `tests/runtime-conversation.spec.tsx`：阻断响应的列表插入、行身份、慢刷新释放输入、同文双发及旧消息重试保护新草稿。
- 根开发文档、项目 README、Windows 集群记录、架构索引及旧验收记录：同步当前合同并标明旧实现被替代。

## 验证

- 六文件 139/139 通过：`runtime-conversation.spec.tsx` 64、`panel-cluster.spec.tsx` 53、`performance-ui.spec.tsx` 4、`avatars-ui.spec.tsx` 3、`queued-messages.spec.ts` 9、`docs.spec.ts` 6。报告 `.cache/message-transcript-tests.json`。首次检查发现一项旧测试要求新排队消息不进入记录，按用户最新要求修订为进入记录并保留原队列操作；最终数量不与早期批次相加。
- `npm run typecheck` 通过；构建输出到 `.cache/message-transcript/candidate`，不通过构建覆盖运行目录。
- 隔离无头 Edge 使用合成总控，保留多页长历史，阻断发送响应。1197 / 390 / 320px 均检查消息位于真实滚动容器、滚至顶部后发送行离开视野、无横向溢出或输入区副本。
- 继续阻断 GET 刷新但释放发送确认，核对输入框已可输入、同一 DOM 行更新状态且阅读位置保持；释放 GET 后仍是同一 DOM 行且只显示一条。六项浏览器检查均通过，无页面异常。证据 `.cache/message-transcript/browser.json`、`sending-*.png`、`scrolled-*.png`。不调用真实供应商，也不操作用户打开的页面。

13:54（香港时间）只读核对本机 4178：当前实际返回脚本与本轮源码构建、最终浏览器候选逐字节一致，旧独立气泡与专属样式已移除，ETag 校验为 304。当前服务已包含该修改，收尾未再次切换文件或重启后台，未打开数据库；保留现有正方形头像及其他 98 个运行产物。确认记录为 `.cache/message-transcript/deployment.json`。最终文档六项再次通过，报告 `.cache/message-transcript-docs-final.json`，不与六文件 139 项重复累计。
