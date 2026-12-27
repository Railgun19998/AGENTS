# 辅助模型系统开发与离线验收

2026-12-26，AGENTS 独立工作台。开发和模拟验收使用隔离环境。未部署模型服务器、建立 SSH 隧道或使用真实账号做推理验收。

## 从哪里接入

1. 在 **Agents → 添加本地模型接口** 中填写你实际提供的 API 基础地址和模型 ID。基础地址应包含服务要求的版本前缀。若该服务要求认证，在原有接入编辑器中保存密钥，沿用项目的运行时密钥管理。辅助设置只引用已有接口。
2. 确认 AGENTS 宿主能直连该地址。模型目录读取相对于基础地址的 `GET /models`，推理使用 `POST /chat/completions`。目录未列出模型时，可使用接口已经配置的默认模型。检查连接会产生一次真实调用，须待服务器可用并确认允许后进行。
3. 在 **设置 → 辅助模型** 选默认接口及具体模型。四项开关分别配置。接口声明了关闭思考的档位时，可为翻译、标题选择关闭。无能力声明时保持“模型默认”。保存前核对实际发送目标，尤其是跟随总控和指定云端模型的选项。
4. 初次接入建议从并发 2、禁止回退开始。在独立测试项目用合成内容验证一条翻译、一个标题、任务抽取及项目合并。再检查用量、时延、长输入和停止请求的行为。服务端负责常驻模型、并行槽、KV 与前缀缓存和显存分配。
5. 如需撤回接管，在辅助设置中关闭对应开关并保存。后续工作沿用旧处理路径，已成功的历史译文保持可读。切换或回退应用版本前应按现有空闲检查、备份和构建清单流程操作，前端、宿主和 worker 须来自同一构建。无需为本功能手工改表、清空数据库或重放历史。

## 架构和配置

`src/cluster/auxiliary.ts` 按 Store 提供一个服务。Orchestrator 初始化时绑定现有 ClusterSettings，关闭时撤销队列并等待运行中的调用清理。四个入口共享模型解析、容量检查、调度、传输、超时、校验、统计及失败处理。不登记新 Agent、工作项或执行授权，不使用业务执行池的租约。原生工作项的权限、上下文、压缩、审批、恢复、交付和独立验收维持原流程。

| 设置或接口 | 行为 |
| --- | --- |
| `GET /orchestrator/api/auxiliary-settings` | 返回设置、版本及当前可得的告警。告警包含配置失效、能力不匹配、上次连接检查失败或最近接口异常。读取状态本身不做推理。 |
| `PUT /orchestrator/api/auxiliary-settings` | 完整提交配置及 `expected_version`，沿用管理命令身份和幂等键。并发修改时拒绝过期版本。只接受白名单字段。 |
| `default_model` | 可选的 `{ runtime, model }`，未配置时跟随默认的功能不接管。允许同一个接口选择不同模型。 |
| `features.translation / title / task_memory / project_memory` | 各自有 `enabled`、`source`、`target?`、`reasoning_effort`。旧库四项初始开启、跟随默认，默认模型为空，因此不会自动发送请求。 |
| `source` | `default` 使用默认辅助模型。 `master` 使用总控所选模型、接口默认值或目录默认值，原生 CLI 可交由运行时决定。 `custom` 必须指定接口和模型。显式选择总控仍使用辅助提示、调度和单独计量。 |
| `reasoning_effort` | 空字符串表示模型默认，API 省略该参数。非空值须有当前接口和模型目录声明。不会推定所有模型都能关思考。 |
| `applicable_models`、`target_language` | 仅接收 AGY 的公开思考摘要。保留旧型号列表的读写兼容，列表不再决定翻译来源。语言可选简体中文、繁體中文、日本語、한국어，默认简体中文。 |
| `max_concurrency` | 整数 1 至 16，默认 2。所有功能和接口共享这个上限。 |
| `allow_cloud_fallback`、`fallback_model` | 默认关闭。开启时须明确指定回退接口与模型，界面提示内容可能转发至其他服务。回退使用目标模型的默认思考档位。直接选定云端模型或跟随云端总控本身就会让相应数据到达该服务。 |

