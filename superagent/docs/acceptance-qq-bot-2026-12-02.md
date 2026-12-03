# QQ 官方机器人实施与验收记录

日期：2026-12-02（香港时间）。当前范围：WebSocket、图片与常用文件双向接入。本人账号文字聊天和多种发送能力已验证；真实附件入站及模型处理仍单独记账。下文先保留 01:42 首版记录，最新修复与证据见文末 1.69。

## 已实现

- 设置、独立项目密钥槽、脱敏状态、一次性绑定码、解绑及接入/投递记录。
- 普通聊天与任务群聊共用原总控、模型、收件箱和网页记录；明确的入站/本次答复关联，网页/后台消息不广播。
- 对话菜单、项目 ID 筛选、分页、默认选择持久化、草稿确认、官方引用索引路由。
- 计划与执行审批、任务原生工具、普通聊天工具三类领域适配；真实句柄、快照/版本/执行尝试校验、完整送达门槛和补充问题 ID 答复。
- 原 SQLite KV/Effects 投递账本、确定性 Unicode 分片、按钮拒绝后文字降级、主动拒收、unknown 与明确人工重发。
- WebSocket Identify/Resume、心跳 ACK、重连退避、失效会话重建和宿主退出清理。未增加依赖，schema 保持 14。

## 验证层次

`tests/qq-bot.spec.ts` 使用模拟 HTTP/WebSocket 检查官方线协议；`tests/qq-bridge.spec.ts` 使用真实 Store、Engine、队列和原生协议 fixture。六类现有总控运行时均检查固定目标入站队列合同，未调用用户真实账号或供应商。原生任务审批使用真实 NativeDispatcher 和存活 fixture；普通聊天问题通过真实 ChatTools 等待句柄。运行时专用工具实现仍由已有原生回归覆盖。

浏览器脚本 `scripts/verify-qq-ui.mjs` 使用独立数据目录、端口和无界面 Edge，检查原业务消息、QQ 来源、投递状态、配置保存、密码框及 unknown 重发确认，并分别检查 1280 / 390 / 320px。该脚本不接 QQ 账号、不提交模型请求。

本次验证命令：

```powershell
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vitest/vitest.mjs run tests/qq-bot.spec.ts tests/qq-bridge.spec.ts
node node_modules/vitest/vitest.mjs run tests/docs.spec.ts
$env:CLUSTER_BUILD_DIR = '.cache/qq-build/app'
npm run local:build
npm run build
node --experimental-transform-types scripts/verify-qq-ui.mjs
```

最终执行结果与实际服务加载状态在本记录末尾登记。

## A01–A18 对照

| 编号 | 本地已覆盖 | 尚待真实验证 |
| --- | --- | --- |
| A01 | 令牌/业务错误、Identify、心跳、Resume、失效会话、API 回执协议 | 用户 Bot 身份、传输资格、单聊接收和回复 |
| A02 | 绑定限时/单次、外部账号隔离、旧/伪造菜单凭据 | 真实 QQ 用户事件字段 |
| A03 | 最近列表、项目 ID 筛选、固定分页、选择持久化和草稿确认 | QQ 客户端菜单与按钮表现 |
| A04 | 稳定 ID 菜单、旧页/旧菜单失效；领域层复核目标访问权 | 真实列表规模下的交互体验 |
| A05 | ref_msg_idx → 回执 ref_idx 精确映射；引用 A 不改默认 B；不明引用不回退 | 平台是否为该账号提供可用引用索引 |
| A06 | 原普通聊天/任务队列、原消息和完整答复、修订游标 | 各实际总控运行时端到端一轮 |
| A07 | 仅跟踪原 QQ 入站消息；网页提问和后台事件不生成答复投递 | 长任务实际业务验证 |
| A08 | A 中连续问答、排队后切 B、A 的延迟答复目标固定 | 真实客户端顺序与平台限频 |
| A09 | 稳定消息/事件 ID 去重、原队列幂等、审批只处理一次 | 官方断线重放 |
| A10 | Unicode 完整分片、被动窗口/次数策略、主动拒收、unknown/人工重发 | 实际平台配额、错误码与主动权限 |
| A11 | 三类原领域入口与实时等待对象；问题 ID 答复 | 各运行时真实审批协议 |
| A12 | 请求指纹/版本/执行尝试、网页先处理、解绑失效 | 真实双端同时操作体验 |
| A13 | 过长/不完整送达的卡片不能批准，普通“允许”不能回答问题 | 手机阅读长卡片 |
| A14 | 发送中断恢复 unknown，原生句柄不凭旧记录恢复；模型队列沿用原恢复语义 | 实际宿主断电/网络环境 |
| A15 | 原会话来源/投递显示及三种宽度的独立浏览器检查 | 用户实际手机 QQ |
| A16 | Secret 仅 dotenv、绑定码仅摘要、令牌仅内存、普通响应/模型输入无上述凭证 | 实际平台诊断内容复核 |
| A17 | 禁用/解绑取消未发送内容、旧代次不可人工重发给新账号 | 官方好友/接收权限事件 |
| A18 | 相关聊天、任务控制、审批、设置、来源增量与数据兼容回归 | 真实业务流程综合验收 |

