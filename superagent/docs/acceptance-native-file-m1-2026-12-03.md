# 原件接入与路径成果 M1 验收

日期：2026-12-03（香港时间）。初次候选对应开发文档 1.89、方案 1.1；23:28 已正式加载，当前加载记录对应开发文档 1.90、方案 1.2。下文至“收尾记录”为初次隔离阶段原始范围，当时未加载；正式加载与后续 M2 状态见末尾。

## 实现与文件

- `src/cluster/file-storage.ts`：统一定位、POSIX 路径、受保护目录 / 设备 / junction / 硬链接边界、有界 SHA-256 与固定句柄工作版读取。
- `src/cluster/stable-read.ts`：Windows `FileShare.Read` 保护；同一句柄完整哈希后传输；Win32 `WriteFile` 部分写入处理、有界缓冲、长度核对、取消及四路读取预算。
- `attachment-model.ts`、`attachments.ts`、`attachment-context.ts`：外部输入根、二进制接收、幂等、清理、分页索引、原件状态、显式有界兼容提取与批次恢复。
- `delivery-model.ts`、`delivery.ts`、`visual-model.ts`、`visuals.ts`、`file-links.ts`：本地文件的路径成果及 file 块、版本核对、严格预览 / 下载、明确未验收工作版。保留历史元数据和检查，不承诺恢复覆盖前字节。
- `app/file-response.ts`、`http.ts`、`cluster-http.ts`、`local-host.ts`：二进制流与取消传播、同源文件导航、启动回收。`migration.ts`、`store.ts`：候选 schema 15，旧包拒绝新库；`projects.ts`、`conversations.ts` 接入事务提交后的原件清理，保留共享历史引用。
- `client/api.ts`、`attachments.tsx`、`task-delivery.tsx`：Blob 上传、取消、原件内容入口、状态、验收版 / 工作版区分，沿用右上角文件面板。
- `qq-attachments.ts`：接收复用原件存储，路径输出在现有有界发送通道前核验。
- 新增 `tests/native-file-storage.spec.ts`、流响应夹具 `tests/fixtures/http-response.ts`，同步相关 HTTP / 界面 / 迁移断言。资源与 HTTP 验收入口为 `scripts/check-native-file-memory.ts`、`check-native-file-http.ts`。
- 同步根开发文档、`windows-cluster.md`、架构模块 / 测试索引及原方案状态；不改正式发布介绍和 PPT 的现行能力口径。

## HTTP 合同

所有操作保留现有同源、宿主所有者及任务 / 对话检查。二进制上传还需要 `Idempotency-Key` 和 `Content-Type: application/octet-stream`，名称通过查询参数传递。

| 接口 | 语义 |
| --- | --- |
| `POST attachments/content?name=...` | 流式接收原件；返回 ID、摘要、字节数、版本及定位，不返回 Base64 |
| `GET attachments?scope_id=...&offset=...&limit=...` | 当前归属内分页元数据，默认 50、最多 100 项 |
| `GET attachments/:id/content` / `preview` | 核对原件归属及登记摘要，同句柄流式返回；完整性不等于业务验收 |
| `GET task-groups/:id/results/:artifact/download` / `preview` | 可指定 `revision`；验收版入口附带 `accepted=1`，强制当前有效清单和检查。校验登记内容，变化 / 验收失效时拒绝，不自动返回工作版 |
| `GET task-groups/:id/results/:artifact/working` | 用户明确选择当前工作版；响应 `X-Agents-File-Version: working-unverified` |
| `GET artifacts/:id/download` / `preview` | 路径 file 块同样执行摘要核验，仍为未独立验收的登记资源 |
| `GET file-links/preview` | 当前工作文件；固定已检查的打开句柄，标记未验收 |

`hash_mismatch` 标记 dirty，`not_found` 标记 missing；登记摘要、revision、历史检查及已完成任务事实不被改写。明确共享冲突返回 `file_locked`，不永久标为脏文件；其他权限错误不一概归为占用。不支持严格稳定读取的环境返回 `verified_read_unavailable`。当前完整流不提供 HTTP Range。

## 检查与证据

