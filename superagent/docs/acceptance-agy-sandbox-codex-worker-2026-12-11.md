# AGY沙箱诊断与Codex worker降耗：离线候选验收

日期：2026-12-11，香港时间。实施依据：`docs/agy-sandbox-codex-worker-fix-plan-2026-12-11.md`及实施提示词。下文保留离线阶段未加载的原验收记录；用户随后明确要求加载服务，已于12:20受保护加载，见末节。全量门槛及真实账号验收状态未因加载改变。

## 边界与证据

主证据：`superagent/.cache/candidates/agy-sandbox-codex-worker-2026-12-11/`。Git根只读核对为superagent；未暂存、提交或创建Git快照。647个源码、测试、配置、脚本及文档的修改前副本、大小与SHA-256位于 `baseline/files/`、`baseline/workspace-files.json`，包含外层开发文档。已有工作区改动保留。本轮不读取或修改生产SQLite，不覆盖运行app，不安装候选、不重载4178，不运行真实编辑/命令或Docker，不重放用户任务。

## M0与M1

Node v24.16.0；pnpm实际入口为 `node .cache/corepack/v1/pnpm/11.7.0/bin/pnpm.cjs --config.verify-deps-before-run=false`，未联网安装。初次沙箱子进程EPERM记录保留，获准执行的本次基线类型检查退出0；5文件目标测试通过。当前全量基线2715项：2647通过、68失败，运行错误的详细重放另存 `checks/m0-failure-details-replay.log`。12月10日数字仅作历史参照，未冒充本次结果。

AGY实际入口为用户本机已安装的agy.exe，版本1.5.25。`probes-with-load/matrix.json`与每例protocol/stderr/exit保存18次new/load无模型元数据探针（此前probes目录另存9次初探，共27次initialize；没有模型调用）：带/不带sandbox、default/auto、规则挂载/选择cluster-native/仅挂目录、原full参数、显式只读plan。规则正文、frontmatter、CLI参数、环境种类、initialize均留存。仅空clientCapabilities有已实现的处理能力，未虚报fs或terminal。

所有initialize成功；session/new及session/load预检均返回-32000 `Authentication required`。load使用固定合成ID，因为new未产生可恢复会话；这不证明真实历史恢复。模式设置未执行，availableModes、工具列表及审批时序未知。没有session/prompt，模型调用0，usage不可得；原始诊断仅在隔离目录，聊天和界面仅用固定分类。已证实当前阻断发生在会话鉴权，不能据此归因OS沙箱或确认原“6工具”。M1分支A/B均未得到足够证据；没有取消sandbox、改full、自动切ask、业务重放或新增客户端能力。

非full对观测到的鉴权错误、缺少所选模式和未知协议错误给出脱敏诊断。full启动参数、模式和错误行为保持。受控ACP夹具记录 permission-request → allow-once → synthetic-operation；批准前无操作，拒绝/取消/失效/错会话/无单次选项均无合成副作用。夹具不替代真实CLI编辑/命令验收，无OS沙箱ask路径未开放。

## M2行为与读取协议

复用persistentReasoner/prepareContextDelta。work_item及相关plan_projection按字段指纹；依赖按ticket+assignment、候选按id+revision+sha判定正文是否继续。数组每轮为完整索引，撤回/空数组/字段删除明确传达；不以位置或相同正文跨身份复用。当前approved_scope、worker_authorization、file_writes、file_handoff和候选版本仍完整。送达仅在成功、未取消、同线程、当前代次时提交；授权或配置变化恢复适用背景，API两条路径保留完整输入。

新模块worker-context经既有单层宿主壳提供 `read_worker_original(ref,sha256,offset,length)`。ref由宿主从当前工作项允许的依赖、记忆及冻结内联候选生成；模型不选择task/owner/数据库。候选来自现有TaskDelivery.inputs批准的upstream、明确input_files和reuse集合；每页及每条验收记录都复核此范围。每页校验执行授权、owner、当前attempt、计划/授权/信封、原文摘要和版本；单页6000个UTF-16单元，每次最多128页。分页返回offset/text/next_offset及UTF-8大小和UTF-16总长。任何因单条或总区预算被省略的冻结文本候选未完整读取都不能提交passed，无法读取则pending。文件候选仍沿用获准的原生文件工具与原版本校验。

