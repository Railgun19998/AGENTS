# 原生续会话历史结果增量验收

日期：2026-12-03，香港时间。用户确认先修复重复传入，暂不新增 Token 硬限额。本轮没有改变 QQ 审批的 6,800 字符限制，也没有新增真实模型调用或 QQ 测试消息。

## 原因与行为

规划循环保留完整 `history_results`，每次查询后重新序列化累计数组；原生适配器同时恢复同一线程，因此之前的结果既留在原生对话里，又成为下一轮的新消息。旧增量层只过滤记忆和会话字段，没有处理结果数组。`skill_results` 使用同一累计传输方式。

`runtime-session.ts` 现在为当前原生线程、配置绑定与逻辑 `input_id` 保存历史 / Skill 结果的顺序指纹。只有前一轮成功完成、线程一致且输入 ID 相同，才省去已送达的相同前缀。调用者的完整账本和原始记录保留，传给适配器的是新数组；只存指纹，不复制查询正文。

新输入、切换模型 / 运行时配置、显式不同线程或附件批次轮换均重新发送所需完整结果。结果发生修改时，从首个变化位置起重送。新追加的同内容查询仍返回自己的结果，不按内容全局去重。异常和取消不推进结果送达位置；新线程启动失败时也不继承旧线程的完成标记。

Antigravity、Codex、Claude、DSH 的原生会话使用增量路径。兼容 API、本地 API 保留完整输入，不创建原生送达账本。权限配置、来源检查及原任务调度保持原有入口。

## 验证

- 旧代码新增回归：12 项中 7 项复现重复传入；5 项边界对照通过。第一次受限环境启动 Vitest 报 `spawn EPERM`，获得执行许可后正常运行，未将环境失败计作产品回归。
- 修复后 8 文件 88 项通过：`runtime-session`、`cluster-history`、`idle-memory`、`cluster-memory`、`attachment-context`、`attachment-batches`、`chat-memory`、`docs`。报告：`.cache/native-result-deltas/tests.json`。
- 两项历史流程桩改为模拟原生会话保存前文，并断言实际每轮仅收到新增结果。规划用例另发现既有 Schema 检查将中间消息可选 `revision` / `state` 误当必填，现仅对该动作允许这两个已存在的可选字段；计划和历史字段要求保持。
- 新增六轮规划 / 五次查询集成检查：原始五条查询审计全部保留，每份查询结果在新消息中仅送达一次，最终计划与选定来源引用仍有效。
- 类型检查、隔离本机和插件构建通过。插件首次隔离配置因入口相对缓存目录解析失败，改为绝对入口后通过，未覆盖现有插件包。

运行 `node --experimental-transform-types scripts/audit-native-result-deltas.mjs` 可复测离线载荷。相同六轮合成查询的结果如下：

| 路径 | 每轮收到的结果条数 | 历史结果 JSON 累计字符 |
| --- | --- | ---: |
| 旧原生路径 | 0、1、2、3、4、5 | 35,647 |
| 新原生路径（四种运行时分别检查） | 0、1、1、1、1、1 | 11,887 |
| 兼容 API / 本地 API 对照 | 0、1、2、3、4、5 | 35,647 |

结果数组载荷减少 23,760 个 UTF-16 字符，约 66.7%。该数字只比较合成结果数组，不是全部输入长度、实际 Token、缓存费用或订阅额度降幅。证据：`.cache/native-result-deltas/payload-audit.json`。测试和审计不调用真实模型。

## 本机加载

11:45:57（香港时间）完成本机 4178 加载。复核发现：候选于 11:44:32 基于当时线上包制作，只替换 `persistentReasoner`，但 AGY 修复在 11:45:41 已先上线。候选的“函数外字节和其余 103 文件保持”仅相对于生成时旧包成立；实际安装又改了两个文件，覆盖较新的 AGY 修复。原检查未绑定候选来源版本，遗漏了这次回退，不能继续记作保持了部署前最新运行包。源码未丢失；纠正和最新加载状态见[AGY 恢复验收](acceptance-agy-recovery-2026-12-03.md)。编译产物函数的旧 / 新原生路径与 API 对照仍有效，结果分别为累计 / 增量 / 完整 API 输入。

既有加载器增加 `native-result-deltas` 阶段，保留其他阶段。加载前检查任务、原生活动连接、对话、Effects、附件和 QQ 队列空闲，在线备份 SQLite 及应用，再复核数据 / 候选摘要后只替换差异文件。验证 20 张业务表内容与行数、密钥摘要保持，104 个候选文件匹配；首页、会话接口及实际前端资源返回正常。没有重放原任务。

- 加载证据：`.cache/input-output-upgrade/native-result-deltas-loaded.json`。
- 备份：`.cache/input-output-upgrade/native-result-deltas-backup-1796269550864/`。
- 候选差异与函数核对：`.cache/native-result-deltas/prepared.json`、`candidate-verification.json`。

## 文件与边界

| 文件 | 本轮修改 |
| --- | --- |
| [runtime-session.ts](../src/cluster/runtime-session.ts) | 线程和逻辑输入范围内的结果增量、成功送达指纹 |
| [runtime-session.spec.ts](../tests/runtime-session.spec.ts) | 四种原生路径、两种 API、换输入 / 模型 / 线程、修改结果、取消 / 失败、附件轮换、SQLite 重开 |
| [cluster-history.spec.ts](../tests/cluster-history.spec.ts)、[chat-memory.spec.ts](../tests/chat-memory.spec.ts) | 真实 Store 历史引用链路、六轮载荷检查与有状态原生桩 |
| [audit-native-result-deltas.mjs](../scripts/audit-native-result-deltas.mjs) | 无模型调用的离线载荷审计 |
| [加载器](../scripts/load-input-output-upgrade.mjs)、[PowerShell 入口](../scripts/load-input-output-upgrade.ps1) | 新加载阶段与既有空闲 / 备份保护复用 |
| [架构索引](007-architecture.md)、[提示词核算补充](prompt-size-audit-2026-12-03.md)、[主开发文档](../../开发文档.md) | 行为、文件索引、验证和成本边界同步 |

本轮不减少模型主动查询的轮数，不清除原生会话中已经存在的历史副本，也不能退回此前消耗。模型继续使用原有会话历史仍有正常上下文成本；实际用量应看后续运行时回执。按照用户选择，没有新增规划累计 Token 硬限额；QQ 长审批展示仍是独立待处理项。
