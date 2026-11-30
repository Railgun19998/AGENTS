# agy CLI 安装与接入兼容修正（2026-11-29）

后续补充：同日已完成本机账号、套餐、额度与 Credits 读取，见[账号与额度验收](acceptance-agy-account-2026-11-29.md)。下文描述本轮安装与文本接入的历史验证范围；后续读取验收不扩展为业务工具、审批或恢复验收。

本机已安装 Google 官方 agy CLI 1.5.20，AGENTS 保存的入口为 `%USERPROFILE%\AppData\Local\agy\bin\agy.exe`。2026-11-29 17:27（香港时间），实际运行的 `127.0.0.1:4178` 后台返回模型目录 `available`，共 10 项；连接检查返回 `reachable`，收到符合身份约束的结构化文本回执。本记录覆盖较早文档中“本机未安装 agy”和仅有协议替身证据的安装、目录与文本连接状态。

## 修正内容

- 模型目录使用实际支持的 `agy models` 命令，解析制表符或多空格分隔的模型标识和名称，同时保留已有 JSON 目录兼容；不再传入此版本不支持的 `models --output-format json`。无可读默认模型时保持空值，不猜测默认模型；空目录和异常文本拒绝通过。
- 原生 init 返回的是工具清单，不能将其非空直接判为“禁用工具失败”。文本会话生成独立的自定义 Agent 和原生 `PreToolUse` 钩子，以会话级 `strict` 权限及文件、命令、网页、MCP 拒绝规则运行。仅将本次生成的隔离目录加入会话级信任，不修改用户全局权限配置。
- 在发送用户目标之前，检查 CLI 版本至少为 1.5.20，并用无推理的 `--print /hooks` 确认本次工具拒绝钩子已加载；init 仍须匹配目标 Agent、非空会话编号和严格权限模式。策略不匹配则不发送目标。
- 官方 JSON schema 输出使用内部 `finish` 步骤提交结果。钩子仅允许该内部结果提交，拒绝其他工具；宿主接受有效 finish 控制事件，拒绝业务工具、委派、失败 finish、混入工具载荷的 finish、未知事件和错会话结果。仍只接受 SUCCESS、有效 JSON 和正常退出，不自动重试或切换运行时。
- agy 连接检查的推理阶段超时改为 45 秒，容纳真实 CLI 启动及结构化结果提交；Codex 的检查超时保持原值。

## 验证

- 5 个相关测试文件、62 项全部通过：`agy-reasoner`、`cli-models`、`agent-models`、`cluster-configuration`、`native-cli`。覆盖真实目录格式、错误目录、旧版本、缺失钩子、非严格权限、工具事件、finish 失败及无效会话。生成的钩子另外执行验证了默认拒绝、命令拒绝与 finish 允许。
- `npm run typecheck`、`npm run local:build` 和 `npm run build` 通过。未重跑全仓测试。
- 官方 CLI 在隔离目录中真实返回 10 个模型及 `{ "role": "researcher", "reply": "ready" }`。独立原生钩子诊断实际返回 `tool call denied by pre-tool hook`，未把拒绝计为工具执行成功。
- 在线备份、空闲检查和监听进程路径核对后，仅重启项目的 4178 服务。更新前后 20 张数据库表逐表行数及内容摘要相同，项目密钥文件 SHA-256 相同；随后才执行会更新连接记录的真实检查。
- 当前后台 API 的模型目录为 `available`、10 项，连接为 `reachable`；实际检查耗时 19,299 ms。证据保存在项目 `.cache/agy-install/` 下的 `verification.json`、`live-verification.json`、`host-preserved.json` 和在线数据库备份中。

本轮没有修改 Agent 的模型或运行时选择，也没有派发正式业务工作项。agy 原生业务工具、网页交互审批、恢复、账号邮箱、额度及图片输入仍未完成本轮真实验收；文本已接通不表示这些能力全部通过。没有进行浏览器视觉验收。

协议核对：[Headless](https://antigravity.google/docs/cli/headless/)、[原生钩子](https://antigravity.google/docs/hooks/)、[会话设置](https://antigravity.google/docs/cli/reference/)、[权限规则](https://antigravity.google/docs/permissions/)。文档与本机行为有差异时，本轮记录以受控 CLI 实测为准。
