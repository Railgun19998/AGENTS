# 模型与运行时接入指南

## AGY 规划时的文件拒绝（ver1.7.1）

原生 `read_file` 每个请求独立审批。项目内命名排除属于 `scope` 权限拒绝，AGY 回执细分为 `excluded`。越过根目录或路径结构异常仍为 `scope`。首个单文件拒绝冻结同批范围，已登记的其他路径仍须逐项核对。新增请求和换 ID 重读被拒路径均不会获得权限。只向模型发送分类计数，不附被拒路径、正文或凭据。

每次拒绝都须收到匹配的失败回执。核验成功至少一次，全部读取已结束，且没有未核实的成功输出，才能按原计划 Schema 核对最终答复。原轮空答时沿用一次同会话、无工具的收尾机会。两次调用分别记账，不重发原始目标。用户取消、权限撤销、缺失回执、提前输出、未知错误及真实越界仍阻断。受阻通知不执行动作。

## 宿主执行和回执接入（2026-12-29）


1. **启动与授权**　将成员身份、模型、入口、工具、代理、权限、执行环境、网络、数据和委派约束纳入实际执行绑定。运行时的连接探测 `last_check` 用于诊断。旧快照先按原始内容验证，再比较执行字段。读取独立配置无需生成所有成员的指令。首次派工、返工和补验仍校验当前入口，交付已有成果时核原执行记录。
2. **进程与提交**　按真实子进程和租约记录宿主实例、启动身份、子运行、终止及确认退出。无法证实退出时从生命周期边界传播 `NativeExitUnconfirmed`。不得用模型文字、文件名或包装器进程退出推断子进程状态。Codex、AGY、Claude 的本机和 Conda 路径按可提供的证据分别核实。容器、远程接口及无身份旧记录不套用本机退出证明。
3. **提问与答疑**　受理问题、提交给成员、收到答复、返回原回合及进程退出是独立事件。API 和 DSH 的下一步输入可先排队，等待当前步骤返回后再确认。答复回传失败保留原答复，记录 `phase=return`，不重复计数或重放。受理到获得名额及实际回答分别记录 `queue_ms`、`answer_ms`，共用原截止时间。未创建进程不新增退出要求。
4. **会话与重发**　AGY 固定会话规则剔除生产轮次的动态收尾提示。答疑权限仍为只读。启动超时依据适配器的提交证据判断，只有已证实未发送的原消息可由用户主动重发。未知提交、真实拒绝、用户暂停和取消均不得自动重启。
5. **验收与材料**　文件历史只影响展示。当前窗口观察不全、授权变化或未知副作用仍阻止相应验收。迟到回执只触发证据重检。批准范围外的原文不可读，重复页无新增覆盖时终止循环。报告索引、附件批次及原文查询分别保留自身限制。独立补验不重放原操作，不新增隐含授权。


辅助模型部分于 2026-12-26 依据当前候选代码核对。其余接入说明沿用 2026-12-04 开发文档 1.92 的核对记录，历史验收按各自范围引用。

辅助模型部分于 2026-12-26 依据当前候选代码核对。其余接入说明沿用 2026-12-04 开发文档 1.92 的核对记录，历史验收按各自范围引用。

## 辅助模型接入（2026-12-26，本机已加载）

辅助翻译、普通标题、任务摘要和项目合并复用 Agents 的运行时、模型目录和后端密钥。先在原有本地模型接口中填写服务提供的基础地址和模型 ID，按需保存密钥，再到“设置 → 辅助模型”选择已有接口与模型。配置页不重复收集地址或密钥。没有选定目标时不接管。指定云端目标或跟随云端总控会将相应输入发给该服务，额外的故障回退默认关闭。

兼容接口使用相对基础地址的 `/models` 和非流式 `/chat/completions`。辅助请求不带业务工具。未声明思考强度时使用模型默认。目录提供上下文和最大输出时计入预算，未报告时不得据此推定实际并行槽容量。连接检查会调用真实模型。当前仅验证隔离模拟接口，未接入真实服务器。详见[辅助模型接入及验收](../superagent/docs/auxiliary-models.md)。

## 中间输出与输入归属合同（1.77）

1.82 修正：AGY 与 Codex 的无外壳中间动作 / 最终报告联合统一置于对象根 response 内；已有附件外壳不重复包装。AGY ACP 收到本轮 end_turn 引导确认后，才可将无 messageId 的连续 JSON 逐份完整校验并选择最新结果，最多为确认引导数加一。拒绝 / 未确认引导、非法报告及不完整尾部继续报错，不能只提取最后一个看似合法对象。受限文本纠正仅返回固定白名单 Schema 拒绝原因，原始 stderr 不进入聊天。范围及验证见[AGY 引导回复验收](../superagent/docs/acceptance-agy-guided-output-2026-12-03.md)。

1.79 修正：动作帧必须位于顶层独立文本块；JSON 字符串、Markdown 代码或正文引用的标签不能触发动作。解析动作 JSON 后再确认外层结束标记，允许动作正文引用标签。仅动作自身有帧资源保护，真正缺少结束标记仍失败。AGY 真实复测与其他运行时组合检查已覆盖，提示词计数及全部动态边界见[规模核算](../superagent/docs/prompt-size-audit-2026-12-03.md)。

