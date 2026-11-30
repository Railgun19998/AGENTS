# 2026-11-27 记忆协作验收

本轮对应开发文档 1.1。以下事实以当前源码、自动化检查、真实 Codex 调用、Edge 页面及数据库核对为准。

## 已完成

- schema 13 同库追加式原文与不可变摘要，复用原 Effects 队列；既有数据库可升级。
- 总控独立压缩整个任务，各工作项保持共享 / 私有范围；总控规划实际加载历史记忆。
- 按当前计划依赖交接资料；保留引用、原文回查和旧版本；失败、取消、旧尝试、并发摘要和旧计划迟到结果受到检查。
- 原 DSH 执行器加载、跟进、消息采集及 `orchestrator_read` 接口已接入；本地业务派发闸门继续保留。
- 任务详情提供记忆浏览、原文弹窗、版本、资料补充、主控整理和角色交接。

## 自动化与构建

| 检查 | 结果 |
| --- | --- |
| TypeScript | 通过 |
| 原 SuperAgent 插件与声明构建 | 通过；保留原 CommonJS 格式提示 |
| 本地网页与后台构建 | 通过 |
| 修改前全量基线 | 1254 项：1215 通过、39 失败 |
| 修改后全量 | 1277 项：1238 通过、39 失败 |
| 新增检查 | 23 项，全部通过 |
| 既有失败差异 | 逐项名称比较一致，无新增失败 |

新增检查覆盖早期反馈重载、原文分块及幂等、自动整理、原队列事务回滚、摘要版本与引用覆盖、失败保留、并发追加、旧摘要迟到、角色隔离与依赖、已完成来源交接、旧计划拒绝、取消、配置继承、运行时尝试身份、HTTP 字段与分页、schema 12 升级及重开，以及两个面板交互检查。

本机证据：`.cache/memory-before.json`、`memory-final.json`、`memory-regression-comparison.json`、`memory-features.json`、`memory-followup.json`、`memory-types.log`、`memory-build.log`、`memory-local-build.log`。组合检查与全量中重复运行的项目不相加。

39 项失败为原有 Windows / POSIX 等兼容问题，因此不声明 `pnpm check` 全量通过。

## 真实 Codex 文本验收

使用独立的 127.0.0.1:4182 和 `.cache/memory-live/data/orchestrator.sqlite`，由脚本 [verify-memory.mjs](../scripts/verify-memory.mjs) 完成：

1. 真实总控生成研究及文档制作两个依赖步骤，按隔离样例确认计划和无工具范围；任务保持 waiting_input。
2. 将人工合成记录 `EXP-MEMORY-001` 仅存入研究工作项，先确认文档工作项的上下文没有该记录。
3. 真实总控生成带引用的整个任务摘要，独立调用再把选定研究资料交给依赖的文档工作项。
4. 新建真实 document_builder 文本会话，输入接收方上下文，准确提取 `measured_strength=0`、`missing_strength=null`、`unit=MPa` 和 `record_id=EXP-MEMORY-001`。
5. 整个过程的业务 Assignment / 工具执行尝试为 0。

任务 ID：`d3334339-ae64-4c09-971b-4a211ea9bdb6`。读取角色 thread：`01a21ac3-07e0-76b0-a52b-3b4da8775240`。摘要、交接和模型回执见 `.cache/memory-live-evidence.json`。

该样例是人工合成文本，不是科学实验或业务任务完成的证明。Google agy 延续已有文本适配合同，本轮没有本机真实账号调用证据。

## 重启与界面

隔离后台在所有调用完成后停止并重新启动，使用相同数据库；脚本再次读取原文哈希、同一摘要 ID / 哈希及接收方交接，全部保持。该步骤不重复模型调用，记录在同一证据文件的 restart 字段。

Windows Edge 新标签页实际查看了隔离任务的“任务记忆”、真实总控摘要、引用按钮和原文弹窗。原工作台标签页保留。网页表单、保存、取消任务只读和原文查看也有 JSDOM 到真实 SQLite / Engine 的交互检查。手机和 LAN 未实测。

## 原数据与原工作台

更新前使用 Node SQLite 在线备份至 `.cache/memory-upgrade/original-before.sqlite`。将原 4178 后台任务 ID 与该数据库匹配，并确认没有活动模型调用或业务任务后，重启本项目后台，继续使用原数据库。

升级后的 schema 为 13，原有 1 个 TaskGroup、1 个 Trigger 及其他旧表记录逐项哈希一致；比较仅排除允许变化的 schema KV。新增原文位于新记忆表。现有任务没有添加验收资料。

证据：`.cache/memory-upgrade/before.json`、`comparison.json`、`process.json`。原入口保持 `http://127.0.0.1:4178`；刷新后可在任务详情查看记忆。

## 继续保留的边界

本轮完成应用层记忆与资料协作，不开放尚未验收的业务 RuntimeAdapter、依赖执行、文件成果、交付或 LAN；不替换各原生运行时内部的上下文窗口压缩。摘要引用可验证且原文保留，模型摘要的语义正确性仍需按原文检查。
