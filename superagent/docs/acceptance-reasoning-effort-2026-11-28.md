# 模型思考强度与表单精简验收

日期：2026-11-28。对应工作区开发文档 1.14。

## 行为

Agent 表单移除自定义模型 ID 输入，保留模型目录选择和历史目录外配置标注；角色移除输入建议下拉，仍可输入自定义文字。Agent 表单和主控输入区均可选择模型实际支持的思考强度，保存到 Agent 的 reasoning_effort。切换模型或运行时清空旧强度，默认选项不覆盖运行时默认。保存后用于后续调用与新执行包，既有执行快照保持。

## 能力来源与参数

| 接入 | 自动查询依据 | 调用参数 |
| --- | --- | --- |
| Codex | config/read、model/list 的 supportedReasoningEfforts / defaultReasoningEffort | turn/start.effort |
| Claude | SDK 初始化控制回执的 models / supportedEffortLevels | 原生执行 --effort |
| agy | 本账号 models 目录中发布的强度变体；当前模型的只读 /effort | 文本及原生执行 --effort |
| DSH | 官方 LLM registry 的 resolveModelInfo.reasoning.efforts | AgentOptions.reasoningEffort |
| 兼容 API | /models 中供应商明确返回的 supported_reasoning_efforts 扩展字段 | chat/completions.reasoning_effort |

未返回能力元数据不等于不支持。界面区分 supported、unsupported、unknown，失败保留原因并提供目录重试。保存强度前重新查询能力，拒绝该模型未公布的值；版本、幂等与异步配置变更保护继续生效。CLI 元数据查询不发送用户任务，不以推理成功与否猜测能力。

agy 的只读打印查询要求可确认的 CLI 版本不低于 1.1.12，避免旧版本把斜杠指令当作模型提示。官方依据：[模型与强度](https://antigravity.google/docs/cli/headless/)、[只读强度查询](https://antigravity.google/docs/cli/commands/effort)、[只读打印命令版本记录](https://antigravity.google/docs/changelog?tab=cli)。Claude 依据：[模型能力类型](https://code.claude.com/docs/en/agent-sdk/typescript#modelinfo)、[原生 effort 参数](https://code.claude.com/docs/en/cli-reference)。DSH 依据为项目固定版本安装包的 LlmResolvedModelInfo 与 AgentOptions 类型及实际 registry 返回。

## 验证证据

本机隔离服务实际查询 Codex 10 个模型、Claude 5 个模型、DSH 2 个模型，均取得各自强度列表并保存；没有推理轮次或业务任务。此数字仅为本轮目录快照。agy 缺失入口返回 unavailable，不借用其他运行时选项。证据为 `.cache/reasoning-validation/catalogs.json`。

自动化覆盖原生元数据、未知和不支持状态、旧 CLI 拒绝查询、分页、超时、进程清理、强度校验、持久化、模型切换重置、CLI 参数、API 文本与工具循环参数，以及已批准执行快照。最终 12 个测试文件的 145 项定向检查全部通过；TypeScript、本地网页与后台、原 DSH 插件构建均通过。记录为 `.cache/reasoning-final.json`；本轮没有重跑全仓测试，不把历史基线计作新的全量结果。

最终构建已在隔离 4188 服务重启核对，Codex、Claude、DSH 的选择与强度均保留，业务任务为零。原 4178 后台更新前再次确认无活动任务、原生尝试与记忆工作，并在线备份；更新后 19 张业务表逐表哈希、项目密钥文件哈希保持，实际网页资源与最终构建一致，真实 Codex 能力目录可读。证据为 `.cache/reasoning-validation/isolated.json`、`preservation.json` 和 `original-before.sqlite`。隔离服务在验收后停止，正式工作台继续运行。

## 验证边界

没有为本轮能力查询调用真实模型。agy 本机未安装，相关目录格式和参数路径使用协议替身验证，仍待真实账号验收；兼容 API 没有通用能力查询规范，缺少扩展字段时显示未知。Claude 原有普通文本适配边界保持，本轮补齐目录与原生执行强度参数。浏览器访问宿主不可用，原生浏览器人工验收未完成，表单行为通过 JSDOM 验证。
