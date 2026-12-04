# 文件路径交接与失效状态 M2 验收

后续状态：M2 已于 2026-12-04 08:54（香港时间）与 M3 一起加载正式 4178，见[M2+M3 最终验收与加载](acceptance-native-file-m3-2026-12-04.md)。以下“未加载”描述保留为 M2 独立候选阶段的历史记录。

开始日期：2026-12-03；收尾日期：2026-12-04（香港时间）。对应开发文档 1.91、方案 1.2。状态：源码与隔离候选；正式 4178 保持 M1，未加载 M2。

## 实现文件与合同

- `cluster/file-handoff.ts`：安全声明、真实宿主位置、Windows 大小写 / 可解析别名比较、文件 / 目录重叠读写协调，以及本机 / Conda / Docker 项目路径映射。Docker 仍要求现有 `verifyEnvironment` 重新确认精确项目 bind，不接受其他卷或猜测路径。
- `cluster/model.ts`、`schema.ts`、`master-prompts.ts`：计划步骤的 `input_files`（path / from_step）、`output_files`、`write_paths`。新规划结构要求填写，旧记录可省略；输入来源须在依赖链上，未知写入范围保守串行。声明受计划哈希与原执行授权约束，不新增审批阶段。
- `executor/dispatcher.ts`：沿原 durable effect 队列等待冲突，跨任务协调，来源完成及确定版本核验后派发；读保护释放后才转交编辑责任，正常 / 失败 / 取消均释放。交接明细保存为宿主 `file.handoff` 记忆，不复制文件字节。缺少输入登记、声明输出漏交或可确认的未声明修改阻止交接并提示补登记；其他并发步骤已登记且摘要一致的结果不归为当前步骤修改。
- `cluster/delivery.ts`、`file-storage.ts`：纯路径版本接续；完整核验后提供路径、revision、摘要及来源，容器绝对成果路径映射回同一宿主文件。开始续写、内容变化或移除后，当前验收永久失效，历史检查及完成事实保留；恢复旧字节不会自动复活旧检查。仅时间戳变化且完整摘要相同不失效。Windows 共享冲突与一般权限错误分别处理，占用关闭后可重试。
- `cluster/file-changes.ts`、`engine.ts`：登记成果在完成后仍被观察；事件先标 checking 再复核。只匹配已登记路径，避免数据库 / 无关项目事件触发自循环；观察失败或漏事件由面板身份检查及交接 / 验收 / 下载边界补齐。重启恢复观察，不恢复或重跑已中断模型调用。
- `client/task-delivery.tsx`、`cluster.tsx`、`work-records.tsx`：复用现有文件面板 / 工作记录，显示编辑、复核、失效、移除、占用和排队原因；失效检查标为历史，不能显示验收版下载可用，显式工作版另行标未验收。`visual-model.ts` 同步正式 Docker 文件的路径提交说明。
- `tests/file-handoff.spec.ts`、`task-delivery-ui.spec.tsx`、`fixtures/task-delivery.ts`：新增交接、并发、取消、协议、状态与界面检查；新增 `scripts/check-native-file-m2-status.ts`，原 HTTP 检查支持指定报告目录。同步开发文档、Windows 记录、方案、任务记忆及架构 / 测试索引。

## 本轮检查

`.cache/native-file-m2-functional.json`：7 文件 128/128 项通过，覆盖 M1 大文件与 Windows 真实文件、任务交付、界面、项目环境和文件观察。随后新增取消 / 占用重试后的 `.cache/native-file-m2-final-core.json`：5 文件 59/59 项通过；集合重叠，不累加。补充收尾结果在末尾登记。

核心检查包含同路径排队、目录重叠、不同文件并行、跨任务取消释放、旧未知范围串行、上游失败残留拒绝、来源成功但未登记的必需输入拒绝、交接前被外部覆盖拒绝、原路径 revision 1 → 2 → 独立检查、宿主交接记忆、未声明改动 / 输出漏交、Windows 已有写句柄及关闭后重试、外部变化 / 删除、仅时间戳变化、旧字节恢复不复活验收。两运行时绑定检查为 Codex → Claude 的受控适配器协议，未发起真实账号调用。

