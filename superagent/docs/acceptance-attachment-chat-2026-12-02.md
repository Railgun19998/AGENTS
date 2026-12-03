# 附件增量输入、QQ 远控与聊天引导验收

日期：2026-12-02（香港时间）。实施范围：普通聊天、QQ、任务消息、规划及工作项的附件输入；原件仍存于既有 SQLite 附件库，schema 保持 14。

## 当前行为

- `TaskAttachments.bind` 按本条输入校验，不再将会话累计附件限制为 8 个。单文件 8 MiB；每次最多 8 个、原件合计 24 MiB；图片及 PDF 页图合计最多 32 张、24 MiB，解析文本合计最多 30 万字符。超限明确拒绝并提示分批，原件不截断、不丢弃。
- 普通文字不自动附入任何历史原图、PDF 页面、DOCX / XLSX 解析全文或文本 / 代码 / CSV。新消息只提供本条 `attachment_ids`；`reference_attachment_ids` 指定旧资料并排在新资料之前，合计仍须满足本次输入限制。
- `attachment-context.ts` 提供最近 20 个附件的轻量索引以及 `list_attachments` / `read_attachments`。每轮最多 8 次查询，读取同时校验所有者和当前会话 / 任务，不能凭同名文件或同一所有者读取其他对话。原件及页码保持，摘要不是原文。
- `attachment_notes` 随本次正常响应生成，保存在附件元信息的 `observation`，只接受本次实际发送 / 已确认引导的附件 ID。不批量重跑历史图片，不另发总结请求；没有摘要时保留未知。没有附件的聊天不增加附件查询 Schema。
- 原生运行时同一逻辑输入内复用原连接与会话；宿主查询循环不重复追加已确认的同一附件请求。包含附件原文的原生历史，在下一逻辑输入的安全边界退休，以文字记录、任务记忆与附件索引建立新上下文。运行中的引导不更换会话。旧版本可能包含全量附件的原生绑定首次使用时同样退休。
- API 每次仅使用当前逻辑输入选中的附件；同轮无状态请求可能仍需要当前附件，不能把宿主停止附旧文件夸大为全部运行时内部请求都不重复计费，也不据此推算节省比例。
- 任务规划记录本轮 `planning.attachment_ids`，聊天转计划保留附件库但不自动重传旧原件。工作项先接收索引，确需原文时按 ID 读取，执行包和批准范围不扩大。
- QQ 图片命名为 `QQ_<消息摘要前缀>_<序号>` 的等价连字符格式，重放沿用原附件 ID，不再次下载。同一对话跨消息同名文档依靠附件 ID 和摘要区分。
- QQ 宿主直接处理帮助、最近对话 / 切换对话 / 切换聊天、切换任务、列出项目 / 按项目查找、进入项目 N、选择 / 切换 N、新建对话 [名称]、当前状态 / 当前聊天。空项目也列出；创建空聊天不调用模型。菜单、绑定代次、目标及幂等沿用现有合同。
- QQ 引用支持已确认的 Bot 回复索引，以及原入站消息 `msg_idx` 或 `message_reference.message_id`；引用附件放前面，本次回原会话，不改默认绑定。平台未提供可确认关系时明确拒绝。
- 网页普通聊天默认自动引导，运行时有活动原生 / 步骤边界目标时投递原轮次，用户可切为排队；已有排队消息保持顺序。QQ 支持 `引导 内容` / `排队 内容`。只支持 `next_turn` 的通道明确显示等待本轮结束。
- AGY ACP 在当前 `session/prompt` 尚未结束时，通过同一连接和 session 发送补充 `session/prompt`。以匹配 RPC 回执确认接收；拒绝和未知结果分别处理，未知不重发。专用 stream-json 仍是 `next_turn`。依据 [AGY 官方 ACP 文档](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent)。
- 异步引导拒绝恢复原队列位置；确认之前不将补充要求当作已完成。QQ 引导关联原回复，切换到其他会话后也不会串发。

## 验证记录

最终组合回归 **24 文件、414 项全部通过**，没有失败或跳过；报告：最终测试结果 (local evidence excluded from source export)。覆盖混合十附件、原件字节保持、索引 / 摘要、按需读取、跨对话拒绝、同轮查询不重复附文档、任务累计十附件、QQ 唯一文件名、QQ 第 9 / 10 张与引用、新建空项目聊天、同轮引导、回执幂等、异步拒绝顺序、各运行时和网页。此前 117 项首轮及 68 项修正复验各自独立，不与最终结果相加；这不是全仓测试。