Reasoner.capabilities 声明 steer（native / next_step / next_turn / unsupported / unknown）、intermediate（native / explicit / unsupported / unknown）、attribution（native / explicit / unknown）和 streaming。声明描述适配器已接入的路径，不等于每个账号 / 模型都已真实验收；实际活动轮次的 delivery 会更新目标能力。AGY ACP / Codex / Claude 支持原活动通道投递，DSH / API 在下一步骤接收，AGY 专用 stream-json 在下一轮。API 当前 stream:false，不声称逐字输出或请求中途接收。

宿主通过 invocation-local visible_output 下发 input_id 与保存回调，TaskSteering 在写入前登记每条引导输入；回执原文保持。模型显式声明 emit_user_message 的 id、reply_to_input_id、text、completes_input，可用 revision 和 streaming / completed 更新同一正文。原生可见文本里的完整 agents-message 帧可即时落库；最终结果仍单独校验。严格 JSON 动作的延续保留原会话，API 在自身工具循环内保留原消息 / 工具历史，不重新启动业务调用。不能按最近输入或文字相似度推断归属，不能展示思考、工具参数、附件摘要或格式纠正。

输入回答、父 turn 收口与接收确认独立：已答复不补造原生 ACK；无答复或未知接收会明确结束等待，未知不重发。消息稳定 ID / 版本和 QQ 分段回执分别去重。详情与能力验收边界见[两期验收记录](../superagent/docs/acceptance-input-output-upgrade-2026-12-02.md)。

本指南描述当前源码中的接入点。AGENTS 的“模型”是推理服务中的模型 ID，“运行时”负责协议、身份、工具与会话生命周期。同一运行时换模型通常不必新增运行时 ID；不同协议需要适配。

## 1. 先选择接入层级

| 情况 | 处理方式 |
| --- | --- |
| 已接入 CLI / DSH 返回了新模型 | 更新模型目录，在 Agent 中选择；核对账户可用性 |
| 新服务兼容现有 Chat Completions 协议 | 配置 `provider_api` 的地址、模型和密钥，先验证文本，再验证工具等能力 |
| 本地或局域网服务兼容 Chat Completions | 配置 `local_api` 或通过界面添加独立本地接口，复用 API 工具循环，认证可选 |
| API 格式、认证或输出机制不同 | 在 `src/executor/adapters/` 新增适配器或明确扩展现有适配器 |
| 新 CLI / SDK 或独立原生工具系统 | 新增运行时，接入配置、总控、执行派发、会话控制与界面 |

下文路径相对于 `superagent/`。不要通过修改模型名称映射，假装接入尚未实现的工具或协议。

### 1.1 当前六类运行时

| 界面接入 / ID | 实际调用方式 | 当前“检查连接”的范围 |
| --- | --- | --- |
| Codex / `codex_app_server` | Codex App Server；工具使用原生循环 | 使用运行时默认模型做一次无业务工具的真实文本调用 |
| Antigravity / `antigravity_cli` | Google 官方 `agy` CLI；普通工具会话及用户可见总控消息使用 ACP，专用整理等文字调用使用 stream-json | 使用运行时默认模型做一次严格文本调用，不验证 ACP 图片或业务工具 |
| Claude / `claude_cli` | Claude CLI 原生会话和工具循环 | 目前只运行 `--version`，不验证登录、所选模型或工具执行 |
| 模型 API / `provider_api` | 直接向已配置地址发送 Chat Completions 请求，工具由 AGENTS 宿主执行 | 使用运行时默认模型做一次无业务工具的真实文本调用 |
| 本地模型 / `local_api`、`local_api_<UUID>` | 直连本地或局域网 OpenAI 兼容地址，复用 `ProviderReasoner` 和宿主工具循环 | 使用该接口默认模型做一次无业务工具的文本调用，认证可选 |
| DSH / `dsh` | 项目依赖中的官方 DSH 宿主及工具插件 | 使用运行时默认模型做一次无业务工具的真实文本调用 |

六类运行时均已接入总控、六类预设子角色及自定义子角色；额外本地接口各有独立 ID。Claude 检查按钮及其回执仍保留业务适配未接入的旧提示，不能据此判断当前原生工具未实现；实际业务路径见 `NativeCli`、`Orchestrator.reasonerFor` 和 `NativeDispatcher`。桌面应用接入已移除，不以安装桌面程序代替 CLI 接入。

“已接入”、入口存在、连接回执和业务能力是不同状态：API 卡片的入口可用只表示配置了地址；CLI 入口可用只表示找到了文件。连接返回 `reachable` 仅证明该次文本 Schema 通过，`available` 在 Claude 检查中只证明版本入口响应，均不等于图片、工具、审批、恢复和所有角色已经验收。

### 1.2 在界面中配置

1. 启动 AGENTS，打开 **Agents** 中准备使用的接入卡片。Codex、AGY、Claude 先安装并登录相应 CLI；路径填写可执行文件本身，不包含启动参数。留空时查找对应入口，Codex / AGY 也支持 `CLUSTER_CODEX_BINARY` / `CLUSTER_AGY_BINARY`。DSH 留空使用项目内宿主，当前不驱动另一个外部 `dsh` 可执行文件。
2. 模型 API 填写基础地址、默认模型和 API Key。地址须使用 HTTP(S)，按供应商要求包含版本前缀，不含凭据、查询参数、片段或完整 `/chat/completions` 路径。源码的未配置默认值为 `https://api.deepseek.com`、`deepseek-flash` 和 `DEEPSEEK_API_KEY`，只是可修改的初始配置，不代表当前账号的模型清单。
3. 点击“保存接入配置”。密码框留空保留已有密钥，输入新值则替换；保存后清空输入，只返回 `api_key_saved`，不回显旧值。本机启动入口将密钥保存在 `superagent/.env.local`，也可按[配置示例](../superagent/.env.example)手动填写；自定义宿主可指定独立密钥文件。
4. 保存后再“检查连接”。除 Claude 的版本检查外，其余类型的检查会真实调用模型，可能产生用量。检查使用运行时卡片的默认模型，不会逐一检查 Agent 覆盖的模型。
5. 打开总控或子 Agent 配置，选择运行时和模型。模型留空表示继承运行时默认值；在 Agents 设置中读取 / 重试模型目录，并按实际返回的能力选择思考强度，再保存 Agent 配置。
6. 用新会话分别验证文字、图片和需要的工具。正式任务的执行仍使用已确认的配置快照；修改全局接入或 Agent 不会替换旧任务的授权与模型绑定。

