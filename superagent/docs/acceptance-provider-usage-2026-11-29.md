# 提供商额度、余额与 CLI 账号显示验收

日期：2026-11-29（Asia/Hong_Kong）。本轮不改变数据库 schema、模型选择、密钥或执行授权。

- 工作台左下角增加按接入提供商等分的圆环。点击展开所有可查询的账号限额窗口、剩余比例、重置时间及 Credits；DeepSeek 显示可用、充值和赠送余额。余额保留币种与原始小数，未知数据不当作 0 或 100%。同一凭据通过 DSH 与模型 API 使用时合并，独立凭据分别展示。
- 后续按用户要求调整 DeepSeek 圆环：余额数值作为填充百分数，100 及以上为满环，零或负余额为空；优先 CNY，否则采用首个币种，不进行跨币种加总。弹层中的实际余额不变，该比例不代表供应商限额。
- `GET provider-usage?refresh=1` 支持手动刷新；按来源、配置和代理缓存 60 秒并合并并发请求。浏览器每分钟轮询，后台标签页降频；HTTP 失败保留上次结果并提示旧数据。
- CLI 配置展开后显示“当前接入账号”，支持刷新。`GET runtime-profiles/:id/account?refresh=1` 只返回邮箱、套餐、认证方式和读取状态。Codex 使用 `account/read`（不主动刷新令牌），Claude 使用 `auth status --json`。未安装、未登录、无法查询与不支持分别显示。不会从别的账号缓存推断当前邮箱。
- 元数据读取不创建模型推理轮次。额度与账号查询不写入凭据；项目密钥与 OAuth token 不返回浏览器，不转储 CLI 原始诊断。

## 验证

- 8 个相关测试文件共 **99 项通过**，覆盖解析、零余额、共享限额、跨入口账号合并、缓存、HTTP 边界、脱敏、刷新、键盘关闭和账号显示。文档索引另有 **6 项通过**。
- `npm run typecheck`、`npm run local:build`、`npm run build` 通过。
- 后续圆环比例调整单独运行现有界面测试，5 项通过；4 份文档、89 个本地链接、AC01–AC69 顺序及编码 / 围栏检查通过。本地网页脚本已更新，语法检查通过，HTTP 提供的脚本哈希与构建一致；未重启服务，未重新进行浏览器视觉验收。此处 5 项不与上轮 99 项累加。
- 已核对 4178 监听进程的绝对入口，确认没有活动规划、执行或记忆任务，并在线备份 SQLite 后更新本地服务。20 张业务表逐表哈希一致，`.env.local` 哈希一致，实际提供的页面 bundle 与构建文件一致。证据保存在项目 `.cache/usage-validation/`。
- 真实只读查询：Codex 成功返回两个限额窗口和 Credits，账号返回邮箱及 Plus 套餐；DeepSeek 成功返回 CNY 余额。验收时 Codex 剩余 8% / 86%，DeepSeek 余额 ¥2.15；这些数值会随账号使用变化。
- 在 Microsoft Edge 的独立验收标签页检查圆环、展开弹层、限额进度、重置时间、余额和 Codex 账号信息区；Escape 关闭成功，验收标签页已关闭。未进行真实移动设备验收。

## 当前限制

- 本机 Claude 的 `auth status` 返回已认证及 `oauth_token`，没有返回邮箱；额度接口读取失败，故不展示猜测的邮箱或限额。
- 本机未发现 `agy` CLI。反重力配置区显示未安装或入口不可用；其账号与额度读取接口尚未接入，不能声称已经验证。
- 未实现通用 OpenAI-compatible API 的余额查询；这类 API 没有统一余额协议，界面明确提示到对应控制台查看。
- 展示提供商实际返回的额度组；不根据模型名称猜测模型与限额桶的对应关系。

协议参考：[DeepSeek 余额](https://api-docs.deepseek.com/api/get-user-balance/)、[Codex 账号协议](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/account.rs)、[Claude CLI 认证状态](https://code.claude.com/docs/en/cli-reference)、[Antigravity 认证说明](https://antigravity.google/docs/install/)。
