# 规划项目文件复用附件链路验收（2026-12-03）

## 原因与修改

规划探查在 `planning-probe.ts` 内另写了 UTF-8 扩展名白名单读取器，没有接入已有附件解析和模型输入。结果是上传的 PDF / Word / Excel / 图片可处理，项目中的同一文件却会被省略或拒绝；PPTX 当时也未在共用 Office 解析器中实现。

现将原上传转换代码移到 `attachment-input.ts`，上传与项目读取均调用 `prepareAttachment`。项目读取在原目录、文件身份和作业绑定守卫之内获取字节，解析后复核文件，检查提取文字及结果预算，再导入当前任务的原件快照。`project_list` 发现允许目录中的各类普通文件，保留未知格式 / 大文件元信息；UTF-8 文本按内容识别，不限制扩展名。未知二进制 / 编码返回 `project_probe_unsupported`，损坏、加密及格式处理超限返回 `project_probe_parse`，其余拒绝不泄露底层异常或原文。

`project_read` 返回文字摘录、总行数、原件类型、附件 ID / SHA-256 及 `next_action`。图片 / PDF 使用原有 `read_attachments`、选页、批次和视觉载荷；Office / 文本也可通过同一附件动作继续完整读取。原件仅在现有所有者 / 任务范围内可用，之后修改项目文件不会修改已保存字节；同作业内重复路径与 SHA-256 复用同一附件。不会创建额外业务工具、工作项、原生执行会话或授权。

