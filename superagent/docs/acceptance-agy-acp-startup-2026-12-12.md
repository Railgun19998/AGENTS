# AGY 任务讨论启动与重发

2026 年 12 月 12 日。适用于任务聊天中总控回复失败并显示“原生 AGY 启动超时”的情况。

## 故障与处理

原消息 22:40:42 入队，22:40:53 出现预检进度，22:40:57 原生 ACP 进程启动，22:41:28 宿主报启动超时。旧版本对整段 ACP 准备只给 30 秒。预检已通过，原生日志有 OAuth 成功记录。旧版本没有逐个 RPC 的耗时，无法确认当时具体哪一步最慢。

- `src/executor/adapters/agy-native.ts` 把单次 ACP 启动上限调整为 90 秒。预检、启动、重试和模型处理共用调用方的剩余总时限。用 `agents.agy.startup` 记录尝试序号、固定方法名、耗时及成功标记。只记录 initialize、session/new 或 session/load、session/set_mode、session/set_model 和可选的 session/set_config_option，排除请求内容、密钥、原始错误和会话 ID。等待 10 秒后报告当前步骤，超时消息包含各阶段耗时。
- 只有提交前的启动计时器可以触发一次自动重试。旧进程退出、释放规则后重新做所需的检查，已知会话只能按原 ID 恢复。提交后超时或断连、取消、认证失败、权限错误、协议错误均不自动重放。无工具文本入口沿用独立的预检重试策略，不额外重试 ACP。`agy-reasoner.ts` 传递可选启动时限。
- `src/app/cluster-http.ts` 与 `src/cluster/orchestrator.ts` 提供 `POST task-groups/:id/messages/:messageId/resend`。仅允许任务所有者手动重发最新的、明确未发送的 AGY 启动超时消息。校验任务版本，排除 QQ，按原消息 ID 去重，使用保存的正文和已授权附件引用。原消息和失败记录留存，新消息按正常任务讨论处理。它与无工具的“重新生成总结”是两条独立操作。
- `src/client/agents.tsx`、`conversation-feed.ts` 和 `workspace.tsx` 根据输入 ID 隐藏已结束轮次的临时启动提示，保留其他播报和原始事件。任务消息旁显示“重新发送”。 
- 回归覆盖在 `tests/agy-worker-boundaries.spec.ts`、`task-delivery-ui.spec.tsx`、`release-candidate.spec.ts` 及配套夹具中。新增加载阶段为 `agy-acp-startup`。构建和部署沿用项目整包校验、空闲检查与在线备份。

## 本机验证

真实总控使用隔离工作区、合成任务、本机所选 AGY 模型和 7890 代理。首轮新建会话，第二轮模拟启动失败，连续两次请求重发，恢复同一会话并收到一次真实回复。合成工作项只执行一次，交付清单保持不变。复测命令为 `node --experimental-transform-types scripts/check-delivery-master-live.mjs --live --discussion`，会消耗模型额度。首次试验已回复，退出清理报 EPERM，后续实机验证关闭存储后保留独立工作区和结果。未终止 AGY 自带的后台更新进程。

- `.cache/candidates/discussion-live-M7KXJL/result.json` 记录实机分段耗时。两次预检分别为 6440 和 5671 毫秒，新建和恢复会话分别为 3075 和 3267 毫秒。
- `.cache/candidates/slow-acp-05y01u/result.json` 记录合成慢恢复 31015 毫秒，仅提交一次。该测试单独验证旧的 30 秒边界。
- `.cache/acp-fix-2.json` 为 13 个文件 263/263 定向测试。TypeScript 无输出检查通过，未跑全库。
- 23:38 重载 4178，启动时 PID 57488。540 个构建输入和 104 个正式文件核对通过，正式 app 只替换 `local-host.js` 和 `local-ui.js`。首页返回 200，实际前端与候选一致，加载前后 20 张表和密钥配置摘要一致。旧消息序号 8105 仍为失败，未代用户重发。
- 证据目录为 `.cache/candidates/agy-delivery-acp-2026-12-12-r1/`，备份为 `.cache/input-output-upgrade/agy-acp-startup-backup-1797089865103/`。
