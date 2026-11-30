# 图片、文件与扫描 PDF 输入验收

日期：2026-11-29。功能入口与限制见 [Windows 集群记录](windows-cluster.md) 和[开发文档 1.17](../../开发文档.md)。234 项附件组合与后续 47 项界面组合是不同阶段的独立记录。

## 支持范围

- 新指令、后续对话、计划反馈、运行中引导：直接拖拽、图片粘贴、上传 / 解析状态、失败重试、草稿移除、仅附件消息。输入框简化后移除常驻附件按钮和格式说明，未收到附件时不占据附件区域；模型名称与思考强度在发送按钮旁紧凑显示，切换和保存逻辑保持。
- 图片：PNG、JPEG、WebP、GIF。文件：UTF-8 文本、代码、CSV/TSV、JSON 等；PDF 包括扫描件、文本与混合文档。
- 所有文件保存原字节和 SHA-256；PDF 同时保存全部页图与页码、可提取文字。刷新 / 重启后可预览和下载原文件，后续总控会话与当前工作项继续加载同任务附件。
- 图片与扫描 PDF 需要视觉模型。Codex 使用原生 `image` URL 块，兼容 API 使用 `image_url`，Claude 原生执行输入使用 base64 source。DSH、agy 暂时明确拒绝图片与 PDF，保留文本附件。
- 每文件 8 MiB，每任务最多 8 个附件、原字节合计 24 MiB；PDF 每文件 1–20 页，任务页图与图片合计最多 32 张、24 MiB。文本 UTF-8、每文件 256 KiB、任务合计 30 万字符。PDF 处理进程最长 60 秒。超限、损坏或加密文档失败，不保存部分页面。
- Word / Excel 解析尚未加入，提交不支持格式时提示先导出 PDF / CSV；空输入框不常驻格式说明。扫描识别由视觉模型完成，不生成可搜索 OCR PDF，不承诺低清扫描的逐字准确。

## 真实扫描件识图

样本由 `tests/fixtures/scan-pdf.ts` 创建：两页仅包含 JPEG 图像，没有 PDF 文字操作符或可搜索文字层。通过实际 PDF.js 进程渲染，两页可提取文字长度都是 0，页图为 800×1000。渲染结果已视觉检查。

随后调用本机已登录的真实 Codex App Server，禁止工具和文件访问，将两页图像作为用户输入直接发送。请求只要求逐页抄录标题和数字，不在提示词中提供答案。返回：

```json
{"pages":[{"page":1,"text":"SCAN PAGE ONE 407"},{"page":2,"text":"SCAN PAGE TWO 829"}]}
```

证据：`.cache/attachment-live-vision.json`；样本 `.cache/attachment-scan-sample.pdf`，渲染 `.cache/attachment-scan-page-1.png`、`attachment-scan-page-2.png`。thread 为 `01a22379-37fd-77f0-8e5d-80f22d248b74`。只发送合成资料，未使用用户文档。

已通过本机 `codex app-server generate-json-schema` 核对 `image` URL 输入与模型 `inputModalities` 字段。API 图像 / PDF 请求使用本地兼容端点验收；Claude 图像 source 使用受控 CLI 进程验收，未用这两个运行时的真实账号识图。

## 自动化与构建

同日输入框简化：移除附件按钮、格式说明与空附件容器，保留拖拽、粘贴、预览、移除和失败重试。模型名称与思考强度紧凑显示在发送按钮旁，仍分别切换并保存。47 项现有界面回归全部通过，TypeScript、本地及插件构建通过；4178 返回的前端脚本与最终构建哈希一致，后台保持运行。证据为 `.cache/composer-compact-tests.json`、`composer-compact-live.json`。浏览器连接不可用，本次未完成实际浏览器截图检查。

附件功能完成时的组合为 **234 项测试全部通过（20 个测试文件）**，结果在 `.cache/attachment-regression-tests.json`。后续输入框精简以另一次 47 项界面回归为准，两组不相加。234 项覆盖上传原字节、同源身份、幂等、任务原子绑定、越权拒绝、重启读取、后续引用、纯扫描 PDF、多页完整性、损坏 / 超限、原生图像协议、运行中引导与界面预览。TypeScript、插件构建、本地工作台构建通过；本轮没有运行全仓测试。

`scripts/verify-attachments.mjs` 对最终构建启动隔离 HTTP 服务，使用编译后的 PDF worker 上传扫描样本，重启宿主后再次核对原字节哈希、两页图像与任务归属，并核对返回的前端资源与构建哈希一致。测试服务已关闭，未调用模型。证据为 `.cache/attachment-built-host.json`。界面交互由 JSDOM 集成测试验证，本轮未操作用户浏览器。

正式 4178 服务在无活动任务及记忆操作时完成在线 SQLite 备份后更新。升级到 schema 14，原有 **19 张业务表内容哈希与密钥文件哈希保持一致**，新附件表为空；实际 HTTP 附件路由与前端资源验证通过。证据：`.cache/attachment-update-before.json`、`attachment-update-after.json`、`attachment-service-check.json`；在线备份路径在保存检查报告中。服务保留运行，未向正式数据库写入验收任务或文件。

依赖增加固定版本 `pdfjs-dist` 6.5.438 与 `@napi-rs/canvas` 1.2.1。渲染实现参考 [PDF.js 官方 Node 示例](https://github.com/mozilla/pdf.js/blob/master/examples/node/pdf2png/pdf2png.mjs)，资源从项目依赖目录读取，无 CDN。