PPTX 在共用 `office-input.ts` 中新增受限文字提取，网页、项目和 QQ 文件入口同步支持。按 `presentation.xml` 中的页序和关系读取对应页，保留文字、表格中的文字、备注及隐藏页标记，不把未列入演示的孤立 XML 当成页面。外部幻灯片 / 备注关系、缺失部件、DTD / 实体声明、页数及提取量超限拒绝，不读取外部文件或 URL。实现依据 [Microsoft PresentationML 文档](https://learn.microsoft.com/en-us/office/open-xml/presentation/how-to-get-all-the-text-in-all-slides-in-a-presentation)的页列表与关系结构。

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/cluster/attachment-input.ts` | 新增共用字节到模型附件转换；复用原图片验证、PDF worker、Office 解析和 UTF-8 解码 |
| `src/cluster/attachments.ts` | 上传调用共用入口，已有原件持久化复用于守卫后的项目导入 |
| `src/cluster/planning-probe.ts` | 普通文件元信息、扩展名无关文本、异步共用解析、解析后复核、快照回执及文字搜索覆盖 |
| `src/cluster/orchestrator.ts` | await 探查动作，在同一规划绑定下事务导入原件 |
| `src/cluster/office-input.ts`、`attachment-model.ts` | PPTX 文字 / 备注 / 页序和上传支持列表 |
| `src/cluster/pdf-input.ts` | 宿主 PDF 解析 worker 接入取消信号 |
| `src/cluster/qq-attachments.ts`、`qq-bridge.ts` | PPTX MIME 类型映射和实际支持说明 |
| `tests/planning-probe.spec.ts` | 路径 / 文件 / 预算 / 敏感内容守卫，共用解析，六类运行时的附件批次和视觉载荷链路 |
| `tests/office-input.spec.ts`、`tests/fixtures/office.ts` | 真实 ZIP/XML PPTX：反文件名页序、备注、隐藏页、原字节与损坏 / 外部关系 / 超限拒绝 |
| `scripts/prepare-planning-files.mjs`、`load-input-output-upgrade.mjs`、`load-input-output-upgrade.ps1` | 从当前运行包制作局部候选，新增 planning-files 加载阶段，沿用来源版本 / 空闲 / 在线备份 / 保持性保护 |
| `tests/release-candidate.spec.ts` | planning-files 阶段及原有过期候选 / 无关文件保持检查 |
| 根 `开发文档.md`、`docs/windows-cluster.md`、`004-prompts.md`、`007-architecture.md`、首版验收及本记录 | 当前流程、模块索引、历史 / 源码 / 加载状态和验证边界同步 |

## 验证

- 最终相关回归 17 文件、314 / 314 项通过，证据 `.cache/planning-files-regression.json`。覆盖附件、批次、项目 / 公开搜索、三个真实 CLI 适配器的受控协议子进程、六类运行时接线、图片、续会话及 QQ 原入口；不将重复批次相加。
- 新链路在真实 SQLite / Engine / 主控代码中依次执行列出、PPTX 读取、原件分批读取、PNG 读取、PDF 第 2 页视觉载荷、项目文字搜索、公开搜索动作及计划输出。模型适配器使用受控回复，实际宿主动作与附件载荷均有断言；保留 `Strength=0` / `Untested=null`，停在待确认计划，没有审批、Grant 或工作项。
- 异步解析后文件变化 / 绑定失效、敏感 Office 提取文字及返回预算不足均不导入原件。重复快照去重；读取中的项目图片随后被修改，批次仍收到导入时的原字节。跨用户读取拒绝，事件不保存图像 Base64。
- `tsc --noEmit` 通过，本机及插件 / 声明隔离构建通过，产物 `.cache/planning-files-build/app`、`plugin`，日志 `.cache/planning-files-local-build.log`、`planning-files-plugin-build.log`。
- 文档链接、源码模块及测试索引检查为 6 / 6，证据 `.cache/planning-files-docs-tests.json`。另做的全项目 `class-docs.spec.ts` 仍发现 17 个既有类缺少紧邻声明的 JSDoc，证据 `.cache/planning-files-class-doc-tests.json`；本次新增的错误类型已补注释，其余旧类不做范围外修改，不将此全局检查计为通过。
- 实际编译 `PlanningProbe` 发现并读取本项目原有的 1,033,420 字节介绍 PPT，完整提取结果共 456 行；首批回执带截断标记，未把 200 行 / 8000 字符摘录说成全部内容，原件 SHA-256 保持。
- 编译总控在独立合成项目和数据库中完成图片读取 → 既有附件视觉载荷 → PPTX 文字搜索 → 真实公开搜索 → 待确认计划。搜索使用固定公开查询，不发送项目正文；无真实模型调用、原生业务会话或 Grant。
- 独立端口宿主首页 / 任务 API 为 HTTP 200，实际前端 SHA-256 与隔离构建相同；PPTX 经真实 HTTP 上传、解析和原字节读回成功。自建宿主已关闭，临时数据库与合成目录已清理。编译 / 真实文件 / 公开搜索 / 宿主证据 `.cache/planning-files-check.json`，复核脚本 `.cache/planning-files-check.mjs`。

首次小组合发现抽取共用代码时 PDF 分支错误落入 UTF-8 解码，已修复；首次扩大组合的两个新链路用例使用旧 1 秒等待，在 PDF 并行解析期间提前结束。等待改为 15 秒，保留全部行为断言后，相同 17 文件 314 项通过。这些中间失败不当作既有基线或通过证据。

## 当前边界与加载状态

项目边界仍仅允许可核验的 Windows 系统盘无链接目录，排除隐藏 / 凭据 / 缓存等目录、硬链接及敏感名称。普通文件枚举不等于内容已解析或已判定安全；已支持格式的元信息不会预先解包扫描其全部内容。提取文字仍检查已知凭据模式及配置密钥，无法自动识别任意业务机密或图片中的隐私。

单个原件 8 MiB，UTF-8 / Office 提取文字 256 KiB；Office 解压 32 MiB / 4096 项，PPTX 最多 200 页；PDF 继续 1–20 页、60 秒及既有渲染限制。项目每作业最多 8 次、累计读取 24 MiB、累计回执 24000 字符；摘录最多 200 行 / 8000 字符，完整原件按已有附件批次预算读取。目录遍历仍为单次 2000 项 / 16 层、最多 100 条列表 / 50 个匹配。文字搜索包含 Office 及 PDF 文字层，不对图片或扫描页 OCR，`text_only` / `skipped` 明示覆盖缺口。

DOCX / PPTX 不渲染内嵌图片或版式，XLSX 不重算公式；PPTX 当前提供文字、备注和页序。旧版 DOC / XLS / PPT 及任意未知二进制格式不会被宣称已理解。视觉输入继续遵循原运行时适配，DSH 当前仍明确拒绝图片 / PDF 页图，共用存储不会改变这项边界。六类运行时检查是受控适配与实际载荷验证，不是各真实模型账号的识图 / 业务效果验收，也不代表新增 DSH 视觉支持。

源码验证完成后，按用户后续“加载”指令完成以下正式加载；未重放既有用户任务。

## 正式加载（香港时间 18:36）

2026-12-03 18:36:45 完成 4178 正式加载核对，18:37:25 再次执行完整保持性验证，18:37:51 完成已安装模块及正式 HTTP 补充核对。新监听 PID 32348 的命令行指向本项目 `.local-cluster/app/local-host.js`，仅监听 `127.0.0.1:4178`。

`prepare-planning-files.mjs` 在制作候选前捕获当前完整运行包，随后只替换共享包中的附件常量 / Office / PDF / 原件存储模块并加入共用解析器；主宿主仅增加快照导入、await 和 QQ 的 PPTX 映射 / 说明，前端仅增加 PPTX 文件选择扩展名，独立 `planning-probe.js` 更新为新守卫与共用解析。反向替换逐字比较证明范围外内容保持，包括此前已上线的 AGY / 可见输出修复、QQ 审批卡、历史结果增量和可选独立验收。107 个文件中仅四个变化：`local-host.js`、`dsh-reasoner-BgGPwfj9.js`、`planning-probe.js`、`local-ui.js`；其余 103 个文件摘要保持。

候选来源及全树摘要封存于 `release.json`。先复制候选到独立目录核对：真实介绍 PPT 的 456 行提取、图片原件载荷、PPTX 文字搜索、真实公开搜索、待确认计划，以及隔离首页 / API / 实际前端 / PPTX HTTP 上传读回均通过，自建进程已关闭。封存候选本身未被检查脚本改写。新增加载阶段沿用来源版本校验，部署保护单独 9 / 9 项通过，证据 `.cache/planning-files-release-tests.json`，不与先前 314 项重复累加。

正式加载先确认本项目监听和全部规划 / 原生执行 / 普通聊天 / 记忆 / Effects / QQ / 附件批次空闲，在线备份 SQLite 与整个应用。停服前复核数据、应用、候选和清单未变，安装仅复制四个变化文件，隐藏启动新宿主。加载后 20 张业务表、全部 1079 条原 KV 及密钥摘要保持，无派生 KV 新增；完整应用树与 107 文件候选一致。首页 / 会话 / 任务接口为 HTTP 200，实际前端摘要匹配候选。已安装 `PlanningProbe` 模块另成功发现并读取本项目真实 PPT，原字节保持，未创建业务任务或调用模型。

证据：`.cache/input-output-upgrade/planning-files/prepared.json`、同目录 `release.json`、`.cache/planning-files-candidate-check.json`、`.cache/input-output-upgrade/planning-files-loaded.json`、`.cache/planning-files-loaded-smoke.json`。在线数据库与应用备份位于 `.cache/input-output-upgrade/planning-files-backup-1796294197143`。源码验证与正式加载均已完成；真实模型账号的识图 / 业务效果边界仍按上节分别保留。