## 使用与剩余条件

打开「设置 → QQ 机器人」，直接在密码框填写 AppSecret，配置 AppID/沙箱后启用。绑定码只返回给本次生成操作；在 QQ 单聊发送「绑定 <码>」，随后选择目标。机器人需在平台开通相应单聊事件并允许本人使用。开始前可只观察各能力的“尚未验证”状态，令牌成功不会把其他能力标为可用。

01:42 首版验收时尚未配置真实 Bot 凭证，当时未记录账号成功或配额承诺；后续本人账号验证与图片 / 文件扩展见文末。已实现 WebSocket 传输；如果实际账号只支持 Webhook，还需实现并配置独立的、QQ 可访问的 HTTPS 验签入口，当前本机管理服务不能充当公网入口。QQ 群聊和语音尚未接入；手机无法访问的 127.0.0.1 链接不会放进审批卡。

新增持久数据在原 KV 表中，已有记录缺少 QQ 字段时仍按网页来源读取。回滚先关闭集成，再恢复原宿主构建；保留业务数据库、dotenv 和 `qq-*` 账本，不恢复失效原生句柄。

## 01:42 首版结果（历史）

- 类型检查通过；两种构建（本机独立构建、DSH 插件构建）均通过。
- 最终相关回归 13 文件 267 项通过，其中 QQ 协议/领域 22 项，文档 6 项。包含已有聊天、任务消息、排队、设置、权限及原生执行回归。
- 独立无界面浏览器 6 项宽度检查通过：1280 / 390 / 320px 的业务会话与 QQ 设置。人工检查截图确认来源标签可见、正文和投递状态完整、复选框与密码框可读。证据：`.cache/qq-ui-1796146943186/evidence.json`，同目录包含六张截图。
- 01:42（香港时间）更新本机 4178 前检查任务、记忆、普通/任务消息、相关 Effects、普通工具请求均为 0；完成在线 SQLite 备份与应用构建备份。更新后核对 20 张业务表逐表行数/内容摘要、密钥文件摘要均保持，schema 14。保留记录：`.cache/qq-update-before.json`、`.cache/qq-update-after.json`；备份：`.cache/qq-update-1796146959620.sqlite`、`.cache/qq-app-backup-1796146961002`。
- 实际 4178 只读浏览器检查通过；服务返回的 `local-ui.js` SHA-256 与候选构建一致，QQ 设置实际可打开，默认关闭、密码框为空。证据：`.cache/qq-live-1796147038499/evidence.json`。未保存实际 Bot 配置，未向 QQ 发消息，未调用实际模型。

新增文件：`src/cluster/qq-model.ts`、`qq-bot.ts`、`qq-bridge.ts`、`qq-delivery.ts`、`qq-approvals.ts`，`src/client/qq-settings.tsx`，两项 QQ 测试和本验收记录。运维/验收脚本为 `scripts/verify-qq-ui.mjs`、`verify-qq-live.mjs`、`check-qq-update.mjs`、`update-qq-bot.ps1`。

修改原宿主/HTTP/Effects、消息类型/来源写入、三类审批存活查询与事务提交时机、会话渲染/增量游标、设置入口、样式/翻译和测试 fixture。同步根 README、主开发文档、QQ 方案及架构索引。真实账号和仅 Webhook 账号的待办边界仍按上文保留。

