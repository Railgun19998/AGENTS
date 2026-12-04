# QQ 私聊按钮权限修复

日期：2026-12-04，香港时间。

## 原因与行为

审批概览的“查看详情”沿用通用 QQ 按钮发送器。原实现使用 `permission.type: 0` 并把 C2C `user_openid` 当成 `specify_user_ids` 的用户 ID，QQ 客户端可能在事件发出前就提示无权限。消息发送成功只能证明卡片下发成功，不能证明客户端允许点击。

改为单聊按钮统一使用 `permission: { type: 2 }`。回调仍来自官方传输，`QQBridge.receive` 继续拒绝非绑定账号、其他 AppID、群聊和频道；审批继续核验快照、版本、绑定代次、期限及完整送达回执。未修改后端授权范围或审批领域方法。

长审批继续按需分页：先发概览，点击“查看详情”发送第二页，再点“查看下一页”获取后续页，批准只在末页出现且全部必要页成功送达后才生效。未要求一次发送全部卡片。旧卡片的按钮参数不会随更新改变，旧审批失效后需使用当前的新卡。

## 验证

- 修复前定向回归复现四项失败，均为旧 `type: 0` / `specify_user_ids` 参数。
- 更新原协议断言，覆盖 6、7、25 个按钮的全部权限字段与原布局、回调数据。
- 真实 Store、审批领域及 QQBot 序列化组成隔离回归：从实际生成的按钮数据构造 C2C 回调，逐页发送；非绑定账号不能翻页或批准，缺页不能批准，重复事件和重复批准只生效一次。
- 按钮、桥接、审批卡、加载保护和文档五个文件共64项通过。类型检查与独立本机构建通过，候选编译后的按钮参数、独立空库宿主启动、QQ默认关闭及HTTP实际前端字节检查通过。
- 扩展附件组合共79项，72项通过、7项失败；使用隔离别名恢复修复前按钮实现后，同样7个附件测试失败。其中6项仍断言旧内联附件载荷，1项任务图片等待失败；初轮该项另受Windows临时目录清理占用影响。保留两份报告，未将此组合报告为全通过，也未改动附件实现。
- 自动测试使用模拟QQ接口，不发送真实QQ消息、不调用模型；手机QQ实际点击仍需新审批卡观察，独立HTTP检查不替代真实客户端验收。

证据：`.cache/qq-button-permission-tests.json`、`.cache/qq-button-permission-baseline-tests.json`、`.cache/qq-button-permission/candidate-smoke.json`，增量范围见`.cache/input-output-upgrade/qq-button-permission/prepared.json`及完整`release.json`。

## 文件与加载

源码及测试：[qq-bot.ts](../src/cluster/qq-bot.ts)、[qq-bot.spec.ts](../tests/qq-bot.spec.ts)、[qq-bridge.spec.ts](../tests/qq-bridge.spec.ts)。

使用[增量候选脚本](../scripts/prepare-qq-button-permission.mjs)从当前正式包复制候选，要求新旧编译模块仅按钮权限块不同，其余正式文件保持；通过原加载器新增的 `qq-button-permission` 阶段执行来源清单、空闲、在线备份和保持性检查。保护回归复用 [release-candidate.spec.ts](../tests/release-candidate.spec.ts)。

用户结束原业务任务并明确授权后，于09:35:57（香港时间）完成正式4178加载。加载前空闲检查通过，候选完整来源仍匹配；在线备份后再次校验，再替换单处按钮权限块。111个应用文件与候选一致，其余110个文件保持，实际前端、20张业务表及密钥保持性核对通过。

09:36:27只读复核确认QQ为connected、启用状态和原绑定/配置保持、实际编译按钮权限为type 2，schema沿用15。未重放或恢复已终止任务，未主动发送真实QQ测试消息。旧卡片仍保留原按钮参数，手机实际点击需用新卡验证。

加载证据：`.cache/input-output-upgrade/qq-button-permission-loaded.json`、`.cache/qq-button-permission/final-readonly.json`。备份：`.cache/input-output-upgrade/qq-button-permission-backup-1796348148743/`。
