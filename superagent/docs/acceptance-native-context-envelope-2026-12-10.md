# 原生续聊上下文与输出包装修复：验收记录

日期：2026-12-10，香港时间。结论：M0–M4 的本轮实现、相关离线验证、载荷审计及隔离构建已落盘；**整体尚未通过验收**。全量测试及独立复跑均有 68 项失败和 18 个运行错误，不能把相关用例通过或候选构建成功标记为 M1–M4 完成。随后用户明确要求加载，本地4178已于23:53完成受保护更新，23:54独立复验通过，见第9节。真实账号、Docker实机和服务端usage/cache仍未验证。

执行依据为[12 月 10 日交接方案](handoff-native-context-envelope-2026-12-10.md)。以下证据根为 `.cache/candidates/native-context-envelope-2026-12-10/`；候选最终使用同级 `.cache/candidates/native-context-envelope-2026-12-10-attempt2/`。测试仅使用临时 SQLite、合成输入及受控进程。

## 1. M0 基线与历史范围

- Git 根实测为 `<PROJECT_ROOT>/superagent`。M0 只读状态有 **45 个已跟踪改动、422 个未跟踪文件**；这不是本功能清单。没有暂存、提交、reset、clean 或个人目录 Git 快照。
- `baseline/workspace-files.json` 保存 442 份选定源码、测试、配置、文档的大小/SHA-256，`baseline/originals/` 保存原件副本。M0 相关测试 **7 文件 114/114**，类型检查退出码 0。沙箱内 Vite 子进程 EPERM 单列，获准离线重跑成功。
- “历史 M1 28 文件”完整清单仍无法恢复。历史材料只列部分曾改动/尝试路径，未逐项冒充确认；从当前文件内容基线继续，不以全部 Git 差异替代。
- **基线例外**：初始 shell 到 Node 枚举遗漏了外层 `../开发文档.md` 的非 ASCII 路径。其明确修改段落有补丁证据，但没有预修改的整文件字节哈希；`baseline/document-baseline-limits.json` 与最终清单记为 null，不事后伪造。其余选定源码、测试和配置具有预修改哈希。
- M0 副本完整运行 151 文件、2,681 项：2,605 通过、76 失败。副本补齐未改动 prompts/skills/scripts 等资源后执行；其中某些文档链接、候选脚本依赖副本所在路径，属于快照执行限制，不能全部称为原工作区失败。
- 最终 157 文件、2,714 项：2,646 通过、68 失败、18 个运行错误。失败用例名均见于 M0 副本；`checks/failure-comparison-2.json` 保留逐项映射。相同失败名不证明失败内部没有新回归，故全量门槛保持未通过。

## 2. M1–M4 实现与门槛

| 阶段 | 已落盘实现 | 阶段状态 |
| --- | --- | --- |
| M1 | 输出来源、显式实际线程、DSH 第三参数 IPC；即时/异步回执按调用代次和状态比较提交；按文件/哈希/表示/选择消费账本；安全边界不等待未决确认；旧回复/引导/连续分片只读关联及冲突失效 | 相关离线通过；通信等既有完整流失败保留，未验收 |
| M2 | 宿主 Symbol 身份、对象根单层外壳、谁创建谁剥除；各动作共享一层；分支引用目标独立命名空间；保留业务 response、必填、额外属性和字面量数据 | 六种顺序及约束用例通过；全量门槛未通过 |
| M3 | 逐字段指纹、明确 cleared_fields / removed_file_ids；input_id 结果 offset/length/truncate_to；inspection/file 结果增量；当前总控原文分页；有界工具摘要/索引；API 原样 | 相关离线通过；整体门槛未通过 |
| M4 | 原生、文本和拒绝钩子采用不可变版本；跨进程锁/租约、所有权与真实路径验证；本机死亡进程回收；继承 Docker 文本上下文在本机启动前拒绝 | 本机协议通过；Docker 实机未验证；未知远端崩溃租约保守保留，阶段未验收 |

本次身份前缀继续保留。JSON Pointer 根引用及定义碰撞有测试；不支持的锚点引用明确拒绝，未删除约束。没有处理 AGY auto/--sandbox 工具缺失问题。

## 3. 功能验收矩阵

