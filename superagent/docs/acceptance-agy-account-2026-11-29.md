# AGY 当前账号、套餐与额度读取（2026-11-29）

## 完成内容

- `GET runtime-profiles/antigravity_cli/account` 不再固定返回 `unsupported`。使用已保存的官方入口和代理，先执行无推理原生查询验证已登录，再在独立后台伪终端读取该 CLI 自己输出的邮箱 / 套餐；不读取凭据文件或其他应用的身份缓存。终端只接收能力探测响应，不发送任务提示词，完成或超时后关闭；标题、状态栏脚本和通知在本次进程中关闭。
- `GET provider-usage` 为 Antigravity 接入真实来源。通过 `/usage` 的原生 `command.data.groups` 读取模型组与额度窗口，原样保留组名及窗口 ID，`remaining_fraction × 100` 得到剩余百分比。保留零值和小数，Unix epoch 的未开始窗口重置哨兵不显示为实际时间。
- `/credits` 独立读取 `remaining_credits`，0 正常显示；该接口失败不会抹掉成功读到的订阅额度，界面提示 Credits 暂时无法查询，不补造零值。已有账号卡片和左下角用量面板复用原来的刷新与 60 秒缓存。
- 查询基线为实测的 agy 1.5.20；旧版本在发送斜杠查询前拒绝。会话覆盖设置显式启用命令处理，只有 `SUCCESS`、空 `conversation_id`、零 `num_turns`、零 `usage.total_tokens` 和匹配 `command.name` 的原生回执可通过，模型生成文本不得作为额度来源。未登录和旧版本在账号接口分别显示状态，原始 CLI 诊断和凭据不会进入响应。
- 增加直接依赖 `node-pty@1.2.0-beta.15`，使用本项目已缓存的同版本原生包；本地和插件后台构建均将其保持为外部依赖。没有安装其他运行时、修改账号或修改用户的 AGY 设置文件。

## 验证

以下 6 个文件、64 项全部通过：

```powershell
node node_modules/vitest/vitest.mjs run tests/agy-metadata.spec.ts tests/provider-usage.spec.ts tests/provider-usage-ui.spec.tsx tests/docs.spec.ts tests/cluster-configuration.spec.ts tests/cli-models.spec.ts
node node_modules/typescript/bin/tsc --noEmit
node node_modules/tsdown/dist/run.mjs --config tsdown.local.config.ts
node node_modules/tsdown/dist/run.mjs
```

类型检查、本地与插件构建均通过。受限执行环境首次启动 Vitest 遇到 `spawn EPERM`，随后在授权环境重跑通过；这不是测试断言失败。

另运行了全局 `class-docs.spec.ts`，仍有 5 个既有类注释缺失：`attachments.ts` 的 `AttachmentError / TaskAttachments`、`steering.ts` 的 `TaskSteering`、`codex-reasoner.ts` 的 `RpcRejection` 和 `provider-reasoner.ts` 的 `ProviderReasoner`。这些文件不属于本轮修改，未顺带更改。本轮新增类带 JSDoc，新增模块和测试均已列入架构索引。没有重跑全仓测试。

真实账号验收使用本机已登录的 Google AI Pro 与官方 agy 1.5.20，读取到真实邮箱、套餐、Gemini 与 Claude/GPT 两组共四个窗口及 0 Credits；额度百分比和重置时间直接来自 CLI。本轮没有模型推理调用。2026-11-29 21:12（香港时间）在线 HTTP 快照中，Gemini 每周 / 5 小时剩余分别约 97.4% / 89.6%，Claude/GPT 两个窗口均为 100%；这些是当时的动态快照，不是固定限额或后续保证。

## 运行服务

空闲检查、SQLite 在线备份和 4178 监听进程绝对路径核对后，仅重启本项目后台。实际账号和额度 API 均为 `available`，实际提供的网页脚本与本地构建 SHA-256 相同。重启前后 20 张业务表的条数及内容哈希、项目密钥文件哈希一致；没有恢复或重放旧任务，也没有遗留本轮账号采集进程。

项目内证据：`.cache/agy-account-live.json`、`.cache/agy-account-validation/http.json`、`before.json`、`preserved.json`、`process.json` 与相应 SQLite 在线备份。真实邮箱仅出现在本地读取结果中，本文不复制账号地址或凭据。

## 验证边界

- 邮箱与套餐目前来自官方 CLI 的启动横幅，尚无独立的结构化账号接口。终端异步重绘会单独发送套餐更新，适配已覆盖这种形式；后续 CLI 改变格式或出现未识别套餐时，显示实际读到的字段或已认证但身份未读出，不猜测缺失字段。
- 本轮只实测本机 Windows 的个人 Google AI Pro 登录。企业、ADC、Gemini API Key、其他平台与 Docker 容器内身份未进行真实验收；网页账号始终表示本机已保存 CLI 入口的身份。
- 浏览器入口尝试返回 `The browser access host is unavailable`，浏览器清单为空，没有创建验收标签页。本轮完成组件回归、真实 HTTP 和网页脚本一致性验证，未完成浏览器视觉或移动端验收。
- 本轮不扩展既有 AGY 业务工具、审批、恢复和图片能力的真实验收范围。

协议参考：[官方 Headless 命令](https://antigravity.google/docs/cli/headless/)、[模型额度](https://antigravity.google/docs/cli/commands/usage/)、[CLI 命令](https://antigravity.google/docs/cli/reference/)、[认证](https://antigravity.google/docs/install/)。结构化字段以本机受控原生输出为准。
