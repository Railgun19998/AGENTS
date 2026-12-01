# 自动完成与总控收尾（2026-12-01）

对应工作区开发文档 1.63。按用户要求取消最后的人工交付确认，保留计划、执行范围和工具权限确认。

## 当前行为

- 本轮工作项全部结束且独立验收全部 passed 后，Engine 在同一事务重读文件核对 SHA256、保存清单及 `completed_at`、撤销 Grant、进入 completed，并排入总控收尾作业。不会伪造用户批准或写入 `confirmed_by`。
- 总控自动整理成果、实际检查及未验证边界，保留原文件汇总卡片与排队 / 运行状态。收尾失败在群聊显示，完成结果保留；同一清单不会重复生成回复，已开始却中断的调用不自动重发。
- 任务详情与群聊移除交付确认按钮、弹窗及总控 approve_delivery / reject_delivery 可用动作。成果预览、下载、版本和独立验收记录继续可用；失败或缺少证据仍保持 verifying，并显示真实阻塞原因。
- 从 completed 开始新工作时，旧成果 ID 归档，本轮候选只包含尚未交付成果。返工未完成轮次仍复用其已有版本并要求新检查。升级前已重新规划的旧任务可依据历史人工交付批准时间识别已交付版本；不从自然语言推断批准。
- 旧 awaiting_delivery_approval 仅在全部工作项已完成时重新检查后自动完成。历史 confirmed_at / confirmed_by 保留兼容；旧 delivery 审批 API 仅为遗留客户端兼容，不是新任务的完成入口。

## 验证与加载

最终定向回归 **9 文件 239/239 通过**，覆盖自动完成事务回滚、一次总控答复、文件汇总、失败可见性、重启恢复、旧文件缺失的两种历史路径，以及只有历史成果时的文件入口。报告：最终回归 (local evidence excluded from source export)。此前 229 项与 39 项专项结果为中间批次，不相加。

`npm run typecheck`、隔离输出目录的本地构建和插件构建通过。构建记录：本地构建 (local evidence excluded from source export)、插件构建 (local evidence excluded from source export)。本轮未新增真实账号模型调用或浏览器视觉验收；流程使用真实 Engine / SQLite / Effects 和受控模型，界面使用 JSDOM。

09:09（香港时间）确认 4178 的 10 个任务、消息、原生连接和 Effects 队列空闲后在线备份并隐藏重启。只替换三个运行产物中的相关模块，反向还原可逐字匹配原构建，其他模块不变；20 张业务表与密钥摘要核对一致，HTTP 200。记录：初次加载 (local evidence excluded from source export)、范围 (local evidence excluded from source export)。

随后用户已启动新任务，保留原服务及其运行；09:12 仅原子替换前端资源，补上仅有历史成果时的入口，不打开正式数据库、不重启进程。实际 HTTP 资源摘要与候选一致，其他 98 个 JS 文件和密钥摘要保持。记录：前端补充加载 (local evidence excluded from source export)。未自动执行截图后的返工计划或重跑原成果。
