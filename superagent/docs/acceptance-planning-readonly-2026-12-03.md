# 规划只读探查与公开联网搜索验收（2026-12-03）

本文记录 1.86 首版及 16:59 的加载证据。项目文件读取已在 1.88 改为共用附件解析 / 原件 / 分批输入，普通文件枚举取消文本扩展名白名单，累计读取预算改为 24 MiB，并支持图片、PDF、DOCX / XLSX / PPTX；新代码于 18:36:45（香港时间）正式加载，详见[附件复用验收](acceptance-planning-files-2026-12-03.md)。下文 UTF-8 白名单、256 KiB 单文件及 2 MiB 累计值只描述当时的首版实现。

## 实现范围

绑定项目后开放宿主强管控的纯只读探查，依用户后续要求允许联网搜索，并分别适配不同 CLI。提供 project_list、project_read、project_search 和 planning_web_search；不向规划运行时开放原生业务工具或命令，不写项目文件，不管理 Skill，不产生执行授权。内部审计及模型会话持久化继续由宿主负责。

| 条件 | 新增能力 |
| --- | --- |
| 正式规划、有效项目、已选可验证目录 | 项目文本枚举 / 读取 / 字面搜索及公开联网搜索 |
| 正式规划、有效项目、未选目录 | 公开联网搜索 |
| 未绑定项目 | 无 |
| 自检、诊断、记忆、报告纠正 | 无；保持各调用原协议 |

## 宿主边界

- 每次校验同一所有者、项目、选定目录、原 planning job ID、kind=plan、stage=planning 及 running 状态。搜索等待返回后再次校验，取消 / 失效不接纳结果。
- 模型只能提交规范相对路径及白名单参数。绝对路径、上跳、反斜杠、空路径段、ADS、设备名、隐藏目录及凭据文件拒绝；根目录及祖先也检查链接 / junction，文件硬链接拒绝。
- 只读 UTF-8 普通文件，扩展名白名单；整文件检查已知凭据模式、宿主已保存密钥及二进制控制字符。枚举 / 搜索执行同一过滤，敏感片段、拒绝原文及底层异常不进入结果。审计不保存原始查询或路径参数。
- O_RDONLY 打开；读取前后核对根及文件身份、硬链接数、大小、mtime / ctime；路径在校验与打开之间被替换时不读入替换文件。
- 本地每作业最多 8 次；单文件 256 KiB、累计读取 2 MiB、累计返回 24000 字符；单次最多 2000 个目录项、16 层、100 条列表或 50 个匹配。读取最多 200 行 / 8000 字符，截断明确标记。
- 联网每作业最多 4 次，只向固定 www.bing.com/search 或地区备用 cn.bing.com/search 发起匿名 RSS GET；每次最多两个固定端点尝试，共用 12 秒限时。没有 URL / 方法 / 头 / Cookie / 账号参数，不跟随任意跨站跳转，不下载来源页或附件。
- 复用 DSH 公共 HTTP 后端的目的地、重定向、字节与超时守卫。查询 200 字符、响应 512 KiB / 128000 字符、最多 8 个来源；结果累计 16000 字符，保留标题、URL、摘要及非可信标记。明显凭据 / 本机路径查询拒绝，内部地址 / 凭据 URL 不作为来源返回；失败不伪造成功。
- Codex、AGY、Claude 原生禁用配置 / 钩子保持；DSH / API 不挂载业务工具。公开搜索不切换主模型、不调用辅助模型，也不读取项目原文作为自动网络载荷。

## 修改文件

| 文件 | 内容 |
| --- | --- |
| `src/cluster/planning-probe.ts`、`planning-web.ts` | 新增宿主文件及公开搜索执行器 / Schema / 协议 |
| `src/cluster/orchestrator.ts` | 正式规划的能力提供、绑定复核、结构化循环及审计，规划移除 Skill 写动作 |
| `src/cluster/runtime-session.ts` | 原生续会话对探查 / 搜索结果仅发送新增部分 |
| `src/executor/adapters/agent-instructions.ts` | 共用文本模式约束，区分宿主 JSON 请求与原生操作 |
| 同一 adapters 目录的 `codex-reasoner.ts`、`agy-reasoner.ts`、`cli-native.ts`、`dsh-reasoner.ts`、`provider-reasoner.ts` | 五类适配器采用统一约束，保留原生禁用及所选配置 |
| `tests/planning-probe.spec.ts`、`planning-web.spec.ts`、`planning-cli.spec.ts` | 安全边界、公开搜索及 CLI 协议回归 |
| `tests/runtime-session.spec.ts` | 新结果数组的原生增量及 API 完整上下文 |
| `tests/fixtures/codex-server.mjs`、`agy-vision-server.mjs`、`native-cli-server.mjs` | 受控读 / 搜索动作及 CLI 禁用参数检查 |
| `scripts/load-input-output-upgrade.ps1`、`load-input-output-upgrade.mjs` | planning-readonly 阶段、候选来源 / 摘要过期保护、原有空闲 / 备份 / 保持性校验 |
| 工作区 `开发文档.md`、`docs/windows-cluster.md`、`004-prompts.md`、`007-architecture.md`、本记录 | 行为、边界、模块 / 测试索引及验收同步 |

