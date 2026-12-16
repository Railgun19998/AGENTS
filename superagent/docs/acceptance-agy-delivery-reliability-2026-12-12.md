# AGY 原生工具、交付收尾与 QQ 验收记录

2026 年 12 月 12 日，Windows 本机。候选 `agy-delivery-2026-12-12-r1` 已通过下列定向检查并加载到 4178。此记录只覆盖本轮修改。12 月 11 日的独立验收结论和历史证据保留原样。

## 用户可见的变化

已完成任务的最后一次总控汇报失败时，原聊天显示已保留的交付文件和核验记录数。交付清单通过只描述清单，产品是否通过以相应验收报告为准。选择“查看交付文件”会打开已有文件与历史面板。“重新生成总结”只安排无工具的总控汇报。旧记录保留原文，可从当前交付清单识别失败。成功后不再显示重试入口。

`POST /orchestrator/api/task-groups/:id/delivery-summary` 需要请求幂等键、`manifest_hash` 与 `failure_seq`。宿主校验操作者、任务完成状态、计划、清单、最近的失败事件及在途汇报。并发点击按清单与失败序号去重，执行前和写入时复查。过期请求返回冲突。已记录启动后中断的汇报不会自动重复调用。关闭测试宿主时等候在途工作释放资源。

## 实现与边界

- `src/executor/adapters/agy-preflight.ts` 由 `agy-reasoner.ts` 和 `single-agent.ts` 共用。文本模式版本检查最多 5 秒，单次 `/hooks` 最多 45 秒，预检合计最多 90 秒，更短的调用时限优先。10 秒仍未结束时发进度。只有钩子命令以明确网络错误退出、还未提交目标且剩余时间充足时才重试一次。超时、取消、鉴权失败、钩子缺失、重复或内容不符都停止。诊断仅记录阶段、次数、耗时、退出码和归类，原始 CLI 输出不进入预检报错。
- 仅对本机、无包装前缀、可核实绝对路径和文件身份的 CLI 复用已验证版本。每次重新核对钩子。进程内观测通道为 `agents.agy.preflight`。
- `agy-native.ts` 在 ask、auto 与普通只读会话保留 `--add-dir`、权限和沙箱约束，取消 `--agent cluster-native`。要求 ACP 声明 `systemPrompt.append`，在新建与恢复会话时追加宿主规则。能力缺失时不提交目标。full 保留原入口，无工具文本路径继续使用其专用拒绝策略。
- `src/app/cluster-http.ts`、`effects.ts`、`src/cluster/orchestrator.ts`、`src/client/agents.tsx` 和 `attachments.tsx` 实现补报、状态查询、关闭等待和聊天操作。无需新数据库表。
- `src/cluster/qq-bridge.ts`、`native-file-context.ts`、`input-read-guard.ts` 和 `stable-read.ts` 增加可选的 `agents.input.timing` 分段观测。Windows 路径原先重复启动 PowerShell 做原件核验及保护。现通过 Koffi 调用 CreateFileW，以只允许共享读取的句柄核对字节数和 SHA-256，回卷后复用句柄，读取进行中取消会等待释放。原件保护持续到消费结束，无法保证稳定读取时拒绝。小图可从同一句柄取内容。
- `package.json`、`pnpm-lock.yaml`、`tsdown.local.config.ts` 将已有间接依赖 `koffi@3.1.1` 明确列为直接依赖并在本机构建中外置。发布时须保留可解析的原生模块。
- `tests/` 调整了 AGY、原生执行、输入存储、进度、提示词、交付与 UI、视觉协议、QQ、候选及相关夹具。同一会话 mock 保持 thread_id，另测绑定变化。6 个 QQ 非图用例从查找内联内容改为核对原件 ID、文件名、路径、摘要、字节数、path_only、允许读取范围和原文件，确认无内联副本。图片转任务用例仍使用默认 1000 毫秒等待。候选 SQLite 测试使用短临时路径，隔离重放补齐外层说明文件和示例。产品会话一致性检查与 SQLite 备份校验保留。
- `scripts/load-input-output-upgrade.mjs` 与同名 PowerShell 脚本登记加载阶段，`docs/007-architecture.md` 登记新增模块。以下路径相对于 superagent。

## 验收结果与证据