## 1.69 富文本诊断、标题与重复记录、附件扩展

用户已配置本人 Bot 并确认文字聊天可用，随后授权至多三条富文本诊断消息，以及图片 / 其他附件双向接入。三条诊断仅调用 QQ 平台，不调用模型；结果保存在 `.cache/qq-diagnose-buttons-result.json`：

| 请求 | 实际结果 |
| --- | --- |
| 单独 Markdown | HTTP 200 / code 0 |
| 原六行内联键盘 | HTTP 400 / code 40034029，行 / 列超限 |
| 六按钮改为三行、补齐动作字段 | HTTP 200 / code 0 |

根因是键盘布局，不能据此判定 Markdown 无权限。现按[官方限制](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/trans/msg-btn.md)最多五行、每行最多五项排布，状态分别根据实际回执恢复。文本降级保存原平台错误码，避免成功后丢失诊断原因。

普通 QQ 业务答复去掉自动添加的「项目 → 对话」标题，固定目标和引用映射保留。实际旧聊天同时渲染原消息与 `chat-user:<id>:<chunk>` / `chat-reply:<id>:<chunk>` 记忆索引导致双份，现仅在原消息 ID 已显示时过滤对应索引副本，不删除数据库内容、不按相同正文合并。回归包含两个不同 ID 的相同问候仍各显示一次。

### 图片和文件合同

- 入站：PNG / JPEG / WebP / GIF、PDF、UTF-8 文本 / 代码 / CSV、DOCX、XLSX，复用原附件存储、归属校验、普通聊天及任务收件箱。`qq_receive` 持久工作保持附件和后续正文顺序，重复事件不重复提交，解绑 / 目标失效取消；下载只访问官方 HTTPS CDN，固定已校验公网 DNS、拒绝重定向，15 秒超时。
- 限制：单文件 8 MiB、每条最多八个且合计 24 MiB，后续沿用任务累计限制。Office 解压最多 32 MiB、4096 项，提取最多 256 KiB；DOCX 提取文字 / 表格但不转换内嵌图或版式；XLSX 保留单元格、数字格式、合并范围、公式及已有缓存，区分零值、空白、无缓存，不重算或联网。旧 DOC / XLS 请转换，PPTX、语音、视频、压缩包未接入自动解析。原文件保持可下载。
- 出站：本次答复中登记的图片或文件 Artifact 按同对话范围读取固定字节，经文件上传 `srv_send_msg:false` 和独立 `msg_type:7` 发送。保存 `file_info` / TTL 和逐片状态，已发送正文不重放、未知结果需人工确认、不重调模型。普通状态响应不回显签名链接或 `file_info`。
- 新依赖：运行时 `exceljs@4.4.0`、`mammoth@1.13.0`，测试 fixture `jszip@3.10.2`。两种构建将 Office 解析库作为外部依赖，避免 CommonJS 资源定位问题。

### 本人 QQ 真实证据

| 能力 | 证据与界限 |
| --- | --- |
| 身份、连接、文字聊天 | 实际 WebSocket 已连接，用户确认聊天可用 |
| Markdown / 键盘 | 上述三个真实平台请求；修正布局后成功 |
| 图片上传与发送 | 合成蓝底 PNG，上传和发送均 HTTP 200 / code 0，收到消息回执；`.cache/qq-diagnose-image-result.json` |
| 文件上传与发送 | `AGENTS-attachment-test.csv`，37 字节，含数值 0 与 1.2345；上传和主动发送均 HTTP 200 / code 0；`.cache/qq-diagnose-file-result.json` |
| 引用索引 | 既有实际平台成功回执包含索引并已在本绑定记录 |
| 图片 / 文件入站 → 总控 → 答复 | 自动化合同通过，尚待本人在 QQ 回发附件后核验；不能以文件发出成功代替模型识别 |
| 各运行时真实账号、审批全流程 | 仍按 A01–A18 未完成项分别验收，不以本轮协议 fixture 代替 |

本轮新增 `src/cluster/qq-attachments.ts`、`office-input.ts`、`tests/qq-images.spec.ts`、`office-input.spec.ts` 与 Office fixture；修改 QQ 连接 / 桥接 / 投递 / 类型、网页历史与设置、附件解析 / 选择、Effects / 健康标签、构建依赖及相关测试和文档。密钥未写入文档或聊天。