## 验证记录

最终 14 文件 279 项功能与运行时组合回归通过，包含项目探查、公开搜索、三个 CLI 实际适配器、原生工具拒绝、DSH / API、图片、历史及续会话；证据为 `.cache/planning-readonly-tests.json`。文档另做 6/6 检查，见 `.cache/planning-readonly-docs.json`，不把重叠检查相加。类型检查通过，本机应用与插件 / 声明隔离构建均通过，产物位于 `.cache/planning-readonly-build/app` 和 `plugin`，日志为 `.cache/planning-readonly-local-build.log`、`.cache/planning-readonly-plugin-build.log`。测试不使用真实用户项目或真实 CLI 模型账号。

最终候选在自选独立端口、独立空数据库启动宿主，首页与任务接口均为 HTTP 200，实际返回的 local-ui.js SHA-256 与候选文件一致；自建进程检查后已关闭，没有运行模型或原生业务工作。证据：`.cache/planning-readonly-host-smoke.json`。正式服务和其他并行修改保持，隔离启动不表示已加载正式服务。

三个 CLI 的实际适配器已通过受控子进程往返传递 project_read / planning_web_search，并恢复同一原生会话、保留模型及 high 思考强度。AGY 同时检查拒绝钩子，Codex 检查原生 Shell / Web / MCP / 插件禁用，Claude 检查空工具及严格 MCP 参数；这些是协议验证，不等于真实账号推理验收。

真实公开联网搜索通过：固定查询 TypeScript official documentation，首个 www.bing.com 端点被现有后端以跨源地区重定向拒绝；改为固定 cn.bing.com 重新请求后 HTTP 200，得到 8 个带链接来源，包含 TypeScript 官网和官方文档。证据：`.cache/planning-web-live.json`；未调用模型或发送项目正文、账号凭据。

扩大检查发现两个既有失败：`orchestrator.spec.ts` 的失败后诊断用例，以及 `cluster-skills.spec.ts` 的安装 / 卸载回执用例。暂时移除本轮接线和增量字段后，两项仍同样失败，随后逐字恢复源码；本轮不修改这些既有业务逻辑。旧用例对诊断 Schema 和原生累计回执的假设需另行处理，不计为全部回归通过。中间组合另有本轮新增未绑定项目用例错误假设 HTTP 200，已纠正为既有 HTTP 400 边界；文档检查曾因并行开发的验收文档尚未落盘而失败，文件就绪后文档 6/6 通过，未删改并行链接。

## 当前边界与加载状态

当前仅开放 Windows 系统盘上的无链接项目目录；其他盘符可能是网络映射盘，没有本机卷验证时拒绝文件探查。目录不可核验时，宿主不给文件动作 Schema，明确提供 project_probe_unavailable，仍可搜索公开资料并说明缺口后规划。敏感性是规则过滤，不能自动识别任意业务机密。搜索返回来源摘要，不代表已读取 / 独立核验全文。引擎拒绝、超时或返回验证页时如实报告不可用。

本轮源码、协议与公开搜索检查不代表全部 CLI 真实账号、全部模型或完整业务验收。按用户后续“加载”指令完成正式加载，具体证据见下节；未重放既有任务或更改执行 Grant。

## 正式加载（香港时间 16:59）

2026-12-03 16:59:20 完成加载核对，16:59:58 再次验证通过。正式 4178 监听已换为本项目新 Node 宿主（PID 16236）；首页、会话和任务接口 HTTP 200，实际返回的前端 SHA-256 与候选及加载前一致。

发布候选以当时实际运行应用包制作，只替换 local-host.js 中 Orchestrator.run、四类文本约束与结果数组增量字段，以及当前 dsh-reasoner 共享包的文本约束 / 常量导出；新增 planning-probe.js 和 planning-web.js 两个独立模块。其余 103 个应用文件逐字保持，QQ 中文审批卡、按计划选择独立验收及其他并行改动保留。候选总共 107 个文件，加载器逐项核对摘要，安装只复制变化文件；加载前还核对候选来源应用树，避免旧候选覆盖后续修改。

真实增量候选另外在隔离数据库完成 project_read → planning_web_search → 待确认计划，保留 0 / null，实际公开搜索成功，三个总控调用均无 NativeSession、审批、Grant 或工作项。增量候选的独立宿主首页 / 接口 / 实际前端核对通过，自建进程检查后关闭。

正式加载前核对本项目进程归属、规划 / 原生 / 普通聊天 / 记忆 / Effects / QQ / 附件活动均空闲，在线备份 SQLite 并备份应用；停止前复核数据、应用和候选未变化。加载后 20 张业务表、全部 1059 条原 KV、密钥摘要保持，没有新增派生索引或重放任务。

证据：`.cache/planning-readonly-prepared.json`、`.cache/planning-readonly-candidate-check.json`、`.cache/planning-readonly-load-smoke.json`、`.cache/input-output-upgrade/planning-readonly-loaded.json`。备份位于 `.cache/input-output-upgrade/planning-readonly-backup-1796288352875`。以上是真实服务加载及合成输入 / 公开搜索检查，不扩大为真实模型账号规划或业务效果验收。
