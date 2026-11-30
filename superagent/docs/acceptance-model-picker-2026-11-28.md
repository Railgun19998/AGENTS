# 模型选择与配置精简验收（2026-11-28）

本轮对应[开发文档 1.8](../../开发文档.md)，只修改 Agent 配置区、对话模型选择与规划入口。schema 保持 13，已有 Skill 正文、任务和已确认执行包兼容保留。

## 实现

- 总控与子 Agent 表单移除独立“Skill 配置 / 添加 Skill”，保留项目 Skill 勾选和 Prompt。保存其他字段不清除历史 skills。
- 输入框显示总控当前模型，按 Agent、运行时、CLI 默认顺序解析；选择保存到本应用 Agent 配置，并用于后续调用。
- Codex 只读取原生 config/read 与 model/list 元数据，分页、隐藏项与重复项有合同覆盖；不创建线程或发起推理。读取失败保留配置并禁用选择，允许刷新。
- 保存模型前重新读取 CLI 列表，拒绝列表外模型、旧版本、目录读取失败和异步期间的配置变化；幂等重放不会覆盖新值。
- 保留“计划模式”复选框，删除下方“规划一个新任务”按钮。默认仍普通对话，自检快捷入口保持。

## 已验证

| 检查 | 结果与证据 |
| --- | --- |
| 修改前全量 | 1348 项，1309 通过、39 失败；基线 (local evidence excluded from source export) |
| 定向组合 | 34 / 34 通过；报告 (local evidence excluded from source export)，覆盖 SQLite / HTTP / 页面、模型传入 reasoner、重开读取、后台拒绝和原生 stdio 清理 |
| 类型与构建 | TypeScript、本机后台与网页、原 DSH 插件构建通过；插件保留原 CommonJS 提示 |
| 实际 Codex 目录 | 10 个可选项，默认 gpt-6.1-sol；只调用元数据协议，无模型推理 |
| 隔离后台 HTTP | 保存 gpt-6.2-sol 后返回当前选择；伪造模型 400、旧版本 409；原请求回执重放一致，没有创建任务；证据 (local evidence excluded from source export) |
| 最终全量 | 1360 项，1321 通过、39 失败；新增 12 项全部通过，失败名称与基线完全一致；最终报告 (local evidence excluded from source export)、差异 (local evidence excluded from source export) |
| 服务重启与数据保持 | 隔离后台重启后仍选择 gpt-6.2-sol；原库 20 张表逐表相同，项目密钥文件相同；证据 (local evidence excluded from source export) |
| 原 4178 后台更新 | 实时确认无活动任务 / 原生执行 / 记忆工作后重启，沿用原库；HTTP 200 返回当前 gpt-6.1-sol 与 10 项目录，网页 bundle 与最终构建相同；证据 (local evidence excluded from source export) |

39 项失败均为既有 Windows 兼容问题；本轮没有修复这些问题，不声明全量测试通过。定向组合与全量包含重复项，不累加计数。首次全量曾发现架构文档漏列新增模块和测试，补全后文档合同通过，随后最终全量确认无新增失败。隔离验证后台完成后停止，原 4178 后台保留。

## 验收限制

原生浏览器人工验收未完成。浏览器访问宿主不可用；读取含个人标签页的现有 Edge 窗口被自动审批拒绝，随后直接打开明确的本地验证 URL 也因访问宿主不可用失败。本次控制会话已重置。页面行为以 JSDOM 到真实 SQLite / HTTP 的测试为证据，不宣称原生浏览器人工点击已通过。

agy models JSON 入口已接入，但本机未安装 agy，真实账号与版本返回格式未验收。Claude / DSH / 模型 API 尚未接入对话模型目录，选择器明确提示限制，不伪造供应商模型列表。CLI 返回目录代表可选范围，不能保证账号额度、服务可用性或正式业务完成。

协议依据：[Codex 模型目录](https://learn.chatgpt.com/docs/app-server#list-models-modellist)、[agy 模型选择](https://antigravity.google/docs/models)。
