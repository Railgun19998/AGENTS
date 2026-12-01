# 全运行时引导与 7 路并发验收

日期：2026-11-30，香港时间。

总控活动调用上限按用户要求由 4 改为 7；同一对话 / 任务仍串行，第 8 路等待空位。后台记忆保留最多 1 路的额外限制，计算在总控总量内。

## 接入行为

| 接入 | 投递方式 | 确认边界 |
| --- | --- | --- |
| Codex | 保留原 stdio / thread / turn 的 `turn/steer` | 匹配当前 turn 的原生成功回执 |
| Claude | 在原 stream-json 连接发送带 UUID 的 user 消息 | `--replay-user-messages` 回传相同 UUID、相同会话；保留已排入原进程的后续结果 |
| DSH | 原 worker IPC 到原 Agent 的 native `steer()`，进入 next-step inbox | 原 Agent 的 inbox claimed 事件，经 IPC 返回原宿主 |
| 模型 API | 原工具循环在下一模型请求前插入补充 user 消息 | 带补充输入的请求收到有效响应；已执行工具不重放 |
| AGY 原生工具 | 当前 ACP prompt 结束后，在同一进程和 session 发下一 prompt | 补充 prompt 的成功原生响应 |
| AGY 无工具文本 | 保持原严格文本进程 stdin 开放，当前 result 后发送补充输入 | 原 conversation 的补充 result；严格模式与原工具拒绝 hook 保留 |

后续步骤输入先持久化为 queued，界面显示“等待下一步接收”；确认后才变为 delivered。未确认的中断保持 unknown，不重发或转给其他轮次。尚未发出的输入在结束 / 取消时拒绝。任务、工作项、原授权及执行尝试保持，AGY 可以在同一会话中增加原生轮次。送达不代表要求已经完成，仍以最终结果为准。

普通聊天也复用相同引导能力：排队消息在输入框上方显示，可引导到本聊天的活动总控，或删除尚未处理的消息。消息和回执保存在原 KV，不创建正式任务或授权。新增 `POST conversations/:id/messages/:messageId/steer` 与 `.../withdraw`；请求保持所有者、固定活动目标、幂等和已领取消息检查。接受的补充要求进入后续对话上下文，删除的草稿不进入上下文。任务群聊保留总控及具体子 Agent 选择。

Claude 总控的文本路径补齐为明确关闭业务工具、MCP、斜杠命令及用户设置继承的调用；用于规划、记忆和报告文本时不借用执行授权。

## 验证证据

- 18 文件 304 项组合回归全部通过：`.cache/all-guidance-final-tests.json`；覆盖各适配器、DSH 实际原生循环与 IPC、普通聊天及任务群聊、七路及第八路等待、固定身份、同会话上下文、删除、取消、重复请求、未知回执、规划、权限和记忆。
- 最后追加的 4 文件 91 项确认 / 派发器回归全部通过：`.cache/all-guidance-confirmation-tests.json`。确认前不写任务指令记忆、不提前清除工作项输入，也不把等待误记为投递失败；确认后只记录一次。首轮其中一项原生进程启动超过原测试的 1 秒等待，保留于 `.cache/all-guidance-confirmation-first-tests.json`；将受控进程启动等待调整为 3 秒后整组通过。
- 保留并验证工作区同时进行的结构化输出修复；兼容补充检查见 `.cache/all-guidance-compat-tests.json`。
- 真实账号 5/5：模型 API / DSH 使用 `deepseek-flash`，Claude 使用已登录 CLI 默认模型，AGY 工具及严格文本使用已配置 `gemini-4-neon-xhigh`。每条都先运行原请求，再投递独立随机标记，收到确认并核对同一 thread / conversation 的最终回复包含标记。证据为 `.cache/all-guidance-live-evidence.json`。测试只发送合成文本，在隔离目录中执行，不改变生产任务、配置或凭据。
- 受控原生进程测试额外检查一个进程、一个 session、没有重复执行原工具；DSH 原生工具循环保持既有已执行步骤。
- 无头 Edge 的 1197、390、320 像素视口均通过：队列在输入框上方，无横向溢出且输入框可见，引导由等待更新为送达，删除仅发一次。截图及证据为 `.cache/all-guidance-ui-evidence.json` 指向的目录；该界面验收使用合成接口回执。
- 类型检查、本地前后台构建和正式包构建通过；部署记录另见 `.cache/all-guidance-deployment.json`。

21:10（香港时间）在生产队列空闲时更新本机 4178。更新前在线备份 SQLite 和旧程序；新 PID 87268，主页 / 对话 API / 前端均返回 200，服务文件和实际返回前端均与候选哈希一致，编译后并发常量为 7。全部 20 张业务表及密钥摘要保持，schema 14 不变。

真实模型验收为本机现有账号与所列模型的合成文本场景，不代表所有供应商模型、工具执行时机及业务成果都已逐个实测。图片仍按各接入既有能力检查，不支持的路径不会静默丢弃图片。

## 协议依据

- [Claude 持续输入与运行中消息](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)
- [Claude CLI 的 user 消息确认](https://code.claude.com/docs/en/cli-reference)
- [AGY 在同一进程中连续输入](https://antigravity.google/docs/cli/headless/#stream-prompts-from-stdin)
- [ACP v1 的原生 prompt 周期](https://agentclientprotocol.com/protocol/v1/prompt-turn)
- DSH API 使用项目安装的官方 `dsh-agent` README 和运行时类型声明；没有修改依赖包。
