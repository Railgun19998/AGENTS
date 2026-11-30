# Claude 工具禁网执行修复（2026-11-29）

## 行为

Claude CLI 在本机和 Conda 环境的 `network_access=false` 执行包不再被派发器整体拒绝。继续通过 Claude 自己的原生工具循环执行；可写范围仅提供 Read、Glob、Grep、Edit、Write，只读范围仅提供 Read、Glob、Grep。StructuredOutput 只负责提交结果。没有启用命令、网页、MCP、插件、原生子委派或 Chrome 集成；没有为禁网任务使用跳过权限参数。

工作流“请求批准 / 帮我批准”中的禁网工作项使用此文件策略。完全访问会把执行包设为允许网络，不属于禁网执行；三档权限协议的验证见[工作流权限验收](acceptance-workflow-permissions-2026-11-29.md)。模型连接与后台内部协作仍受其各自的配置、任务授权和运行时能力控制，工具禁网不等于停止模型通信。

宿主生成本调用独有的工具配置和 PreToolUse 文件检查钩子，原生 CLI 采用 dontAsk。项目内实际路径、只读、网络路径、越界、链接及敏感配置目录在工具执行前检查；钩子进程失败以退出码 2 拒绝操作。递归搜索遇到链接、受保护路径或规模限制时拒绝，应缩小到具体源码目录或文件。钩子与参数文件保存在宿主 `.local-cluster` 的独立目录，工作结束或取消后清理。

禁网执行不加载用户或项目的可执行自定义配置，使用空 MCP 配置和显式工具白名单。用户级 env 中的原有 Anthropic 连接地址、认证及模型映射仅传给子进程环境，保持模型通信；凭据不写入命令参数、钩子文件、任务记录或验收证据。原生 init 的工具、MCP 与权限模式必须符合策略；异常初始化或越权工具事件使本调用失败，不接受伪造成功。

Windows Conda 不再直接把长提示词和 JSON 参数交给批处理包装器。宿主先通过 `conda run --prefix ... --no-capture-output` 激活指定环境，再由固定的本机 Node 入口原样传递 argv 和标准输入输出，子 CLI 继承选定 Conda 环境；只清理本调用的入口文件和进程树。Linux Conda 和 Docker 原有启动路径保留。

## 验证

- 7 个针对性测试文件、114 项全部通过：claude-offline、native-cli、native-execution、chat-approvals、docs、orchestrator、project-environment。报告：`.cache/claude-offline-tests.json`。覆盖文件操作、工具拒绝、只读、目录穿越 / UNC / junction、恢复后策略重建、异常工具清单、批准后离线派发，以及 Windows Conda 对空值、引号、中文和长参数的实际转交。没有重跑全仓。
- `npm run typecheck`、`npm run local:build`、`npm run build` 通过。直接执行最终构建中的文件钩子，确认打包后的只读 Write 请求仍被拒绝。受限测试首次遇到子进程 `spawn EPERM`，之后在批准的项目测试进程中完成。
- 实机 Claude Code 2.1.158、Haiku 在本机默认环境完成 Read → Write → Read，输出逐字等于输入，保留 Strength=0、missing=null 和随机 marker。证据：`.cache/native-workspaces/claude-offline-live-IInHlj/evidence.json`。
- 同一 CLI、模型在现有 `E:\Ancona\envs\pytorch` 环境完成相同的真实文件工具闭环，实际只调用 Read、Write、Read、StructuredOutput。证据：`.cache/native-workspaces/claude-offline-live-f57Nfu/evidence.json`。
- 首轮真实调用暴露原生 ask 规则覆盖 PreToolUse 的 allow 回执，已移除宿主重复 ask 规则；Conda 实测暴露复杂参数包装问题，已改为固定入口和私有参数文件。这些失败不计入通过结果。
- 另行执行的 class-docs 检查发现 5 个既有类注释缺失，涉及 attachments、steering、codex-reasoner、provider-reasoner；本轮没有新增类，也没有修改这些注释。
- 后续开发文档同步到 1.29，更新正文、完成情况、运行时能力、模块归属、验收索引及配置状态；独立 6 项文档检查通过，3 份文档的 94 处本地链接均可解析，主文档与运行记录版本一致。报告：`.cache/claude-offline-docs-tests.json`。这些检查不与原 114 项相加，本次文档同步没有调用模型或重启服务。

## 边界

这是受约束的原生文件工具执行，不是 Windows 全进程网络沙箱。Claude 在本机 / Conda 禁网时仍不能运行 Python、测试命令、下载依赖或执行联网工具；需要这些能力的工作项须如实报告受阻。Codex 原有原生命令沙箱不变；AGY 本机 / Conda 的工具禁网执行仍未接通，保留具体能力错误。Docker 不在本轮真实验收范围内。

旧任务、授权和 Agent 配置不被自动修改，不自动恢复或重放已取消 / 失败的任务。没有浏览器视觉验收。

## 本地工作台

2026-11-29 18:02（香港时间），在确认任务、记忆、原生 Assignment 及 Effects 均空闲，并完成 SQLite 在线备份后，重启了路径已核实的 4178 本地后台。新的 API 返回 200，实际网页脚本 SHA-256 与构建一致；20 张原有业务表内容和密钥文件哈希保持不变。没有调用正式任务的审批、恢复或取消接口。

后台证据：`.cache/claude-offline-host-evidence.json`；备份：`.cache/claude-offline-backup-1795946517010.sqlite`。更新核验脚本：`.cache/claude-offline-host-update.mjs`。真实文件验收可运行 `node --experimental-transform-types scripts/verify-claude-offline.mjs`，或附加 `--conda` 验证现有 pytorch 环境；每次仅使用隔离合成文件，设置 0.25 美元预算上限。
