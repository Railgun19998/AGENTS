# QQ 按钮确认、审批结果与工具摘要

日期：2026-12-04，香港时间。当前状态：23:29:16正式加载4178完成，23:29:27确认QQ connected；修复后的真实QQ新卡点击待验。

## 故障与处理

真实记录中，审批 `2855ea5d5d91114a` 于21:38:42成功，成功回执发送结果为unknown；21:39:08再次点击时出现ACK网络异常HTTP 0。审批决定与QQ客户端提示属于独立结果。旧实现丢弃底层网络异常，无法从历史记录还原当时的DNS、代理、TLS或连接状态；本次不把模拟故障当成原始网络根因。

`QQBridge`先验证官方传输来源、AppID、绑定账号和单聊场景，去重并把规范化点击保存至现有KV的`qq-interaction:`，同时持久化`qq_interaction` Effect。只有事务提交后才开始ACK；业务处理等待该独立确认尝试结束，随后沿用原审批领域校验。回滚不发ACK，解绑取消待处理点击，重启恢复已接收的点击。发送中的ACK在重启后标为unknown，避免重复确认；已提交业务通过原事件去重与审批幂等键保护。

`QQBot`的ACK整个过程限制为2秒，包含等待共享token刷新、HTTP请求和响应体读取。超时后不再迟发ACK，不自动重试未知结果。HTTP、业务错误码仍保留；网络异常补充阶段、白名单错误码和耗时，不记录原始异常消息、请求头、URL或凭证。任何网络完全中断仍可能导致QQ自己的错误提示；此修复改善确认时序与诊断，不承诺网络故障期间客户端提示成功。

当前排查环境中，原生fetch访问QQ网关连续三次在5秒超时；同一地址经环境代理124毫秒返回401，证明请求已到QQ且未携带认证。项目持久设置为environment。QQ原请求没有显式接入既有网络策略，现改为使用`networkDispatcher`，REST和WebSocket共用QQ实例私有dispatcher，支持直连、环境及手动模式；不会设置全局dispatcher、写入代理地址或切换节点。网络配置在QQ连接重新启动时读取。此对比证明当前排查环境的路由差异，不推断旧宿主进程当时的环境或断言原截图只由代理造成。

审批成功或拒绝时，在原审批记录中保存`result.decision`和时间。重复点击与`审批状态 <编号>`查询明确返回已允许或已拒绝，不再执行领域方法；新绑定不能查询旧代次。历史done记录没有具体决定时明确说明，避免猜测。成功回执投递失败或unknown继续沿用原发送账本，不盲目重发消息或重放审批。帮助和新审批卡提供查询指令。

工具审批由程序从执行者、操作类型、命令预览、目录、理由、文件路径及申请权限生成概览，没有额外模型调用或token消耗。短卡在全文前显示概览，长卡先概览后按需完整详情；不从命令猜测“安全”或“只读”，完整命令、变更和未知参数仍保留，只有必要详情全部送达后才允许批准。不可分割超长字段仍转网页完整审阅。

## 修改文件

- `src/cluster/qq-bot.ts`：有界ACK、脱敏网络诊断与项目网络策略。
- `src/cluster/qq-bridge.ts`、`src/app/effects.ts`：持久点击、提前确认、恢复与取消。
- `src/cluster/qq-approvals.ts`：明确决定及查询。
- `src/cluster/qq-approval-card.ts`：工具审批概览。
- `src/client/locales.ts`：按钮队列健康项名称。
- `tests/qq-bot.spec.ts`、`tests/qq-bridge.spec.ts`、`tests/qq-approval-card.spec.ts`、`tests/locales.spec.ts`、`tests/release-candidate.spec.ts`：故障与兼容回归。
- `scripts/prepare-qq-reliability.mjs`、`scripts/verify-qq-reliability.mjs`、`scripts/load-input-output-upgrade.mjs`、`scripts/load-input-output-upgrade.ps1`：增量候选、编译/独立宿主检查及原保护加载器的新阶段。
- 本文、`README.md`、`docs/007-architecture.md`与根目录`开发文档.md`：行为和验证边界。

## 验证与加载

初轮修正异步回归等待及缺失导入后，6文件97项通过，类型检查通过。随后增加ACK响应体超时、摘要全字段上限、历史决定兼容及新阶段加载保护，最终结果以本节后续记录为准。

本机构建写入`.cache/qq-reliability-2026-12-04/build/app/`，未直接覆盖正式目录。修改前源码单独重建，四个QQ编译模块逐字匹配当前正式基线；候选仅替换`local-host.js`中的四个QQ模块并补充私有网络导入，以及`local-ui.js`的一项健康名称，其他98个文件保持。来源和候选完整SHA-256清单由`release-candidate.mjs`封存，加载前、备份后和安装前继续验证。

最终类型检查通过，7文件109项全部通过。空数据库候选宿主HTTP 200、QQ默认关闭、实际前端SHA-256匹配，编译后的摘要、模拟204 ACK与event_id被动回复、默认私有dispatcher检查通过。本机模拟代理覆盖environment和manual两种配置下的token请求与WebSocket CONNECT，不向公网代理测试服务器发送真实QQ请求。概览中的预览可限长，详情仍保留完整执行者、命令和所有审批字段。

加载前原空闲保护报告`Native work active`：原QQ只读测试任务处于waiting_input，assignment仍为running、native为failed、report为blocked，4178无监听。用户明确授权“结束旧测试并加载修复”后，先备份数据库并后台启动原宿主，通过原stop领域接口停止原测试；最终状态cancelled，保留历史，未清理数据库或放宽保护。

23:26:38首次加载成功。最终完整性检查补回详情中的完整执行者名称，重新通过类型检查、109项回归及编译/独立宿主检查，再从已加载包制作仅变更local-host.js的最终增量，保留其余99个文件。23:29:16经空闲保护、来源核验、在线数据库和应用备份完成最终加载，100个应用文件与封存候选一致，20张业务表及密钥摘要保持，实际服务前端匹配。23:29:27只读确认QQ connected、原测试cancelled、完整应用树匹配。本次没有创建新的业务任务、调用真实模型或主动发送QQ测试消息。

最终备份：`.cache/input-output-upgrade/qq-reliability-backup-1796398146540/`。原测试停止前备份：`.cache/qq-reliability-2026-12-04/before-task-cancellation-1796397941656/`。证据：`final-tests.json`、`candidate-smoke.json`、`final-live.json`及`.cache/input-output-upgrade/qq-reliability-loaded.json`。首次加载记录保存在`.cache/qq-reliability-2026-12-04/initial-loaded.json`。

证据目录：`.cache/qq-reliability-2026-12-04/`；候选清单：`.cache/input-output-upgrade/qq-reliability/release.json`。本轮未主动发送真实QQ测试消息，真实客户端的修复后新卡验收尚未进行。
