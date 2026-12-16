# 本轮提示词修改与规模核算

## 原生续聊实际离线审计（2026-12-10）

后续状态：用户授权后，本次候选已于香港时间23:53加载本地4178，23:54独立只读复验通过；该加载没有执行模型调用，不能作为Token、费用或服务端缓存实测。此前全量测试失败仍保留，加载来源与备份见[验收台账第9节](acceptance-native-context-envelope-2026-12-10.md#9-用户后续授权的正式本地加载)。

[原生续聊修复交接方案](handoff-native-context-envelope-2026-12-10.md)要求的审计已执行。`node --experimental-transform-types scripts/audit-native-context-envelope.mjs` 从实际包装链和受控 Codex App Server stdio 捕获发送值；M0 副本与最终源码使用相同合成样本。原始版本为 `payload-baseline-v3.json`（18 次调用）及 `payload-final-v3.json`（21 次调用）。每次记录源码/样本/脚本/夹具/输入/发送值哈希；Schema、静态说明、记忆、工作项/交付、能力、结果数组、文件上下文、增量契约及解析后的共享 Skill 分项能严格重组完整 JSON 发送串，包含字段、转义和换行，不重复计数。

报告位于 `.cache/candidates/native-context-envelope-2026-12-10/payload-audit.json` 与 `payload-audit-report.md`。以下每格为 **UTF-8 bytes / JS UTF-16 length**，是该合成场景实际完整 stdio 发送量：

| 场景 | M0 基线 | 最终实现 |
| --- | --- | --- |
| 首次输入 | 82,192 / 38,060 | 28,367 / 17,727 |
| 同线程续聊 | 16,281 / 11,345 | 5,801 / 4,895 |
| 单字段变化 | 19,361 / 12,409 | 5,850 / 4,928 |
| 撤销及清空 | 10,394 / 6,458 | 7,823 / 5,717 |
| 换线程及旧工具 | 82,198 / 38,066 | 28,373 / 17,733 |

两类 API 输入逐字保持；其发送总量的 6 单位差异来自隔离目录名字等协议元数据，不是 API 输入裁剪。多包装基线在一次调用后失败，最终四次调用完成，不能把不同成功/失败路径的总量当作降幅。刻意失败和重试单列。审计的实际传输适配器是受控 Codex stdio；API 对照验证公共包装器的原样输入，不能代替 provider HTTP 或真实账号测试。AGY/Claude/DSH 各自的受控协议另见验收台账。

工具审计单条限 3,200、`memory` 与 `memory_context` 共用总区限 18,000 个 UTF-16 单元，预算含摘要、索引和续读说明。保留已保存长度、片段长度和省略量；原始总长度未知时为 null。用户要求、业务报告和 API 载荷不做该投影。阈值由长文本、多记录、索引溢出的合成用例验证；原文入口保留所有者、当前任务、scope、删除状态和 24,000 字符读取预算。

完整检查状态及限制见[验收台账](acceptance-native-context-envelope-2026-12-10.md)。下文保留 12 月 3 日历史样本，不与本轮数字混用。没有本轮 Token、费用或服务端缓存命中结论，也不新增累计 Token 硬限额。

## 后续：按计划选择独立验收（1.85）

2026-12-03 可选验收将 MASTER_PLAN_DELIVERY_INSTRUCTIONS 从 196 缩为 32 个 JavaScript 字符串长度单位，仅保留“根据任务需要决定是否安排独立 verifier，并在计划中体现。”；MASTER_DELIVERY_STATUS_INSTRUCTIONS 从 231 缩为 208。合计减少 187 字符，不加入风险分类清单；验收安排绑定、状态、版本和哈希由宿主执行。数据来自实际旧运行产物与候选常量对照 `.cache/optional-verifier/prepared.json`，不等同于总 Token 或费用变化。以下原有核算保留其当时范围，功能与加载证据见[可选验收](acceptance-optional-verifier-2026-12-03.md)。

核算日期：2026-12-03，香港时间。范围包括附件预算 / 分批、用户可见中间答复、输入归属、恢复读取，以及随后修正的协议标签误解析。气泡和下拉菜单样式不新增模型提示词。

**结论：固定新增部分约千字符，但整次模型上下文没有统一硬上限。** 默认无历史文字会话的宿主可见文本分项合计从 5,735 增至 6,732 字符，增加 997。附件列表多次查询、较长历史和引导交接会带来更大的动态开销，不能概括成“只多几十个 Token”。

本次只做离线测量和只读配置核对，没有为规模核算调用模型，也未修改运行中的业务数据。相关解析 Bug 的真实模型验证单独记录，不混为本次离线测量成本。

同日后续 Codex Schema 兼容修复：尚无 response 封装的 Codex 联合输出增加 object 外壳，序列化 Schema 比原顶层 anyOf 多 97 个 ASCII 字符 / UTF-8 bytes；已有 response 的普通聊天或附件调用不重复包裹。固定协议正文未改。下文原测量保留为先前样本，不能把 97 加到所有场景；离线脚本读取当前包装器，重测时会计入适用调用。真实模型验收成本另见[修复验收](acceptance-codex-schema-2026-12-03.md)。

## 1. 计数口径

- 字符：JavaScript 字符串 length，即 UTF-16 code unit。JSON 字段名、标点、转义、Schema 都计入；另存 UTF-8 字节数。
- 字符数不等于 Token。这里不使用“字符除以 4”替代 AGY / Gemini、Codex、Claude、DSH 和兼容 API 的实际分词与用量回执。
- “宿主可见文本分项合计”是角色指令、context_protocol、输入 JSON、输出 Schema 及本批附件文字之和；不含运行时自身系统提示、原生工具定义、隐藏 / 复用历史、视觉 Token、传输元数据及接入层额外提示。
- 下表是指定合成输入的精确测量，不是所有任务的固定总价或最大值。API 多轮会重发既有 messages；原生会话可能复用、缓存或压缩历史。这些需要分别看实际计费回执。

## 2. 所有新增 / 改写的提示词入口

| 内容 | 当前规模 | 何时进入模型 | 动态部分 |
| --- | ---: | --- | --- |
| 用户可见中间输出协议 | 354 字符 | 经过 TaskSteering.run 的聊天、规划、总控消息和工作项等 | 无；本次 Bug 修复新增其中 20 字符，要求动作帧独立成段 |
| emit_user_message Schema | 579 字符 | 启用中间输出的 Schema 分支 | 包装后的实际 Schema 增量为 592 字符，包含 anyOf 外层 |
| 根 input_id 字段 | UUID 为 36 字符时，输入 JSON 增加 50 字符 | 同上 | 随实际 ID 长度变化 |
| 附件协议 | 344 字符 | 当前有附件，或当前 scope 有历史附件 | 无；没有当前附件且附件库为空时不加 |
| AGY ACP 中间输出提醒 | 48 字符 | 启用中间输出的 AGY ACP prompt | 无；它在接入层，不在前述宿主分项合计内 |
| steer 归属与继续原任务后缀 | 两个 UUID 时 163 字符 | 每条实际投递的引导 | 一般式为 91 + input_id 长度 + parent_input_id 长度，另加用户原文 |
| steer 附件排队提醒 | 固定 51 字符 | 活跃任务收到新附件 | 再加完整的新附件 id / name JSON 清单；当前未按总字符截取 |
| 跨批引导交接说明 | 36 字符 | 已确认接收的引导进入后续批次 | 已接收引导正文及其状态清单；已答复项标注 already_answered |
| 原文字任务收到附件后的继续说明 | 75 字符 | 前一阶段已结束、转入附件安全边界 | attachment_prelude 为前一阶段完整结果，首次交接并非固定 3,000 字符；有 handoff 后删除该字段 |
| 独立中间消息后的继续说明 | 40 字符 | 运行时返回结构化中间动作，由包装器继续 | 已发送消息 ID 列表；不重复附正文 |
| 非 JSON 输入的同类继续说明 | 固定尾句 16 字符 | 上一行的非 JSON 备用路径 | 还带已发送消息标签和 ID JSON 列表 |
| 兼容 API 中间动作后的继续说明 | 48 字符 | 同一个 API 消息 / 工具循环中 | 保留原 messages 和工具历史，不重新启动业务调用 |
| 手动只读恢复指令 | 80 字符 | 用户手动 resume / retry 附件读取 | 原始目标、保存的队列、读取 Schema 和当前批次 |
| handoff Schema 描述 | 41 字符 | 附件输出 Schema | attachment_handoff 的值另限 3,000 字符 |
| 页码 / 原文范围及批次动作 Schema | 见实测 Schema | 附件协议启用时 | 新增 continue_attachments、selections、handoff；移除 8 个 ID / 摘要的 Schema 数量上限 |

旧附件协议为 273 字符，之前同时放在 context_protocol 和 attachment_capability.instruction，规则文字出现两份，共 546 字符。本轮改为单份 344 字符；**这一项规则文字少了 202 字符，但新增能力字段和 Schema 会使整次输入仍然变大**。

当前测量用的简化 title / reply Schema 为 142 字符；加中间动作后为 734；再加附件查询、页段和 handoff 后为 3,128。真实普通聊天的原始业务 Schema 更大，因此不能拿这组简化 Schema 当生产请求总量。

## 3. 升级前后，同条件宿主对照

使用本轮开始前的项目基线和当前代码，均走真实会话组装链路，使用相同默认配置、相同“你好”输入和相同 CSV 内容；模型输出受控，不调用真实模型。

| 场景 | 升级前 | 当前 | 增量 |
| --- | ---: | ---: | ---: |
| 无历史、无附件的首条文字消息 | 5,735 | 6,732 | +997 字符 |
| 同上，增加 1 份 12 字符 CSV | 8,146 | 10,188 | +2,042 字符 |
| 同上，增加 8 份同类小 CSV | 10,967 | 13,583 | +2,616 字符 |

首行的 997 = 中间协议及连接换行 355 + Schema 包装 592 + input_id 字段 50。AGY ACP 在启用该功能时另加 48 字符提醒；其他运行时也有各自原有角色 / 权限 / 最终格式提示，不在这组三项分解中。

真实当前配置的角色基础指令独立测量如下；这些是既有角色内容，本轮未重写，不应算成本轮新增。

| 角色 | 当前基础指令字符数 |
| --- | ---: |
| 总控 | 395 |
| 研究员 | 722 |
| 执行员 | 2,983，含实际绑定的 1 个共享 Skill；不含该 Skill 时为 730 |
| 分析员 | 750 |
| 文档制作 | 758 |
| 验证员 | 771 |
| 汇报员 | 792 |

这里不含当次目标、正式计划 / 任务消息等场景指令、工具定义、附件和历史。已按运行时的共享 Skill 解析逻辑核对，执行员绑定的 Skill 增加 2,253 字符；其余角色当前均无 Skill，所有角色的额外 prompts 均为 0。以后用户修改角色或 Skill 后，本表需重新测量，不能只看内联 skills 数组为空就漏算共享 Skill。

## 4. 附件和历史各场景的实测规模

以下改用固定的最小目标与简化 title / reply Schema，便于单独看包装层和动态内容。**与上一节完整会话链路的口径不同，不能相加，也不能互相替代。** 大文本以 ASCII x 合成；历史 100 份文件的摘要均为 1,000 字符。PDF 使用受控页对象测量消息封装，不代表再次验证 PDF 解析器。

| 场景 | 适配器调用数 | 各次已知文本合计，字符 | 各次图像 / 页图 |
| --- | ---: | --- | --- |
| 无历史附件的纯文字 | 1 | 1,168 | 0 |
| 无中间协议、无附件的基础合同 | 1 | 222 | 0 |
| 1 份小 CSV | 1 | 4,721 | 0 |
| 20 份小 CSV 同批 | 1 | 13,968 | 0 |
| 只有文字，新消息不引用历史 100 份附件 | 1 | 15,256 | 0，历史原文也未重传 |
| 对该历史连续进行 8 次分页列表查询 | 9 | 从 15,256 逐步增至 226,307 | 全部为 0 |
| 4 份各 256 KiB 文本，默认批次预算 | 5 | 5,875 → 271,341 → 271,769 → 272,198 → 272,628 | 全部为 0 |
| 33 张微型图片 | 3 | 13,257 → 19,263 → 19,318 | 0 → 32 → 1 |
| 两份各 20 页的 PDF | 3 | 5,087 → 11,008 → 11,295 | 0 → 20 → 20 |
| 两份 PDF 只比较各自第 3 页 | 2 | 5,087 → 6,454 | 0 → 2 |
| 单文件手动只读恢复 | 1 | 3,784 | 0，未启用用户中间动作分支 |

超过一批的输入先给索引，再按需读取。因此上述四个文本批次是“索引一次 + 读取四次”。工具自身内部的多次模型推理、视觉 Token 和原生历史都不在这列调用 / 字符数字里。

**列表重复查询是当前明显的增长点：** 自动历史索引把每个摘要截为 240 字符，但 list_attachments 返回每页最多 20 条完整索引 / 摘要，单个原始摘要可达 1,000 字符；最近 8 次查询结果会同时留在 attachment_results。仅摘要正文就可能有 160,000 字符，还没算元数据、JSON、自动索引及其他输入。实测最后一次达到 226,307 字符，不能宣称当前列表结果已经“很小”。

### 4.1 读取回执字段核对（同日补充）

核对确认 `read_attachments` / `continue_attachments` 的旧回执存在计数时序问题：选中本次要加载的批次后，该批仍为 `pending`，到下一次模型调用前才改为 `running`。回执却在此之前统计全部 `pending`，将本次 `loaded` 对应批次也算入 `remaining_batches`，比同次模型输入的 `attachment_capability.pending_count` 多 1。现已排除本次选中的批次，定义为“当前批之外仍待读取的批数”。

| 时点 | loaded 数量 | remaining_batches | pending_count | 持久化状态 |
| --- | ---: | ---: | ---: | --- |
| 十份原件同批交给模型，旧回执 | 10 | 1 | 0 | run=active，当前批=running |
| 十份原件同批交给模型，修复后 | 10 | 0 | 0 | run=active，当前批=running |
| 只读三批中的一批，修复后 | 1 | 2 | 2 | run=active，当前批=running |
| 单批模型成功返回后 | 不再生成读取回执 | — | 无待处理批次 | run=completed，当前批=completed |

`loaded` 只说明本次原件 / 片段已装入模型输入，`failures: []` 表示没有组批失败项，均不能代替模型处理成功的确认。`state: active` 是生成回执时的运行状态快照，最后一批仍在处理中时保持该值符合设计；它也不应作为继续读取的条件。需要全部资料时，依据最新 `pending_count` / 待处理清单选择 `continue_attachments`；本次回执 `remaining_batches=0` 表示当前批之外已无待处理批次。

前端 [AttachmentProgress](../src/client/attachments.tsx) 使用 `GET attachment-runs/:id` 的批次状态，按 `completed` 数 / 非 `skipped` 总数显示进度，不读取 `remaining_batches`。因此该错误会误导模型理解剩余队列，但不会直接改变前端已处理批数；不能为修正数字而提前把当前批标记完成。

[回归测试](../tests/attachment-batches.spec.ts) 复现了旧逻辑在单批十份、连续多批、部分读取三处多算 1，并检查修复后 18 批逐步归零、当前批运行中与成功返回后的状态。源码修正位于 [attachment-context.ts](../src/cluster/attachment-context.ts)，同时适用于两种读取动作。上述规模表保留原离线测量结果；字段核对没有调用真实模型，后续加载状态单独记录如下。

验证：`npm test -- tests/attachment-batches.spec.ts tests/attachment-context.spec.ts tests/attachments.spec.ts tests/attachment-workspace.spec.tsx`，4 个文件 27 项全部通过；`npm run typecheck` 通过。

2026-12-03 00:57:04（香港时间）按用户授权完成本机 4178 加载。候选从当前应用包制作，只替换 `local-host.js` 中这一处计数表达式，语法检查通过；其余 102 个应用文件（包括前端）摘要保持。加载前确认项目监听进程与执行空闲，在线备份数据库及应用，再复核状态后隐藏重启；新 PID 57060 的监听器和命令行均匹配本项目。首页、会话接口、实际前端摘要检查通过，20 张业务表内容 / 行数和密钥摘要保持。未重放历史任务或新增真实模型调用。

候选差异证据：`.cache/input-output-upgrade/attachment-receipt-candidate.json`；加载与保持性证据：`.cache/input-output-upgrade/attachment-receipt-loaded.json`；数据库与应用备份：`.cache/input-output-upgrade/attachment-receipt-backup-1796230618385/`。复用并扩展 `scripts/load-input-output-upgrade.ps1` / `.mjs`，新增 `attachment-receipt` 阶段和独立 `idle` 检查，安装时仅复制摘要变化的文件。

## 5. 明确限额和没有统一限额的部分

| 项目 | 现有约束 | 约束不覆盖的部分 |
| --- | --- | --- |
| 单批附件 | 编码后附件封装 24 MiB，预留 5%；32 张图 / 页图；附件文字 300,000 字符；可按运行时已知限制收紧 | **不是整次模型请求的 24 MiB / 300,000 字符总上限**，不包含所有协议、历史、Schema 和查询结果 |
| 单文件 | 8 MiB；文本 / Office 256 KiB；PDF 既有解析保护 | 不代表模型最大处理能力；也不是文件数量上限 |
| 自动历史附件索引 | 最近 20 条，每条摘要最多展示 240 字符 | 其他元数据、coverage 来源范围没有按同样字符数裁切 |
| 当前新文件索引 | 先展示 40 条及 new_total | 本批真正读取的文件数不受 40 限制；清单不是整批原文 |
| 待处理索引 | 先展示 8 个批次及 pending_count | 每批 files 引用列表没有独立字符总额；这里的 8 不是文件数限制 |
| 近期完成交接 | 最近 4 批，每批先给 6 条摘要，每条 160 字符；摘要正文最多 3,840 字符 | 同时保留的文件引用列表、查询结果、原目标和引导不是这 3,840 字符的一部分 |
| attachment_handoff | 最新一份最多 3,000 字符 | 不是全部批间输入总和的上限 |
| 附件观察摘要输出 | 每项 1,000 字符，无固定 8 条限制 | 生成摘要本身消耗输出 Token；“不另起总结请求”不等于摘要没有成本 |
| 附件查询结果 | 最近 8 个结果 | 没有对应的总字符硬上限，且单个 list 结果可含 20 份完整摘要 |
| 已接收引导交接 | 每条沿用原输入及状态，显式归属 | 列表没有统一字符总额；多条较长 steer 会持续增加交接文本 |
| 普通聊天上下文 | 有状态过滤；原生续会话会避免重复追加宿主已有 transcript | conversation 构造没有统一总字符截断，原生内部历史也不因此免费或消失 |
| 原阶段结果 prelude | 首次附件交接保留前一阶段结果；生成 handoff 后删除 | 首次完整报告不是强制压成 3,000 字符 |
| 独立中间动作延续 | 包装器最多 64 轮；已完成 ID 列表不重复带正文 | 仍可能产生额外模型请求，且输入包含原目标；不是每次只付 40 字符 |
| 中间消息正文 | 每条最多 16,000 字符；动作 id 最多 120、归属 input_id 最多 200；动作帧有 128,000 字符解析保护 | 这些是单动作边界，不是任务总上下文上限 |
| 兼容 API | 原有 32 轮工具循环、单工具结果截取 48,000 字符等保护 | 系统 / 工具定义、messages 和结果会累计，不是本轮新增的统一 Token 预算 |

因此，**目前不存在一个可以诚实给出的“所有情况最多 X Token”数值**。宿主只约束其中一些组成部分，最终还受到所选运行时和模型实际上下文限制。上述未设总额的项是现状核算结果，本次整理没有暗中改变读取或历史策略。

## 6. steer、中间答复、恢复和失败如何计入

1. 普通排队仅保存输入，投递前不调用模型；成为下一轮后使用对应场景的正常提示。
2. 活跃 steer 是用户原文 + 归属后缀，带附件时再加排队提示和完整 id / name 清单。宿主排队、接收确认和状态文案本身不另起模型请求。
3. 原生文本帧可在同一运行调用中产生中间消息，本轮两次真实 AGY 验收均只启动一个原任务调用；运行时内部工具推理次数仍依实际用量统计。
4. 运行时以严格 JSON 返回独立动作时，需要后续推理继续原目标。已发送 ID 会进入输入：示例 1 / 10 / 63 条短消息 ID 的列表分别为 70 / 691 / 4,401 字符；按 Schema 最大 ID 长度分别可到 345 / 3,441 / 21,673 字符。这还不包括原目标和继续说明。
5. 中间正文成为正常聊天历史后，也会影响后续上下文；稳定 ID / 增量落库解决重复展示，不意味着这段模型历史永远没有 Token 成本。
6. 真正未闭合或无效的独立动作帧仍报错，不伪造可见答复。已完成中间答复保留，原任务失败不会把它重复投递。未知批次不自动重跑，手动 retry 才增加相应读取调用。
7. 原有格式纠正最多两次额外提交。原生纠正去掉附件原件及 context_protocol，保留报告 / 错误和本次 Schema；API 在原 messages 内纠正，既有上下文仍在。两者都不能按“只多一条短提示”核算，也不重放原业务工具。
8. QQ 完整消息分段、绑定代次、幂等回执、网页分页、气泡宽度、选择菜单及 SQLite 持久记录均为宿主操作，额外模型提示为 0。QQ 入站问题本身与网页问题一样进入对应正常任务。

## 7. 各运行时的计数边界

| 运行时 | 宿主新增合同放在哪里 | 总量核算还需要考虑 |
| --- | --- | --- |
| AGY ACP | NativeCli 指令与 prompt 文本；Schema 在末尾；有 48 字符补充提醒 | AGY 本身系统与工具、读文件结果、会话历史、视觉输入及用量回执 |
| AGY 专用 stream-json | 受限 agent 文件 / finish 结构化合同 | 原生 agent 装配与提交定义；不假设等同于 ACP |
| Codex | base / developer instructions、turn 输入和 outputSchema | App Server 装配的系统 / 工具、续会话历史、缓存与实际 usage |
| Claude | system 指令、stream-json 用户输入和 json-schema 参数 | CLI 工具与权限提示、历史、缓存和实际 usage |
| DSH | systemPrompt.section、原生 Agent 消息与模型工具循环 | 原生工具、持久会话和自身压缩；自身压缩不能算成本轮“没有宿主额外总结调用”的保证范围 |
| 兼容 API / 本地 API | 显式 system / user messages、Schema 和工具定义 | 每轮重发已有 messages，服务端是否缓存 / 如何计费由实际接入决定 |

权限审查、记忆整理、自检、格式纠正等调用也有自己的既有指令；不是所有内部调用都启用中间答复。是否加入 354 字符协议与动作 Schema，以实际是否经过 TaskSteering.run / visible_output 为准。手动附件只读恢复没有经过该包装，见上文独立样本。

本轮未修改 master-prompts.ts、agent-defaults.ts、agent-instructions.ts，已与本轮基线逐文件比较确认。原有总控场景常量包括：聊天 84、规划 225、规划交付 196、任务消息 394、诊断 129、预检 130、结果说明 146、交付状态 231、停止说明 228、标题 25、结果汇报 397 字符。它们按场景选用，不能全部相加当成每一轮输入。

其他原有常量包括：历史协议 330、Skill 协议 332、可视化协议 700、原生执行说明 302、单 Agent 约束 135 字符。详细逐项字节数保存在 measurements.json。

## 8. 复测与文件

- [离线核算脚本](../scripts/audit-input-output-prompts.mjs)：运行 `node --experimental-transform-types scripts/audit-input-output-prompts.mjs`；生成 `.cache/prompt-audit-2026-12-03/measurements.json` 和 `fixed-prompts.md`。脚本只读当前角色配置，其余使用隔离 Store 和合成数据。
- [本轮验收](acceptance-input-output-upgrade-2026-12-02.md)：包含真实 AGY、QQ、解析器修复和加载边界。
- 先前真实 AGY 合成验收用量为输入 13,996、输出 1,135，共 15,131 Token；标签解析修复后的真实合成验收为输入 14,101、输出 978，共 15,079 Token。两次目标 / 输出不同，**不能拿差值声称升级省了或多花了多少 Token**，也不能把总用量当成本轮固定增量。

以下附录保留本轮固定提示词原文，包含旧附件规则，便于直接核对。动态输入、Schema 和来源保存在核算脚本及测量 JSON 中。

## 9. 同日原生历史查询结果去重

此前规划将累计 history_results 反复作为新消息送入已恢复的原生线程。现以线程、配置与逻辑 input_id 保存成功送达的顺序指纹，原生后续轮次仅发送新增历史 / Skill 结果；兼容 API 与本地 API 保留完整输入。新输入、换模型 / 线程、附件批次轮换或变化结果重新提供必要内容，失败 / 取消不推进送达位置。

六轮合成查询中，历史结果数组的累计序列化长度从 35,647 降为 11,887 个 UTF-16 字符；四种原生运行时分别通过，两个 API 对照保持 35,647。该约 66.7% 的减少仅针对这组结果数组，不是总上下文或实际 Token 节省比例。没有新增提示词正文或真实模型调用，也未新增累计 Token 硬限额。此前表格保留为原测量样本。

8 文件 88 项回归、类型检查与两种隔离构建通过，11:45:57（香港时间）已空闲备份加载本机 4178，仅替换续会话函数。复测脚本、证据、文件清单和旧会话边界见[增量验收](acceptance-native-result-deltas-2026-12-03.md)。

## Appendix: fixed prompt text

### visible_protocol

来源：`src/executor/adapters/visible-output.ts`。354 字符，684 UTF-8 bytes。

```text
用户可见中间答复使用专用动作，不把思考、工具参数、附件摘要或最终JSON当正文。动作帧独立成段，正文引用的标签不是动作。可在文本通道输出完整帧：<agents-message>{"action":"emit_user_message","id":"本轮唯一消息编号","reply_to_input_id":"明确的input_id","text":"给用户的正文","completes_input":true}</agents-message>。同一答复更新保留id并递增revision；state可为streaming或completed。问候等独立短答完成该输入后继续原目标。最终仍单独返回指定JSON，不把已发送中间答复重复写进最终reply。不能推测输入归属；只引用宿主提供的input_id。
```

### attachment_protocol

来源：`src/cluster/attachment-context.ts`。344 字符，828 UTF-8 bytes。

```text
附件原件保存与模型读取分开。历史只给索引和摘要，细节用 read_attachments 按 ID 读取；list_attachments 分页。新附件全部在 pending 清单，引用优先；只读取与用户目标有关的原件。需要全部资料时用 continue_attachments 逐批继续，直到无待处理项；只需部分资料可直接答复并说明未读范围。预算按编码后的载荷核算，默认24MiB（预留5%）、32张图片/页图、30万字符，明确的运行时限制可收紧。批间只交接原始目标、约束、读过的来源范围、简短结论与待办，前批原图/全文不重传。精确比较需重新读取相关原件，保留ID、哈希、页码/文本范围；摘要不能代替原文。attachment_notes只写本批实际读取部分的简短摘要；不另起总结请求。
```

### previous_attachment_protocol

来源：`.cache/input-output-upgrade/baseline/src/cluster/attachment-context.ts`。273 字符，581 UTF-8 bytes。

```text
附件库中的原件持久保留，但历史原图、PDF 页面和文档全文不自动重传。attachment_capability.files 只有索引；observation 是模型摘要，不能代替原文。需要精确细节时返回 read_attachments，按 ID 读取当前对话的指定原件；可用 list_attachments 分页查找。每次最多读取 8 个附件、24 MiB，图片及 PDF 页面最多 32 张；超限请分批读取。仅对本次实际读到的附件填写 attachment_notes 简短摘要；未读取的附件不能猜测。摘要随本次答复生成，不另起总结请求。
```

### agy_visible_reminder

来源：`src/executor/adapters/agy-native.ts`。48 字符，102 UTF-8 bytes。

```text
中间答复使用已约定的独立emit_user_message动作帧；不要把动作帧拼入最终JSON。
```

### visible_continue

来源：`src/executor/adapters/visible-output.ts`。40 字符，120 UTF-8 bytes。

```text
上述消息已发送，继续尚未完成的原目标；不得重新执行已完成工具或重复发送相同答复。
```

### visible_continue_plain

来源：`src/executor/adapters/visible-output.ts`。16 字符，46 UTF-8 bytes。

```text

继续原目标，不重跑已完成工具。
```

### api_visible_continue

来源：`src/executor/adapters/provider-reasoner.ts`。48 字符，144 UTF-8 bytes。

```text
该中间消息已发送。继续原目标；原目标已完成时直接提交已有最终结果，不重跑工具或重复发送相同消息。
```

### prelude_continue

来源：`src/cluster/attachment-context.ts`。75 字符，189 UTF-8 bytes。

```text
前一阶段报告已保存；只继续已接收的补充要求和附件读取，不重跑已完成工具。批间在attachment_handoff交接已有结论、完成事项、约束与待办。
```

### guidance_handoff

来源：`src/cluster/attachment-context.ts`。36 字符，108 UTF-8 bytes。

```text
已接收引导作为目标和约束交接；已答复的输入不重复回复，不重跑已完成工具。
```

### manual_read

来源：`src/cluster/orchestrator.ts`。80 字符，200 UTF-8 bytes。

```text
用户手动继续附件读取。仅阅读待处理批次并记录简短摘要，使用continue_attachments直到无待处理项。不要执行原任务、调用业务工具或重跑已完成批次。
```

### handoff_schema_description

来源：`src/cluster/attachment-context.ts`。41 字符，113 UTF-8 bytes。

```text
批间交接：已有结论、完成工作、约束和待办；保留零/null与来源，不携带原件全文。
```

### steer_suffix_uuid36

来源：`src/cluster/steering.ts`。163 字符，219 UTF-8 bytes。

```text

[AGENTS input_id=00000000-0000-4000-8000-000000000001; parent_input_id=00000000-0000-4000-8000-000000000001]
独立短答请用emit_user_message明确关联本条input_id；答完本条后继续未完成的原任务。
```

### attachment_steer_notice_static

来源：`src/cluster/attachment-context.ts`。51 字符，151 UTF-8 bytes。

```text

附件已保存并进入安全边界读取队列，尚未读入；不能宣称完成附件问题。无需重发原件，后续由宿主分批传入：
```