`.cache/native-file-m2-http/result.json`：编译候选独立端口 / 数据库 / 输入根，16 MiB 原件上传 / 下载、摘要一致、零 BLOB、幂等、跨源拒绝、变化 / 移除拒绝和实际前端摘要通过。`.cache/native-file-m2-status/result.json`：编译宿主的合成已验收记录经真实 HTTP 验证，原版下载通过，变更返回 `hash_mismatch`，恢复旧字节仍返回 `verification_required`，工作版单独标 `working-unverified`，删除返回 `not_found`，历史完成及检查保留；没有模型调用或正式业务记录。

扩展 `.cache/native-file-m2-boundary.json` 最初为 84 项中的 79 通过：一项新占用重试测试对序列化后省略的 undefined 属性断言过严，已在最终核心回归修正；其余 4 项为 `native-execution.spec.ts` 的 AGY ACP approve / reject（analyst / verifier）输出及格式纠正链未通过，包含“文本策略检查失败”。未修改 AGY 拒绝钩子、输出协议或放宽权限来遮蔽失败；其来源及恢复行为按方案 M3 前置核查处理，不计为 M2 功能通过或真实账号成功。

## 仍保留的边界

当前只在来源正常结束后发布文件，没有新增运行中提前提交 / 部分释放与下游提前启动协议。未知或未声明变更的观察仍受原文件观察预算限制，不宣称发现所有 Shell / 外部程序写入。写入声明是宿主调度协调，不是操作系统禁止任意外部写入；独立验证仍沿用户批准的权限档位，已批准的独立报告可写在单独声明路径，不能写被验收成果。

本机真实 Windows 文件、路径和共享锁已测；Conda / Docker 为项目映射及现有环境预检协议检查，没有实机容器 / Conda / Office 应用验收，也没有新增真实跨 harness 账号制作、修改和检查。不能将受控适配器当作真实账号结果。输入原件的原生访问与外部只读挂载、总控规划 / 讨论只读工具、少量小图及 API / 本地模型范围提取仍待 M3；原件保存不代表模型已经阅读。

M2 沿用 schema 15，不部署到正式 4178，不重放历史任务；正式服务的 M1 状态、备份与保持性见[M1 加载记录](acceptance-native-file-m1-2026-12-03.md)。

## 收尾与扩展检查

类型检查、本机隔离构建及插件 / 类型声明隔离构建通过，产物分别位于 `.cache/native-file-m2-build/app`、`.cache/native-file-m2-plugin`。最终编译候选的原件 HTTP 与状态 HTTP 报告分别在 23:55:29 / 23:55:30（香港时间）再次通过；之后的最终收尾复核以报告内时间为准。自建宿主和临时数据均已关闭 / 清理，正式 4178 继续返回 M1 前端。

额外的 `.cache/native-file-m2-docs-plans.json` 为 47 项中的 45 通过：架构 / 本地链接等文档检查 6/6 通过，另有全库类注释检查发现 19 个既有类缺少紧邻 JSDoc（本次新增 FileWriteCoordinator 已有），以及技能安装 / 卸载的旧协议夹具未到 replied。单独复核技能检查为 7 项中的 6 通过，保留 `.cache/native-file-m2-skills-recheck.json`；未修改技能管理行为或放宽断言。源码注释定位另存 `.cache/native-file-m2-class-doc-audit.json`。这些扩展失败与上文 AGY ACP 4 项分别保留，不宣称全库回归通过。

12 月 4 日恢复收尾后，正常审批下的最终本机及插件 / 声明构建均通过，包含最后的 Docker 展示路径映射；`tsc --noEmit` 通过。交接 / 计划 / 文档组合 `.cache/native-file-m2-closeout.json` 为 3 文件 39/39 通过，与前述核心集合有重叠。08:11:11 / 08:11:12（香港时间）最终编译候选的原件 HTTP 与状态 HTTP 再次通过，前端摘要为 `3e0a774af5b40912a7eb1397fe66bf6d6b1d1ffc8c4949a7c0402dd95f8e58ac`。08:11:06 的 `.cache/native-file-m2-formal-preserved.json` 核对正式服务 108 个应用文件仍完整匹配已加载 M1，实际 M1 前端摘要为 `8a79f653b7ef6de69e482bfbecee17c8be953fbec4c566946f17b493868afd9e`，schema 15，M2 未加载。此前两次末次构建曾因自动审批服务用量不足而未执行，本次正常审批恢复后才完成，没有改用其他路径绕过审查。
