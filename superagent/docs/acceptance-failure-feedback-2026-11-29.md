# 总控失败反馈、长任务消息与直接终止验收

日期：2026-11-29。对应工作区开发文档 1.21；不改变 schema 14。

## 行为

- 失败事件携带安全原因，同时保留到同任务上下文；聊天直接展示，隐藏内部引导注册事件。旧记录读取可补充当前保存的原因，不改写旧事件；占位标题回显目标。
- 故障解释使用同任务 diagnostic 轮次，无计划、Skill 操作或执行授权；明确重试才恢复原模式。错误保留，任务不被解释回复标成已完成。
- Codex 文本会话启动 30 秒、连续无响应 180 秒、总时限 15 分钟；只有匹配轮次事件续期，审批等待暂停无响应计时。原生工具执行仍保留分派器原 30 分钟上限。
- 长任务中继续发送原连接引导；发送和方形终止键同时保留。点击终止无需确认弹窗，撤销本任务授权并停止对应进程，保留已有文件与历史。

## 自动验证

`npm run typecheck` 通过。

`npx vitest run tests/codex-reasoner.spec.ts tests/orchestrator.spec.ts tests/runtime-conversation.spec.tsx tests/steering-workspace.spec.tsx tests/steering.spec.ts tests/native-execution.spec.ts tests/native-cli.spec.ts tests/panel-cluster.spec.tsx tests/cluster-http.spec.ts tests/cluster-workspace.spec.ts tests/cluster-memory.spec.ts tests/attachments.spec.ts --reporter=json --outputFile=.cache/failure-feedback-tests.json`

179 项全部通过。覆盖持续输出续期、非本轮事件不续期、启动与绝对时限、安全错误类别、审批等待、失败上下文、历史记录、诊断与明确重试、原连接引导、UI 直接停止专用测试进程并确认 PID 已退出及原授权已撤销。

`tests/docs.spec.ts` 6 项全部通过；`npm run local:build` 和 `npm run build` 均通过。

## 本地服务更新

15:06（Asia/Hong_Kong）完成 4178 服务更新。重启前确认无运行中的任务、记忆作业或原生执行，使用 SQLite 在线备份保存更新前数据库。重启后核对 20 张业务表逐表内容哈希和项目密钥文件哈希均保持；实际提供的网页脚本与本次构建哈希一致。旧失败任务的活动接口已直接返回保存的超时原因，后台标准错误为空。证据为 `.cache/failure-feedback-host-evidence.json`，在线备份路径保存在该文件中。

## 验证边界

未重跑全仓测试，未使用真实付费模型重现长任务，未进行真实浏览器视觉验收。JSDOM、受控原生协议进程和真实 Engine/SQLite/HTTP 路径用于本次回归。子 Agent 原始输出仍保留在运行记录，由总控整理结果或问题后交流。
