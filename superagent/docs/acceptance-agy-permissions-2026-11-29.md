# AGY 原生审批与错误归因修复（2026-11-29）

## 原因与实现

工作项 `d1733bbe-d80c-4b87-bad4-312b9542589c` 的本地事件 900–901 显示：AGY 建立会话后，第一条检查目录元数据的 PowerShell 命令被原生权限检查拒绝，错误为 `permission check failed` / `user denied permission`。执行包是 ask 且 `network_access: true`。旧适配器将 ask 映射为 headless accept-edits，没有把 AGY 审批接到网页；随后统一 catch 显示“原生 CLI 返回无效结构化输出”。记录没有保存触发 catch 的完整原始行，不能进一步断言是哪个 JSON 字段解析失败。

- 正式 AGY 工具工作项改用官方 `agy acp`，文本和规划继续使用原来的受限 AgyReasoner。工具由 AGY 执行，客户端不提供额外文件或终端能力。
- 发送目标前完成 ACP 版本、会话、权限模式、模型及思考强度配置。ask 对应 default，auto 对应 auto，只读对应 plan；非 full 保留 sandbox，明确 full 才传跳过权限标志。运行中模式漂移停止调用，不自动降级或扩大权限。
- `session/request_permission` 转入已有 NativeSession.request 和群聊审批卡。只选择 allow_once，不替代为 allow_always；拒绝、不支持单次授权、只读范围外请求及取消均不批准。异会话拒绝，重复请求不重复审批，迟到答复不放行已取消调用。
- 权限被拒绝时返回 blocked，即使最后收到普通文字也不误报 JSON 错误。协议损坏、最终报告 JSON、原生 RPC 类别和事件保存失败分别报告；原始宿主诊断与思考文本不进入公共任务记录。
- ACP 不接受 headless 的 json-schema 参数；完整 schema 放在本轮指令中，最终解析后仍由分派器验证原 state / summary 合同。不修补或重放已执行工具。
- 恢复使用 session/load，保留同一个会话 ID，排除历史重放中的旧答案。用量只读取本次 prompt 的 usage.totalTokens / outputTokens，包含缓存且不重复添加思考 token；上下文容量通知和恢复历史不计成本轮用量，缺失保持未报告。
- 本机及 Conda 工具禁网仍由原执行预检拒绝；没有新增图片输入、运行中引导、正式交付或其他供应商能力。

## 验证

- 新增 11 项回归在旧适配器下全部失败，报告 `.cache/agy-permissions/before-tests.json`；随后补充用量和模式漂移覆盖。
- 最终 9 个定向文件 143 项全部通过，报告 `.cache/agy-permissions/final-tests.json`：AGY ACP、原生 CLI、任务分派与审批状态、Token、Claude 离线、环境、受限 AGY 文本、附件和文档。类型检查、隔离本地构建及插件构建通过；不累加不同轮次数量，不声明全仓回归。
- 本机官方 AGY 1.5.20 无推理元数据检查确认 ACP 版本 1、loadSession、default / auto / plan、模型及 thought_level 回执。
- 通过修复后的实际 NativeCli，在原 pytorch Conda 环境使用 gemini-4-neon-high / high 做合成实测：单次批准后执行固定 Write-Output 标记命令并返回合法 ready JSON；拒绝全部请求后返回明确 blocked；恢复第一次测试的同一会话、禁止工具并返回新的固定 JSON，没有重复旧命令。三次均保留本轮真实用量。证据为 `.cache/agy-permissions/live-native.json`、`live-deny.json`、`live-resume.json`。
- 实测只用合成提示词与隔离目录，不读取用户业务文件，不恢复原独立验收工作项，不将诊断算作该业务验收通过。网页审批接线由本地任务分派集成测试覆盖，没有浏览器点击或视觉验收。

23:53:49（香港时间）已完成 4178 后台更新。更新前确认原服务空闲、源码未在验证后漂移、监听进程为本项目绝对入口，并完成 SQLite 在线备份及旧构建备份；更新后首页 / API 返回 200，全部实际构建文件及网页脚本与隔离产物哈希一致，20 张业务表内容摘要与密钥哈希保持。证据为 `.cache/agy-permissions/host-preserved.json` 和 `deployment.json`。旧业务任务保留暂停状态，没有自动重放。

协议依据：[AGY Headless 权限限制](https://antigravity.google/docs/cli/headless/#permissions-in-headless-mode)、[AGY ACP](https://antigravity.google/docs/cli/acp/)、[ACP 单次权限请求](https://agentclientprotocol.com/protocol/v1/tool-calls#requesting-permission)。
