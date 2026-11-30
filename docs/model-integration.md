# 模型与运行时接入指南

本指南描述当前源码中的接入点。AGENTS 的“模型”是推理服务中的模型 ID，“运行时”负责协议、身份、工具与会话生命周期。同一运行时换模型通常不必新增运行时 ID；不同协议需要适配。

## 1. 先选择接入层级

| 情况 | 处理方式 |
| --- | --- |
| 已接入 CLI / DSH 返回了新模型 | 更新模型目录，在 Agent 中选择；核对账户可用性 |
| 新服务兼容现有 Chat Completions 协议 | 配置 `provider_api` 的地址、模型和密钥，先验证文本，再验证工具等能力 |
| API 格式、认证或输出机制不同 | 在 `src/executor/adapters/` 新增适配器或明确扩展现有适配器 |
| 新 CLI / SDK 或独立原生工具系统 | 新增运行时，接入配置、总控、执行派发、会话控制与界面 |

下文路径相对于 `superagent/`。不要通过修改模型名称映射，假装接入尚未实现的工具或协议。

## 2. 兼容 API 的实际约定

实现入口是 `src/executor/adapters/provider-reasoner.ts`。

- 基础地址后拼接 `models` 与 `chat/completions`；地址需自行包含供应商要求的版本前缀。
- 使用可选的 Bearer 认证。密钥由 `RuntimeSecrets` 从项目 `.env.local` 读取，并兼容配置的环境变量；不写进提示词、Agent 配置、事件或 HTTP 返回。
- `GET /models` 返回 `{ data: [{ id, ... }] }`。模型列表读取失败不证明推理不可用；手填模型 ID 后仍需单独检查。
- `POST /chat/completions` 使用 `model`、`messages`、`stream: false` 与 `max_tokens`；文本专用调用还使用 `response_format: { type: 'json_object' }`。返回内容仍需通过调用方 Schema 校验。
- 有工具会话时发送 function tools，处理 `tool_calls`、调用 ID、参数和工具结果。当前会复用包含供应商推理字段的完整 assistant 消息；供应商若要求不同字段，需要单独适配。
- 图片使用 `image_url` 消息内容。图片、PDF 页面、工具调用、JSON 格式与推理强度属于分别验证的能力。
- 仅依据 `/models` 返回的 `supported_reasoning_efforts` 或 `effort.supported_levels` 显示推理强度；未返回时为 `unknown`。
- 当前非流式 API 适配器不提供直接引导；取消由 `AbortSignal` 中断当前请求。模型不支持工具或拒绝参数时报告实际错误，不自动切换到其他模型。

当前 `provider_api` 是一个全局接入配置，多个 Agent 可以使用它选择不同模型。需要同时接入多个独立 API 基础地址时，应先扩展配置、密钥归属和界面，现有“新增 Agent”不会创建新的供应商配置。

## 3. 统一推理接口

当前实际共用接口在 `src/executor/adapters/codex-reasoner.ts`：

```typescript
interface ReasoningResult {
  output: unknown
  thread_id: string
  turn_id: string
}

interface Reasoner {
  readonly supportsSteering?: boolean
  run(
    role: AgentRole,
    input: string,
    schema: Record<string, unknown>,
    signal: AbortSignal,
    configuration?: ReasoningConfiguration,
    session?: NativeSession,
    observe?: (turn?: LiveTurn) => void,
  ): Promise<ReasoningResult>
}
```

新增适配器应遵守这些合同：

1. 从 `configuration.agent` 与 `configuration.runtime` 读取模型、角色、提示词、Skill 和代理；Agent 模型优先，否则继承运行时默认模型。
2. `session` 缺省时执行文本专用调用，不能调用文件、命令或浏览器工具。规划、记忆与自检使用此类调用；普通聊天可能单独获得带限制的工具会话，不能混为一谈。
3. 返回可校验的 JSON 对象，不把数组或对象再次序列化成字符串。保留实际模型与协议错误，失败时不能伪造成功结果。
4. `thread_id` / `turn_id` 使用本次真实会话标识；协议没有远端 ID 时建立稳定、可审计的本地调用 ID，并说明其含义。
5. 响应取消与超时，关闭自己启动的进程、管道和网络资源。不能终止共享宿主或其他会话的进程。

`adapters/contract.ts` 还定义了预留的 `RuntimeAdapter` 与能力状态。当前主调用链依赖 `Reasoner`、`NativeSession` 和 `NativeDispatcher`；只实现预留接口不会自动接通业务。

## 4. 工具、授权和会话控制

`src/executor/adapters/native-session.ts` 的 `NativeSession` 提供：

| 字段 / 回调 | 适配义务 |
| --- | --- |
| `directory`、`read_only` | 限定实际读写路径与模式，核对真实路径及符号链接边界 |
| `network_access`、`environment` | 执行本机、Conda 或 Docker 对应策略；不支持的组合在派发前阻止 |
| `permission_mode`、`no_subagents` | 使用本次会话权限与子 Agent 限制；权限档位不会扩大任务目标 |
| `resumed_thread` | 仅在确实支持时恢复指定会话，不能把新建会话写成恢复成功 |
| `event(type, data)` | 将真实开始、工具、审批、错误和结束事件交给宿主，先脱敏 |
| `request(method, params)` | 向宿主转交工具审批或提问，等待实际批准，不能自行批准 |