`src/client/auxiliary-settings.tsx` 在设置中复用主题、表单、模型目录和选择器，状态与操作就近呈现。沿用 [Ant Design X 设计原则](https://x.ant.design/docs/spec/introduce-cn/) 和 [ThoughtChain 交互](https://x.ant.design/components/thought-chain-cn/)，保留既有步骤、折叠、运行反馈和详情弹窗。未引入或升级 UI 框架。接口目录加载失败可重试，已保存的目标不会因目录短暂不可读被清空。旧接口返回残缺配置时只在此卡片提示错误。

### 持久化及边界

- 沿用 SQLite Store 的 KV 和原有 JSON 记录，无表迁移或历史回填。`cluster-auxiliary-settings` 单独版本化，修改辅助选择不会改写普通配置版本或使待确认会议计划失效。`warnings` 为读取时的状态。
- `progress-translation:<id>` 记录显示结果及访问范围，`auxiliary-cache:<范围摘要>:<请求摘要>` 保存已校验的译文，`auxiliary-usage:<摘要>` 保存统计。请求摘要不含密钥明文。原始进度只多一个可选 `translation_id`。删除范围时清理相关缓存，迟到写入重新校验所有者、项目、来源及取消状态。
- 普通聊天增加可选 `auxiliary_title` 和消息 `title_mode`，沿用 `custom_title`。任务摘要可标记 `auxiliary`，项目回顾可带 `segment_hash`，手动整理可通过 `initial_compaction_id` 关联先行任务批次。没有原生线程时不伪造线程号。
- 浏览器只访问原有管理 API。接入详情、密钥读取、请求构造均由后端负责。辅助模型不接收完整总控提示、角色、agent.md、Skills、自定义 Prompt、工具定义、授权、审批协议或额外会话历史。不从隐藏或加密字段获取思考。辅助输出不会再次触发进度或翻译。
- 兼容接口以固定系统指令加当前用户资料两条消息发送，禁用流式，记忆附结构要求。只接受正常结束的文本，拒绝工具调用、拒答、截断、空结果及异常格式。错误提示取自宿主，禁止回显认证头、原始错误体或完整请求。
- 原生适配复用现有纯文本路径，辅助调用只传专用指令和目标结构，不恢复业务线程。Codex 使用临时线程，AGY 仅允许内部 finish，Claude 禁用会话持久化并校验启动工具集，DSH 使用无业务会话的文本分支。兼容接口和 DSH 显式传出输出上限，其他 CLI 仅作容量预留并由 CLI 执行自己的生成限制。协议桩验证不能替代实际安装版本的验收。

## 请求内容与生命周期

| 功能 | 限定输入 | 输出上限预算 | 单次超时 |
| --- | --- | ---: | ---: |
| P0 思考摘要翻译 | 固定翻译指令与本次可见、完整、脱敏的技术段落 | 2,048 | 12 秒 |
| P1 会话标题生成 | 普通会话首条有效正文，或新会议首条正文、总控议题。脱敏后最多 2,000 个 UTF-16 代码单元 | 128 | 20 秒 |
| P2 任务记忆整理 | 本批新增原文、必要出处与当前分段已有条目 | 8,192 | 120 秒 |
| P3 项目记忆整理 | 变化的任务摘要段与合并需要的旧项目条目 | 8,192 | 120 秒 |

表内 Token 上限属于应用请求预算。若目录报告最大输出或上下文，实际预留取上述值、最大输出和上下文三分之一向下取整的最小值。兼容目录可读取 `context_window`、`context_length`、`max_context_length`、`meta.n_ctx` 和 `max_output_tokens`。未报告的容量保持未知。

输入计入提示和结构开销。估值为 ASCII 字节数除以 3 加非 ASCII 的 UTF-8 字节数除以 2，再乘 1.15 向上取整并加 32。分别限制翻译、标题和两项记忆的估计输入为 8,192、4,096、64,000 Token。已知窗口时还要满足输入估值加输出预算不超窗。估算可能偏离实际分词，不能用于计费或保证每个并行槽的有效上下文。无容量声明时仅执行应用预算及原有批次限制，超出服务真实窗口仍可能被拒绝。

`auxiliary-scheduler.ts` 按 P0 至 P3 排队。同级按入队顺序，两个记忆阶段合计最多一路。并发大于 1 时非翻译最多占用总量减一，并发为 1 时所有类型共用单槽。可运行请求被跳过 8 次后优先按先后顺序执行。已开始的请求不被抢占。取消移除排队项并向传输传播停止信号。总期限含排队和退避，为单次期限的三倍。

连接异常、超时、HTTP 408、429 或 5xx 按临时失败处理。每个目标翻译及标题最多再试一次，记忆最多再试两次。连续临时故障由 400ms 起指数退避，最长 60 秒。超时和非临时接口错误冷却 10 秒，冷却剩余超过 3 秒时不在原调用继续等。传输故障按接口隔离，模型侧 HTTP 拒绝可独立记录。仅临时故障可尝试已明确授权且可用的另一目标。配置错误、认证拒绝、内容拒答、结构错、取消及失效来源均不得引发回退。服务状态在进程内维护，后续成功调用清除对应故障。

### 从公开思考摘要到时间线

1. `src/cluster/conversations.ts`、`orchestrator.ts`、`consultations.ts` 和 `src/executor/dispatcher.ts` 在总控聊天、规划、任务讨论、临时协作及正式工作项开始时绑定来源和授权范围。只接收 `antigravity_cli` 返回的公开思考摘要，AGY 使用何种型号均适用。翻译由辅助设置选择的目标模型执行。已经开始的工作保留原路由。
2. `progress-broadcast.ts` 只允许公开 `thinking` 进入分支。在内存合并增量，750ms 时只取稳定的完整句或段，保留未完单词、跨片凭据及围栏。消息或线程切换、步骤切换、工具开始、明确完成或关闭时冲洗剩余文本。先整体脱敏，再限制展示长度。普通播报、原生消息、回复、日志、工具、审批及未获展示的事件均不作为翻译输入。
3. `translation.ts` 跳过截断文本、纯中文和只含技术名的中文。中英混合段落有英文短语时可处理。围栏与缩进代码只在本地拼回。单事件若需翻译的分段超过 8 段，保留原文。生产播报仍执行每轮 40 条、48,000 个字符单位、单条 8,000 的既有限制。
4. 原事件同步占位，原文不变。只有事件已记录、工作有效才异步提交。缓存按所有者、项目、任务或会话及 Agent 隔离，再计入原文、目标语言、提示版本、接口 ID、地址、配置版本、模型、思考强度和输出预算。同键请求共享传输，各自可取消。最后一个等待者退出时中止共享调用。未知原生型号时不写可复用的内容缓存。
5. 校验目标文字、长度、重复原文、异常前缀、内联代码、URL、版本、部分路径、数字和常用计量单位。实际译文质量仍需真人或真实模型样本核对。失败或取消不写成功结果。读取 `GET progress-translations?ids=...` 时重验访问范围。缺少键表示仍在处理，字符串表示成功，null 表示回到原文。重启后中断的请求不自动重发。
6. `conversation-feed.ts` 和 `agents.tsx` 在原位置等候，等待期间保留动画，译文乱序到达时只更新对应行。点击后原弹窗显示脱敏原文。读取连续出错三次则在本次页面展示原文。历史页面无链接就不查询，有链接也只读结果。译文不进入任务事件正文、主模型输入、长期记忆、验收、交付或外部通知。

### 普通会话标题

`auxiliary-title.ts` 在首次有效消息入队事务内标记 `claimed`，先保存最多 80 个 UTF-16 代码单元的临时标题。事务提交后才开始请求，首页列表和总控回复不等待。纯附件、默认图片提示、QQ 附件占位及无有效文字消息先标记 `waiting`，等第一条有效文字。不传文件、附件失败清单或历史消息。失败保留临时标题，打开旧会话不会补发。

`conversations.ts` 在接管消息上省去总控标题要求。兼容旧版携标题的回复及拒权回执，依然校验回复结构。等待期间关闭接管则在有效正文到达时恢复原总控协议。自动标题变化不改会议审核来源。用户在 `workspace.tsx` 重命名经 `PUT conversations/:id/title` 写入 `custom_title`。回写前再次检查所有者、项目、会话、原消息状态、临时标题、人工命名及正式任务关联，晚到结果不能覆盖新的决定。正式计划标题、工作项名称和计划生成沿用原职责。

### 会议室标题

新建会议沿用“会话标题生成”的开关、模型、用量统计和失败处理。手动新建只提交开场正文，总控邀请（含独立复核）只提交议题，排除另附的关注点、附件和历史讨论。只有附件占位或无有效文字时不请求。关闭或未配置时沿用原来的截取标题。

`meetings.ts` 在新建事务中保存临时标题，提交后异步生成。失败保留截取内容，重放创建命令、复用已有会议、追加消息、查看历史和服务重启都不另发请求。`auxiliary-title.ts` 核对项目归属、首条记录、关联来源、当前议题和临时标题，只在最新会议记录上替换 `title`，不改版本、排序时间或发言队列。发言与定稿保存时保留最新标题。另起议题、归档、移交或删除会取消尚未完成的旧请求。正式计划标题和审批摘要独立管理。

### 两阶段记忆

`memory-routing.ts` 在每次作业启动时分别解析两个阶段，支持同一接口不同模型、不同接口及单阶段接管。沿用原空闲策略，按分钟筛选空闲至少 6 小时的候选。任务最低 120 字符、符合条件的项目普通聊天最低 5,000 字符，同项目每批最多 16 个来源。不会因安装本功能立即重跑历史任务。自动调度依据该阶段实际接口的状态和已有额度快照，剩余低于 25% 且未重置时暂缓，未报告保持未知。独立本地任务抽取可以先完成，若后续总控合并受额度保护，则保留摘要，待条件满足后继续。

- [任务记忆](task-memory.md) 仍按原有来源、游标和摘要版本分批。辅助路径在构造提示和结构后再次检查容量，按完整记录缩小批次。单条无法容纳时拒绝该批，原始记录及旧版本可追溯。手动交接仍使用原总控路径。
- [项目长期记忆](project-memory.md) 依据摘要段标记选择新增或变化的内容，按来源、主题及约束选择必要旧项，未发送的有效旧项由宿主保留。输入过大时按段或条目分批，不发送项目全部原始聊天。全部窗口通过后才提交完整新版本。
- 记忆提示要求保留明确要求、偏好、决策依据、失败和修复、证据、参数和单位、待办以及替代关系，区分计划与完成、已验与待验、建议与要求、零与未知。结构、来源归属及提交版本由宿主校验。异常输出不放宽门槛，失败后可按原入口重试。合并失败后可以复用已保存的任务摘要，避免重复提取。

## 用量口径

`auxiliary-usage.ts` 按功能、实际路由接口 ID 和请求模型 ID 累计，包含重试或回退的真实调用。无明确原生型号时显示接口默认且型号未报告。不会推断服务端模型别名背后的具体权重。现有 `GET token-usage` 和用量弹窗单列“辅助模型 · 累计”，不计入主 Agent 或普通模型的汇总。

- `calls / successes / failures / duration_ms` 统计实际发起、通过校验、失败、累计调用耗时。排队、预算拦截及缓存读取不算模型请求。结构通过后若业务版本发生竞争，宿主仍可拒绝发布。
- `input_tokens / output_tokens / cached_input_tokens` 只累加有效回执。模型缓存命中 Token 是输入明细，不额外加入总量。未报告保持 null，真实 0 保留。部分报告的累计配合 `unreported_calls`、`unreported_cache_calls` 阅读。
- `cache_hits` 表示命中既有译文缓存的次数，不计模型 Token。同一传输的等待者不重复计费，历史事件显示查询也不计入模型调用。

## 离线验收清单

测试使用临时 SQLite、随机回环端口、合成文本及可控模型。测试替身在内存中保存真实收到的请求体并逐项断言。浏览器脚本将已校验清单的构建前端交给真实 Edge，管理请求由隔离宿主处理。更新和账号查询使用离线数据，模拟子进程代替真实 CLI。浏览器报告只含合成数据和布局证据。

以下测试文件均在 `tests/`，脚本在 `scripts/`。每行对应需求中的验收序号。

| 项 | 主要证据 | 通过条件 |
| ---: | --- | --- |
| 1 | auxiliary.spec.ts、auxiliary-settings.spec.tsx | 旧库无调用，保存、重开库、版本冲突、配置残缺可重试 |
| 2 | auxiliary.spec.ts、auxiliary-memory.spec.ts | 默认、跟随总控、单项指定，同接口不同模型和跨接口均按配置解析 |
| 3 | auxiliary-translation.spec.ts | 按来源运行时识别，兼容旧设置，变更设置不影响在途工作 |
| 4 | auxiliary-translation.spec.ts、verify-auxiliary-translation-ui.mjs | 总控和子成员使用 AGY 时均可翻译公开英文思考摘要 |
| 5 | auxiliary-translation.spec.ts | AGY 切换型号仍可翻译，其他运行时不触发 |
| 6 | auxiliary-translation.spec.ts | 短暂停顿、跨片凭据、工具与消息切换、无 completed 的尾段 |
| 7 | auxiliary-translation.spec.ts、auxiliary.spec.ts | 英文、中英混合、中文、缩进及围栏代码、非法输出和数值单位 |
| 8 | auxiliary-translation-ui.spec.tsx、翻译浏览器脚本 | 等待动画、英文零闪现、点击查看原文、失败原文 |
| 9 | auxiliary-translation.spec.ts、翻译浏览器脚本 | 双工作项、临时协作、逆序返回和来源隔离 |
| 10 | auxiliary-translation.spec.ts、auxiliary.spec.ts | 相同请求合并、单独取消、跨用户拒读、重启命中、刷新不重发 |
| 11 | auxiliary-translation.spec.ts | 同一次工作真实发出 100 个请求，逐一核对 100 个唯一编号、固定前缀、每次仅两条消息、无工具、输入长度恒定、回执编号逐一对应。仅夹具将单轮条数放宽到 100 |
| 12 | auxiliary-translation.spec.ts、auxiliary-native.spec.ts | 回读任务、事件、上下文、记忆、验收和通知无译文，私有字段不递归 |
| 13 | auxiliary.spec.ts、meeting-titles.spec.ts、meetings-ui.spec.tsx、设置浏览器脚本 | 一次认领、临时标题、附件占位、手动改名、删除或转任务、总控先返回。新会议两种入口、发言与定稿并发、迟到更新及各处标题刷新 |
| 14 | auxiliary-memory.spec.ts | 分别抓取任务抽取和项目合并的请求体及模型 ID |
| 15 | auxiliary-memory.spec.ts | 无关低额度不挡本地，混合路由按阶段挂起、恢复且复用已有摘要 |
| 16 | auxiliary-memory.spec.ts | 越界引用、错误结构、超窗拆批、版本冲突、旧约束保留及失败恢复 |
| 17 | auxiliary.spec.ts、auxiliary-translation.spec.ts | 离线、超时、取消、迟到、恢复、503 显式回退、403 冷却期间仍不回退 |
| 18 | auxiliary.spec.ts | 并发 1 和多槽、实时预留、记忆互斥、排队公平性、关闭撤销 |
| 19 | auxiliary.spec.ts、auxiliary-memory.spec.ts、全量回归 | 关闭恢复旧标题和记忆调用，原生权限、会议、任务、恢复及验收回归 |
| 20 | auxiliary.spec.ts、auxiliary-settings.spec.tsx、auxiliary-native.spec.ts | 有效零值、未知值、部分报告、缓存次数与缓存 Token 分离、真实路由归属 |
| 21 | verify-auxiliary-settings-ui.mjs、verify-auxiliary-translation-ui.mjs | Edge 深浅主题、键盘和弹窗、窄屏、目录故障恢复、保存刷新、时间线与原文 |
| 22 | TypeScript、tsdown、Vitest | 类型、隔离工作台、插件与声明、架构表和全项目离线回归 |

### 复现

在 `superagent` 下使用项目现有依赖。以下为 PowerShell 命令，保持独立输出目录。浏览器脚本需要 QA Playwright 与 Edge，可使用 `QA_PLAYWRIGHT` 和 `QA_EDGE` 指定本机路径。构建前确认目标是测试用目录。

```powershell
$env:CLUSTER_BUILD_DIR = '.cache/auxiliary-offline/app'
node node_modules/typescript/bin/tsc --noEmit --pretty false
node node_modules/tsdown/dist/run.mjs --config tsdown.local.config.ts --logLevel warn
node node_modules/tsdown/dist/run.mjs --out-dir .cache/auxiliary-offline/plugin --logLevel warn
node node_modules/vitest/vitest.mjs run tests/auxiliary tests/dsh-roles.spec.ts tests/docs.spec.ts tests/app-update-ui.spec.tsx --maxWorkers=4
node node_modules/vitest/vitest.mjs run --maxWorkers=6 --reporter=dot --reporter=json --outputFile.json=.cache/auxiliary-offline/regression.json
node --experimental-transform-types scripts/verify-auxiliary-host.mjs
node --experimental-transform-types scripts/verify-auxiliary-settings-ui.mjs
node --experimental-transform-types scripts/verify-auxiliary-translation-ui.mjs
```

### 本次记录

- Node 24.16.0、Vitest 4.1.8。类型检查、独立工作台和插件声明构建通过。构建中的动态导入未拆包、CommonJS 格式建议、插件耗时提示及 Node 类型转换实验提示未阻断构建。
- 首轮全量发现设置区域未隔离旧接口的残缺响应、缩进代码判别和架构索引问题。修复后对应 8 文件 78 项通过。DSH 文件另跑 21 项通过。上述复测与下列全量统计有重叠。
- 全量 Vitest 207 文件通过、3 文件跳过，3,691 项通过、34 项跳过、0 失败。其中 6 个辅助专项文件共 61 项通过。跳过项分布在 deployment、environment、live-orchestrator-recovery、live-verify-loop、service-script、sources 六个文件，未计为通过。详见 `.cache/auxiliary-offline/regression.json`。
- 编译宿主禁用外连，随机端口 12906 和 9794 先后使用同一新临时库。每次通过实例 PID、入口路径和数据目录确认身份，逐字节核对 `/local-ui.js`。首次从版本 0、并发 2 保存为版本 1、并发 3，第二个进程读回版本 1、并发 3。两个进程均通过自身空闲停止接口正常退出。记录见 `.cache/auxiliary-offline/smoke-bxl4sg/report.json`。
- Edge 159.0.4402.55。设置页在 1366、390、320px 及深浅主题的六个组合下无横向溢出，卡片宽度分别为 984、360、290px。验证目录离线恢复、声明档位、回退提示与关闭清除、两次保存、刷新、键盘焦点、用量明细及主回复后的手动改名。五次服务调用中一次译文命中，发出四个推理请求，另有一次真实经过会话入口的模拟标题请求。复测等待四个目录就绪后再精确核对标签。
- 同一构建的翻译测试中，两次请求故意逆序返回。两条摘要和中间工具的事件序号保持 14、15、16。主任务先完成，等待时英文闪现 0 次。原文弹窗可查看脱敏原文，折叠与刷新无重复推理。两次浏览器验收页面错误均为 0。
- 本机可复查 `.cache/ui-auxiliary-settings-yuzQa7/evidence.json`、`.cache/auxiliary-offline/ui-BkERbY/report.json` 及各自同目录截图。每次脚本运行生成新目录。上述缓存不属于发布包。

### 尚未验证

- 真实 Qwen4-35B-A3B、UD-Q5_K_M 及 llama.cpp CUDA 组合需由实际服务确认模型 ID、接口、认证、目录字段、模板、停止原因、思考档位以及用量回执。未做 GPU、吞吐量或服务部署结论。
- 用真实分词和并行配置核对两路各 32K 的目标是否达到，特别注意目录可能报告训练窗口、整机上限或根本不报告容量。评估长记忆与翻译并发时的首字和总时延、显存、取消回收、缓存命中及过载恢复。
- 使用获准的脱敏样本检查术语和格式保真、标题准确性、记忆来源与冲突处理。模拟通过只能证明数据流和校验逻辑，无法证明真实模型准确率。未做真实账号推理或现场业务验收。
