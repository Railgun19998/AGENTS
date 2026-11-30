# 代码高亮与群聊状态验收（2026-11-30）

本轮包括用户连续提出的四项展示调整：接入代码高亮库、进行中提示动效、恢复总控／子 Agent 气泡边框、移除会话右上角的新聊天按钮。用户通过选择明确“消息框”指回复外面的气泡边框。

## 实现

- 在 package.json 和 pnpm-lock.yaml 锁定 highlight.js 11.12.0。`src/client/code-highlight.ts` 使用 common 语法与 PowerShell，`CodeBlock` 在需要时加载本地模块。调用方式依照[官方 API](https://highlightjs.readthedocs.io/en/latest/api.html)；版本对应[官方发布](https://github.com/highlightjs/highlight.js/releases/tag/11.12.0)。
- `widgets.tsx` 的 MarkdownLite 复用 CodeBlock，覆盖普通聊天、任务消息、结构化 Markdown 与原文弹窗；`code-highlight.css` 提供主题颜色。无语言、未知语言、超过 100000 字符或异常时保持完整纯文本。未增加自动语言猜测或截断。
- 代码块的 HTML 标记仅来自高亮库处理后的文本；用户 HTML 仍按字面显示。源文本、空行、中文、0 和 null 保持，原始文本折叠区不改写。Mermaid／数学分支及内部横向滚动继续使用原实现。
- `chat-status.tsx` 的 MessageStatus 使用结构化 busy 状态添加三点动画，装饰节点对读屏隐藏；系统减少动态效果时停用。普通对话 running、任务消息 running、待确认转交／直接消息 pending、队列 steering 使用动效。完成、送达、拒绝、未知、停止及普通排队不动。未为原本只有派发／启动事件的协作消息编造持续进度。
- 恢复总控与子 Agent 回复气泡的边框和内边距，保持 800px 阅读列。只移除会话标题栏右上角的重复“新聊天”，左侧和项目列表入口、附件菜单及输入框保持。

## 验证

最终定向 6 文件、73 项通过、0 失败：`code-highlight`、`markdown`、`runtime-conversation`、`conversation-workspace`、`visual-conversation`、`theme`。报告：`.cache/chat-polish-tests.json`。包括 11 种语言／别名的内容保持、HTML 示例惰性、未知和超长回退、内容更新、子 Agent 弹窗高亮且原文不变，以及总控、直接消息、总控转交的 pending → 完成／送达移除动效。数量为本批次，不叠加历史回归。

`npm run typecheck`、使用 `.cache/chat-polish/app` 的隔离 `npm run local:build` 和 `npm run build` 均通过；本机与插件均可打包高亮库。依赖安装和测试使用项目内缓存及允许的子进程执行，不更改其他项目的包配置。

实际发布候选在独立 SQLite／本机服务和无头 Edge 中完成 31 项检查。证据：`.cache/chat-polish/qa-1796026061414/evidence.json` 及同目录 PNG。

| 场景 | 检查结果 |
| --- | --- |
| Python、PowerShell 代码 | 生成语法 span，textContent 等于原文 |
| HTML 示例 | 仅显示代码，不产生 img／script 元素 |
| 未知语言 | 完整纯文本，无高亮标记 |
| 超长代码行 | 仅代码块横向滚动，无整页溢出 |
| 浅／深主题 | 关键字实际颜色分别为 rgb(130, 80, 223)／rgb(210, 168, 255) |
| 普通总控回复中 | 三点 CSS 动画真实运行，计时持续前进 |
| 总控回复完成 | 动画节点移除 |
| 子 Agent 转交 pending → delivered | 沿用“正在发送”提示；送达后动画节点移除 |
| 减少动态效果 | 动画名称变为 none |
| 原文弹窗 | 高亮可见，完整 Markdown 原文保持 |
| 桌面、390px 和 320px | 气泡边框恢复，输入完整可见，无整页横向溢出 |
| 会话标题栏 | 不再出现新聊天按钮 |
| 加载资源 | 高亮库只从本机模块载入，无 CDN 请求 |

普通消息和转交状态均使用独立测试数据，在真实前端、轮询和 HTTP 读取边界验证；不表示真实供应商推理或实际子 Agent 调用验收。隔离浏览器和服务结束后关闭，未操作用户现有网页、发送真实消息、审批任务或查询额度。

## 本机更新

2026-11-30 16:08:27（香港时间）仅更新现有 4178 前端的 8 个已审查组件／函数，加入 CodeBlock、MessageStatus、高亮样式及 1 个本地高亮模块。实际 HTTP 入口及模块与验证产物哈希一致。证据为 `.cache/chat-polish/deployment.json`；更新前入口、候选及受限替换脚本保存在同目录。

其他 UI 代码逐字节保持，原后台文件、SQLite 20 张业务表及密钥哈希保持，不重启后台。并行普通对话工具代码继续留在其开发流程；本轮基于更新时实际前端合并展示改动，没有连带替换其后端或提前引入未就绪的依赖。不回放历史任务，也不新增模型调用。