| ID | 阶段 | 必须证明的行为 | 当前状态 | 证据 |
| --- | --- | --- | --- | --- |
| B01 | M0 | 已有改动、历史 M1 和本轮变更分别记录 | 已记录；1 份文档缺预修改哈希 | baseline/workspace-files.json；baseline/document-baseline-limits.json；workspace-changes.json |
| B02 | M0 | 原有失败与新增复现分别保存，不修改生产数据 | 相关基线通过；完整基线有失败 | checks/m0-tests-offline.log；checks/m0-full-results.json；checks/failure-comparison-2.json |
| M101 | M1 | 补齐 communicate 输出来源，宿主新增事实不被误跳过 | 已补来源；通信完整流仍待验收 | orchestrator.ts / outputOrigin；native-execution 的既有失败保留 |
| M102 | M1 | 实际输入快照、遗漏低 seq、调用中新增事件不丢失 | 离线用例通过 | runtime-session；checks/relevant-tests-summary.json |
| M103 | M1 | 新摘要、表示变化及旧 through_seq 正确处理 | 离线用例通过 | runtime-session；native-legacy-history |
| M104 | M1 | 启动身份、错线程、失败、取消不推进未确认送达 | 离线用例通过 | runtime-session；checks/additional-boundaries.json |
| M105 | M1 | 即时/异步 delivered、重复/晚到回执及未知状态正确 | 离线用例通过 | runtime-session；父调用失败/取消/错线程、晚到新配置另见 additional-boundaries.json |
| M106 | M1 | 文字、路径、全文、图片分开记录，附件账本实际用于去重 | 离线用例通过 | runtime-session；source/path/image 分开，PDF 独立消费见 additional-boundaries.json |
| M107 | M1 | 补充附件经过安全边界，内容/选择变化与会话轮换不漏传 | 安全边界及轮换用例通过 | native-file-m3；native-file-delivery；runtime-session |
| M108 | M1 | 旧 agent.reply、引导记录及分片只在有确定证据时关联 | 12,000 与 6,000 分片离线通过 | native-legacy-history；additional-boundaries.json（连续分片、缺片、重开） |
| M109 | M1 | 旧库重开、后到/冲突证据及缓存行为正确，原 JSON/哈希保持 | 只读关联/冲突/重开通过 | native-legacy-history；additional-boundaries.json；原 SQLite JSON 比较 |
| M110 | M1 | DSH IPC、事件早于启动、输出纠正与中间消息来源正确 | 受控协议/IPC 与编译检查通过 | dsh-steering-bridge；task-messages；runtime-output-format；compiled-check.json；非真实账号 |
| M201 | M2 | 组合中只有一层宿主壳，各创建者正确解包 | 六种包装顺序通过 | host-envelope；visible-adapters；planning-probe |
| M202 | M2 | 业务同名 response 保留，不误当宿主壳/动作 | 业务同名字段通过 | host-envelope；实际 multi-wrapper-business-response 审计 |
| M203 | M2 | 对象根、$defs/$ref、必填及额外属性约束语义保持 | 已支持的指针/约束通过 | host-envelope；output-format；根定义碰撞/必填/额外属性；锚点引用明确拒绝 |
| M204 | M2 | 聊天、规划、讨论、附件、探查、搜索和中间答复组合完成 | 受控组合调用通过 | planning-cli/vision/probe/web；visible-output；native-file-m3；审计原始 wire |
| M205 | M2 | 多种包装/动作次序及越权控制拒绝均有覆盖 | 动作次序/原权限控制用例通过 | host-envelope；task-messages；chat-native-tools；未扩大执行授权 |
| M301 | M3 | 未变字段逐项去重，变化/清空/撤销明确传递 | 增量及明确清除通过 | runtime-session；native-context-delta；revoke-clear 实际载荷 |
| M302 | M3 | 当前输入、阶段、活动目标、允许控制、审批/授权不误省略 | 当前输入/允许控制保留通过 | runtime-session；task-messages；API 对照逐字相等 |
| M303 | M3 | inspection/file 结果追加、修改、同内容新请求正确 | 追加/修改/新输入通过 | runtime-session；inspection 与 native_file_context.results |
| M304 | M3 | 结果缩短/清空、失败重试、新输入/线程/批次不残留旧状态 | 缩短/清空/重试/换线程通过 | runtime-session；实际 failed-change / retry-change / rotated-thread 审计 |
| M305 | M3 | 当前任务原文引用可读，范围、归属和预算限制有效 | 当前总控原文与权限通过 | current-memory-read；tool-audit-projection；当前工具索引最多10条 |
| M306 | M3 | 工具投影保留状态、错误、ID、单位/精度、0/null 及省略量 | 合成事实及省略量通过 | tool-audit-projection；保留原始数值片段、状态和引用；不改保存正文 |
| M307 | M3 | 已截断旧记录仅承诺已保存部分，工具区含索引的预算有界 | 预算/已保存片段边界通过 | tool-audit-projection；saved_fragment_only / original_total_length=null；3,200/18,000 |
| M401 | M4 | 原生与文本入口相同规则复用路径、更新不覆写在用文件 | 本机两入口及规则更新通过 | prompt-slimming；agy-reasoner；agy-rule-cache |
| M402 | M4 | 并发创建/引用、结束/异常/取消及崩溃清理正确 | 本机生命周期通过；远端崩溃回收保留限制 | agy-rule-cache；compiled-check；未知远端租约不按年龄删除 |
| M403 | M4 | 宿主所有权、真实路径、读取目录及拒绝工具策略保持 | 本机所有权/真实路径/拒绝策略通过 | agy-rule-cache；chat-native-tools；planning-vision；只授予具体规则版本目录 |
| M404 | M4 | 规则切换、角色/Schema 更新与原线程背景一致 | 角色/Schema/线程背景用例通过 | prompt-slimming；runtime-session；本次身份前缀保留 |
| M405 | M4 | 本机和既有 Docker 原生入口分别验证，文本 Docker 如实保留不支持 | Docker 仅受控协议；实机未验证 | output-format-environment；无 docker 入口；文本 Docker 仍明确拒绝 |
| A01 | 审计 | 分项 UTF-8/UTF-16 与实际发送总量可复算，包含解析后 Skill | 可重组的字节/字符审计通过 | payload-baseline-v3.json；payload-final-v3.json；payload-audit.json |
| A02 | 审计 | 首次/续聊/换线程/变化撤销/失败/包装/API 同条件对照完整 | 所有命名场景已采集；范围限制单列 | payload-audit-report.md；多包装基线失败不计算降幅；API 不是账号验收 |
| C01 | 构建 | 显式 CLUSTER_BUILD_DIR、源码与构建一致、正式目录未写入 | 隔离构建通过 | .cache/candidates/native-context-envelope-2026-12-10-attempt2/build-evidence.json；CLUSTER_BUILD_DIR 显式设置 |
| C02 | 构建 | 构建前来源捕获、封存后树校验、来源变化拒绝通过 | 构建前来源/封存/独立校验通过 | .cache/candidates/native-context-envelope-2026-12-10-attempt2/baseline/source-app-before-build.json；release.json；独立 compiled 校验 |
| C03 | 构建 | 候选宿主/UI/worker 与 lib 插件/声明产物可核对 | 100 个 app 文件、20 个插件文件通过 | .cache/candidates/native-context-envelope-2026-12-10-attempt2/build-evidence.json；lib/index.d.ts；未安装/未加载 |
| R01 | 独立复验 | 全面审查 M1–M4 并独立重跑最终类型检查、全量测试 | 独立类型检查通过；全量未通过 | checks/independent-typecheck.exit=0；independent-full.json：2,646通过 / 68失败 / 18运行错误 |
| R02 | 独立复验 | 交叉核对编译产物、审计原始数据、文档和隔离边界 | 编译/来源/载荷已复验；整体门槛未通过 | checks/independent-compiled.log；最终 independent-review.json；文档专项检查另列 |