| 范围 | 实测结果 | 本地证据 |
| --- | --- | --- |
| QQ 合成重放 | 3 次单测、2 次串行全文件、两批各 4 次并行全文件均退出 0。目标图片从入队到调度 72–226 毫秒，未计模型回复 | `.cache/dr-qRxKHl/results.json` |
| 保护回归 | 104/104，含原 101 项覆盖范围及新增用例。重算结果与日志共 29 份摘要一致 | 同目录 `manifest.json` |
| 补充定向测试 | 运行时 276/276，文件与交付 144/144，最终补测 220/220，分组有重叠。TypeScript 无输出检查通过 | `.cache/dec12-runtime3.json`、`.cache/dec12-delivery4.json`、`.cache/dec12-final-check.json` |
| 真实 AGY，合成数据 | 7/7，文本、auto 读写和命令、恢复后规则标记、ask 批准、拒绝、取消、只读。拒绝和取消保留原文件 | `.cache/candidates/agy-closure-live-kWIpfX/results.json` |
| 交替文本和单 Agent 会话 | 4/4。版本检查 185 毫秒，四次钩子分别为 5464、5563、5167、5439 毫秒 | `.cache/candidates/agy-closure-live-2xsfxC/results.json` |
| 产品调度器接真实 AGY | 批准前文件不变，批准后完成写入，拒绝后文件不变并等待输入 | `.cache/candidates/approval-live-AGGFao/` |
| 隔离宿主补报 | 合成工作项执行一次，模拟初次汇报失败，两次补报请求只调用一次真实总控，清单不变 | `.cache/candidates/receipt-live-Pwlpwu/result.json` |
| 候选与加载 | 540 个构建输入复核，隔离 5569 页面、接口和前端摘要通过。候选 100 文件，保留 4 个旧分块，正式目录 104 文件 | `.cache/candidates/agy-delivery-2026-12-12-r1/` 下的 `smoke-QriSVp/smoke.json`、`pre-deploy-verification.json` 和 `deployed-check.json` |

## 发布和复核

香港时间 18:17，确认服务空闲后在线备份 SQLite 和 103 个旧 app 文件，复查空闲及整包摘要后加载。备份在 `.cache/input-output-upgrade/agy-delivery-reliability-backup-1797070653402/`，加载记录为同级 `agy-delivery-reliability-loaded.json`。加载时 PID 1300，首页和会话 API 返回 200，实际前端 SHA-256 与候选一致，保留 CLI 账号缓存功能。加载前后 20 张表与密钥配置摘要一致。原任务只读查询可识别历史失败序号 8086，未对原任务提交补报。

在项目根下的 superagent 目录可用 `node scripts/check-delivery-replay.mjs all` 重放。真实账号测试分别使用 `node scripts/check-agy-delivery-live.mjs --live`、`node scripts/check-agy-approval-live.mjs --live`、`node scripts/check-delivery-master-live.mjs --live`，会消耗额度。测试使用独立目录、本机 AGY 和 7890 代理。以后构建使用 `scripts/prepare-agy-worker.mjs` 指向全新候选目录，加载前用 `scripts/check-delivery-candidate.mjs` 核验候选。已部署候选的源基线是旧 app，不能用新 app 重签。

## 依赖复核

对照本轮早期隔离副本 `.cache/dr-gTSHdl/superagent/`，清单和锁文件只增加了已有 `koffi@3.1.1` 的直接依赖声明，包版本、来源和完整性记录均未变化。结果见候选目录下的 `dependency-diff.json`。本机首次安装在建立链接后因元数据查询停滞而停止。另在 `.cache/pi-QP92Qi/` 禁用安装脚本复查，pnpm 从缓存复用 967 个包，独立加载 Koffi 并调用 Windows API 通过。冻结锁文件的默认发布时间校验仍需要元数据，120 个条目未能完成核验。代理复查超过四分钟无连接或日志更新，核对进程身份后停止。保留默认策略，全新安装未判通过。

## 未覆盖范围

本轮未进行全库回归、真实 QQ 收发或 Docker 边界验证。过期、错会话、缺少 allow_once 等异常审批仅有协议测试。未证明官方完整工具清单、所有版本的规则优先级或旧 15/25 秒故障的唯一根因。加载快照一致不能证明整段运行期 SQLite 零写入。未改写旧 deploy-check 自引用摘要或 finalize.log，未重算上一轮 122 项原始证据。新清单单独存放，待日志关闭后生成并排除自身。