发送前投影相关计划和大报告；原文、来源和存储哈希保持。报告单条3200、总区18000个序列化UTF-16单元，按合成大报告和多条索引分配预算；最低索引无法容纳时明确受阻。保留状态、原文定位、版本和词面数字/单位/0/null片段，省略量按原文范围核算。用户目标、当前验收要求和授权不截断。总区充足时短报告完整提供；总区超限时短报告也参与投影，被省略的短候选同样要求完整原文读取。记忆约束及授权内API正文继续完整提供。新端到端用例证明能读回确定原文，并拒绝越权、错误摘要、超页、撤权和未读原文即通过验收。

Codex分项贯穿采集/KV/API/UI：缓存输入包含在input内，推理输出包含在output内；total保持input+output。已知0保留，未知和旧数据不补0；每个分项分别处理首次基线、恢复、迟到、缺失区间、重复及回退。显式baseline可开始新计数周期；不重算已有总量。聚合显示complete/partial/unknown；仅缓存输入完整且合法时计算未缓存输入。其他运行时缺少相关字段仍未知。

## M3检查、载荷与候选

新用例先复现worker正文重复及分项丢失；原文读取用例先复现无可执行分页及摘要验收缺口。期间发现通用static_context判断过宽导致规划/Schema投递回归，已将背景恢复限制到worker授权上下文，保留原有nativePrompt的逐项指令/Schema确认。所有中间失败日志保留，不删除或放宽有效断言。最终检查和前后失败逐项比较已保存，见下表；不能用目标通过替代全量门槛。

实际载荷从同一dispatcher生成的合成输入及冻结临时SQLite出发，经各自源码的persistentReasoner和Codex受控stdio采集；最终增加真正的worker读取包装。样本SHA-256：`5c3aff2d792cc06c9f90bafa31bd0e3ce027869ddcb4d0007d986c6ebdfdef23`。每条wire完整保存，分项严格重组原始串，包含字段/转义/换行；工作项、记忆/计划、依赖、候选、静态指令、Schema、工具配置及传输元数据分别统计UTF-8 bytes与UTF-16 length。新读取动作的Schema开销及所有续读输入计入场景；失败和重试分开，API输入逐字对照。原生内部工具声明、服务端历史/压缩不可观测，未推算真实Token、费用或缓存命中。

最终候选目录：`.cache/candidates/agy-sandbox-codex-worker-2026-12-11-release5/app/`。`scripts/prepare-agy-worker.mjs`在创建候选前捕获运行app完整树，验证解析路径后显式设置CLUSTER_BUILD_DIR；复用release-candidate.mjs封存release.json并复核来源与候选。脚本不启动宿主或安装候选；检查结果以实际build-evidence为准。release1至release4均成功构建封存；后续补充预算、执行尝试身份、独立复验缺陷修复与测试类型注解后分别成为中间候选；原目录保留，不复用或重封。独立verifier在最终候选冻结后复验，其结果另列，不以实施者自述替代。

## 尚未通过或未执行

独立verifier已在临时SQLite和实际投影函数中复现三项缺陷：未交接的同任务候选可读；单行报告中部失败原因被遗漏；多条短报告合计超总预算。原red证据保留在 `independent/candidate-scope-result.json`、`excerpt-result.json`、`total-report-budget-result.json`。实施者新增对应维护用例，逐项red后修复：候选输入/每页读取/验收记录均复用现有TaskDelivery.inputs的依赖、明确input_files及reuse范围；失败原因优先取关键词附近窗口；长短报告、引用和嵌套转义统一总预算，读取要求按实际省略状态判定。源报告不因修复改写。相关新用例与独立复现均复验通过。独立最终全量仍64失败、18运行错误，未将适用检查通过写成整体通过。

- 全量门槛未通过：主控最终2676通过、64失败、18运行错误；具体错误比较见下表和failure-comparison。
- AGY会话鉴权阻断；真实模式、工具清单、sandbox可用性、“6工具”根因及真实历史恢复均未知。
- 真实编辑/命令审批时序、无OS沙箱ask、Docker及真实usage/cache均未验收，须后续另行确认。
- 候选不代表可直接加载；尚未安装或重载4178。

