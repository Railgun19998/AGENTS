# 运行时接入与工具验收（2026-11-28）

本轮基于当前代码增量实现；历史报告不计入本轮通过。正式工作台数据库和项目密钥不用于测试写入。

## 新增与复用

- Agent 表单复用原模型目录后端，新增 `GET runtime-profiles/:id/models?refresh=1`，按未保存的 runtime 切换；加载、失败、空列表、重试、默认值和目录外模型保留均可观察，旧异步响应不会覆盖新运行时。角色输入和总控约束保留。
- DshExecutor 增加批准入口，工作台沿用 Engine、Assignment、Effects 和执行快照；项目内官方 DSH 0.2.1-alpha.2 的 Agent 循环、会话 JSONL、工具注册、文件工具和命令沙箱实际执行。DSH 每次调用使用独立进程，凭据经私有 IPC 传入，代理配置只影响该宿主。没有使用 Codex App Server 协议驱动 DSH。
- 直接 API 保留独立的 /chat/completions 请求，工具仅复用官方 DSH 基础设施。发送 tools，校验整批调用、参数和唯一编号，按 tool_call_id 返回真实工具结果；assistant 的 reasoning_content 等供应商字段保留在内存请求历史中，不复制到公开日志。
- API 32 轮、共享工具 128 次、上下文 2 MiB、请求响应 4 MiB、工具输入 1 MiB、读取/命令输出及时间均有上限。不重试可能产生副作用的调用，不静默切换模型或运行时；纯文本成功自述不能冒充工具完成。
- Codex/agy 原生循环未重写；取消后的终态工具回执仍归属于原 Assignment，不因授权撤销被丢弃。

## 本轮真实验收

使用 `scripts/verify-runtime-tools.mjs`，每条路径独立目录与 SQLite。先保存合成计划、确认计划和执行范围，再启动 Effects；执行前修改实时 Agent 模型，确认执行仍使用批准快照。

| 路径 | 本轮结果 | 证据 |
| --- | --- | --- |
| 直接 API | 已通过；现有项目凭据、保存模型 deepseek-flash；真实 write → edit → pwsh → read | `.cache/runtime-live-1795858156084/provider_api/`；sample.txt 为 beta；命令 exitCode=0、stdout 含 verified-beta；四类工具编号/起止回执 |
| DSH | 独立官方宿主完整闭环通过 | 最终 `.cache/runtime-live-1795858600354/dsh/`；sample.txt 为 beta；官方命令 exitCode=0、stdout 含 verified-beta，四类工具的起止编号回执完整；模型为隔离测试显式保存的 deepseek-flash，未改正式配置 |
| Codex | 已通过原生工具回归 | `.cache/runtime-live-1795858287210/codex_app_server/`；实际原生文件/命令工具创建、修改、检查与读取；首次要求不存在的专用读取工具时如实 blocked，调整验收使用现有原生命令后通过，未增加工具或改原生循环 |
| Antigravity | 真实账号未实测 | 本机 PATH 无 agy，未安装/登录，不能声明真实工具通过；文本/原生工具模型参数及拒绝流程使用本轮协议回归 |

DSH 最早一次直接适配器探测已完成四类工具，但因 turn/end.reason.kind 的解析错误被拒绝接收结果；本轮修正并通过完整调度复验。独立宿主初次代理安装参数不匹配时启动失败，没有副作用或自动重放；修复后仅复验受影响 DSH 路径。

## 权限、取消与验证边界

文件工具对规范化真实路径检查，拒绝目录穿越、junction 逃逸、配置/密钥路径和只读写入。额外 sandbox_permissions 超出已批准范围时直接拒绝，不扩大授权，也不重复确认已授权操作。

Windows 官方 sandbox 为写权限受限令牌，真实测试证明不能写入批准目录旁的 sibling 目录；这不是完整读/网络隔离，官方实现仍允许全局读取并有硬链接限制。网络未获授权时命令被阻止，不以 cwd 或提示词冒充沙箱。本轮实际命令测试在明确允许网络的隔离快照内执行，未实际执行联网命令。更强的读取与网络隔离仍未完成。

