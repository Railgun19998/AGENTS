# 成果验收与正式交付

日期：2026-11-30。对应工作区开发文档 1.53。

## 已实现的流程

1. 总控规划制作 / 修改和依赖其成果的独立 verifier。原授权、Ticket / Assignment 与 Effects 继续负责派发。
2. 宿主从制作报告 `delivery.files` 登记实际文件，冻结字节、SHA256、版本与来源；也支持已有 file 可视化资源和纯文字报告快照。数据保存于原 SQLite KV，schema 保持 14；本机文件每个最多 8 MiB、单次最多 24 个且合计 24 MiB。
3. 验证成员收到确定版本并提交 `delivery.checks`，包含 artifact_id、sha256、status、method、evidence。当前验证会话继承已批准工具范围与权限，显式只读范围继续有效；可在计划许可内运行校验命令或生成独立报告，不得修改被验收成果。制作成员自验、过期 ID / SHA256、被改动的文件、非验证角色提交检查均拒绝。后续权限回归修复见 [验证工具权限修复](acceptance-verifier-permissions-2026-11-30.md)。
4. 所有工作项完成且当前候选成果的独立检查全部 passed，才生成绑定计划、成果与检查 ID 的清单并进入 awaiting_delivery_approval。多个检查中的失败、pending / not_applicable 或缺少检查均不能被自动通过。
5. 用户在任务中心或群聊审阅预览、下载及验收证据后确认；也可在群聊明确确认当前清单。Engine 在同一事务校验所有者、版本、清单指纹、文件摘要和幂等键，登记批准、确认时间和 completed 事件，撤销原执行 Grant。重复同键请求返回原回执。
6. 退回进入 verifying，保留文件和验收原文。用户交给总控规划必要返工或复验，新计划按原流程确认；旧检查不能用于新计划。升级前任务缺少结构化验收时，不能仅凭自然语言“通过”结单。

成果预览 / 下载使用 `GET task-groups/:id/results/:artifact/preview|download`，校验任务 / 所有者及同源导航；字节来自不可变快照。支持文本、JSON、图片、PDF 和隔离 HTML 预览；Office 原文件可下载。项目永久删除同步清理成果与字节快照。

## 验证与边界

- 最终相关组合 **17 文件 320/320 通过**：`.cache/delivery-targeted-final.json`。包括旧成果文件丢失仍保留原报告并允许规划返工，不以导入失败阻断后续修复。该组合与下面的早期定向检查重叠，不累加。
- 新增核心及界面定向 24/24 通过：`.cache/delivery-focused-final.json`。后续相关回归单独记录，不将重叠组合相加。
- 五类接入的报告、只读验证和交付合同使用受控模型检查。真实 Codex 使用当前配置的模型，在隔离数据库和合成目录实际创建 result.json、运行数值 / SHA256 断言，并提交独立 passed 记录；保存实测 0 和 null，用户确认后 completed，32 条工具事件。证据：`.cache/task-delivery-live-evidence.json`。脚本的 BOM 解析和回执 JSON 序列化比较修正后复用原执行，没有重跑制作或重复批准。
- 本地候选构建与插件构建通过，日志为 `.cache/delivery-local-build.log` 和 `.cache/delivery-plugin-build.log`。实际无头 Edge 在 1197 / 390 / 320px 检查交付审阅、确认完成、群聊退回、文件预览与原字节下载，无横向溢出；已查看截图，验收浏览器和隔离服务已关闭。证据为 `.cache/task-delivery-ui-evidence.json`。
- 真实 Codex 证据不代表所有供应商、模型或复杂业务质量均已通过。Office 通用渲染、真实分页 / PPT 版式和移动设备 / LAN 不在本轮流程验收结论内。内联二进制成果无法实际检查时必须保持 pending；容器文件不得由宿主越界读取。
- 另行运行的全仓 JSDoc 约束发现 9 个既有类缺少紧邻的 JSDoc，涉及本轮外的模块；本轮新增 TaskDelivery 已补齐。该检查与通过的定向功能组合分开记录，不宣称全仓通过。
- 扩大组合 `.cache/delivery-final-tests.json` 为 324/326；其中缺少的规划诊断模块索引已同步修正。另一项普通聊天测试仍要求原生续会话重复携带 chart_type，与当前 `persistentReasoner` 保留原会话、清空重复 conversation 的行为不一致；该条不作为本次交付功能通过证据，也未修改普通聊天实现或测试来掩盖差异。

## 本机更新

2026-11-30 22:58（香港时间）在总控消息处理完成且所有任务、对话、记忆及运行时连接空闲后在线备份并更新 4178。首次检查遇到一条待处理总控消息时保留原服务，等其自然完成后重新检查，没有删除队列或中断调用。更新后首页 200，98 个候选文件逐一一致，20 张业务表与密钥摘要保持。证据：`.cache/task-delivery-host.json`；备份位置记录在该文件中。

未重新执行正常数据库中的业务任务，未自动把历史 verifying / cancelled 任务变成通过。已有任务缺少结构化成果 / 验收证据时仍需通过新的补验收或必要返工计划处理。文档链接检查覆盖根文档和配套说明，无缺失，见 `.cache/delivery-doc-links.json`。
