# AGY 修复恢复与过期候选拦截验收

日期：2026-12-03，香港时间。用户授权修复 AGY 回退及导致回退的更新流程。代码、定向回归、候选构建、隔离检查、真实 AGY 合成验证及本机 4178 在线加载全部完成。

## 故障证据

历史结果增量候选的 `prepared.json` 记录 11:44:32，其 `live_sha256` 与 AGY 修复之前运行包完全一致。AGY 于 11:45:41 加载，下一次备份于 11:45:52 已包含该修复，但 11:45:57 安装的候选仍基于旧包。对照两次候选和备份，AGY 的 guidedOutput、对象根包装和具体 Schema 诊断由存在变为缺失，两个后端文件实际被覆盖。后续更新沿用了缺失修复的包。

17:03:44 原任务中的 steer 独立短答“你好！steer 已收到。”及 delivered 回执存在；17:03:50 父输入 cfa468cf-ff33-4a99-8420-65d2cc1fdaca 被记为 conversation.failed。纠正工作区的 Schema 根仅有 anyOf，当前运行包也确实缺少既有 AGY 修复。此证据不能归因为登录失效；本次不改写旧事件或重放原任务。

## 修改及使用方式

- `scripts/release-candidate.mjs`：`releaseTree(app)` 必须在生成候选前捕获；仅在生成期间来源未变化时，`sealReleaseCandidate(app, candidate, sourceTree)` 写入候选同级 `release.json`，绑定完整来源和候选树。不能对旧候选补签当前清单。
- `scripts/load-input-output-upgrade.mjs` / `.ps1`：增加 agy-recovery 阶段，所有阶段统一要求上述清单。备份前 / 后及 guard / install 重核来源和候选；备份绑定清单本身，拒绝后来替换。完整应用、原业务表 / KV / 密钥、空闲和实际前端检查继续保留。缺清单的历史候选必须基于最新运行包重建，不自动兼容放行。
- `scripts/prepare-agy-recovery.mjs`：从当前运行包复制候选，仅用新隔离构建替换 agy-native、agy-reasoner 和 visible-output 三个模块；逆向替换证明其他字节保持。保留新的 HOST_ACTION_TEXT_INSTRUCTIONS、规划探查 / 搜索、历史增量、按计划验收、QQ 及前端。
- `tests/release-candidate.spec.ts`：用独立数据库和应用目录运行真实加载 CLI，覆盖来源和候选验证，不访问在线任务。

本次生成命令为 `node scripts/prepare-agy-recovery.mjs`，构建目录默认 `.cache/agy-recovery-build/app`；该目录应通过设置 CLUSTER_BUILD_DIR 后运行 local:build 生成。候选已存在时拒绝覆盖，需检查后重新生成，不能复用过期内容。加载入口为 `powershell -NoProfile -File scripts/load-input-output-upgrade.ps1 -Phase agy-recovery`，仅在空闲并确认监听者属于当前项目后重启本机服务。

## 验证

旧加载器上新增 8 项中 3 项通过、5 项复现问题，证据 `.cache/agy-recovery-guard-before.json`。修复后部署保护 8/8；最终 13 文件 220 项功能检查全部通过，证据 `.cache/agy-recovery-tests.json`。TypeScript 与当前源码隔离本机构建通过；本次未修改产品源码，不重复插件构建。

实际候选编译代码的 5 类引导结果边界、对象根格式纠正、工具禁用 / 一次执行及具体 Schema 诊断通过，保留 0 / null；证据 `.cache/agy-recovery/compiled.json`。这是候选代码的协议验证，与源码测试分开记账。随机本机端口上的候选首页、任务接口及实际前端字节检查通过，测试进程已关闭，证据 `.cache/agy-recovery/smoke.json`。

候选 `.cache/input-output-upgrade/agy-recovery/app/` 只有 local-host.js 与当前共享适配器块变化，其余 105 个应用文件保持。来源 / 候选清单和模块保持性证据为该目录上级 `release.json`、`prepared.json`。最终部署检查与文档检查组合 14/14，其中部署 8 项已含于前述 220 项，文档 6 项独立，不重复累加；报告 `.cache/agy-recovery-final-docs-tests.json`。

## 真实账号与上线结果

真实 AGY 合成验证使用候选实际编译后的适配器，非仅源码：两次 ACP 提交恢复同一原生线程 2fa95114-e59f-4af8-afee-69bf6902becc，steer 收到 delivered，独立中间答复一次，最终 reply=after / control=pause，values=[0,null] 和随机 marker 保持。一次单独受限 stream-json 格式纠正使用对象根包装，完整报告一致。证据 `.cache/agy-recovery/live-1796289320093/evidence.json`。这是合成文本字段，不执行真实暂停 / 恢复或业务工具；未操作用户任务、文件资料或 QQ。

17:17:36 开始在线备份，17:17:44 完成加载与保持性验证。新监听进程 PID 36424，入口为当前项目 `.local-cluster/app/local-host.js`。全部 20 张业务表、1067 条原 KV 和密钥摘要保持，原 KV 无修改，无新增派生索引；107 个应用文件逐一匹配候选，两个后端文件变化，其余 105 个文件及实际前端保持。首页与对话接口返回 200。实际运行包已核对 guidedOutput、具体 Schema 诊断、AGY 对象根包装以及规划能力 / 历史增量均存在。

加载证据 `.cache/input-output-upgrade/agy-recovery-loaded.json`；安装前快照 `.cache/input-output-upgrade/agy-recovery-before.json`；数据库和原应用备份 `.cache/input-output-upgrade/agy-recovery-backup-1796289456396/`。原业务任务未恢复、未重规划、未重新审批，旧失败消息保留；本次修复不代表原 PPT 业务任务通过验收。