命令、HTTP 和 DSH 轮次均响应取消；复用官方 subprocess 对本任务进程范围的终止与等待。`scripts/verify-runtime-cancel.mjs` 在真实 DSH/API 各自命令的 started.txt 已出现后才取消，均得到 cancelled 工具回执且 late.txt 不存在，证据为 `.cache/runtime-cancel-1795858792713/` 和 `.cache/runtime-cancel-live-evidence.json`。自动化还实际创建 Node 命令及其子进程，取消后确认子进程 PID 已退出。agy 文本取消由仅终止根进程改为复用已有进程树清理，其原生工具循环不变。

启动记录先于执行保存，结果/失败/取消记录带调用编号。重启发现 starting/running 会话时进入人工核对，不自动重发。API 没有供应商原生恢复接口，显式恢复请求会说明限制，不重放旧调用；DSH 只在用户明确恢复时加载原会话。工具结果在官方渲染/写入原生记录前按实际凭据脱敏，公开事件再次脱敏；凭据不向命令环境传递。

外部自定义 DSH 可执行宿主当前尚未接入，已有路径保持并明确报错，不能将其他 DSH 安装当作项目内宿主。DSH 新接入当前使用官方 DeepSeek API-key route；其他 DSH 提供商和账号登录路由尚未实测/接入。DSH 原上游 GitHub/飞书宿主保持原行为，未借该入口绕过工作台确认。

## 自动化、构建与服务

初次相关回归 70/70；表单及工具检查更新组合 40/40，数字不相加。新增工具检查最终 8 项通过，其中子进程树用例先修正了 PowerShell 5.1 对内联 Node 程序的引号影响，再单独补验通过。agy 文本/工具会话分别新增显式模型与默认继承参数合同检查，均通过；这不是账号实测。

首次全量 1428 项中 1385 通过、43 失败；本轮引入的旧模板预期和两个文档清单问题已修复。**最终全量 1434 项中 1394 通过、40 失败**，失败名称与已有 `custom-roles-baseline.json` 的 40 项逐项相同，差异为 0。基线只用于辨别失败来源，不当作本轮通过；未修复已有 Windows shell/tmux/权限及 3 个旧类 JSDoc 等检查。最终结果为 `.cache/runtime-final-full-tests.json`；相关新功能检查通过，不宣称整个仓库测试全绿。类型检查、插件构建和本机构建均通过。

构建后的 4331 隔离服务实际读出 DSH 自己的 2 个目录条目，保存新总控配置并继承 `deepseek-flash`，通过最终打包的独立 worker 完成真实无工具文本调用，任务为 replied；网页 bundle 哈希相同。证据 `.cache/runtime-built-evidence.json`，验收后隔离宿主已关闭。配置交互的自动化验收使用 JSDOM/HTTP，本轮没有额外手工浏览器验收。

**正式服务已更新**：更新前再次核对空闲并在线备份至 `.cache/runtime-before.sqlite`，随后仅替换 4178 本项目后台。更新后首页、Agent API、DSH 目录均为 200，网页 bundle 与构建一致；agy 入口仍不可用，`/.env.local` 为 404。**19 张业务表和项目密钥文件哈希全部保持**，正式任务、项目、配置及密钥未更改；正式服务验收未触发推理调用。证据 `.cache/runtime-service-evidence.json`、`.cache/runtime-preservation.json`。隔离验收资料和原生 DSH 会话保留在 `.cache/runtime-*` 目录，未进入 Git。

协议参考：[DeepSeek 工具调用](https://api-docs.deepseek.com/guides/tool_calls/)、[推理字段回传要求](https://api-docs.deepseek.com/guides/thinking_mode/)。实现细节同时核对本机固定版本官方 DSH 的类型、README 和运行代码，未假定它与 Codex 共用协议。