CLI 运行时应复用其原生工具循环及权限机制。兼容 API 当前复用 `dsh-runtime.ts` 导出的 `AgentsTools` 和 `local-tools.ts` 中的 AGENTS 工具实现；DSH 使用对应的官方工具挂载路径。范围验证、目录、命令和网络限制应继续使用现有公共服务。

正式任务的授权及固定配置由 `src/executor/dispatcher.ts` 处理。适配器必须保持任务、Assignment、执行授权及版本的绑定，不得在已批准快照之外切换模型、路径或放宽权限。

提供直接引导时，设置 `supportsSteering`，通过 `observe` 注册当前 `LiveTurn`。`steer()` 返回 `delivered`、`rejected` 或 `unknown`，并提供实际回执；会话结束后清除观察者。投递目标必须是用户选定的活动轮次，不能广播，也不能将未知状态自动重发。

## 5. 新运行时需要修改的位置

| 位置 | 接入内容 |
| --- | --- |
| `src/cluster/model.ts` | `RUNTIME_IDS`、类型与展示配置；能力状态保持真实 |
| `src/cluster/configuration-model.ts`、`configuration.ts` | 运行时配置、默认值、模型校验、缓存、连接检查与密钥引用 |
| `src/cluster/runtime-entry.ts` | 入口发现、明确路径、PATH 与可用性；避免通过拼接 shell 参数启动 |
| `src/cluster/runtime-models.ts`、对应模型目录适配器 | 动态模型清单、默认模型和推理能力；区分不可用、不支持与未知 |
| `src/executor/adapters/<runtime>.ts` | 推理协议、结构化输出、附件、工具事件、取消和资源清理 |
| `src/cluster/orchestrator.ts` | `reasonerFor` 的普通聊天、规划及后续沟通分派；核对调用方是否还有旧的运行时允许列表 |
| `src/executor/dispatcher.ts` | 正式执行适配器注册、入口固定、环境与网络策略、恢复和错误反馈 |
| `src/cluster/agent-defaults.ts` | 默认 Agent 文本、运行时名称和准确的能力说明 |
| `src/cluster/runtime-account.ts`、`runtime-usage.ts` | 如协议提供账户和额度，再实现对应读取；不支持时明确返回 |
| `src/cluster/token-usage.ts` | 提供商归属与 Token 回报，不根据模型名称猜供应商 |
| `src/client/cluster-profiles.tsx`、`agent-model-picker.tsx` 等 | 配置表单、运行时允许列表、模型、能力与错误展示 |
| `tests/`、`docs/007-architecture.md` | 协议夹具、功能测试与源码 / 测试索引同步 |

任务记忆与项目记忆通过总控选择的推理器工作。新适配器还需验证摘要、引用和 JSON 合同，不能只测试聊天。涉及持久结构变更时需更新迁移与兼容逻辑，保留现有用户配置。

## 6. 错误、用量与恢复

- 密钥通过宿主注入；错误信息保留类别、状态码与可用建议，排除 Authorization、Cookie、令牌和供应商原始敏感诊断。
- 经 `meteredReasoner` 包装调用，从协议中的真实计数回调 `on_token_usage`，区分请求计数、累计计数、基线与缺失，避免恢复会话重复统计。
- 账户信息与额度来自所选运行时的已登录身份。额度至少间隔 300 秒查询，失败与并发请求也遵守冷却，重开界面复用持久缓存。
- 不支持的流式输出、引导、审批、恢复或工具能力要明确声明；不能把版本命令或模型目录读取成功写成业务通过。
- 宿主恢复后要区分运行中、结束与未知。对可能产生副作用的操作，未知结果不能自动再次执行。

## 7. 最小验收清单

接入前先使用隔离数据目录、假密钥和本地协议夹具；真实账户验证另行记录。

- [ ] 配置保存、重启读取、模型继承、目录失败与未知推理能力。
- [ ] 文本返回 Schema、嵌套 JSON、拒绝与畸形结果、超时和网络错误。
- [ ] 总控聊天、规划、自检、记忆和每种需支持的工作角色；自定义角色也可运行。
- [ ] 正式任务遵循固定配置、目录、只读、网络及各声明支持的执行环境。
- [ ] 工具开始 / 结果、批准 / 拒绝 / 过期、提问与真实回执；无工具文本调用不执行工具。
- [ ] 取消与进程清理、结束后的迟到响应；如支持引导，再测试目标绑定、拒绝和未知状态。
- [ ] 附件 / 图片 / 成果按声明能力工作，无法识图时明确失败。
- [ ] 密钥不进入 HTTP、事件、SQLite 回执、错误与成果文件；Token 不重复统计。
- [ ] 故障恢复、未知副作用不重放、界面刷新后状态与缓存一致。
- [ ] 类型检查、相关测试和两种构建；真实账户结果与夹具测试结果分别说明。

推荐参考 `tests/provider-reasoner.spec.ts`、`tests/codex-reasoner.spec.ts`、`tests/native-execution.spec.ts`、`tests/runtime-tools.spec.ts`、`tests/steering.spec.ts`、`tests/token-usage.spec.ts`。完整项目说明见[根目录 README](../README.md)。