最终定向功能报告：`.cache/native-file-m1-final-functional.json`。类型检查为 `node node_modules/typescript/bin/tsc --noEmit`；本机与插件 / 声明分别输出至 `.cache/native-file-m1-build/app`、`.cache/native-file-m1-plugin`，构建日志为 `.cache/native-file-m1-build.log`、`.cache/native-file-m1-plugin.log`。文档检查和最终数量在下方收尾记录中登记。

真实 Windows 文件检查覆盖 40 MiB 未知格式、超过 8 MiB 的二进制 HTTP、取消 / 中断 / 临时文件回收、幂等冲突、并发接收、所有者 / 对话隔离、分页索引、路径越界及 junction、已有写句柄、持续读保护、并发覆盖 / 原地修改 / 删除 / 替换、读取取消、大成果与显式工作版。Windows 的读锁实测通过不扩大为 Office 应用实机验收。

编译候选真实 HTTP 报告为 `.cache/native-file-m1-http/result.json`：独立端口 / 数据库 / 输入根，16 MiB 上传和下载字节及 SHA-256 一致，原件 BLOB 长度为零，幂等返回同一身份，跨源请求拒绝，预览拒绝变化版本，文件移除明确报错，临时文件清理。实际返回 `local-ui.js` 摘要与候选文件匹配。没有业务任务；自建宿主结束后关闭，临时资料清理。最终构建后再次核对该报告。

资源检查报告 `.cache/native-file-m1-memory/result.json` 使用四个独立 Node 进程，分别处理 16 / 64 / 192 / 512 MiB，接收后以与 HTTP 相同的 pipeline 消费严格下载，均核对完整字节、摘要与零原件 BLOB。最终记录的宿主 RSS 峰值约为 138.0 / 153.6 / 203.7 / 206.1 MiB；192 至 512 MiB 增长约 2.5 MiB。原始结果保留各进程基线、接收后 RSS、峰值 external 与 heap。V8 分配池先增长再趋于平台，不能把它写成固定几百 KiB 的 RSS：早期“最小到最大峰值增长小于 48 MiB”的判据未通过。最终检查同时要求最大两样本 RSS 增长小于 32 MiB、各样本 external 及相对基线 RSS 开销低于 128 MiB，并保留全部测量值；无整文件副本。该测量不包含浏览器或独立 PowerShell 进程的内存。

扩展回归保留两项未通过断言，未为本次改写无关产品行为：`visuals.spec.ts` 的原生续会话仍期待重复传入 `chart_type`（此前已有相同失败记录）；`file-changes-ui.spec.tsx` 的无卡片用例仍要求整个请求列表为空。记录见 `.cache/native-file-m1-extra.json`，不计为功能通过。

## 兼容与仍待实施

永久删除项目 / 对话的原件清理在数据库事务内先登记 `cluster-file-input-gc:` 维护条目，事务提交后才删除实际原件；回滚同时取消清理。另一个历史 / 转任务附件仍引用同一定位时，原件继续保留。被占用或存储根不可用时保留维护条目，原件响应关闭及后续启动时重试；不把清理失败改成模型重试，不删除项目工作文件。专门检查覆盖真实项目永久删除、共享引用、回滚及活动下载占用，报告为 `.cache/native-file-m1-lifecycle.json`。

原件默认位于 `%LOCALAPPDATA%/AGENTS/file-inputs/<数据库身份>/`；输入根与数据库都要纳入维护恢复。换输入根而未迁移文件会明确失败，不猜测同名文件。方案 A 不新增大成果快照；维护恢复备份与成果历史字节是不同机制。新包 schema 15 不应交给旧包写入；未执行正式数据迁移、清理历史 BLOB 或加载正式服务。

旧 JSON 上传、规划 project_read、存量 BLOB / 页图、内联小资源和文字报告继续兼容。有界小文件可请求既有提取器；8 MiB 及文本 256 KiB 等限制现在属于旧通路 / 具体解析器，接收新原件不再依赖这些条件。QQ 当前 HTTPS / Base64 适配通道仍为单个 8 MiB、答复合计 24 MiB；这不是对平台全部额度的声明，真实 QQ 客户端与账户本轮未实测。

