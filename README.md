# AGENTS

AGENTS 是一个本地多 Agent 工作台，使用总控 Agent 理解需求、组织任务，并把研究、实现、分析、文档制作、验证与汇报工作分配给不同 Agent。各 Agent 可以选择不同模型和运行时；总控统一向用户沟通，工作过程、审批、原文和记忆保存在本地。

项目基于 SuperAgent / DeepSeek Harness 的代码继续开发。`superagent/` 是实现目录，AGENTS 是本项目名称。原有 DSH 插件、GitHub / 飞书来源接入与本地工作台共用部分模块，但启动本地工作台不会自动启动这些来源监听器。

## 功能与工作逻辑

- **聊天与任务**：普通聊天独立保存；显式开启计划模式后，生成带角色、依赖和验收标准的正式任务。
- **受控执行**：确认计划与执行范围后，固定 Agent 配置、工作目录、工具、网络和环境，再派发工作项。执行支持本机、Conda 与 Docker，具体能力取决于运行时。
- **协作与反馈**：保留子 Agent 工作记录、问题、真实工具事件及审批；运行中引导绑定具体会话，收到回执后才表示已送达。
- **记忆与资料**：任务原文保留在 SQLite；总控整理任务摘要和带来源的项目经验，再向指定工作项交接所需资料。
- **配置与展示**：支持自定义角色、提示词、项目 Skill 文本库、模型目录、附件、Markdown、公式、图表和成果预览。
- **用量**：记录 AGENTS 发起的模型调用 Token；提供商额度按需查询，至少间隔 300 秒，并保留缓存。Token 统计不等于账户账单或剩余额度。

## 整体架构

```mermaid
flowchart TD
    UI[React 本地工作台] --> HTTP[HTTP API / local-host]
    HTTP --> CHAT[Conversations / Orchestrator]
    CHAT --> PLAN[计划与执行范围确认]
    PLAN --> ENGINE[Cluster Engine / Core Engine]
    ENGINE --> QUEUE[持久 Effects 队列]
    QUEUE --> DISPATCH[NativeDispatcher]
    CHAT --> MODELS[模型与运行时适配层]
    DISPATCH --> MODELS
    MODELS --> RUNTIME[Codex / agy / Claude / DSH / 兼容模型 API]
    HTTP --> STORE[SQLite Store / KV]
    ENGINE --> STORE
    QUEUE --> STORE
    STORE --> MEMORY[任务记忆 / 项目记忆]
```

| 位置 | 职责 |
| --- | --- |
| `superagent/src/client/` | React 页面、聊天、Agent 配置、审批、模型与用量展示 |
| `superagent/src/app/` | 本地 HTTP 宿主、API、SQLite Store、迁移和持久副作用队列 |
| `superagent/src/cluster/` | 会话、总控、任务组、执行授权、配置、附件、记忆和用量 |
| `superagent/src/core/` | Ticket / Assignment 等工作项状态机、调度与领域约束 |
| `superagent/src/executor/` | 正式任务派发、运行时适配、工具、审批及进程生命周期 |
| `superagent/prompts/`、`superagent/skills/` | 提示词模板与随源码提供的 Skill 定义 |
| `superagent/src/sources/`、`superagent/src/index.ts` | 保留的 DSH 插件与外部来源接入路径 |
| `superagent/tests/` | Vitest 单元、协议、界面与集成测试；包含虚构凭证夹具 |

权威状态在 SQLite 中，运行时事件经宿主写入工作记录；原始日志与模型自述不能替代成功回执。项目记忆的 Markdown 镜像可以重建。API 密钥单独保存在项目 `.env.local`，不保存在 SQLite 配置回执中。

## 本地运行

环境要求以 [package.json](superagent/package.json) 为准：Node.js `^22.19.0 || >=24.0.0`，pnpm `11.7.0`。当前主要开发与验收环境是 Windows；原生依赖、Conda、Docker 和各模型 CLI 需要使用者按需安装。

```powershell
cd superagent
pnpm install --frozen-lockfile
pnpm local:build
pnpm local:serve
```

打开 `http://127.0.0.1:4178`。构建后也可在项目根目录双击 `启动AGENTS.cmd`，复用或后台启动本地服务。`pnpm-workspace.yaml` 中保留了原生依赖构建脚本的待审阅项；首次安装时需核对并明确其构建权限。