类型检查及独立本机构建、插件构建已通过。原始源码通过临时加载覆盖重建为基线，98 个产物全部与当前服务同名文件逐字节一致；候选仅改变宿主、前端、DSH worker 及共享 reasoner 块，其他资源保持。临时基线构建未改写实际源码。

真实 AGY 1.5.22 在隔离数据库与合成资料目录通过三项：图片随机编号被正确识别，摘要在同一响应生成；后续文字调用附件数组为空且不恢复含图 session，仍能从文字交接保留编号；第一次原生读取工具事件后注入引导，原请求最终回复按新要求改变，接收确认早于原请求结束，补充消息没有新增模型调用。未发送 QQ 测试消息、未操作真实任务。证据：真实 AGY (local evidence excluded from source export)。这不是所有模型或复杂文档质量验收，也没有据此计算 Token 节省比例。

独立候选宿主和无头 Edge 通过 1280 / 390 / 320px 文件面板布局，以及“引用附件 + 排队”的实际前端提交检查，引用沿用原附件 ID、没有再次上传文件，设置页面命令说明可见，没有页面脚本错误。数据和发送响应为合成，未调用模型或 QQ。证据：网页检查 (local evidence excluded from source export)；对应三张截图保存在同目录。首次脚本在小屏查找桌面导航的失败单独保留，不计为产品验证失败或通过。

协议子进程中的 AGY 引导回执先于主请求完成，原请求最终答复包含补充内容；同一进程、session 与活动轮次保持。协议通过不能替代真实账号验收；本轮不主动向 QQ 账号发送诊断消息。

## 文件范围

- 附件：`src/cluster/attachment-context.ts`、`attachment-model.ts`、`attachments.ts`、`runtime-session.ts`、`configuration-model.ts`。
- 对话 / 任务：`src/cluster/conversations.ts`、`model.ts`、`engine.ts`、`orchestrator.ts`、`src/executor/dispatcher.ts`。
- QQ：`src/cluster/qq-model.ts`、`qq-bridge.ts`、`qq-attachments.ts`。
- 引导：`src/executor/adapters/agy-native.ts`、`agy-reasoner.ts`、`guidance-inbox.ts`。
- 网页：`src/client/workspace.tsx`、`attachments.tsx`、`task-steering.tsx`、`qq-settings.tsx`。
- 测试：`tests/attachment-context.spec.ts` 以及既有附件、对话、QQ、原生引导与对应协议 fixture；真实验收脚本 `scripts/verify-attachment-chat-live.mjs`、网页脚本 `scripts/verify-attachment-chat-ui.mjs`。部署脚本 `scripts/update-qq-bot.ps1` 增加独立候选目录参数并限定到项目 `.cache`。
- 维护文档：根目录 `README.md`、`开发文档.md`、`docs/model-integration.md`；`superagent/README.md`、`docs/007-architecture.md`、`docs/windows-cluster.md`、`docs/qq-bot-development-plan-2026-12-02.md` 与本记录。主开发文档更新为 1.75，历史验收仍保留各自范围。

## 本机加载

2026-12-02 **19:17（香港时间）**，再次核对原始构建与实际服务一致，并确认任务、聊天、引导队列、记忆、待审批和相关 Effects 全部空闲后，在线备份数据库及运行产物，加载独立候选并恢复 4178 服务。20 张业务表及密钥摘要保持，schema 14；原配置、头像、消息、附件和其他已有改动保留。实际 HTTP 为 200，页面加载的前端脚本摘要与最终候选完全一致，QQ 连接恢复为 connected，原绑定保留。

加载证据：部署与保留检查 (local evidence excluded from source export)、实际页面与脚本检查 (local evidence excluded from source export)。数据库备份 `.cache/qq-update-1796210248323.sqlite`，运行产物备份 `.cache/qq-app-backup-1796210249641`。最终维护文档还检查本地链接，结果见实际加载检查文件。

QQ 新命令、引用与跟进通过宿主协议和隔离网页检查，本轮未再向真实 QQ 客户端发送测试消息。真实 AGY 验证限于上述合成资料及原生读取步骤；其他运行时没有新增真实账号验收，也不宣称已测得统一的视觉 Token 节省比例。
