# Codex 中间答复 Schema 修复验收

日期：2026-12-03，香港时间。代码、隔离验证及在线加载完成；原 PPT 任务的后续验收版本阻塞独立保留。

## 失败原因与文件核对

原任务为 `5133b59f-64a9-4a5d-a75c-d60de41ddbd6`，第一次计划的两项调研分别使用原生线程 `01a237b6-c0c9-7570-930f-c781e8f2cc40` 与 `01a237b6-c136-7012-8779-0c2023d0c84e`。两次均于 01:04:13 启动，约 3.1 / 3.4 秒后返回 HTTP 400，错误代码 invalid_json_schema，字段 text.format.schema；错误指出根 Schema 没有 type: object。原生类别为 other，旧适配器因此仅显示“运行时未提供可识别的错误类别”。

`visibleReasoner` 在无附件工作项中将最终报告和独立中间动作组成顶层 anyOf；Codex 严格输出要求根节点为 object，且不能使用顶层 anyOf，见 [OpenAI 官方说明](https://developers.openai.com/api/docs/guides/structured-outputs)。运行时的连接检查采用不同的简单对象 Schema，成功不证明该业务路径可用。

两份原生记录均无工具调用 / 工具结果，没有模型生成的助手正文；任务文件变更接口返回空清单，但该扫描标记 partial，因此不单独将其视为完整磁盘证明。Git 只在实际 `superagent` 项目读取顶层与状态：项目存在大量既有已修改及未跟踪文件；外层 AGENTS 文件夹没有仓库，未初始化、清理、暂存或提交。不能把“工作区干净”作为恢复前必须删除这些改动的要求。

## 实现

- `src/executor/adapters/visible-output.ts`：仅为 Codex 且尚无 response 外壳的联合结果增加 `{ type: object, properties: { response: union } }`；最终返回解包业务报告。已有外壳及其元数据保留，独立动作仍按输入 ID 保存并继续未完成目标。
- `src/executor/adapters/codex-reasoner.ts`：从未知类别的 JSON 服务错误中只识别白名单 invalid_json_schema，并显示明确拒绝原因；错误正文、密钥及 URL 不进入返回文案。通知、轮次终态及 RPC 错误使用相同识别逻辑。
- `tests/visible-adapters.spec.ts`、`tests/codex-reasoner.spec.ts`：覆盖直接报告、独立动作续接、已有附件外壳、可空字段、零值、源 Schema 不变及两种错误事件入口。
- `tests/fixtures/codex-server.mjs`、`tests/fixtures/native-codex-server.mjs`：模拟服务在调用边界检查对象根节点，并依据请求的外壳返回结果；保留工具、权限、引导及附件行为。
- `scripts/verify-codex-schema-live.mjs`：真实隔离验证，可传入原 execution envelope ID，只读取得冻结配置，不改变在线角色或执行原任务。
- `scripts/load-input-output-upgrade.mjs` / `.ps1`：新增 codex-schema 加载阶段。只有 native=interrupted、报告 blocked 且所属任务 waiting_input 的历史 running 记录，才在另查无在线活动连接后视为空闲；原始任务记录不改写。离线安装仍要求数据库、应用及候选与在线备份快照完全一致。完成验收时，仅允许新增可由原会话 revision 核对的记忆索引，所有原 KV、其他表及密钥仍逐项核对。

开发文档、架构索引、Windows 工作台说明及提示词核算补充已同步。无模型选择、登录信息、权限策略、业务数据库结构或固定协议正文变化。新外壳仅对适用 Schema 增加 97 ASCII 字符，不能据此推算实际 Token。

## 验证

旧代码上两项对象根节点回归及两项错误分类回归失败，其余 21 项通过。修复后下列组合 10 个文件、161 项全部通过：visible-adapters、codex-reasoner、visible-output、output-format、runtime-output-format、attachment-context、attachment-batches、native-execution、steering、chat-native-tools。类型检查及隔离本机 / 插件构建通过。初始普通沙箱因 spawn EPERM 无法启动 Vitest，获准在沙箱外运行的是项目测试与自有子进程；不是产品运行失败。

真实验收使用第一次计划的冻结执行包 `a82181d8-666e-46de-9a08-af545eb6e698`，包括原 Codex 入口、gpt-6.1-sol、代理及 auto_review；探针自行禁用委派，只访问新建合成工作目录。第一次返回独立 `emit_user_message`，随后续接同一原生线程，通过原生工具读取 synthetic-source.txt，最终报告保留随机 marker、Strength=0 与 Untested=null。共两次宿主调用、一次独立消息、一次成功工具读取；原真实任务未重放。

成功证据：`.cache/codex-schema-fix/live-1796231837415/evidence.json`。首轮 `.cache/codex-schema-fix/live-1796231725100/evidence.json` 保留失败：模型先尝试受限 PowerShell 不支持的 .NET 方法，改用 Get-Content 后成功；探针错误地断言总命令必须为一次。随后使用受限环境支持的明确命令，并检查成功读取次数，另做独立验证通过。未改写首轮记录为通过。

复测命令：

```powershell
node node_modules/vitest/vitest.mjs run tests/visible-adapters.spec.ts tests/codex-reasoner.spec.ts tests/visible-output.spec.ts tests/output-format.spec.ts tests/runtime-output-format.spec.ts tests/attachment-context.spec.ts tests/attachment-batches.spec.ts tests/native-execution.spec.ts tests/steering.spec.ts tests/chat-native-tools.spec.ts
node node_modules/typescript/bin/tsc --noEmit
node --experimental-transform-types scripts/verify-codex-schema-live.mjs a82181d8-666e-46de-9a08-af545eb6e698
```

## 在线状态与候选

本机候选：`.cache/codex-schema-fix/app/`；插件候选：`.cache/codex-schema-fix/plugin/`。本机候选 98 个文件，local-ui.js 与当前在线前端摘要相同。运行目录保留了以往额外构建文件，不做递归清理。

排查早期，原任务已由应用中另一轮操作重新规划为第二版，研究步骤使用 Antigravity，空闲检查当时返回 Task work active。用户后续要求继续时，任务已到第三版并停在“验收记录未对应当前成果版本”，stage=waiting_input；有一个 domain state=running、native state=interrupted 且已报告 blocked 的历史验收尝试。活动连接、Effects、普通聊天、QQ、附件和记忆调用均为空。本次会话未发出恢复、重规划、审批、改角色或发送消息请求。

加载保护的 12 个隔离样本通过，涵盖任务、原生调用、记忆、聊天、QQ、附件、待执行 Effect、已中断但缺少报告、已中断且无活动连接、无法确认活动连接等情况。证据：`.cache/codex-schema-fix/guard-1796268095429/evidence.json`。重新构建的 98 个文件与早期通过验收的候选逐文件一致。

11:21:57 服务完成重启，监听进程为 PID 18652，入口属于本项目 `.local-cluster/app/local-host.js`。11:22:51 保持性验收通过，首页及会话接口正常，实际 local-ui.js 与候选一致；所有 98 个候选文件均匹配在线文件。19 张表内容 / 行数、全部 975 条原 KV 和密钥摘要保持；仅新增 `master-chat-memory-index:46c595ea-5b2a-4f4b-befc-5118ea16dffe=0`，对应原有会话的 revision=0，无原始消息或任务改动。

首轮通用“所有表完全相同”断言因此失败。只读比较在线库与备份确认只有该派生索引新增，再核对 memory-source.ts 的 seedConversationMemory 行为；加载器补充原会话及 revision 校验后通过，没有删除该索引或伪造旧记录一致。原任务仍为第三版、version=44、waiting_input，三个步骤尝试次数均保持 1，事件末序号仍为 3519，未自动重试。

在线证据：`.cache/input-output-upgrade/codex-schema-loaded.json`；数据库及原应用备份：`.cache/input-output-upgrade/codex-schema-backup-1796268112635/`；安装前摘要：`.cache/input-output-upgrade/codex-schema-before.json`。保留历史构建文件，无递归清理。
