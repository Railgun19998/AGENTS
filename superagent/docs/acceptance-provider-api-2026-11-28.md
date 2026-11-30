# 模型 API 文本推理验收

日期：2026-11-28。对应开发文档 1.11。

初始与新建 Agent 使用 Codex App Server；升级保留用户已保存的运行时和模型。兼容 API 按保存的地址、密钥和模型调用，不硬编码模型白名单，Agent 指定模型优先，留空继承运行时模型。/models 动态目录提供选项，手工填写的模型 ID 可直接调用。

## 实现与验证范围

- 新增 src/executor/adapters/provider-reasoner.ts，使用兼容 /chat/completions、JSON 输出与角色 / Agent 指令；密钥仅由宿主注入认证头。现有总控对话、规划、记忆、问题 / 结果说明与自检统一路由。
- 检查连接发送真实短文本并核对 role / ready，旧目录检查仅显示为历史检查；失败、无效 / 空输出、截断或工具调用不计成功，不自动重试或改投其他运行时。
- 12 个测试文件的 146 项相关测试全部通过，覆盖任意模型 ID、继承、Codex 初始值、混合运行时、项目根密钥路径、指令传入、取消 / 超时、HTTP 失败脱敏、重定向拒绝与审批边界。结果在 .cache/provider-api-tests.json；TypeScript、本机与插件构建均通过，构建日志为 .cache/provider-api-local-build.log 和 .cache/provider-api-build.log。本轮未重跑全仓，历史结果不累加。
- 使用正式数据库的隔离副本启动 4186 临时后台，以用户现有 API 配置完成实际短回执、普通对话和正式规划。回执状态 reachable，对话阶段 replied，规划阶段 awaiting_plan_approval；两项任务均无批准和工作项，没有派发工具。记录为 .cache/provider-api-live-evidence.json，临时后台已关闭。
- 更新正式后台前备份数据库并保存 19 张表及密钥文件哈希；后台更新后全部保持，网页 bundle 与最终构建哈希一致，密钥文件下载返回 404。保留情况记录在 .cache/provider-api-preservation.json，上线核对在 .cache/provider-api-host-evidence.json。真实验收不写入正式任务和项目。

## 限制

API 文件 / 命令工具循环、原生会话恢复及运行中引导未接入；需要执行工具的角色仍选用已接入的原生运行时。供应商需支持兼容 Chat Completions 和 JSON Output。其他供应商的实际账号、模型与网络需分别检测；本轮不代表所有模型均已实测。完整成果交付和 LAN 不在本轮范围内。

协议依据：[DeepSeek Chat Completion](https://api-docs.deepseek.com/api/create-chat-completion)、[JSON Output](https://api-docs.deepseek.com/guides/json_mode/)。