M2 的跨环境路径映射、交接就绪、声明写入排队、观察复核、版本责任转移及 M3 的总控原生只读规划 / 讨论、公开搜索回归、少量小图直传和 API / 本地模型范围提取仍未实施。本轮未安装运行时或转换依赖，未新增真实 harness / 视觉模型、Docker、Conda、本地模型环境、Office 锁占用实机和浏览器目测验收。当前上传保存成功不能表述为大文件已被模型阅读。

## 收尾记录

12 文件 149/149 项定向功能检查通过；随后验收版 `accepted=1` 强制清单检查、路径成果、界面和文档的 4 文件 72/72 项追加检查通过，含文档 6/6。原件清理补充后，5 文件 71/71 项生命周期 / 会话 / 数据库 / 文档检查通过。这些集合有重叠，不累加。追加报告为 `.cache/native-file-m1-accepted-final.json`、`.cache/native-file-m1-lifecycle.json`。最终稳定读取与原件生命周期检查及编译候选 HTTP 结果另保留在 `.cache/native-file-m1-storage-final.json`、`.cache/native-file-m1-http/result.json`。

`tsc --noEmit`、隔离本机构建、插件 / 声明构建通过；实际服务入口和实际返回前端均来自本轮独立候选。扩展 2 文件 12 项检查为 10 通过、2 未通过，按上文保留，不混入通过总数。没有进行全库所有测试或新增真实账号验收。正式服务未加载。

最终收尾为 18 项存储 / 生命周期检查与 6 项文档检查，24/24 通过；其中包含提交后重启恢复且不重跑模型。23:17:03（香港时间）最终编译候选的真实 HTTP 和实际前端摘要再次匹配，独立宿主已关闭，业务任务数为零。构建及报告保留供审阅，成功验收的临时资料、调试大文件及本轮辅助进程已清理。

## 正式加载（23:28，香港时间）

用户明确授权“先上线 M1，再继续修改 M2”后，从正在运行的完整应用树制作新的 M1 加载候选，使用已验收的 `.cache/native-file-m1-build/app` 产物，不从已开始修改的 M2 源码重新构建。`scripts/prepare-native-file-m1.mjs` 记录完整来源和候选摘要，保留当前实际入口引用的总控提示词；`load-input-output-upgrade.mjs` / `.ps1` 新增 native-file-m1 阶段，沿用任务 / 队列 / 原生连接空闲、在线备份、防过期和安装前再次检查。

23:28:08 完成首次核对，23:28:30 再次核对正式 4178：108 个应用文件与候选树一致，104 个原文件保持，替换 `local-host.js`、`dsh-worker.js`、`local-ui.js` 并新增 `dsh-reasoner-DdU6smFl.js`。schema 14 → 15；1132 条原 KV 仅 schema 字段按预期更新，其他原 KV、20 张表的其余数据及密钥摘要保持，没有派生 KV 新增。实际返回前端摘要为 `8a79f653b7ef6de69e482bfbecee17c8be953fbec4c566946f17b493868afd9e`。

加载前执行 10/10 项候选 / 加载保护回归，备份副本迁移仅改变 schema，实际编译候选 16 MiB 上传 / 下载、幂等、摘要失配、移除、零原件 BLOB 与前端摘要检查通过。报告分别为 `.cache/native-file-m1-release-tests.json`、`.cache/native-file-m1-migration/result.json`、`.cache/native-file-m1-http/result.json`、`.cache/input-output-upgrade/native-file-m1-loaded.json`，未重放历史业务任务。

实际加载前后入口分别引用 `dsh-reasoner-BgGPwfj9.js` 和 `dsh-reasoner-DdU6smFl.js`，两者均使用用户已修改的“根据任务需要决定是否安排独立 verifier”。最初扫描整个运行目录时把其他未引用历史包中的旧提示词误判为当前版本，沿真实 import 核对后已纠正；没有为此执行第二次上线。证据为 `.cache/native-file-m1-active-prompts.json`。

可恢复备份位于 `.cache/input-output-upgrade/native-file-m1-backup-1796311679234/`，包含原应用和在线 SQLite。新输入根与新元数据必须随维护恢复保留，不能用 schema 14 旧运行包直接写 schema 15 数据库，也不能盲目恢复旧库丢掉上线后资料。当前 M2 源码和隔离候选继续开发，详见[M2 验收记录](acceptance-native-file-m2-2026-12-03.md)，未混入本次正式 M1。
