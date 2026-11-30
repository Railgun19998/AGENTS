# 工作流三档操作权限验收（2026-11-29）

新指令输入框和新任务弹窗增加“操作权限”；设置页可保存新工作流默认值，初始为“请求批准”。权限由任务所有者选择，模型生成的计划不能改写。所有执行 Agent、后续工作项与原生恢复共享创建时的档位，已批准工作流不随全局默认值变化。

## 与 Codex 的对应

| 档位 | Codex 执行沙箱与审批 | 工作台行为 |
| --- | --- | --- |
| 请求批准 | `workspace-write` / `read-only`、`on-request`、`approvalsReviewer=user` | 使用批准的文件 / 网络范围，额外请求在群聊处理 |
| 帮我批准 | 相同沙箱、`on-request`、`approvalsReviewer=auto_review` | 使用风险审查，不能当成完全访问；需人工处理时保留群聊请求 |
| 完全访问权限 | `danger-full-access`、`never` | 文件 / 网络开放，不再请求操作批准；仍受操作系统与选定环境限制 |

按 [OpenAI 官方权限说明](https://learn.chatgpt.com/docs/agent-approvals-security)及[配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)核对，并从本机 `codex-cli 0.171.0-alpha.13.2` 生成实验协议，确认 thread / turn 的 `approvalsReviewer` 字段。若 Codex 未接受自动审查，宿主阻止该调用，不静默降低审核或改用完全访问。

计划确认、正式交付和用户补充问题仍独立处理。总控规划、记忆和自检等仅文本会话继续禁用原生操作工具，档位不会把这些文本调用变成业务执行。

## 其它运行时

- Claude：原生 `default / auto / bypassPermissions`；完全访问才传跳过权限标志。在线权限请求通过 `--permission-prompt-tool stdio` 与原进程双向交互；保持初始化档位检查。协议依据 [Anthropic SDK 的 CLI 传输实现](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/transport/subprocess_cli.py)。工具禁网时保留既有文件钩子及白名单，不宣称具备通用命令网络隔离。
- AGY：使用本机 `--help` 支持的 `accept-edits / auto`，非完全访问保留 `--sandbox`；完全访问才使用 `--dangerously-skip-permissions`。AGY 的原生模式不等于 Codex 审核器，已有不支持的交互或环境能力继续如实受阻。
- DSH/API：统一工具入口保留目录、只读与网络约束；需要额外权限时走现有群聊答复接口。自动档位对待审操作调用所配置总控进行无工具、结构化风险审查；只有非高风险且明确批准才继续，其它结果交人工。额外批准仅用于原调用，随后恢复常驻范围。完全访问使用真实 DSH `danger-full-access` 策略，可访问项目外文件及网络。
- 所有档位保留用户的个人目录 Git 边界、任务目标、取消与授权撤销检查。不会修改本机 Codex / Claude 的全局配置。

## 验证及运行证据

`npx vitest run tests/chat-approvals.spec.tsx tests/runtime-conversation.spec.tsx tests/panel-cluster.spec.tsx tests/native-execution.spec.ts tests/native-cli.spec.ts tests/runtime-tools.spec.ts tests/codex-reasoner.spec.ts tests/cluster-configuration.spec.ts tests/cluster-http.spec.ts tests/cluster-workspace.spec.ts tests/docs.spec.ts --maxWorkers=2 --testTimeout=15000 --reporter=json --outputFile=.cache/workflow-permission-tests.json`：11 个文件、200 项全部通过。文档同步后另行复核 6 项文档检查通过，不与 200 项重复相加。`npm run typecheck`、`npm run local:build`、`npm run build` 均通过，未重跑全仓。

定向回归覆盖权限配置保存与重读、默认值 / 显式覆盖、重复提交、执行包与授权快照、所有 Agent 继承、全局设置变化后的任务隔离、低风险自动批准、高风险 / 审查失败交人工、取消后的迟到审查、原生 thread / turn 参数、Claude 原连接答复，以及真实隔离目录的外部文件写入和单次扩权后恢复。

验证使用隔离 SQLite、受控原生协议进程、合成模型答复和真实文件 / 命令工具；没有调用真实模型进行本次风险分类或生产任务审批，也没有进行浏览器视觉验收。各 CLI 的真实账号、模型及原生风险分类仍需单独验证，受控协议通过不代表各运行时完全等价。

最终测试报告：`.cache/workflow-permission-tests.json`。后台更新前确认任务、原生执行、记忆和 Effects 空闲，在线备份 SQLite。更新核验脚本为 `.cache/workflow-permissions-host.mjs`；证据文件为 `.cache/workflow-permissions-before.json`、`.cache/workflow-permissions-host-evidence.json`。历史记录与密钥仅比较哈希，不输出内容；不在运行库中创建验收任务或切换默认权限。

2026-11-29 18:07（香港时间）核对更新后的 4178：权限设置接口返回 200，默认 `ask`；实际网页脚本与本轮构建哈希一致。原 20 张表及密钥文件哈希保持，schema 14 未改变。启动本项目后台使用隐藏窗口；首次调用本地脚本被 Windows 脚本策略拒绝，改用相同的逐项 PowerShell 命令完成，未修改机器执行策略。刷新网页即可使用新档位。

开发说明同步到[工作区开发文档](../../开发文档.md)与[Windows 记录](windows-cluster.md)，共享模块已登记到架构清单。原[群聊审批验收](acceptance-chat-approvals-2026-11-29.md)保留其当时的验证范围。

## 权限菜单外观调整（2026-11-29）

按“项目”选项的现有样式，将原生下拉框替换为紧凑图标按钮和圆角浮层菜单，复用相同字体、间距、边框、阴影与主题变量。三个档位保留图标和当前项勾选；支持上下键、Home / End、Escape、点击外部关闭与选择后焦点返回。关闭和键盘浏览不修改档位，也不发送指令或丢失草稿。

本轮仅调整前端交互与外观，权限、默认值和后台逻辑保持。3 个相关文件共 67 项检查、类型检查与两种构建通过；报告 `.cache/permission-menu-style-tests.json`。实际 4178 网页脚本与构建哈希一致，无需重启后台。

已通过 Windows Computer Use 在 Edge 独立标签页查看实际按钮、三项菜单、勾选和 Escape 关闭效果，并关闭验收标签页、重置交互会话。浏览器专用宿主不可用后使用原生窗口接口完成检查。没有在运行库创建任务、修改默认权限或批准操作；此前的“未进行视觉验收”仅适用于原三档权限功能的当时验收。
