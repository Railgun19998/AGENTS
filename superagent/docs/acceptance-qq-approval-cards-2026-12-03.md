# QQ 中文审批卡与按需分页验收

日期：2026-12-03，香港时间。用户确认改为中文结构化卡片、长审批概览与按需详情、完整送达后才批准。本轮没有新增模型提示词、真实模型调用或 QQ 测试消息。没有将离线预览当作真实 QQ 客户端验收。

## 行为

旧实现将计划、执行包或原生参数整块 JSON 拼接，再按 1,800 个 Unicode 字符硬切。按钮使用逻辑消息级配置，所以每片重复出现；总正文超过 6,800 字符又直接截断并关闭 QQ 批准。这两层限制独立存在。

现在由宿主确定性排版，不调用模型生成摘要：

- 短执行审批显示工作目录、操作 / 工具权限、联网、并行数、环境、对外数据范围和执行者模型配置，通常只需一张卡。
- 计划保留所有步骤、执行者、依赖、验收标准及引用要求。依赖按步骤编号显示；绑定中重复的角色提示词、内部线程 / turn 编号、哈希和 JSON 包装不进入卡片，完整原始对象及版本校验仍在原领域保存。
- 长审批先发简短概览，点「查看详情」后逐页发送完整内容；后续使用「查看下一页」，文字命令为 `查看审批 <审批编号> <页码>`。每页标明任务、审批编号及页数。按完整步骤、字段或显式行边界组织，不从字段中间截断。
- 批准入口仅在必要详情末页出现。服务端同时检查所有前页和末页的成功回执，不能通过猜测页码、直接发送允许指令或重复按钮绕过。未知 / 失败页不自动重发，也不能继续跳到后页；用户可在网页处理。
- 命令、变更文本保留原文并使用代码块；审批不经过普通聊天的链接 / 图表降级替换。无法完整放入单页的独立长行或命令明确转网页审阅，保留文字拒绝入口，不发送截断命令并开放批准。
- 补充问题保留编号、原问题和选项说明，按编号回答；不会把「允许」当作答案。任务 / 请求版本变化、原生句柄结束、网页先处理、解绑和过期继续走现有校验。

卡片页体最多 1,200 个 Unicode 字符，为标题、来源、编号及操作提示预留空间；完整消息不超过 1,800。原生参数中仅省去已识别的传输标识，未知操作 / 权限字段继续展示，避免静默遗漏审批范围。旧多片审批投递也只在最后一片附按钮，普通聊天、附件和菜单保持原有合同。

## 验证

六个功能测试文件 94 项通过：`qq-approval-card`、`qq-bridge`、`qq-bot`、`qq-images`、`runtime-session`、`agy-native`。覆盖短卡、语义分页、未知参数、完整命令、单行过长、补充问题、乱序翻页、投递未知、重复批准、计划变化、网页先处理及三类原审批领域。

旧测试中按 `requestApproval` API 字样寻找卡片、以及寻找旧长度提示的两项断言，随中文展示更新；原领域批准 / 拒绝结果继续检查。功能回归报告保存于 `.cache/qq-approval-cards/functional-tests.json`。组合运行中的文档失败来自并行新增模块缺少架构索引，补充登记后单独复核文档六项全部通过，报告为 `docs-tests.json`；原组合报告保留，不将失败写作通过。

类型检查、隔离本机 / 插件构建和独立排版模块构建通过。最终候选宿主使用单独 SQLite、关闭 QQ 的环境启动成功，项目与 QQ 状态接口正常；没有调用模型或连接真实 QQ 发送通道。

### 截图对应旧记录的离线重放

运行 `node --experimental-transform-types scripts/audit-qq-approval-cards.mjs <旧审批编号>`：只读原库，在独立 Store 中重放卡片生成，使用模拟回执。追加 `--candidate` 可核对实际候选包中的编译后审批类和排版模块。

| 案例 | 新卡片 |
| --- | --- |
| 截图中的只读执行范围样式 | 一张完整卡，268 个 Unicode 字符 |
| 保存的 12,913 字符旧计划审批 | 298 字符概览，随后 4 页完整详情：932 / 1,166 / 1,139 / 958 字符 |

长计划只在末页出现一次「允许本次」。这些数字是展示载荷，不是 Token；本轮排版不调用模型。证据为 `.cache/qq-approval-cards/card-audit.json` 和 `candidate-card-audit.json`。

离线使用实际卡片正文和按钮生成 390px、320px 排版预览，两种宽度均无横向溢出，截图已检查。证据为 `.cache/qq-approval-cards/preview.json`、`preview-390.png`、`preview-320.png`。该预览展示字段、分页和按钮位置，不证明 QQ 客户端的 Markdown、字体或键盘实际渲染。

## 加载与保持性

12:18:50（香港时间）加载本机 4178 并通过核对。工作区存在并行开发，因此候选以当前在线包为基础，只替换编译后的 `QQApprovals`、`QQBridge`、`QQDeliveryQueue` 和 `qqParts`，新增独立 `qq-approval-card.js`。提取时检查外部绑定并复用原包同源依赖，候选类另经旧记录重放与完整阅读保护检查；没有把其他并行源代码一起加载。

加载器增加 `qq-approval-cards` 阶段，执行空闲检查、在线 SQLite / 应用备份、加载前摘要复核与差异安装。20 张业务表内容 / 行数、密钥摘要、其余 103 个应用文件保持，105 个候选文件匹配；首页、会话接口及实际前端资源正常。备份为 `.cache/input-output-upgrade/qq-approval-cards-backup-1796271522552/`。

证据：`.cache/qq-approval-cards/prepared.json`、`candidate-smoke.json` 和 `.cache/input-output-upgrade/qq-approval-cards-loaded.json`。12:21 的最终只读核对确认后端和排版模块摘要匹配，QQ 为 connected，256 个文档本地链接有效，见 `final-readonly.json`。新审批使用新样式；已发送的 QQ 历史消息不回写或重新发送。此次没有主动推送真实验收消息，实际客户端显示仍以新审批的真实观察为准。

## 修改文件

| 文件 | 职责 |
| --- | --- |
| [qq-approval-card.ts](../src/cluster/qq-approval-card.ts) | 中文字段排版、概览、语义页、完整命令 |
| [qq-approvals.ts](../src/cluster/qq-approvals.ts) | 按需页面、最后批准入口、逐页回执与原领域校验 |
| [qq-bridge.ts](../src/cluster/qq-bridge.ts) | 翻页命令、页面关联和回执查询，不调用聊天模型 |
| [qq-delivery.ts](../src/cluster/qq-delivery.ts) | 审批原文保真及末片按钮，原降级 / unknown 行为保留 |
| [qq-approval-card.spec.ts](../tests/qq-approval-card.spec.ts)、[qq-bridge.spec.ts](../tests/qq-bridge.spec.ts) | 展示、逐页送达和审批保护 |
| [离线审计](../scripts/audit-qq-approval-cards.mjs) | 原库只读、隔离重放及候选类核对 |
| [加载器](../scripts/load-input-output-upgrade.mjs)、[入口](../scripts/load-input-output-upgrade.ps1) | 加载阶段登记 |
| [QQ 开发方案](qq-bot-development-plan-2026-12-02.md)、[架构索引](007-architecture.md)、[主开发文档](../../开发文档.md) | 当前行为、文件索引和验证边界同步 |