API 和 DSH 的密钥由宿主读取项目 dotenv，优先于配置的同名环境变量；DSH 界面没有单独的密码框。dotenv 保存的是明文密钥，位于 SQLite 之外，数据库备份不包含它。CLI 使用各自已登录身份，订阅额度与直接 API 计费分别核对。

AGY 当前受限推理入口要求 CLI 1.5.20 或更新版本，并检查隔离 Agent 的原生拒绝钩子已启用；版本或策略检查失败时不发送用户目标。安装版本满足最低要求仍需分别验证账号、模型和协议能力。

本地服务在 **Agents → 本地模型** 配置，默认地址为 `http://127.0.0.1:11434/v1`，默认模型需填写已安装或已加载的真实 ID。也可点击 **添加本地模型接口**，分别保存名称、基础地址和默认模型，再为总控或子 Agent 选择对应接口。Ollama 的兼容接口说明见[官方文档](https://docs.ollama.com/api/openai-compatibility)；LM Studio 的示例地址为 `http://127.0.0.1:1234/v1`，见[官方文档](https://lmstudio.ai/docs/developer/openai-compat)。这不包含安装、下载或启动模型服务。

每个本地接口使用独立的 `AGENTS_LOCAL_API[_<UUID>]_KEY` 项目密钥槽，认证可选，不回退读取云端 API 密钥。模型与目录请求直连配置地址；工具网络权限仍按原会话范围执行。目录缓存、模型与思考强度、Token 统计、错误脱敏和已批准的执行配置按接口隔离。复用 API 的调用编号、参数校验、工具权限、结果回传、取消和文本格式纠正；模型拒绝工具协议时报告失败。API 与本地模型均未实现供应商会话恢复或上下文压缩，不自动重放旧工具。

### 1.3 模型目录与思考强度

模型目录只在 **Agents 设置**发起主动发现；聊天输入框只读已有目录快照，没有刷新入口。目录按运行时、配置、代理和 AGY 所选模型隔离，最多保留 32 份，持久保存到现有 SQLite KV，缓存时长 24 小时。过期快照仍可供被动选择，过期、页面重开或切回标签页均不自动启动 CLI / API 查询；缺失时前往 Agents 设置读取。

| 运行时 | 模型及思考强度的来源 |
| --- | --- |
| Codex | 原生 `model/list` 的模型及 `supportedReasoningEfforts` |
| Claude | CLI 初始化元数据中的模型、`supportsEffort` 与 `supportedEffortLevels` |
| AGY | 当前账号返回的模型变体及当前模型 `/effort` 信息；只归并真实返回的强度变体 |
| DSH | 官方模型注册表及 `resolveModelInfo(...).reasoning.efforts` |
| 模型 API | `/models` 及其中明确发布的强度字段，详见下一节 |
| 本地模型及额外本地接口 | 各自地址的 `/models`，使用与模型 API 相同的元数据解析，未知能力保持 unknown |

模型目录的 `available / unavailable / unsupported` 与模型思考强度的 `supported / unsupported / unknown` 分开处理。缺少元数据或读取失败不能当作“不支持”，也不能自行补上 low / medium / high 等选项。保存非空强度时校验该模型的实际目录；切换模型须重新核对强度。API 默认模型可手填，因此 `/models` 不可用不必然阻止文本调用；当前 Agent 编辑器和聊天选择器仍按目录选择，不能描述成所有界面都支持手填。

### 1.4 Codex 快速模式（2026-12-26 源码）

在 **Agents → Agent 配置** 中展开总控或成员，选择 **Codex App Server**，在「运行时」下方选择「Codex 速度」并保存。聊天输入栏的闪电按钮可直接修改总控的设置。速度与思考强度独立，界面切换模型或运行时时会重置速度选择。已批准的工作项继续使用原配置快照。

- **跟随 Codex 默认** 使用 Codex 的默认速度。已有配置升级后保留此行为。
- **标准** 显式使用标准速度，即使 Codex 全局已开启快速模式。
- **快速** 在同一模型上请求更快的生成速度，[可能消耗更多额度](https://learn.chatgpt.com/docs/agent-configuration/speed)。实际可用性取决于当前接入、模型和账号。

如果快速选项置灰，在 Agent 配置中点击「重试模型目录」。旧缓存缺少速度信息时也需要刷新。目录暂不可用时，仍可改回标准或跟随默认。重新读取目录不会启动推理。

## 2. 兼容 API 的实际约定

实现入口是 `src/executor/adapters/provider-reasoner.ts`。

- 基础地址后拼接 `models` 与 `chat/completions`；地址需自行包含供应商要求的版本前缀。
- 使用 Bearer 认证；配置了 `api_key_env` 却没有读到密钥时拒绝调用。无密钥服务可不配置该变量；`RuntimeSecrets` 仍按现有规则读取项目密钥。密钥不写进提示词、Agent 配置、事件或 HTTP 返回。
- `GET /models` 返回 `{ data: [{ id, ... }] }`。模型列表读取失败不证明推理不可用；手填模型 ID 后仍需单独检查。
- `POST /chat/completions` 使用 `model`、`messages`、`stream: false` 与 `max_tokens: 16384`，选择了思考强度时传 `reasoning_effort`；无工具调用还使用 `response_format: { type: 'json_object' }`。返回内容仍需通过调用方 Schema 校验；只兼容流式或其他结构化输出参数的服务需要另行适配。
- 有工具会话时发送 function tools，处理 `tool_calls`、调用 ID、参数和工具结果。当前会复用包含供应商推理字段的完整 assistant 消息；供应商若要求不同字段，需要单独适配。
- 图片使用 `image_url` 消息内容。图片、PDF 页面、工具调用、JSON 格式与推理强度属于分别验证的能力。
- 仅依据 `/models` 返回的 `supported_reasoning_efforts` 或 `effort.supported_levels` 显示推理强度；未返回时为 `unknown`。
- 非流式 API 的补充输入由原工具循环在下一次请求前消费；已发出的请求不能被修改。引导先返回 queued，携带补充输入的请求获得有效响应后才确认 delivered。取消由 `AbortSignal` 中断原调用；模型不支持工具或拒绝参数时报告实际错误，不自动换模型。

当前 `provider_api` 是一个全局接入配置，多个 Agent 可以使用它选择不同模型。需要同时接入多个独立 API 基础地址时，应先扩展配置、密钥归属和界面，现有“新增 Agent”不会创建新的供应商配置。

当前直接 API 不支持恢复供应商会话，传入 `session.resumed_thread` 会明确拒绝，也未实现活动会话的上下文压缩。长对话或大量工具输出达到模型窗口时需新建会话并交接必要资料；任务记忆 / 项目记忆整理与当前模型窗口压缩是不同机制，不据此承诺无限续聊。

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
2. `session` 缺省时执行无业务工具推理，仍可通过已接入的多模态协议接收图片。M3起规划与任务讨论传入 `purpose=master_readonly` 的只读原生会话，可查看项目和公开检索，不产生执行授权；记忆、自检、诊断及格式纠正继续走无业务工具路径。普通聊天保留独立权限，工具权限与视觉输入分别判断。
3. 返回可校验的 JSON 对象，不把数组或对象再次序列化成字符串。保留实际模型与协议错误，失败时不能伪造成功结果。
4. `thread_id` / `turn_id` 使用本次真实会话标识；协议没有远端 ID 时建立稳定、可审计的本地调用 ID，并说明其含义。
5. 响应取消与超时，关闭自己启动的进程、管道和网络资源。不能终止共享宿主或其他会话的进程。

`adapters/contract.ts` 还定义了预留的 `RuntimeAdapter` 与能力状态。当前主调用链依赖 `Reasoner`、`NativeSession` 和 `NativeDispatcher`；只实现预留接口不会自动接通业务。

### 3.1 图片须覆盖普通聊天、计划和任务群聊

附件合同适用于PDF、Office、图片、文本、代码和表格原件：保存/消息关联不设固定数量及8MiB原件门槛，二进制流式落盘。带原生会话的调用默认获得原件索引及路径，本轮最多3张、每张1MiB小图直传，后续文字不重发旧图；read_attachments按本任务ID取得路径，不把索引算作已读。Windows原件在调用期间取得FileShare.Read保护；API/DSH额外输入只授权精确文件。API/本地模型有read、read_bytes、search_file、file_inspect、document_read，支持大UTF-8精确续读和PDF/Office范围处理。文档worker、范围输出及PDF选定页图分别受预算约束。无原生会话的历史兼容路径仍使用有界提取/附件批次；API同轮视觉上下文仍可能计费。具体预算、Docker外部原件挂载限制与实际验证见[M2+M3验收](../superagent/docs/acceptance-native-file-m3-2026-12-04.md)，旧批次合同见[历史验收](../superagent/docs/acceptance-input-output-upgrade-2026-12-02.md)。

不能只验证普通模式。新增模型或运行时还须核对正式计划、聊天转计划、正式任务消息和活动轮次补图，保留实际原字节、PDF 页码、所选模型与思考强度；不能仅传文件名、文字摘要或宣称“无工具所以不能识图”。当前适配如下：

| 运行时 | 共用输入适配 | 计划 / 任务消息的权限与边界 |
| --- | --- | --- |
| Codex | 原生image块及原件路径 | 只读沙箱保留Shell和公开搜索，禁用集成/委派/写工具；模型明确不支持图片时拒绝 |
| Antigravity | 原生ACP、小图、路径、模型/强度、会话及引导 | 原生plan模式和有效只读工具钩子允许读取/公开检索，拒绝写入/业务执行/委派；历史回放不算当前违规 |
| Claude | 原生base64小图及路径 | Read/Glob/Grep/WebSearch/WebFetch白名单，禁用MCP/第三方钩子/浏览器集成与委派 |
| 模型API/本地API | image_url小图、精确路径、文档选定页图 | 宿主有界文件/文档工具及公开检索补齐；总控不暴露写入或Shell，不换模型 |
| DSH | 官方文件/搜索插件与原件路径 | 总控只读，不提供视觉直传；原件落盘不等于已识图，不改投其他运行时 |

AGY 的专用 stream-json 仅支持文字，继续用于文本检测、整理和无图报告纠正。用户可见的规划、任务消息、诊断与成果说明使用受限 ACP；共用传输不复用普通聊天的工具授权。

2026-12-01 的 1.58 验收已完成 13 个功能文件 251 项及独立 6 项文档检查，AGY 正式计划 / 任务群聊真实合成识图通过；Codex 同轮真实计划超时未计为通过，Claude / API 仍为受控协议或本地端点验证。详见[图片输入补齐验收](../superagent/docs/acceptance-planning-vision-2026-12-01.md)，不能将接入状态或协议通过扩大为全部真实账号识图通过。

2026-12-04 的 M2+M3 联合验收补充核实了 Codex（`gpt-6.1-sol`）、AGY（`gemini-4-neon-high`）与模型 API（`deepseek-flash`）对隔离随机标记文件与本轮小图的真实读取，以及下轮纯文字不重发旧图；Claude、DSH 与本地 API 因未配置模型，真实账号验收仍为 unavailable，不扩大为已真实验收。

### 3.2 按调用用途组装提示词与成果

`ReasoningConfiguration.prompt_purpose` 由宿主为每次调用选择，区别于任务持久化的计划模式。`agent-instructions.ts`、`agent-defaults.ts` 和 `master-prompts.ts` 共用总控身份及场景规则；新增适配器应接入现有组装和调用输入，不能把完整规划提示词固定注入所有调用。

| 调用用途 | 必须保持的行为 |
| --- | --- |
| `chat` | 普通总控对话可使用当前运行时工具；按本条消息的权限执行，禁止原生子 Agent 委派 |
| `plan` | 生成待确认计划，选择具体成员、声明步间文件交接与写入范围，并复用已完成成果；使用 `master_readonly` 只读查看项目、按需处理原件及检索公开资料，不写入文件、不执行业务命令、不产生执行授权 |
| `task_message` | 使用 `master_readonly` 只读查看项目、按需处理原件及检索公开资料（查看后直接答复，不因读取触发 replan）；按完整意图回复、转交或申请当前可用控制，只向明确活动目标转交，操作生效以宿主回执为准 |
| `diagnostic` / `preflight_failure` | 依据真实错误解释失败与未启动事项，不把超时猜成额度问题，不自动重试或放宽权限 |
| `result` | 保留成果对应关系、事实与验证边界；自动完成或历史确认后的收尾只说明结果，不执行或重规划 |
| `self_check` / `memory` / `project_memory` / `permission_review` / `format_correction` | 使用对应专项输入、Schema 与无业务工具约束，不混入一般聊天或规划任务 |

总控普通聊天、任务消息、验收说明和交付收尾共用 `RESULT_REPORTING_INSTRUCTIONS`：正文说明完成内容、检查和未完成 / 未验证事项；文件清单由宿主程序观察及汇总，关键文件可保留简短文件名链接，用户明确索要或说明需要时再展开路径。不要求模型伪造或完整枚举程序未观察到的文件，也不修改手写 `agent_md`、模型、Skills 和子 Agent 的结构化报告合同。完整前后文见[总控提示词修改清单](../superagent/docs/master-file-summary-prompts-2026-12-01.md)。

新适配器须保留原生文件工具事件、实际成果路径和版本标识，供程序观察、预览及下载；自然语言“已创建文件”不是文件证据。普通聊天汇总绑定当次工具答复，正式任务汇总绑定自动完成或历史确认后的总控收尾答复，后续追问不移动旧卡片快照。当前不从旧回复补挂历史卡片。容器内部文件不由宿主递归扫描；已登记成果按原路径、revision 与 SHA-256 核对并区分未验收工作版（不再新增大文件成果冻结字节快照，仅保留历史兼容），开始续写、内容变化或移除会使当前验收失效（保留历史验收记录并拒绝按旧验收版本下载，恢复旧字节不自动复活旧验收）。统计容量与验收范围见[文件汇总验收](../superagent/docs/acceptance-file-summary-2026-12-01.md)与[M2+M3验收](../superagent/docs/acceptance-native-file-m3-2026-12-04.md)。

### 3.3 原生会话恢复与 AGY 历史回放

`src/cluster/runtime-session.ts` 以任务 / 工作项作用域及角色、运行时、入口、Agent、模型、目录、环境和权限绑定保存原生会话；已有原生历史时只补充新增上下文，不能每轮重新注入完整对话。`text_session` 是调用内的无工具原生文本会话引用，不进入已批准配置，也不产生执行授权；直接 API 不使用这条持久原生会话路径。

AGY ACP 恢复先核对 `sessionId` 并接收初始化配置元数据，再过滤 `session/load` 回放的旧工具、旧答案与旧模式；新 `session/prompt` 开始后才按本轮约束判断工具事件和模式。不能将历史 finish 误认成本轮业务工具，也不能通过忽略所有工具事件绕过当前轮次拒绝。新的业务工具 / 审批事件、模式漂移与禁止委派仍明确受阻，恢复失败不新建替代会话或自动重发旧消息。

1.60 的[历史回放修复验收](../superagent/docs/acceptance-agy-history-2026-12-01.md)记录了 116 项相关功能检查、独立 6 项文档检查，以及同一真实 AGY 合成会话的两轮正常文本回复。首轮曾因模型本轮尝试 finish 而按规则失败，该失败保留，不计为通过；这不是全部模型或复杂业务恢复验收。

## 4. 工具、授权和会话控制

`src/executor/adapters/native-session.ts` 的 `NativeSession` 提供：

| 字段 / 回调 | 适配义务 |
| --- | --- |
| `directory`、`read_only` | 限定实际读写路径与模式，核对真实路径及符号链接边界 |
| `network_access`、`environment` | 执行本机、Conda 或 Docker 对应策略；不支持的组合在派发前阻止 |
| `permission_mode`、`no_subagents` | 使用本次会话权限与子 Agent 限制；权限档位不会扩大任务目标 |
| `resumed_thread` | 仅在确实支持时恢复指定会话，不能把新建会话写成恢复成功 |
| `finish_files` | 宿主在调用结束时完成文件观察，包括失败 / 停止后的已发生变化；适配器须保留该回调与实际工具事件，不从模型回复补造文件清单 |
| `event(type, data)` | 将真实开始、工具、审批、错误和结束事件交给宿主，先脱敏 |
| `request(method, params)` | 向宿主转交工具审批或提问，等待实际批准，不能自行批准 |

CLI 运行时应复用其原生工具循环及权限机制。兼容 API 当前复用 `dsh-runtime.ts` 导出的 `AgentsTools` 和 `local-tools.ts` 中的 AGENTS 工具实现；DSH 使用对应的官方工具挂载路径。范围验证、目录、命令和网络限制应继续使用现有公共服务。

DSH / API 的基础工具覆盖实际文件读取、写入、编辑、目录 / 文本搜索、命令、公共网页读取与向用户提问；当前未配置搜索引擎后端，不暴露 `web_search`。网页读取按权限只接受匿名公共 HTTP(S) 文本。文件工具受工作目录、只读、真实路径和配置 / 密钥目录排除约束；命令及 Conda / Docker 走已有执行环境与沙箱。Windows 写沙箱不等于完整的读取及网络隔离，声明支持前须逐项实测。

普通聊天获得自己的 `NativeSession` 和冻结的 `permission_mode`，不创建正式任务或借用正式ExecutionGrant。其原生子Agent限制落实到运行时：Codex禁用multi-agent，Claude/AGY拒绝委派，DSH/API不提供委派工具。规划与任务讨论另用master_readonly会话，只读查看及公开检索，讨论不因读取触发replan；自检、故障诊断、记忆和格式纠正保留无业务工具限制。

正式任务的授权及固定配置由 `src/executor/dispatcher.ts` 处理。适配器必须保持任务、Assignment、执行授权及版本的绑定，不得在已批准快照之外切换模型、路径或放宽权限。

提供引导时，设置 `supportsSteering`，通过 `observe` 注册实际活动的 `LiveTurn`，结束时调用 `observe(undefined)`。当前引导合同如下；返回对象中的 Promise 仅在进程内传递，不进入持久回执：

```typescript
interface SteeringAck {
  state: 'delivered' | 'rejected' | 'unknown'
  code: string
  message: string
}

interface SteeringDelivery {
  state: SteeringAck['state'] | 'queued'
  code: string
  message: string
  confirmation?: Promise<SteeringAck>
}

interface LiveTurn {
  thread_id: string
  turn_id: string
  delivery?: 'native' | 'next_step' | 'next_turn'
  steer(text: string, attachments?: ModelAttachment[]): Promise<SteeringDelivery>
}
```

不能将写入宿主队列、stdin 写入成功或 queued 当作模型已接收。延迟输入返回 queued 和 confirmation，由 `TaskSteering` 保存等待状态，收到确认后更新原回执；派发器等待确认才清除工作项 undelivered 输入。确认丢失保留 unknown，不重发。目标须属于原对话 / 任务、原活动调用与授权，不广播、不改投；任务 / 工作项 / Assignment 不因引导而更换。

| 接入 | 当前方式 | 确认 |
| --- | --- | --- |
| Codex | 原连接 `turn/steer` | 当前原生 turnId 匹配 |
| Claude | 原进程流式输入和 UUID | 同会话 `--replay-user-messages` 回传 |
| DSH | 原 worker IPC 到原 Agent 的 next-step inbox | inbox claimed 回传 |
| 模型 API | 原循环下一请求前消费补充消息 | 包含补充输入的请求收到有效响应 |
| AGY ACP（工具或受限总控） | 当前 prompt 运行中，立即向原连接 / session 发送补充 `session/prompt`；受限总控仍拒绝工具 | 匹配补充 RPC 的成功响应；原调用保留至主请求完成 |
| AGY 专用严格文本 | 当前 result 后向原进程 / conversation 继续输入文字 | 补充 result 成功；此通道不发送图片块 |

普通聊天注册活动总控，跟进默认自动尝试原生 / 步骤边界引导，显式 queue 保持排队；只支持 next_turn 时标明等待本轮结束。排队卡片继续走 `POST conversations/:id/messages/:messageId/steer` 和 `POST conversations/:id/messages/:messageId/withdraw`，不会创建正式任务。QQ 复用同一普通聊天入口。总控槽位合计最多 7 路，后台记忆额外最多 1 路且计入总量；子 Agent 工作项并发另受执行包和派发器限制。AGY ACP 当前协议依据 [官方说明](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent)，本轮验证与历史 next_turn 验收分开记录。

当前协议、真实账号及界面证据见[全运行时引导验收](../superagent/docs/acceptance-all-runtime-guidance-2026-11-30.md)。真实账号合成引导覆盖 API、DSH、Claude、AGY 工具及严格文本 5 条路径；Codex 此轮保留受控协议检查，不据此宣称所有模型或业务工具时机均通过。

## 5. 新运行时需要修改的位置

| 位置 | 接入内容 |
| --- | --- |
| `src/cluster/model.ts` | `RUNTIME_IDS`、类型与展示配置；能力状态保持真实 |
| `src/cluster/configuration-model.ts`、`configuration.ts` | 运行时配置、默认值、模型校验、缓存、连接检查与密钥引用 |
| `src/cluster/runtime-entry.ts` | 入口发现、明确路径、PATH 与可用性；避免通过拼接 shell 参数启动 |
| `src/cluster/runtime-models.ts`、对应模型目录适配器 | 动态模型清单、默认模型和推理能力；区分不可用、不支持与未知 |
| `src/cluster/runtime-session.ts` | 原生会话归属与配置绑定、无工具文本续聊及增量历史；明确不支持的恢复 |
| `src/executor/adapters/<runtime>.ts` | 推理协议、结构化输出、附件、工具事件、取消和资源清理 |
| `src/executor/adapters/agent-instructions.ts`、`src/cluster/master-prompts.ts` | 接入共用场景组装、结果汇报及专项无工具约束，不复制整套总控提示词 |
| `src/executor/adapters/output-format.ts` | 复用适用的 Schema 校验与 `formattedRun` 有限格式纠正，纠正时不重放工具副作用 |
| `src/cluster/orchestrator.ts` | `reasonerFor` 的普通聊天、规划及后续沟通分派；核对调用方是否还有旧的运行时允许列表 |
| `src/executor/dispatcher.ts` | 正式执行适配器注册、入口固定、环境与网络策略、恢复和错误反馈 |
| `src/cluster/agent-defaults.ts` | 默认 Agent 文本、运行时名称和准确的能力说明 |
| `src/cluster/runtime-account.ts`、`runtime-usage.ts` | 如协议提供账户和额度，再实现对应读取；不支持时明确返回 |
| `src/cluster/token-usage.ts` | 提供商归属与 Token 回报，不根据模型名称猜供应商 |
| `src/cluster/file-changes.ts`、`file-links.ts`、`delivery.ts`、`file-handoff.ts`、`src/executor/adapters/native-session.ts` | 实际工具事件、宿主文件观察、步骤文件交接、结果绑定及本地预览；保留结构化成果与路径 / revision / SHA-256 登记（变化或移除使当前验收失效，区分未验收工作版） |
| `src/client/cluster-profiles.tsx`、`agent-model-picker.tsx` 等 | 配置表单、运行时允许列表、模型、能力与错误展示 |
| `src/app/cluster-http.ts` | 接入与 Agent 保存 / 模型接口、字段校验、版本及幂等请求，保持 HTTP 响应不回显密钥 |
| `tests/`、`docs/007-architecture.md` | 协议夹具、功能测试与源码 / 测试索引同步 |

任务记忆与项目记忆通过总控选择的推理器工作。新适配器还需验证摘要、引用和 JSON 合同，不能只测试聊天。涉及持久结构变更时需更新迁移与兼容逻辑，保留现有用户配置。

主要 HTTP 合同如下，相对于现有管理 API 前缀；完整类型见 `src/app/cluster-http.ts`，不要绕过管理入口的所有者与请求校验：

| 接口 | 当前用途 |
| --- | --- |
| `GET runtime-profiles` | 接入配置、入口和历史连接状态；不自动调用所有模型 |
| `PUT runtime-profiles/:id` | 保存 `path`、`model`、`api_key_env`、`expected_version`；仅 API 可提供写入专用的 `api_key` |
| `POST runtime-profiles/:id/check` | 检查已保存版本，正文传 `expected_version`；产生独立连接回执 |
| `GET runtime-profiles/:id/models` | 默认读取缓存；Agents 设置主动更新时传 `refresh=1`，AGY 可传所选 `model` |
| `GET agent-profiles/:id/models` | 读取该 Agent 的模型缓存及生效模型，聊天界面不传刷新标记 |
| `PUT agent-profiles/:id/model` | 使用 `expected_version` 保存 `model` 和可选 `reasoning_effort`；不改旧执行快照 |
| `GET runtime-profiles/:id/account` | Codex / Claude / AGY 的账号读取；未返回邮箱时保留未知 / 不支持状态 |
| `GET provider-usage` | 读取当前提供商额度或余额，强制刷新标记不能绕过冷却 |

## 6. 错误、用量与恢复

- 密钥通过宿主注入；错误信息保留类别、状态码与可用建议，排除 Authorization、Cookie、令牌和供应商原始敏感诊断。
- 经 `meteredReasoner` 包装调用，从协议中的真实计数回调 `on_token_usage`，区分请求计数、累计计数、基线与缺失，避免恢复会话重复统计。
- CLI 账号来自对应已登录身份，API / DSH 的余额来自配置密钥。点击用量圆环打开面板时，无缓存或距上次查询完成满 300 秒才自动查询额度；面板刷新 / 重试共用冷却，失败也计入间隔，在途请求合并。冷却内显示缓存，不在页面加载、定时器或标签页切回时查询。最新行为见[打开额度面板刷新验收](../superagent/docs/acceptance-usage-open-refresh-2026-12-01.md)。
- 提供商订阅额度、余额和 AGENTS 调用 Token 分别展示。余额圆环是显示比例，不是供应商返回的百分比；不同币种不相加。Token 只统计模块启用后本应用实际收到的用量，按香港时区分日，不回填或扫描本机其他 CLI，也不换算订阅实付金额。
- 不支持的流式输出、引导、审批、恢复或工具能力要明确声明；不能把版本命令或模型目录读取成功写成业务通过。
- 宿主恢复后要区分运行中、结束与未知。对可能产生副作用的操作，未知结果不能自动再次执行。

| 现象 | 排查顺序与结论边界 |
| --- | --- |
| CLI 已安装但入口不可用 | 检查卡片解析的实际可执行路径、PATH 与运行权限；桌面程序存在不能证明 CLI 可用 |
| `/models` 失败但已知模型可以调用 | 核对目录接口、地址版本前缀与账号权限；API 卡片可保存已知默认模型，目录失败与推理失败分别判断 |
| 无思考强度选项 | 查真实元数据及 `reasoning_status`；unknown 不擅自补值，unsupported 不冒充读取失败 |
| API HTTP 400 / 401 / 403 / 402 / 429 | 分别核对请求协议或图片 / 工具支持、认证 / 权限、余额、限流；保留安全错误信息，不复制供应商敏感响应 |
| 无工具 AGY 续聊被拒绝 | 区分 load 历史回放与本轮真实工具事件；保留当前拒绝规则，不自动重试用户旧消息 |
| 文本通过但图片或工具失败 | 单独核对所选模型、原字节输入、工具定义及运行时约束；不自动换模型或声称业务通过 |
| 超时、结果未知或断线 | 查明确错误、会话及工具回执；不能仅凭超时判断额度耗尽，也不盲目重放可能已有副作用的调用 |

## 7. 最小验收清单

接入前先使用隔离数据目录、假密钥和本地协议夹具；真实账户验证另行记录。

- [ ] 配置保存、重启读取、模型继承、目录失败与未知推理能力；CLI 版本检查与真实文本连接结论分开。
- [ ] 目录只在 Agents 设置主动更新，聊天 / 挂载 / 定时 / 切回不触发发现；24 小时快照、过期被动读取与配置隔离保持。
- [ ] 文本返回 Schema、嵌套 JSON、拒绝与畸形结果、超时和网络错误。
- [ ] 总控聊天、规划、自检、记忆和每种需支持的工作角色；自定义角色也可运行。
- [ ] 正式任务遵循固定配置、目录、只读、网络及各声明支持的执行环境。
- [ ] 工具开始 / 结果、批准 / 拒绝 / 过期、提问与真实回执；无工具文本调用不执行工具。
- [ ] 取消与进程清理、结束后的迟到响应；如支持引导，再测试目标绑定、拒绝和未知状态。
- [ ] 附件 / 图片 / 成果按声明能力工作，无法识图时明确失败。
- [ ] 普通聊天、正式计划、聊天转计划、任务群聊与后续补图分别核验；规划 / 任务讨论（`master_readonly` 只读查看）及无工具调用按需接收实际图片 / PDF 页图与路径原件，同时保持写入 / 业务执行拒绝与原授权。
- [ ] 密钥不进入 HTTP、事件、SQLite 回执、错误与成果文件；Token 不重复统计。
- [ ] 普通聊天禁止原生子 Agent；专项提示词、停止状态、风险审查与格式纠正不获得业务工具或隐含新授权。
- [ ] 原生续会话只补新增上下文，AGY 历史回放不作当前答案 / 工具；本轮工具、审批、模式漂移仍按规则拒绝。
- [ ] 工具事件、实际文件变化、成果路径 / revision / SHA-256 登记（含变化或移除后验收失效与工作版区分）和链接可核对；程序卡片与模型自述区分，不补造历史文件清单。
- [ ] 额度打开 / 刷新 / 重试共用 300 秒冷却，失败、并发和重开保持；额度、余额与 Token 口径分别核对。
- [ ] 故障恢复、未知副作用不重放、界面刷新后状态与缓存一致。
- [ ] 类型检查、相关测试和两种构建；真实账户结果与夹具测试结果分别说明。

推荐按改动选择现有合同检查：

| 范围 | 参考测试 |
| --- | --- |
| 模型目录与配置 | `tests/agent-models.spec.ts`、`tests/cli-models.spec.ts`、`tests/codex-models.spec.ts`、`tests/role-models.spec.ts` |
| 推理、Schema 与专项提示词 | `tests/provider-reasoner.spec.ts`、`tests/codex-reasoner.spec.ts`、`tests/output-format.spec.ts`、`tests/runtime-output-format.spec.ts`、`tests/master-prompts.spec.ts` |
| 工具与图片 | `tests/native-execution.spec.ts`、`tests/runtime-tools.spec.ts`、`tests/chat-native-tools.spec.ts`、`tests/planning-vision.spec.ts`、`tests/file-handoff.spec.ts`、`tests/native-file-m3.spec.ts` |
| 引导、恢复与用量 | `tests/steering.spec.ts`、`tests/provider-usage.spec.ts`、`tests/provider-usage-ui.spec.tsx`、`tests/token-usage.spec.ts` |

开发新适配器须运行上表适用检查、类型检查及本机 / 插件构建；仅修改本文时检查文档、链接与源码引用，不额外触发真实模型、额度查询或服务更新。完整项目说明见[根目录 README](../README.md)、[开发文档](../开发文档.md)和[架构与测试索引](../superagent/docs/007-architecture.md)。
