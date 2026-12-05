# QQ 实机按钮回调入口排查

日期：2026-12-05，香港时间。状态：21:36:34加载指令按钮修复；21:37:13真实QQ批准计划与执行范围，原只读测试随后completed，用户确认收到成功回执，实机审批验收通过。

用户报告审批`d679966c841b1343`点击后一直转圈。21:22核对：该审批仍pending，任务处于awaiting_plan_approval，QQ connected，但`qq-interaction:`为空，且最近控制和ACK记录仍停留在12月4日。当前完整应用包因后续Codex发现修复与上次QQ候选不同，但四个QQ模块逐字匹配上次正式QQ修复，排除QQ模块被旧代码覆盖。

本次先添加两层诊断，保留授权门槛与原审批处理：

- `qq-bot.ts`：网关收到`INTERACTION_CREATE`时，在业务回调前记录字段类型、是否有外/内ID及有限的场景字段，不记录账号、事件ID、按钮内容、消息正文或凭证。
- `qq-bridge.ts`：将缺少有效事件编号、账号不匹配、场景过滤和缺少按钮操作内容分别记录为`interaction_rejected`；网关诊断不会把连接状态从connected改成诊断名称。

类型检查和QQ传输/桥接2文件59项通过；后续补充入口拒绝脱敏回归。隔离构建后，候选只替换当前`local-host.js`内QQ模块，另99个应用文件保持，保留后续Codex发现更新。21:27:01通过原空闲保护、在线数据库/应用备份和来源清单核验加载，100个应用文件匹配候选，20张业务表、密钥和实际前端保持。21:27:02确认QQ connected，当前审批与待确认任务保留，没有自动批准或停止任务。

已请求用户发送“帮助”并点击原本要选择的审批按钮，用以区分普通消息是否到达、按钮事件是否到达以及入口是否过滤。原卡过期后以当前新卡为准。

## 实机定位与修复

21:30:06“帮助”正常到达并回复；用户随后确认点击仍转圈，网关层未出现任何`INTERACTION_CREATE`诊断，入口拒绝记录也为空。由此确认本次点击没有通过回调通道投递给宿主，排除入口误过滤；不能从本地日志判断QQ平台内部未投递的原因。上次改进ACK与结果持久化不能解决回调根本未到达的问题。

按[QQ官方按钮协议](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/trans/msg-btn.md)，C2C控制统一改为`action.type: 2`和`enter: true`，点击由QQ自动发送`action.data`，走已实测正常的C2C消息通道。权限仍为type 2，宿主绑定账号、AppID、代次、审批快照、版本、有效期及完整送达门槛保持。旧回调接收和ACK兼容保留。

已发送旧卡的按钮不会自动改变。用户明确发送`查看审批 <编号> <页码>`时，对仍然有效且已送达的原页重新展示当前控件，使用原请求消息ID的摘要作为稳定view投递键；重复入站不重复发送。此操作不改变原审批编号、内容、范围、期限或批准条件，过期或变化的请求仍拒绝。未知发送结果不自动重发。

最终类型检查及7文件113项通过，覆盖实际指令按钮线协议、无任何回调时通过C2C一步批准计划和执行范围、他人账号拒绝、重复消息只生效一次、当前页控件刷新以及旧回调兼容；独立候选宿主和编译后自动发送按钮检查通过。

21:36:34正式加载，20张业务表、密钥和实际前端保持；100个应用文件匹配候选，只有local-host.js变化，其他99个文件保持，包括此前Codex发现更新。备份为`.cache/input-output-upgrade/qq-intake-backup-1796477784415/`。

## 真实QQ验收

用户在QQ发送`查看审批 30fdd85a0a1ed546 1`，21:37:10成功收到同一审批的新卡，然后实际点击“允许本次”。21:37:13通过C2C消息一次批准plan与execution，审批记录done且result.decision=approve；21:37:59只读核对原任务为completed、version 47。用户随后明确确认QQ收到“已允许本次，结果已写回原会话”回执。

成功回执的HTTP请求响应超时，发送账本仍为unknown，但用户已确认实际收到；本轮保留该事实，不自动重发、不把HTTP未知强改为sent，也不重放审批。本轮自动测试不调用真实QQ或模型；实机验收由用户点击原有只读测试触发实际执行，未创建额外业务任务或代替用户批准。

实机证据：`.cache/qq-intake-2026-12-05/real-command-approval.json`；最终回归：`command-tests.json`；编译/独立宿主：`candidate-smoke.json`；正式加载：`.cache/input-output-upgrade/qq-intake-loaded.json`。

文件：`src/cluster/qq-bot.ts`、`src/cluster/qq-bridge.ts`、`src/cluster/qq-approvals.ts`、`tests/qq-bot.spec.ts`、`tests/qq-bridge.spec.ts`、`tests/release-candidate.spec.ts`、`scripts/prepare-qq-reliability.mjs`、`scripts/verify-qq-reliability.mjs`、`scripts/load-input-output-upgrade.mjs`和`.ps1`，以及README、架构索引、本文与根开发文档。

证据：`.cache/qq-intake-2026-12-05/diagnostic-tests.json`、`.cache/input-output-upgrade/qq-intake-loaded.json`。备份：`.cache/input-output-upgrade/qq-intake-backup-1796477206461/`。