## 最终检查与失败逐项比较

| 检查 | 实际结果 | 证据位置（主证据目录内） |
| --- | --- | --- |
| 修改前类型检查 | 退出0 | checks/m0-typecheck-authorized.json / .log |
| 修改前全量 | 2715项，2647通过 / 68失败；退出1 | checks/m0-full-results.json；旧源详细错误重放m0-replay-results.json / m0-failure-details-replay.log |
| 新缺口red | worker增量/分项、原文读取，以及独立发现的三项均先复现失败 | checks/m2-red*、m2-originals-red*、independent-scope-red*、independent-excerpt-red*、independent-budget-red* |
| 最终类型检查 | 退出0 | checks/final-typecheck-5.json / .log |
| 主控最终全量 | 2740项，2676通过 / 64失败，18运行错误；退出1 | checks/final-full-5-results.json / .log / .json |
| 独立关键检查 | 最终源码类型检查退出0；9文件79项关键用例全部通过 | independent/typecheck-final.json；key-final-results.json |
| 独立拒绝/数据补充 | 三项缺陷复验通过；被省略短候选未读即passed被拒；Token重开/迟到/重复/缺失/回退/显式重置/0通过 | independent/*-fixed.json；short-projected-acceptance-result.json；final-check-scope-result.json；token-reopen-result.json |
| 隔离构建 | local:build退出0；候选100文件，来源101文件；编译检查通过 | ../agy-sandbox-codex-worker-2026-12-11-release5/build-evidence.json；checks/compiled-worker-check.json |
| 独立候选检查 | 完整来源/候选树、531个源码/测试/配置等输入、100个JS语法及实际编译delta/token函数通过 | independent/candidate-verification.json |
| 独立最终全量 | 161文件、2740项，2676通过 / 64失败、18运行错误，退出1；source_changed=[] | independent/full-results.json；full-final.json / .log；review.md |

`checks/failure-comparison.json` / `.md`按每个用例同时保留修改前错误、旧源详细重放和最终错误；比较具体断言、期望/实际、系统错误及原因，不仅比较名称。仅将临时目录随机后缀、UUID、时间和堆栈行号标准化。当前64项失败的具体错误证据与基线匹配，4个原交付用例在最终通过，无未解释的新失败。旧源重放仍18运行错误；主控最终同为18，集中于缺少sh/sleep/env等子进程。符号链接EPERM、Windows路径/权限断言、已有UI、工具脱敏、QQ附件、通信及主控续聊等失败原文均保留。未删除/skip/放宽有效断言；整体门槛仍未通过。

全量过程中曾出现通用static_context失效过宽、重试缺assignment绑定、共享规则目录rename EPERM及短暂API夹具失败。前两项有最小代码修复和原断言回归；后两项保留原始日志并在后续完整重跑消失，未凭错误归因操作系统沙箱或更改full。最终测试类型检查只将新测试的范围参数从number[]明确为二元tuple，不改变断言或运行逻辑；独立最终全量在该精确源码快照执行。

## 最终载荷与候选清单

最终对照为 `payload-baseline-v5.json` 与 `payload-final-v6.json`，样本、原始临时库和脚本摘要匹配；最终源码摘要与当前源核对。以下为整场UTF-8 bytes / UTF-16 length，完整分项及每条原始wire在payload-audit.json与payload-audit-report.md。

| 场景 | 修改前bytes / length | 最终bytes / length | 调用数前 / 后 |
| --- | --- | --- | --- |
| 首轮 | 69651 / 64703 | 23372 / 19242 | 1 / 1 |
| 同线程续聊 | 31719 / 27849 | 13698 / 10996 | 1 / 1 |
| 依赖变化 | 31764 / 27894 | 16274 / 13440 | 1 / 1 |
| 依赖撤回 | 21951 / 18789 | 13634 / 10940 | 1 / 1 |
| 候选替换 | 22267 / 19105 | 15849 / 13009 | 1 / 1 |
| 失败变化 / 重试（分别） | 22315 / 19153 | 13713 / 10997 | 各1 / 1 |
| 换线程 | 60252 / 56012 | 20650 / 16668 | 1 / 1 |
| 权限变化 | 60245 / 56005 | 20643 / 16661 | 1 / 1 |
| 按需读完整原文（含后续输入） | 22313 / 19151 | 51562 / 42780 | 1 / 3 |
| provider API / local API（分别） | 59789 / 55757 | 59789 / 55757 | 各1 / 1 |

首轮/续聊输入减少不代表所有场景节省。原文全读场景的调用数与总字节增加，完整保留该结果；失败不混作成功收益，不推断真实Token、费用或服务端缓存。相同配置的developerInstructions分别只有一个稳定摘要；动态任务数据在本轮input，权限参数和授权元数据照本轮更新，不裁撤原生工具/MCP/Plugins。宿主新原文动作的Schema成本单列。

最终候选：`superagent/.cache/candidates/agy-sandbox-codex-worker-2026-12-11-release5/app/`。清单：同级 `release.json`，SHA-256 **a9f4cf738f64d2745d58bbbbc74f3eea3b46fbed60642e032c51bf6c5bdbac98**。`baseline/source-app-before-build.json`在创建该目录前捕获，`baseline/build-source-files.json`包含531个输入；生成清单后未改app。独立复核来源101文件及候选100文件一致，未把旧候选补签到新来源。中间release1–4及失败证据保留。

本轮22个新增/修改文件的完整路径、操作、修改前后大小与SHA-256见 `workspace-changes.json`，可读清单见 `workspace-changes.md`。其中维护开发文档、007架构索引和本记录；新增worker-context、3个M0/审计/构建脚本、4个spec和审批审计夹具；修改原生增量/会话/dispatcher、AGY非full诊断、Token后端/UI及相关测试。其他人的既有改动没有回退或清理。

M0的基线与可执行元数据已完成、实机模式/工具诊断受鉴权阻断；M1仅脱敏诊断及严格协议拒绝路径具备证据，原沙箱根因修复仍受阻；M2实现及适用离线测试已完成；M3交付隔离候选、审计、文档和独立复验证据，但不把全量失败写为整体验收通过。待用户决定后续登录条件下的只读诊断、真实编辑/命令审批、Docker、真实usage/cache及是否受保护加载4178；本轮未主动执行这些事项。

## 用户后续授权的正式加载（2026-12-11）

用户明确要求“加载一下服务”后，只读重核release5原清单、当前app完整来源、运行时输入和空闲状态。4178最初无监听、无本项目宿主进程；使用既有加载器的prepare/guard/install/verify完整门禁，在没有进程可停的情况下安装后启动宿主，没有中止用户任务。新增加载阶段 `agy-sandbox-codex-worker` 仅登记到mjs阶段/数据保持名单和PowerShell ValidateSet；对应加载保护15/15通过，记录在release5/load/loader-tests.json。生产SQLite只通过备份API及只读比较访问，未手工写SQL、迁移或恢复数据来强行通过。

- 香港时间 **12:20:13** 加载检查通过，监听为 `127.0.0.1:4178`，项目Node宿主PID **36748**。主页、实际local-ui.js及对话API均通过HTTP校验，实际UI摘要匹配。
- 父候选仍为100文件，原release.json SHA-256 **a9f4cf738f64d2745d58bbbbc74f3eea3b46fbed60642e032c51bf6c5bdbac98** 不变。另派生 `.cache/input-output-upgrade/agy-sandbox-codex-worker/app/` 102文件部署包，保留源中 `dsh-reasoner-DQyMrCxp.js`、`dsh-reasoner-DXQ_COkG.js` 原字节。实际变更为 `local-host.js`、`local-ui.js`、`dsh-worker.js` 和新共享chunk `dsh-reasoner-C7N55x3s.js`；其余资源保留。
- 部署清单SHA-256：**fd831c9b64e34a8b082a0d2b7df1f54a569e2f07be53290a83cd5bd0760a9296**。282个运行时输入仍匹配父构建；加载阶段3个脚本/测试文件的增量单独记录，未修改原应用候选或为旧候选重封清单。
- 备份：`.cache/input-output-upgrade/agy-sandbox-codex-worker-backup-1796962798999/`，含原app及SQLite备份。**20张数据表、原2248条KV及密钥摘要一致；新增KV为0**。来源、空闲、备份后二次guard、完整安装树和数据保持均通过。
- 主加载结果：`.cache/input-output-upgrade/agy-sandbox-codex-worker-loaded.json`；进程与日志：`release5/load/host-process.json`、`load.log`；部署包关系：部署目录prepared.json/release.json。独立加载复核另存 `release5/load/independent/`，与此前离线独立review分开记账。

加载阶段修改前文件副本和摘要位于 `release5/load/before/`、baseline-files.json；该阶段的文件前后摘要与独立结果单独保留，不改写离线22文件历史清单和原独立文档摘要。没有真实模型验收、测试消息或业务任务重放。64项全量失败、18运行错误、AGY鉴权阻断、真实编辑/命令审批、usage/cache及Docker未验证继续保留；**服务加载通过不等于完整功能验收通过**。

独立加载复核于香港时间 **12:24:45** 通过：监听者、首页/实际UI/对话API、父候选及完整部署树、531个构建输入仅3项加载登记差异、20张表/2248原KV/密钥和备份均独立核对。报告：`.cache/candidates/agy-sandbox-codex-worker-2026-12-11-release5/load/independent/loaded-review.json`及`.md`。verifier仅只读访问生产库，未启动/重启服务、调用模型、发送消息或重放任务。

## 2026-12-11 晚间针对性修复与M0重探（新一轮，未加载）

本节单独记账，不覆盖上方原探针、release1–5、实机加载或独立复验历史。新主证据目录为 `.cache/candidates/agy-worker-m1-followup-2026-12-11/`。实施前完整捕获657个源/测试/脚本/文档及配置文件；`baseline/files/`保留原字节，`baseline/workspace-files.json`及`git-status.txt`保留摘要和已有改动。本轮没有Git写操作、用户真实任务重放、生产业务SQLite写入、正式app覆盖或4178启动/重载。预检4178未监听，因此仅以SQLite `readOnly`连接读取保存配置的指定键，未通过生产Store打开数据库。

### 修复与red→green

1. `native-session.ts`共用诊断枚举白名单：仅类别、已知权限模式、沙箱请求状态和prompt布尔值可入账，原始stderr/凭据/任意消息字段丢弃。`dispatcher.ts`与`chat-tools.ts`记录`session.diagnostic`；聊天事件绑定message_id。`conversations.ts`保留以“原生 AGY”开头的脱敏错误，未知异常仍用泛化提示。AGY鉴权消息明确“可能未登录，或代理/网络异常导致静默刷新令牌失败”，不把鉴权失败推断为沙箱或工具失败，不降级或重试。full分支原参数、模式和错误行为保持。
2. dispatcher的错误前缀由“工作项记忆”扩至“工作项”，经现有脱敏后保留原文越权/摘要不匹配、分页越界和冻结候选未读完等具体拒绝原因。测试经真实Engine/SQLite/dispatcher阻塞路径断言，不直接绕过dispatcher调用包装器。
3. worker报告先预留重复引用和保留短正文的精确序列化成本，再分配投影预算；重复引用、短正文及依赖/候选包装实际长度逐项扣减。3200单项与18000总区的最终断言保持；最低索引无法容纳仍明确阻断。36条重复引用混合3条长报告和2条短报告可收敛，原存储内容不变。当前记忆计划与顶层计划及宿主计划ID/revision/hash/steps全匹配时，仅传身份与original；历史计划仍可回溯，当前验收要求仍在顶层。

| 检查 | 结果 / 证据（相对新主证据目录） |
| --- | --- |
| 修改前类型检查 | 退出0；`checks/m0-typecheck.json/.log` |
| 修改前全量 | 2741项：2677通过、64失败、18运行错误；`checks/m0-full*` |
| 诊断/报错/具体阻塞/计划重复red | `checks/targeted-red*`；初版预算夹具包含取值键错误，不用其证明预算缺口 |
| 真实预算误阻断red | 调整为36重复引用后，两个混合长短报告用例均在adapter调用前误阻断；`checks/budget-red-36*`。此前未达触发规模的`budget-red*`日志保留 |
| green | 原24项全部通过；随后补充load鉴权前无prompt、full原错误及参数、真实空clientCapabilities约束；`checks/targeted-green*` |
| 受影响回归 | 6文件70项 + 原生/worker增量2文件24项全部通过；`checks/affected*`、`checks/native-affected*` |
| 文档登记 | 新测试已列入架构测试表；`checks/docs-final*`通过 |
| 最终类型检查 | 退出0；`checks/final-typecheck*` |

首轮修改后全量2750项，2684通过、66失败、18运行错误；64项失败具体断言与基线一致。额外两项为新增测试未登记（已补）及未改动provider格式纠正计时用例。冻结旧源码和当前源码的该计时用例分别隔离重放均通过，原断言未调整；`checks/provider-timing-replay*`保留。首轮完整日志、逐项比较均保留在`checks/final-full*`、`checks/failure-comparison-final-full*`；修正文档后的最终全量重跑及结论在下方续记。不得用定向通过替代全量门槛。

### M0根因证据表

本轮AGY路径为实际保存的`AppData/Local/agy/bin/agy.exe`，版本1.5.25。保存配置是手动代理`http://127.0.0.1:7890/`，而本Codex进程继承HTTP(S)_PROXY指向拒连的7897；7890监听且OAuth站点TLS成功，直连失败。采用保存配置，仅设置探针子进程环境，不修改AGENTS设置、登录态或系统代理。零轮`/usage`退出0，conversation_id为空、num_turns=0、total_tokens=0，确认当前鉴权路径可用；未观测AGY内部是否实际触发静默令牌刷新，不声明刷新过程已实测。完整原生输出保存在私有证据目录，不复制到公开任务事件。

| 类别 | 实证结论 | 限制 / 证据 |
| --- | --- | --- |
| 已证实 | 保存代理7890可用；继承7897拒连；保存配置下零轮usage成功 | `preflight/result.json`及原stdout/stderr；4178不在线，不能据此声称旧后端当前环境已刷新 |
| 已证实 | 新18组initialize/new或真实ID的load/set_mode全部成功，退出0 | `probes-working-proxy/matrix.json`；每组完整stdout、stderr、CLI日志、协议及退出记录独立保存 |
| 元数据阶段排除 | `--sandbox`开关；default/auto模式；挂载并选择cluster-native、仅挂规则、不挂规则；原full；显式只读plan均不阻断本轮协商 | 9组×new/load；load只使用对应new成功得到的真实sessionId；空`clientCapabilities:{}`始终不变 |
| 仍未知 | 原生工具清单、“6工具”原因、OS沙箱工具执行、真实编辑/命令审批时序、真实历史会话恢复 | initialize/session元数据没有权威工具清单，明确记tools=null；没有session/prompt、模型自述或业务操作 |
| M1分支 | 本轮未证实A或B；只落地有red证据的诊断与worker修复 | 不因元数据成功声称AppContainer实际执行可用；不去sandbox、不开放无OS沙箱ask、不重试auto失败；仍需用户另行确认受控实机探针 |

`scripts/probe-agy-worker.mjs`支持显式代理文件和实际二进制路径，仅作用于调用；保存原始stdout，拒绝复用已有matrix目录，鉴权失败即停止后续矩阵。新建失败不再伪造sessionId执行load。`m0-conclusions.json`保存机器可读结论。本次总模型prompt=0；full组也只做元数据，不执行工具。

### 实际载荷与全新隔离候选

同一冻结合成SQLite/原始dispatcher输入在旧源码和新源码下各采集14次真实受控Codex stdio调用；采样SHA-256 `48616f339f0476030ab4d2809e607ea76b7642ed3eb126e8b938c8ebb96ac7b4`。每条wire按工作项、记忆/计划、依赖、候选、原文续读、静态指令、Schema、工具配置及传输元数据重组，逐字/字节相等。首次与换线程/权限重绑定各减少353 UTF-8 bytes、311 UTF-16单元；同线程续轮、依赖/候选变更、失败与重试、原文续读及API对照保持相应实际开销，未用单条摘要代表完整场景。API输入逐字保持完整。细节见`payload-baseline.json`、`payload-final.json`、`payload-audit.json/.md`；工具内部声明、服务端历史、真实Token/费用/缓存仍不可观测。

本轮通过`prepare-agy-worker.mjs`创建全新目录 `.cache/candidates/agy-worker-m1-followup-2026-12-11-release1/app/`，显式CLUSTER_BUILD_DIR。创建目录前捕获正式app全部102文件来源；构建成功生成100文件候选，100项JS语法及编译宿主壳/规则缓存检查通过。来源及候选树均通过release校验，正式app与本轮开始时一致；没有复签旧候选。新`release.json` SHA-256：`6e5b154be4ce7090f5685266b426178cd85c22e0da74223447f118f53d4c2a83`。`baseline/build-source-files.json`绑定构建输入，`build-evidence.json`保留实际命令和结果；本轮文档后续同步另行记录，不篡改构建输入快照。

独立verifier将在代码、候选、M0证据和维护文档冻结后单独复核，结论另续记。当前仍未完成：工具及OS沙箱实机执行、真实审批链、“6工具”根因、M1 A/B选择、Docker、真实usage/cache及4178加载。用户另行确认这些受控实机步骤前，不启动真实任务或加载新候选。

### 本轮最终全量与证据格式补充

修正文档后最终全量为 **2750项，2686通过、64失败、18运行错误，退出1**（`checks/final-full-2.json/.log/-results.json`）。与本轮修改前2741/2677/64/18相比，63项失败的具体错误及断言差异完全相同；18条运行错误按异常、系统错误参数、来源用例逐项一致。**整体门槛未通过，仍不能无条件声称没有新增回归**。逐项原始对照见`checks/failure-comparison-final-full-2.json/.md`。

余下一项QQ图片任务收件箱：基线JSON仅报临时目录清理EPERM，最终JSON包含等待task_message的`expected false to be true`及相同EPERM。旧/新未改断言串行重放均报EPERM，未能稳定显露主断言；额外仅在缓存中Vite诊断配置捕获清理EPERM后，旧/新原业务断言均通过。该诊断通过不能替代原门槛，不能由此排除新回归或断言计时根因。源码/测试字节及候选保持，所有原失败保留；`checks/qq-failure-replay*`、`checks/qq-unmasked-failure-replay*`、`checks/qq-difference-review.json`明确记录差异和临时转换摘要。这一项主错误变化继续列为未决。

编译后的实际诊断白名单经过安全枚举和畸形类别/原始凭据字段负向检查，通过；`checks/compiled-followup.json`同时核对候选和正式来源树。532个构建输入全部与封存快照一致；维护文件相对657文件基线的变化共14个（6源码、4测试/夹具、1探针脚本、3文档），详细路径及前后SHA-256在`workspace-changes.json/.md`。

独立审阅指出两项证据格式边界，现明确补充：每组`stdout.log`保存退出前全部原始输出；带send方向的`protocol.json`在set_mode完成后关闭readline，可能不含关闭期usage_update通知，完整原始输出以stdout为准。三次RPC及结果均在协议记录中，关闭期通知不作为执行证明。载荷API对照在每次审计中与完整原始输入逐字相等；前后两次审计各自生成替换候选UUID，该字段不同、长度相同，其他API内容逐项一致，不宣称跨审计随机身份完全相同。

### 本轮独立verifier复验结论

独立verifier单独审查本轮代码、测试、657文件基线与非本轮文件保持、M0原始输出/真实session ID、28条实际载荷文件的哈希和分类、532构建输入、102/100完整树及维护文档；未发现需要修改业务代码的缺陷。独立类型检查退出0，9文件100项关键回归全部通过；36重复引用加3长2短报告实际总区16326≤18000；100重复引用的最低索引不能容纳时真实dispatcher明确报告18000预算阻塞，verifier原生调用0次；畸形类别/模式和凭据字段被诊断白名单拒绝。

**结论：专项离线修复与候选/证据链复核通过；整体全量门槛未通过，QQ主错误差异未决，不能完全排除新增回归。** 独立报告及原始检查位于 `.cache/candidates/agy-worker-m1-followup-2026-12-11/independent/review.json`、`review.md`、`typecheck.json`、`key-results.json`、`evidence-review.json`及额外负向检查文件。独立复验未调用真实模型、未写生产库、未启动服务；仅在私有证据目录/临时合成库运行。

后续须由用户另行确认受控实机工具/OS沙箱与审批验收，以及4178新候选加载。M0成功仅解除本次元数据鉴权阻断，不代表M1 A/B根因已确立；full行为、原生工具/MCP/Plugins及安全规则保持。旧候选与加载历史不因本轮离线修复被替换或复签。

## 本轮后续授权加载与AGENTS验收交接（20:02，单独记账）

用户随后明确“加载一下”，并要求一份给AGENTS验收的提示词。该授权用于本次加载，不把上方离线检查改写为实机功能通过，也不授权重放真实任务。加载前4178未监听；读取空闲状态并沿用原有source/idle/backup/guard/install/verify保护，没有终止其他进程。

- 新阶段 `agy-worker-m1-followup` 登记于loader JS、PowerShell以及 `tests/release-candidate.spec.ts`。新增阶段先red，登记后16项保护全部green；证据 `checks/load-phase-red*`、`checks/load-phase-green*`及父候选 `load/red-results.json`、`green-results.json`。
- 冻结父候选仍100文件，原release.json SHA-256仍 **6e5b154be4ce7090f5685266b426178cd85c22e0da74223447f118f53d4c2a83**。532个构建输入仅3项加载登记差异，282个运行时输入全部保持；原离线候选/清单不改写、不复签。
- 另派生 `.cache/input-output-upgrade/agy-worker-m1-followup/app/`，完整103文件。保留旧 `dsh-reasoner-C7N55x3s.js`、`dsh-reasoner-DQyMrCxp.js`、`dsh-reasoner-DXQ_COkG.js` 原字节；实际更新 `local-host.js`、`dsh-worker.js` 和新 `dsh-reasoner-BtN_kpsJ.js`，UI字节保持。
- 部署release.json SHA-256：**9b87a79252516330ad112fd2fddb969b3a3c4daad5040fc7b524a191512ff104**。加载完成香港时间20:02:21，PID **52904**，地址 `http://127.0.0.1:4178/`；监听者、入口、HTTP首页、实际local-ui.js、对话API及完整103文件树通过核对。
- 备份：`.cache/input-output-upgrade/agy-worker-m1-followup-backup-1796990526620/`，含原app和SQLite在线备份。**20张数据表、2296条原KV及密钥保持一致，新增KV为0**；未直接修改生产SQL或运行真实模型、验收消息、用户任务重放。
- 主加载记录：`.cache/input-output-upgrade/agy-worker-m1-followup-loaded.json`；来源与备份账本：同路径前缀的`-before.json`；部署派生关系：部署目录`prepared.json`；父候选`load/host-process.json`、`load.log`记录真实进程和命令。加载阶段前字节及摘要在`load/before/`、`baseline-files.json`，与此前离线14文件清单分开保留。

独立加载复核另存父候选 `load/independent/`，不改写旧离线review。专项加载成功不关闭全量64失败/18运行错误、QQ主错误组成差异、M1 A/B未定、“6工具”原因、OS沙箱执行、真实审批链、Docker和真实usage/cache等未通过或未知项。

给AGENTS的完整验收提示词已保存为父候选 `load/agents-acceptance-prompt.md`。提示词交代实际工作与证据、未完成事项和分层验收，要求用合成隔离目录、真实已实现能力与既有审批链，禁止修改生产SQLite、覆盖正式app、重载4178或重放真实任务；不把本次服务加载当作AGENTS实机验收通过。

独立加载复核于香港时间 **20:06:23** 通过并封存：`load/independent/loaded-review.json/.md`。实际监听者/入口、首页/UI/API、103文件部署树、100文件父候选、532输入仅3项登记差异及282运行时输入均匹配；20表/2296原KV/密钥精确保持，新增KV0。主加载汇总及加载阶段6个维护文件的前后摘要分别为 `load/loading-evidence.json`、`load/load-changes.json`。该独立结论仅覆盖服务加载，全部功能未通过或未知项保持。
