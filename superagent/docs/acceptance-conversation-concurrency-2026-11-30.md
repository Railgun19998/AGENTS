# 总控跨对话排队修复

2026-11-30，香港时间。

原实现虽然分别保存会话和上下文，却共用一个总控 active 状态，并将全部 conversation_message / master_message 串行派发。项目内长对话因此阻塞项目外对话，后台记忆和其他任务规划也会形成相同阻塞。

修复后按对话 / 任务 ID 维护活动调用，合计最多 4 路，每个 ID 仍串行。Effects 按 scope 保留 FIFO、原队列位置和重试顺序；一个 scope 的积压、重试或引导不阻塞其他 scope。后台记忆额外保留 1 路限额，停止只取消指定 ID，宿主关闭取消全部活动 ID。数据库仍为 schema 14。

验证：

- 修改前新增的 3 项聊天并发测试均失败，复现项目外消息一直 queued。
- 最终相关回归 215 项通过，另有补充的引导等待隔离测试通过。报告：`.cache/conversation-concurrency-tests.json`、`.cache/conversation-concurrency-steering-tests.json`。
- 覆盖项目内外独立处理、20 条同会话积压、上下文及顺序、并发限额、另一任务规划与后续消息、后台记忆、选择性停止和全部关闭、scope 退避顺序、取消后占用、原生引导和现有运行时 / 权限路径。
- TypeScript、正式包构建、本机前后台隔离构建通过。运行时通过受控测试验证调度，不把它计为各供应商真实账号同时调用验收。

用户明确要求直接重启后，18:44 重启本机 4178 服务。重启前备份 SQLite 和原程序，核对项目宿主后停止其进程树并替换构建；新 PID 98544，HTTP 正常，所有部署文件哈希与候选一致。对话、任务、原文、配置等 18 张稳定业务表及密钥哈希保持。仅 cluster_memory_job 表变化：运行中的后台记忆按原恢复机制标记中断，不自动重复推理，原文保留。证据：`.cache/conversation-concurrency-update-before.json`、`.cache/conversation-concurrency-update-after.json`。