### 本轮回归

12 个测试文件共 125 项通过，报告 `.cache/qq-attachments-final-tests.json`：QQ 线协议、按钮边界、无标题答复、历史去重、图片 / PDF / TXT / CSV / 代码 / DOCX / XLSX 入站、文件成果回传、同目标顺序、重复事件、解绑、未知结果人工重试、Office ZIP 限制、原字节、零值与公式缓存均有覆盖。随后补充禁用后再启用不会恢复旧附件下载、文件失败分类，三个相关文件 37 项通过，报告 `.cache/qq-attachments-lifecycle-tests.json`；文档六项另行通过。类型检查和最终本机 / 插件构建通过；各批次包含重复用例，不将总数相加。

最终隔离构建宿主实际经 HTTP 上传、解析并读回 DOCX / XLSX，原字节、文字 / 表格、零值和公式缓存均通过；无头 Edge 的会话与设置在 1280 / 390 / 320px 共六项通过，没有调用模型或发送真实 QQ。证据 `.cache/qq-ui-1796187485483/evidence.json`。

13:56（香港时间）空闲检查后完成最终更新，本机 4178 已启用并重新连接。在线备份 `.cache/qq-update-1796187407259.sqlite`，应用备份 `.cache/qq-app-backup-1796187408637`；20 张业务表的逐表行数 / 摘要及密钥摘要均保持，schema 14。结果见 `.cache/qq-update-after.json`，没有清空队列或中断运行工作。

实际服务只读浏览器检查 `.cache/qq-live-1796187483501/evidence.json` 通过：前端摘要与最终候选相同，旧聊天的四条 QQ 提问及对应回复共八条原记录，没有对应记忆索引副本。人工查看截图确认正文、来源、投递状态和设置可读。当前身份、单聊、Markdown、按钮、主动消息、引用、发图、发文件均有真实回执；收图 / 收文件保持“尚未验证”，等待本人 QQ 回发测试附件，不因自动化成功而改标已验证。

## 1.74 普通回复 Markdown 发送修复

用户截图显示普通答复的 `**加粗**` 标记原样出现。根因是 `QQBot.send` 仅在存在键盘时构造 `msg_type:2`，无键盘时一律 `msg_type:0`；前轮真实 Markdown 探针成功证明平台接收能力，不代表普通答复使用了相同消息类型。[官方单聊发送合同](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/send.md)区分 0 文本、2 Markdown。

修改 `src/cluster/qq-bot.ts`：无键盘也默认 `msg_type:2` / `markdown.content`，显式选择文字时才发 `msg_type:0`。修改 `qq-delivery.ts`：每片记录真实格式，按钮明确拒绝后尝试无按钮 Markdown，仅 `40034090` 再降级文字；暂存该能力拒绝到配置重启。未知结果与无关业务错误不追加格式重试，不重新调用模型，不改写历史原文，实际错误原因保留。

三个 QQ 测试文件 45 项全部通过，报告 `.cache/qq-markdown-tests.json`；新增截图对应无按钮加粗请求体、明确拒绝后后续文字、两级降级、未知结果 / 无关错误不重发覆盖，既有图片 / 文件用例一起通过。类型检查、独立宿主和插件构建通过，日志 `.cache/qq-markdown-local-build.log`、`.cache/qq-markdown-plugin-build.log`。本轮没有追加真实诊断消息，客户端新回复的加粗显示尚待用户观察；不能将线协议测试表述为新的 QQ 客户端视觉验收。

14:17（香港时间）已在空闲、在线备份后加载本机 4178；20 张业务表及密钥摘要保持，schema 14。备份 `.cache/qq-update-1796192219098.sqlite`、`.cache/qq-app-backup-1796192220280`；保存记录 `.cache/qq-update-after.json`。文档六项检查通过，`.cache/qq-markdown-docs.json`。实际服务只读检查 `.cache/qq-live-1796192239295/evidence.json` 通过，QQ 重连成功、前端摘要与候选一致，六条 QQ 原提问与对应答复共十二条，没有记忆索引副本。历史纯文本消息不自动撤回或补发。