矩阵的“离线通过”仅指所列用例。阶段出口仍受全量检查及环境限制约束，不能合并成真实账号、正式加载或完整业务验收通过。

## 4. 实际检查与运行时范围

所有 pnpm 命令实际入口为 `node .cache/corepack/v1/pnpm/11.7.0/bin/pnpm.cjs --config.verify-deps-before-run=false`。版本实测 Node **v24.16.0**、pnpm **11.7.0**，没有自动联网安装。

| 检查 | 命令/结果 | 证据 |
| --- | --- | --- |
| M0 | 相关测试114/114；typecheck退出0 | checks/m0-tests-offline.log；m0-typecheck.exit |
| 新复现 | M1首次8失败；M2首次7失败；M3增量/原文3失败；工具区3,227,905字符超预算；M4两入口2失败；原件未决确认/继承Docker各有失败 | checks/*red.log；完整重现输出保留 |
| 相关最终子集 | 33文件492项，全部通过；从同一全量运行提取，不重复累计 | checks/relevant-tests-summary.json |
| 独立补充边界 | 6/6：附件父调用失败/取消/错线程；新配置后的晚到确认；PDF文字/图像独立消费；旧6000分片重开及缺片 | checks/additional-boundaries.json；fixtures/additional-boundaries.mjs |
| 最终类型检查 | pnpm typecheck，退出0 | checks/final-typecheck-3.exit |
| 最终全量 | pnpm test --maxWorkers=4；157文件、2646通过/68失败、18运行错误；退出1 | checks/final-full-2.json / .log / .exit |
| 独立类型检查 | pnpm typecheck，退出0 | checks/independent-typecheck.exit |
| 独立全量 | 同命令；157文件、2646通过/68失败、18运行错误；退出1 | checks/independent-full.json / .log / .exit |
| 独立编译复验 | 100个JS语法检查；执行实际编译的外壳和租约函数；来源/候选树一致，退出0；没有启动宿主 | checks/independent-compiled.log；候选 compiled-check.json |
| 文档专项 | 实际最后检查见 checks/final-docs.log 和 final-docs.exit | 本表不替代最终命令结果 |

Codex、AGY原生/文本、Claude和DSH分别运行其现有受控进程/协议用例；DSH IPC 使用受控子进程边界，未调用真实DSH账号。provider_api/local_api 的公共逻辑逐字保持输入，并有 provider HTTP 夹具；runtime-tools 中既有凭据脱敏用例仍失败，不能宣称全部API工具链验收通过。Docker受控规则操作保留所选环境；本机找不到docker入口，未运行实际容器。没有为了通过而改用宿主身份。

剩余全量失败集中于 Windows 缺少 sh/sleep/env、符号链接/Unix权限语义、已有UI/文档注释/依赖环断言，以及 Skill、文件观察、QQ附件、工具脱敏、通信/交付和旧续聊断言。逐项名称和错误保留在全量JSON，未删除、跳过或放宽断言来消除这些失败。涉及本功能的完整流仍留待验收，其他范围没有顺手重写。

## 5. 离线载荷审计

`payload-audit.json` 与 `payload-audit-report.md` 汇总 `payload-baseline-v3.json`（18调用）和 `payload-final-v3.json`（21调用）。同一合成样本哈希、源码/脚本/夹具哈希和完整 wire 文件均保存。各类别严格重组实际发送串，包含 JSON 字段、转义和换行；解析后的共享Skill独立计数。

| 场景 | M0 UTF-8 bytes / UTF-16 length | 最终 UTF-8 bytes / UTF-16 length |
| --- | --- | --- |
| 首次 | 82,192 / 38,060 | 28,367 / 17,727 |
| 同线程 | 16,281 / 11,345 | 5,801 / 4,895 |
| 单字段变化 | 19,361 / 12,409 | 5,850 / 4,928 |
| 撤销/清空 | 10,394 / 6,458 | 7,823 / 5,717 |
| 换线程/旧工具 | 82,198 / 38,066 | 28,373 / 17,733 |

多包装基线失败与最终成功的调用数量不同，不计算降幅。刻意失败与重试分开。两类API的输入逐字保持，6单位发送差异来自隔离目录名等协议元数据。实际审计传输是Codex受控stdio，不能替代API/其他运行时账号验收。没有推算Token、费用或缓存命中。

工具预算由合成长输出、多记录和索引溢出用例固定为单条3,200、总区18,000个UTF-16单元；总区包括摘要、索引和续读对象。只承诺保存片段可查，原始总长未知为null。每页原文不超过原有24,000序列化字符预算，当前工具索引每页最多10条。

## 6. 构建、来源与独立复验

最终候选：`.cache/candidates/native-context-envelope-2026-12-10-attempt2/app/`。插件产物：`superagent/lib/`。`local:build`、编译复验和 `pnpm build` 均退出0；app含100个文件，lib含20个文件并包含声明。

构建前只读捕获正式app完整树至候选 `baseline/source-app-before-build.json`，并保存源码/测试/配置/脚本输入清单 `baseline/build-source-files.json`。显式环境变量 `CLUSTER_BUILD_DIR=.cache/candidates/native-context-envelope-2026-12-10-attempt2/app`。封存后 `release.json` SHA-256：`7748d1d0d8ee82b82f5d5625e17a625b3d453227f013a3d1278ddd7b9439f680`。独立复验再次核对正式来源与候选完整树，未重捕来源给旧候选补签。

首轮主证据目录中的app构建成功，但复验器错误假设所有函数在local-host.js而失败；修正为检查共享chunk后，编译函数可执行。首轮目录和失败日志保留，没有复用或重新封存。attempt2在新目录重新捕获来源、构建和封存；其build-evidence.json记录全部命令/退出码。上述离线阶段没有修改正式app、生产SQLite或重载4178；后续授权加载另记第9节，插件未安装。

## 7. 本轮实际新增/修改文件

以下按M0内容哈希比较，包含原本未跟踪的源文件；不是当前所有Git差异。前后完整SHA-256和大小见 `workspace-changes.json`。外层开发文档的预修改哈希明确缺失。编译产物树另见候选build-evidence.json，临时证据不混入源码文件计数。

| 文件 | 本轮动作 |
| --- | --- |
| `../开发文档.md` | 修改；预修改哈希缺失 |
| `docs/007-architecture.md` | 修改 |
| `docs/acceptance-native-context-envelope-2026-12-10.md` | 修改 |
| `docs/handoff-native-context-envelope-2026-12-10.md` | 修改 |
| `docs/native-context-envelope-fix-plan-2026-12-07.md` | 修改 |
| `docs/prompt-size-audit-2026-12-03.md` | 修改 |
| `scripts/audit-native-context-envelope.mjs` | 新增 |
| `scripts/prepare-native-context-envelope.mjs` | 新增 |
| `scripts/verify-native-context-envelope.mjs` | 新增 |
| `src/cluster/attachment-context.ts` | 修改 |
| `src/cluster/attachment-model.ts` | 修改 |
| `src/cluster/attachments.ts` | 修改 |
| `src/cluster/conversations.ts` | 修改 |
| `src/cluster/history.ts` | 修改 |
| `src/cluster/master-readonly.ts` | 修改 |
| `src/cluster/memory-store.ts` | 修改 |
| `src/cluster/native-context-delta.ts` | 新增 |
| `src/cluster/native-file-context.ts` | 修改 |
| `src/cluster/orchestrator.ts` | 修改 |
| `src/cluster/runtime-session.ts` | 修改 |
| `src/cluster/tool-audit-projection.ts` | 新增 |
| `src/executor/adapters/agy-native.ts` | 修改 |
| `src/executor/adapters/agy-reasoner.ts` | 修改 |
| `src/executor/adapters/agy-rule-cache.ts` | 新增 |
| `src/executor/adapters/codex-reasoner.ts` | 修改 |
| `src/executor/adapters/dsh-reasoner.ts` | 修改 |
| `src/executor/adapters/dsh-worker.ts` | 修改 |
| `src/executor/adapters/host-envelope.ts` | 新增 |
| `src/executor/adapters/native-session.ts` | 修改 |
| `src/executor/adapters/output-format.ts` | 修改 |
| `src/executor/adapters/single-agent.ts` | 修改 |
| `src/executor/adapters/visible-output.ts` | 修改 |
| `src/executor/dispatcher.ts` | 修改 |
| `tests/agy-reasoner.spec.ts` | 修改 |
| `tests/agy-rule-cache.spec.ts` | 新增 |
| `tests/chat-native-tools.spec.ts` | 修改 |
| `tests/cluster-history.spec.ts` | 修改 |
| `tests/current-memory-read.spec.ts` | 新增 |
| `tests/dsh-steering-bridge.spec.ts` | 修改 |
| `tests/fixtures/agy-server.mjs` | 修改 |
| `tests/fixtures/agy-vision-server.mjs` | 修改 |
| `tests/fixtures/native-context-audit-server.mjs` | 新增 |
| `tests/fixtures/output-format-server.mjs` | 修改 |
| `tests/host-envelope.spec.ts` | 新增 |
| `tests/native-file-delivery.spec.ts` | 新增 |
| `tests/native-legacy-history.spec.ts` | 新增 |
| `tests/output-format-environment.spec.ts` | 修改 |
| `tests/planning-probe.spec.ts` | 修改 |
| `tests/planning-vision.spec.ts` | 修改 |
| `tests/prompt-slimming.spec.ts` | 修改 |
| `tests/runtime-session.spec.ts` | 修改 |
| `tests/task-messages.spec.ts` | 修改 |
| `tests/tool-audit-projection.spec.ts` | 新增 |
| `tests/visible-adapters.spec.ts` | 修改 |

## 8. 尚未完成或未验证

1. **全量验收未通过**：两轮最终检查均68失败、18运行错误；通信、交付、Skill/文件/QQ等既有完整流失败仍存在。不能标记M1–M4整体完成。
2. 历史M1的28文件清单无法逐项还原；外层开发文档没有预修改字节哈希。均保留证据限制，未事后冒充。
3. Docker实机未验证；未知远端崩溃租约没有可靠的宿主存活证明，继续保守保留。AGY文本Docker入口仍明确不支持，本次身份前缀未移除。
4. 真实账号/模型和服务端usage/cache仍未验证，插件未安装。用户后续授权的4178加载已完成，见第9节；这不改变离线全量门槛或真实模型验收状态。

因此本轮可交付的是已实现并有证据的本地源码、隔离候选和插件产物；**没有把未通过门槛写成后续开发已全部完成**。

## 9. 用户后续授权的正式本地加载

用户明确要求“加载到本地服务”后，重新核实原候选的来源绑定、4178监听器归属和空闲状态。新增加载阶段 `native-context-envelope`，复用原加载器的在线备份、二次guard、差异安装、数据保持和实际资源校验；加载保护测试14/14通过。

- 香港时间 **2026-12-10 23:53:17** 完成加载；**23:54:33** 独立只读复验通过。监听为 `127.0.0.1:4178`，项目宿主PID **2860**；主页和对话API均HTTP 200，实际UI哈希匹配。
- 原attempt2父候选仍为100文件，清单哈希 `7748d1d0d8ee82b82f5d5625e17a625b3d453227f013a3d1278ddd7b9439f680` 未改变。部署包在新目录 `.cache/input-output-upgrade/native-context-envelope/app/` 派生，保留正式来源中1个旧不可变chunk，共101文件，没有重封原候选。部署清单SHA-256为 `ad72d35e337d58101dab31a952321e70c187c431821a6f7319b6ca44e5b79e2b`。
- 实际差异为 `local-host.js`、`dsh-worker.js`、`dsh-reasoner-DQyMrCxp.js`；旧 `dsh-reasoner-DXQ_COkG.js` 按原字节保留。正式app完整101文件与部署清单一致。
- 在线备份：`.cache/input-output-upgrade/native-context-envelope-backup-1796917987766/`，包含原app和SQLite。20张表中19张非KV表逐字节摘要保持；原 **2,221条KV** 全部保持，仅新增 **1条** 经归属/修订校验的 `master-chat-memory-index` 派生索引。密钥文件哈希保持，没有手动编辑生产数据库。
- 独立加载证据：`.cache/candidates/native-context-envelope-2026-12-10-attempt2/load/independent-loaded.json`；加载器结果：`.cache/input-output-upgrade/native-context-envelope-loaded.json`；原候选与部署包关系见部署目录 `prepared.json` / `release.json`。本次操作文件前后哈希另存 `load/load-changes.json`，不改写此前离线54文件的历史清单。
- 未调用模型、未发送测试消息、未重放用户任务。既有68项失败、18个运行错误、Docker和真实账号未验收等限制继续保留；**正式加载成功不等于完整功能验收通过**。
