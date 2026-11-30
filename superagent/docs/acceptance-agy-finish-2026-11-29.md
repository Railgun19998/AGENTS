# AGY 结构化答案提交修复（2026-11-29）

后续：AGY 文本会话的原 90 秒总时限已由[独立超时策略修复](acceptance-agy-timeout-2026-11-29.md)替代；下文保留当时的修改与验收范围。

## 原因与修改

21:30 的原生会话记录显示，内部 `finish` 参数校验失败：`at '/response': got string, want object`。原适配器立即将错误状态归入“工具调用或无效会话事件”并终止进程，原生 Agent 没有继续纠正的机会。

- 自定义文本 Agent 的说明加入完整 JSON Schema，明确对象和数组保持原类型，不能把对象形式的 `response` 转为 JSON 字符串；内部 finish 是允许的结果提交步骤。
- 接受同一会话内的 finish 错误控制事件，让原生 Agent 在当前轮纠正。按不同 `step_index` 累计，3 次失败后停止；重复事件不重复计数。原超时、取消和输出大小限制继续生效，不创建新会话或自动重试原任务。
- 待纠正错误只有在更新的 finish 成功后才能清除。仅返回 SUCCESS、重复旧的成功步骤或结束进程，都不能掩盖未纠正的错误。失败显示“结构化答案提交失败”；原生事件含错误文字时保留限长、去控制字符后的原因。
- 严格权限、启动前原生钩子验证、工具拒绝钩子、会话编号检查和最终业务 schema 校验保持。业务工具、委派或混入工具载荷的 finish 仍立即拒绝。

## 验证与边界

- 旧代码运行新增回归时 4 项失败，均落入原来的笼统错误；修复后 5 个定向文件 67 项全部通过：`agy-reasoner`、`cli-models`、`cluster-configuration`、`token-usage`、`attachments`。覆盖同轮纠正、重复错误去重、失败上限、残留错误与旧完成事件、工具拒绝、超时及取消。
- `npm run typecheck`、`npm run local:build`、`npm run build` 通过；文档另有 6 项检查通过。未重跑全仓测试。
- 使用当前总控所选 `gemini-4-neon-high` 在隔离目录真实调用：普通“猫猫你好”返回合法嵌套对象，耗时 17,022 ms；原故障的完整规划 schema 返回合法计划及执行建议，耗时 29,319 ms。后者使用虚构的 `C:\AGENTS-regression-fixture`，并验证步骤 Agent 身份及建议目录。两次均为直接 `finish DONE → SUCCESS`，没有执行业务工具。真实模型遇到格式错误后的纠正路径仅有受控协议测试证据，不将直接成功算作该路径的实测。
- 另一次规划输出被测试脚本错误地用不含 execution 的 schema 校验；修正验证器后以上述完整 schema 完成验证。含真实项目工作目录字段的后续外部实测被自动审批拒绝，原因是非公开路径元数据披露；改用虚构目录后获准。
- 21:43（香港时间）核对 4178 监听进程路径及后台空闲，完成 SQLite 在线备份后更新服务。20 张原业务表逐表行数和内容摘要、项目密钥哈希保持；首页、API 返回 200，实际网页脚本与构建哈希一致。没有自动重放旧失败任务，没有浏览器视觉验收。
- 证据位于 `.cache/agy-finish/`：`tests.json`、`live.json`、`events.jsonl`、`host-before.json`、`host-preserved.json` 及在线备份。流式诊断只记录事件类型和状态，不保存模型推理文字。

协议依据：[AGY Headless 结构化输出与流事件](https://antigravity.google/docs/cli/headless/)。同轮 finish 错误兼容继续以本机版本及受控回归为边界。
