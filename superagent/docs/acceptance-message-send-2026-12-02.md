# 网页消息发送即时反馈验收

日期：2026-12-02。对应开发文档 1.70，schema 14。

本记录为历史。用户指出独立气泡占据输入区且不会随聊天记录滚动后，该实现已由 [1.73 聊天记录内即时发送](acceptance-message-transcript-2026-12-02.md)替代。下文保留当时实现及检查证据，不代表当前界面。

## 行为与范围

原实现先等 POST，再通过串行轮询读回聊天记录；普通聊天甚至等读回后才清空输入框。现在点击发送即在输入区上方显示本次正文、「发送中」及动态状态点，清空并锁定输入框。服务器确认时更新为「已发送」，读回后移除临时气泡，由持久记录或原排队卡片接替。长消息反馈区有高度限制，沿用原用户消息样式。

首次普通聊天、已有普通聊天、任务总控消息、普通 Agent 任务续接、计划入口和直接引导沿用原路由及确认语义。临时气泡只属于网页本次提交，不写入历史，不代表运行时已接收或总控已回复。排队、引导和模型生成状态保留原实现。

失败时恢复草稿、保留正文与附件，提供显式重试。已有原请求幂等键继续复用，任务消息继续固定版本及接收方；不自动重投。同一次普通聊天提交加同步锁，连续触发提交只发一次 POST。共享命令回调在 HTTP 确认后触发，后续刷新错误不再把已确认的命令作为发送失败返回。

## 文件

- `src/client/chat-status.tsx`：临时发送气泡及状态。
- `src/client/workspace.tsx`：普通聊天、首次发送和计划入口反馈、同步锁及失败恢复。
- `src/client/task-steering.tsx`：任务消息、续接及引导反馈，保持原固定请求重试。
- `src/client/cluster-actions.tsx`：确认回调，分离已确认命令和刷新错误。
- `src/client/fluent.css`：临时发送区高度与溢出限制。
- `tests/runtime-conversation.spec.tsx`：阻断请求时的即时显示、清空输入、重复提交、慢刷新确认与回执丢失重试。
- 根目录 `开发文档.md`、本目录 `windows-cluster.md`、`007-architecture.md`、项目 `README.md`：同步合同与源码索引。

## 验证

- 最终四个测试文件 130/130 通过：`runtime-conversation.spec.tsx` 62、`panel-cluster.spec.tsx` 53、`queued-messages.spec.ts` 9、`docs.spec.ts` 6。报告：`.cache/message-send-final-tests.json`。前一批 123 项检查不与最终数量相加。
- `npm run typecheck` 通过。`CLUSTER_BUILD_DIR=.cache/message-send/candidate npm run local:build` 通过，未覆盖运行目录。
- 隔离 Edge 无头浏览器按住 POST 响应，确认响应尚未释放时正文与「发送中」已显示、输入框已清空、请求数为 1；释放后只保存一条新消息。覆盖 1197 / 390 / 320px，检查横向溢出与反馈区在输入框上方。使用合成总控，不调用真实供应商；不改变用户浏览器或原任务。证据：`.cache/message-send/browser.json` 和 `sending-*.png`。
- 在当前实际前端基础上只替换 `useMutation`、`ChatComposer`、`GuidanceComposer`，增加 `SendingMessage` 和一条样式；反向恢复验证其余代码逐字节保持。候选：`.cache/message-send/reviewed/local-ui.js`，范围：`.cache/message-send/scope.json`。

13:20（香港时间）已加载本机 4178：仅原子替换 `local-ui.js`，其余 98 个运行产物保持，未重启后台、未打开数据库或修改密钥、任务和模型配置。实际 HTTP 返回脚本摘要与候选一致，ETag 返回 304；部署前端备份与回执分别为 `.cache/message-send/backup-local-ui.js`、`.cache/message-send/deployment.json`。此次修复改善点击后的界面响应，不据此宣称模型响应或网络请求本身变快。
