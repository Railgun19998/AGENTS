# Windows 本地工作台运行中引导验收

日期：2026-11-28。

## 使用

工作空间选中任务后，底部输入框为“引导当前任务”；任务中心的任务详情也提供同一入口。明确显示接收 Agent、工作项及执行尝试。一个可用活动轮次自动选中，多个并行目标须手动选择。原目标结束后不会自动改选。没有活动轮次或 CLI 尚未验证引导能力时显示原因。

“新指令”保留创建独立任务的原流程。澄清问题仍通过原生请求回答，工具操作仍在原审批入口处理。引导仅追加原文，不修改计划、授权、工作项、Assignment 或原生会话。

## 实现文件

| 文件 | 改动 |
| --- | --- |
| `src/client/workspace.tsx` | 区分新建与当前任务引导，明确新指令目标 |
| `src/client/task-steering.tsx` | 接收方选择、发送状态、原请求查询与投递结果 |
| `src/client/cluster.tsx` | 任务详情引导入口、活动记录名称与原文详情 |
| `src/app/cluster-http.ts` | `GET/POST task-groups/:id/steering`，复用同源及本机身份校验 |
| `src/cluster/steering.ts` | 活动连接登记、所有者和当前授权校验、固定目标、原活动表内的幂等回执 |
| `src/cluster/orchestrator.ts` | 登记实际持有规划、对话或结果说明轮次的总控 |
| `src/executor/dispatcher.ts` | 登记实际执行 Agent，运行中追加文本复用引导投递 |
| `src/executor/adapters/codex-reasoner.ts` | 在发起轮次的 stdio 连接发送 `turn/steer`，带 `threadId`、`expectedTurnId` 和原文；校验回执 |
| `tests/steering.spec.ts` | 协议、HTTP、幂等、竞态、权限及总控测试 |
| `tests/steering-workspace.spec.tsx` | 工作台到受控 Codex 进程、多 Agent 选择、新指令和 HTTP 回执丢失测试 |
| `tests/fixtures/steering.ts` | 隔离 SQLite、Engine、Effects、HTTP 和原生执行宿主 |
| `tests/fixtures/native-codex-server.mjs` | 可保持活动轮次、记录连接及 RPC、模拟丢失回执的 Codex 协议进程 |
| `tests/fixtures/panel-server.ts` | 补全界面测试 API 合同 |
| `docs/windows-cluster.md`、本文 | 使用入口与验收边界 |

## 关键验收

工作台集成测试首先运行真实 Node 子进程模拟 Codex App Server，使 `native-thread/native-turn` 保持活动，再通过 React 工作台提交“继续当前任务，但最后加一张对比表”。测试核对：

- 同一 PID、同一 stdio 连接接收一次 `turn/start` 与一次 `turn/steer`。
- 引导包含正确的 `threadId`、`expectedTurnId` 和未经改写的原文。
- 原工作项正常完成并进入成果验收阶段；只有一个任务、一次执行尝试。
- 重复点击和并发 HTTP 重试只投递一次；结束后重试同一命令返回原回执。修改相同幂等键对应的内容被拒绝。
- “新指令”仍能创建第二个独立任务。

其他自动化覆盖：多 Agent 明确选择且不广播；总控规划及回复；运行时拒绝和本地轮次结束；取消、撤权、失效宿主目标；CLI 未验证能力；连接断开及接收回执超时；重启后的 pending 回执转为结果未知；HTTP 回执丢失后用相同命令查询；原有工作项文本输入；原有工具批准和范围外权限拒绝。

投递前将 pending 写入当前任务原有 `cluster_event`，回执也写入同表，不创建新任务、模型路由调用或自动重试效果。只有 `turn/steer` 的成功回执且 `turnId` 匹配才标为已送达。已送达只说明运行时接收，是否落实由后续结果证明。丢失回执显示结果未知，不盲目重发，也不转给其他轮次。授权继续由原有 ExecutionGrant、原生沙箱和审批流程控制。

## 执行结果与边界

以下最终组合共 **128 项测试全部通过**（11 个测试文件），包含本轮新增 17 项。机器可读结果：`.cache/steering-tests.json`。

```powershell
npx vitest run tests/steering.spec.ts tests/steering-workspace.spec.tsx tests/native-execution.spec.ts tests/native-cli.spec.ts tests/panel-cluster.spec.tsx tests/cluster-workspace.spec.ts tests/cluster-http.spec.ts tests/codex-reasoner.spec.ts tests/orchestrator.spec.ts tests/cluster-memory.spec.ts tests/cluster-project-purge.spec.ts --reporter=json --outputFile=.cache/steering-tests.json
npm run typecheck
npm run local:build
npm run build
```

TypeScript、本地工作台构建及插件构建通过。测试使用隔离数据库与合成资料；没有运行全仓测试。

已调用本机真实 `codex app-server generate-json-schema`，核对当前 CLI 的 `TurnSteerParams` 必填字段和 `TurnSteerResponse.turnId`。**没有使用真实 Codex 模型会话验证引导**；关键执行验收使用可控协议进程。Claude、agy 等运行时尚未验证运行中引导能力，因此入口显示不可用。未加入额度恢复或账号切换功能。
