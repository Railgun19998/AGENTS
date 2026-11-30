# 群聊 Markdown 展示验收

日期：2026-11-29（Asia/Hong_Kong）。对应[开发文档 1.35](../../开发文档.md)。

## 实现与支持范围

截图中的群聊此前将整段回复放进保留换行的纯文本段落，导致标题、加粗、列表和反引号原样出现。`TaskConversation` 现在将非用户正文交给已有共享 `MarkdownLite`，覆盖已保存总控原文、后续总控回复及子 Agent 指令 / 提问 / 结果。用户消息继续保留字面文本；状态、发送者、接收者和来源单独展示，来源折叠区保留执行原文。

| 内容 | 当前行为 |
| --- | --- |
| 标题与段落 | 一级至六级标题使用对应 HTML 标题元素；段落保留换行，聊天样式提供层级与段间距 |
| 加粗与行内代码 | 加粗使用 strong，行内代码使用等宽字及背景 |
| 普通列表 | 支持有序 / 无序列表，有序列表保留起始编号；不提供嵌套列表语义 |
| 引用与分隔线 | 引用使用 blockquote，可包含轻量 Markdown；分隔线使用 hr |
| 围栏代码 | 支持反引号或波浪线围栏及语言标记；内容按字面保留，未闭合围栏保留后续内容；无语法高亮 |
| 表格 | 支持列标题、列对齐与转义管道符；不足的单元格显示为空 |
| 链接与 HTML | 只将 HTTP(S) Markdown 链接及裸地址转为外链，新窗口带 noopener noreferrer；其他链接保持文字，原始 HTML 不执行 |
| 气泡与宽内容 | 气泡绑定整个 fc-message-body，多个段落不各自生成边框；代码和宽表格在正文内横向滚动 |

解析仍是项目内的轻量 Markdown 子集，不声明完整 CommonMark / GFM、嵌套列表、公式或图表渲染。正文图片沿用共享组件的文字占位规则，不因 Markdown 文本自动加载远程图片；围栏代码中的图片语法保持原样。

`src/client/markdown.ts` 负责解析，`widgets.tsx` 负责 React 元素，`agents.tsx` 选择正文展示方式，`fluent.css` 与 `client.css` 分别提供聊天和共享面板样式。数据仍来自原记忆 / 事件及活动路由，没有新增数据库表、API、模型调用或授权；原文存储保持。

## 已完成检查

功能修改收尾时运行以下组合，4 个文件、93 项通过：

```powershell
npx vitest run tests/markdown.spec.ts tests/runtime-conversation.spec.tsx tests/chat-approvals.spec.tsx tests/panel-cluster.spec.tsx --reporter=dot --silent
```

- 解析检查覆盖标题级别、段落换行、列表起始编号、引用、分隔线、CRLF、字面代码、未闭合围栏、表格对齐和转义管道符。
- 真实 SQLite / HTTP 活动路由与 JSDOM 检查覆盖三类回复来源，在带输入框及嵌入式群聊中验证 Markdown 元素、用户字面文本、保存原文、外链限制和代码内容。
- 样式检查读取实际 `fluent.css` 文件，验证正文段落没有独立气泡边框，代码块与表格容器启用横向滚动。JSDOM 不提供真实像素布局或浏览器截图验收。
- 现有聊天、分页、消息回执、任务控制、审批与任务面板检查在同一组合通过。93 项是这一组合的计数，不与历史组合累加。
- `npm run typecheck` 和 `npm run build` 通过。本地网页使用 `tsdown.local.config.ts` 的前端配置单独构建（`config[1]`，`clean: false`），没有执行完整的本地后台重建。

## 本地网页更新

23:24:37（香港时间）只更新 `.local-cluster/app/local-ui.js`。4178 的 `/local-ui.js` 返回 HTTP 200，实际资源和本地构建的 SHA-256 相同，包含新的消息正文、代码及表格样式标记。后台四个既有构建文件更新前后哈希一致，没有重启后台或操作原任务。原始记录为资源核验 (local evidence excluded from source export)。

这次资源核验没有另做业务表或密钥逐行摘要，不借用 1.34 的后台升级证据作为本轮数据比较。插件构建已生成，但未据此宣称真实 DSH 宿主页面验收。

## 验证边界与文档同步

浏览器访问宿主返回 `The browser access host is unavailable`，已结束并重置访问会话。未取得截图，未完成各尺寸、真实手机或人工视觉验收。没有调用真实模型、重放历史业务任务或运行全仓测试。

本次后续文档同步更新主开发文档的当前状态、完成表、正文合同、模块归属与验收索引，并同步 Windows 记录和架构源码 / 测试说明。独立 6 项文档检查 (local evidence excluded from source export)通过，四份文档的本地链接、围栏及冲突标记检查通过 (local evidence excluded from source export)。不与上述 93 项相加；此次未重跑功能组合、调用模型或重启服务。
