# 原生工具执行验收与使用

后续职责调整见 [1.9 开发记录](windows-cluster.md)。当前 reporter 制作 PPT、演讲稿和配套汇报材料，写权限由执行范围决定；用户交流、原生问题转达和结果说明由总控负责。下文保留 2026-11-27 当轮验收范围。

日期：2026-11-27（Asia/Hong_Kong）。本轮实现各角色使用所选运行时的原生工具，继续复用 Engine、Ticket/Assignment、Store 与 Effects。没有安装或登录新运行时，没有改动正常任务用于验收，没有提交或推送源码。

## 使用流程

1. 在全局 Agents 中配置各角色的运行时、模型和指令。正式计划中的每个角色会选中第一个已启用的匹配 Agent。
2. 在项目内使用计划模式，审阅并确认计划。
3. 准备执行范围：默认按各 Agent 配置，指定已有真实项目目录，选择原生工具或只读模式，明确工具网络、对外数据和组内并发上限。执行包显示实际选中的 Agent 和模型快照。
4. 审阅执行范围后确认，工作项经持久 launch 队列启动。任务详情展示原生事件、工作项报告及 Codex 审批/提问。
5. 中断或工具失败进入等待处理。检查已有文件后，可以明确恢复保存的原生会话；无会话引用或授权已撤销时不能恢复。取消先撤销授权，再等待本次进程树退出。
6. 全部工作项结束后显示“待成果验收”，不自动宣称正式文件交付完成。

普通文本对话、连接检查、计划生成和记忆整理保持专用文本路径。正式工作项支持全部七类角色，汇报角色使用原生只读策略。

## 已实现与证据

| 项目 | 结果与证据 |
| --- | --- |
| 七角色原生工具 | 自动化逐项覆盖 orchestrator、researcher、executor、analyst、document_builder、verifier、reporter；验证真实文件、角色只读、依赖与报告 |
| 配置不漂移 | 执行包绑定 Agent、运行时绝对路径、模型、指令和代理快照；保存后修改全局默认模型不改变已审阅任务 |
| 提交后派发 | 同一事务内登记 launch，回滚执行确认后不启动适配器、不遗留 effect |
| 原生请求 | 所有者、任务版本、Assignment 与有效 Grant 校验；同一回应幂等重放，取消/结束/原生清理后拒绝旧回应 |
| 取消 | 自动化覆盖等待实际调用退出后才 cancelled、迟到结果不覆盖已取消任务；真实协议子进程取消等待 close |
| 恢复 | durable starting 标记不自动重发；明确恢复后新建 Assignment，复用已有原生 thread ID，保留前次尝试 |
| Claude / agy | 官方 CLI 原生工具与事件协议合同通过，保留原生权限，不使用跳过权限参数；Claude 权限拒绝计 blocked，AGY 错误会话拒绝 |
| 真实 Codex | 隔离合成数据：分析工作项创建 result.json 并运行 Node 断言，验证工作项独立重算并写 verification.txt；count=3、sum=5、zero=0、missing=null；首轮记录 14 条工具事件 |

主要自动化位于 `tests/native-execution.spec.ts`、`tests/native-cli.spec.ts`；真实检查脚本为 `node --experimental-transform-types scripts/verify-native-tools.mjs`，仅在项目 `.cache/native-live-*` 操作。当前本机证据为 `.cache/native-live-evidence.json`，全量与失败差异分别为 `.cache/native-tools-final.json` 和 `.cache/native-tools-regression.json`。这些证据被 Git 忽略，不是源码交付文件。

## 当前限制

- 原生执行组合根目前为本机 local-host。原 Cordis / DSH 原生执行器保持，尚未与新分派器共享人工预留槽；本机轻量宿主不冒充 DSH 已接通。宿主同时最多 3 个原生工作项，另受执行包 max_workers 限制；原生内部派生和后台活动的完整资源计数尚未验收。
- Codex 的普通文件与命令工具已实测。网页审批和显式恢复有协议及 Engine 合同检查，尚未完成所有真实账号、复杂权限和硬退出恢复场景。硬退出遗留进程的跨重启核对仍需专项验收。
- 本轮未安装 agy；Claude / agy 没有真实账号工具验收。两者使用 CLI 自身非交互权限策略，网页交互式审批桥尚未实现；不把 CLI 拒绝或返回文字视为工具成功。
- 离线或只读 Codex 会话不启用无法由命令沙箱约束的 MCP / 插件；可写且明确允许联网的范围才继承这些集成。其他 CLI 的离线工具策略尚未验收，当前要求明确允许联网后才派发。
- 模型 API 没有 CLI 自带工具；API 推理和显式注册工具仍待实现。
- 完整 RuntimeAdapter 生产合同、运行中跟进输入、成果版本/清单、正式验证与交付确认、Office 文件质量及 LAN 均未因此完成。

## 新增 HTTP 合同

基路径 `/orchestrator/api/`，沿用 loopback / 同源边界、服务器分配的所有者、`Idempotency-Key` 和 `expected_version`。

| 路径 | 合同 |
| --- | --- |
| PUT task-groups/:id/execution | runtime 新增 agent_profiles；tools 为 native 或 native-read-only，新增 network_access；服务端生成 bindings 并纳入执行包哈希 |
| POST task-groups/:id/approvals | 执行批准后进行全体角色预检并实际派发；能力或路径缺失时保存具体 blocker |
| POST task-groups/:id/native-requests/:request/respond | decision 为 approve/reject；提问可附 answers（问题 ID 到字符串数组）；只能回应当前有效请求 |
| POST task-groups/:id/resume | 明确恢复仍有有效 Grant 的原生会话；新建 Assignment，不重新发送无引用的不确定调用 |
| POST task-groups/:id/stop | 撤销 Grant，运行中显示 cancelling，已创建的原生调用退出后 cancelled |

Assignment 的运行时状态和请求沿用现有 JSON 字段，schema 保持 13，不另建数据库、执行队列或平行工作项。

## 检查结果

- TypeScript 类型检查、本机宿主/网页构建及原插件构建通过；保留原 CommonJS 构建格式提示。
- 最终全量 1338 项：1299 通过、39 失败。失败名称与历史 Windows 基线逐项一致，无新增失败；不能宣称 pnpm check 全通过。
- 最终原生工具、CLI、页面、配置及文档定向组合 49 / 49 通过，不与全量相加。
- 真实 Codex 两次隔离验收均通过；第二次使用最终离线工具策略，每次两项实际文件/Node 工作项、14 条工具事件。任务仅进入 verifying，没有伪造正式交付完成。
- 4178 原实例更新前确认无运行/排队模型任务，在线备份至 .cache/native-tools-upgrade/original.sqlite。更新后 19 张表的全部原有行逐项保持，项目密钥文件哈希保持，网页 bundle 与新原生接口已提供，/.env.local 仍为 404。未在正常库添加验收任务。
- 未配置 Git 提交、推送、自启动或 LAN；最终结果不覆盖上文列明的待验收范围。