在 **Agents** 中配置运行时入口、模型、API 地址和密钥。CLI 运行时使用用户自己安装并登录的 CLI；项目不附带任何账户登录信息。仅需使用的运行时才需要安装，连接检查可能产生真实模型用量。

模型 API 的 `path` 是基础地址：适配器在其后拼接 `/models` 与 `/chat/completions`。服务要求 `/v1` 时，基础地址应包含 `/v1`；不要填写完整的聊天请求路径。可复制 [`.env.example`](superagent/.env.example) 为 `superagent/.env.local` 后自行填写，或在界面的密码输入框中保存。密钥文件为本机明文配置，应由使用者保护访问权限。

## 接入新模型

**使用已有运行时中的新模型**：在 Agents 中更新模型列表并选择；兼容模型 API 也可填写模型 ID。推理强度只采用接口实际返回的能力，未提供时保持未知，不按模型名字猜测。

**使用兼容 API 的新服务**：配置基础地址、模型 ID 和密钥。已有适配器使用 Chat Completions、JSON 输出与可选 function tools；普通文本、工具、图像、推理强度需分别验证。当前通用 API 适配器使用非流式请求，不支持直接引导，不能仅因接口宣称兼容就视为全部能力可用。

**新增协议或 CLI 运行时**：需要编写适配器并登记到实际调用链，至少覆盖以下内容。

| 适配功能 | 要求 |
| --- | --- |
| 配置与发现 | 运行时 ID、可执行入口或 URL、模型继承、模型目录、密钥读取与连接检查 |
| 文本协议 | 实现 `Reasoner.run`，按传入 JSON Schema 返回结构化结果与真实会话 ID |
| 工具与执行 | 接入正式派发器及会话范围，映射工具事件、审批、只读、网络及环境策略 |
| 会话控制 | 支持取消与所建进程清理；如提供直接引导，绑定实际轮次并返回送达状态 |
| 观测与恢复 | 错误脱敏、Token 归集、可选额度读取、恢复状态与幂等；不自动重放未知副作用 |
| 验收 | 协议测试、范围约束、失败与取消、主控及子角色测试，再单列真实账户验收 |

详细接口、修改位置和接入清单见 [模型与运行时接入指南](docs/model-integration.md)。各运行时的规划、普通聊天与正式执行路径并不完全相同，尚未支持的能力应明确显示不可用。

## 开发与验证

在 `superagent/` 中运行：

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm local:build
```

`pnpm check` 组合类型检查、测试与插件构建。本地宿主构建为单独命令。历史验收中记录过 Windows 兼容性导致的全量测试失败，不能将定向测试通过视作全量通过；当前结果应以实际运行输出为准。外部模型、真实账户、沙箱环境与交付流程需分别验收。

## 源码上传准备

本项目提供不联网的准备脚本：

```powershell
node tools/prepare-github.mjs
node tools/prepare-github.mjs --check
```

它按允许清单生成 `.github-upload/AGENTS/`，排除原 Git 历史、密钥、登录状态、数据库、缓存、日志、依赖和构建文件，并检查已知本机密钥及常见凭证模式。清单、逐文件 SHA-256 与扫描报告位于 `.github-upload/`，便于上传前复核。重新生成会替换该脚本自己的源码副本；如果副本内已存在 Git 仓库，脚本会拒绝覆盖。

脚本不会创建提交或上传 GitHub。后续上传应使用这个干净副本，避免把开发目录原有历史带入远端。扫描有明确覆盖范围，不能替代新增文件时的人工审阅。

## 更多文档与来源

- [开发文档](开发文档.md)：本地工作台实现与阶段记录。
- [Windows 工作台说明](superagent/docs/windows-cluster.md)、[架构索引](superagent/docs/007-architecture.md)。
- [任务记忆](superagent/docs/task-memory.md)、[项目记忆](superagent/docs/project-memory.md)。
- [原 DSH 插件说明](superagent/README.md)、[原插件安装说明](superagent/SETUP.md)：其中插件安装步骤与本地宿主启动步骤不同。

保留上游 [MIT License](LICENSE) 和原始版权声明；上游研究原型的说明见实现目录 README。历史验收文档中的本机证据文件不随源码发布，历史通过记录也不代表新环境已验证。
