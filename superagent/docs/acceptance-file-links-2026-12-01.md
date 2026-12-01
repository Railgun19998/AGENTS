# 聊天本地文件超链接验收

日期：2026-12-01，香港时间。

## 实现

`markdown.ts` 支持 file URL 与 Windows 绝对目标的 Markdown 链接，兼容中文、空格、括号和尖括号。共享 `MarkdownLite` 显示文件名链接，完整地址保留在 title；代码保持字面显示。现有消息重新渲染即可使用，无需重新生成原回复。

`file-links.ts` 为当前所有者的任务或对话解析目录。任务优先使用冻结执行包；普通项目聊天使用其明确所属项目目录。复用 `localFile` 的 8 MiB、普通文件、凭据和真实路径限制，并在解析目标真实路径前先检查词法范围。无所属目录、其他所有者、远端 file URL、越界和容器路径均拒绝。HTTP 路由复用同源请求边界，并只为明确的 preview 导航允许浏览器同源 GET。

文本按 UTF-8 查看；PPT 等浏览器不能显示的格式保留文件名下载。响应沿用隔离 CSP、nosniff 和 no-store。读取点击时的实际文件，不保存新成果快照，不改变交付确认或已验收版本。

## 验证

- 定向 5 文件 72 项通过，覆盖解析、链接 DOM、文件路由、现有聊天和文档索引。记录：`.cache/file-links-tests.json`。
- 最终路径边界补充 10 项通过，2 项因筛选未运行；包含冻结目录新增用例及原文件安全检查，和上一组合存在重叠。记录：`.cache/file-links-boundary-tests.json`。
- TypeScript 类型检查、本机构建、插件构建通过；隔离产物在 `.cache/file-links-build/app/`，构建日志为 `.cache/file-links-build.log`、`.cache/file-links-plugin-build.log`。
- 最终受限候选经无头 Edge 验证，1197×888 和 390×844 均显示短名称、悬停地址且无页面横向溢出；实际点击打开报告原文，PPT 下载名保持。任务结束后基于最新运行版本重新合入并复核通过。未调用模型或操作用户浏览器。最终证据和截图：`.cache/file-links-browser-1796061001849/`。
- 另一次包含完整 `visuals.spec.ts` 的 73 项组合为 72 通过、1 失败；失败断言为独立聊天续聊输入应包含 `chart_type`。本轮未修改该上下文逻辑，不将此组合记为全部通过。

## 本机加载

已准备仅合入本轮 4 个后端模块与 2 个前端模块的候选；其他运行代码、共享依赖和文件均保留。更新脚本在备份前后检查空闲状态，并保存在线数据库及程序备份，之后核对全部数据表和密钥摘要。

首次加载前发现实际任务正在规划／执行，脚本已停止，原服务未被中断。用户确认任务结束后，两次空闲检查通过，2026-12-01 01:50:22（香港时间）完成加载；20 张表的条数与内容摘要、密钥摘要及其他运行文件均保持。服务返回的前端哈希与验收候选一致。证据：`.cache/file-links-host.json`，备份：`.cache/file-links-host-backup-1796061019502/`。

本机进一步读取已完成任务历史中的 3 个实际链接：`07_delivery_acceptance_brief.md`、`04_agent_health_report.md` 和 `05_agent_health_briefing.pptx` 均返回 HTTP 200；两份报告为 inline，PPT 为原文件名 attachment。只读验证未更改任务、消息或验收证据。记录：`.cache/file-links-live-acceptance.json`。最终独立文档检查 6 项通过：`.cache/file-links-docs.json`。
