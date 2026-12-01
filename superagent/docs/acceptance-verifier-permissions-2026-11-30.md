# 验证 Agent 工具权限修复

## 原因及修改

同一业务任务的事件 1348 显示，先前验证会话使用 auto / auto；事件 1467 显示后续会话被改为 ask / plan。两次 Agent 配置哈希相同。后续宿主更新增加了 verifier 角色强制只读和拒绝审批的逻辑，AGY 将哈希校验命令标记为 execute，适配器直接拒绝，未创建人工审批请求。

- 派发器的环境预检、模型输入与原生会话统一使用批准执行包的工具范围和权限，不因 verifier 角色降权。
- 删除 verifier 对原生审批的一律拒绝。ask / auto / full 沿用原有人工审批、风险审查与完全访问语义；显式 native-read-only 保持原有限制。
- 验证指令明确允许计划授权的校验命令、测试和独立报告；任务禁止新建文件时仅在回报中输出结论，仍不得修改被验收成果。
- AGY 拒绝分别记录具体操作、请求编号及原因，区分宿主审批未批准、显式只读、禁止委派和缺少单次授权选项；直接拦截明确说明未发起人工审批。参数中的敏感字段按原审计规则脱敏。
- 保留 TaskDelivery 的独立成员、不可变快照、成果版本 / SHA256 校验和最终交付确认。哈希复核会拒绝变化后的成果，不作为阻止任意命令写文件的操作系统隔离声明。

## 验证状态

旧实现的回归复现：`.cache/verifier-permissions/before-tests.json`，64 项通过、10 项失败，包含五种接入的角色降权、AGY verifier 无审批请求、获准校验 / 报告被阻塞。该批运行于后续补充的最终测试之前，不与最终批次累加。

- 最终相关回归 **8 文件 176/176 通过**，报告 `.cache/verifier-permissions/final-tests.json`。覆盖五类接入的权限继承、原 Grant 不随默认设置变化、显式只读、获准命令 / 报告、AGY 验证角色的审批与拒绝、群聊审批和交付界面、拒绝原因落盘及敏感字段脱敏。与早期组合有重叠，不累加。
- 原有独立成员、自验拒绝、旧版本 / 伪造 SHA256 拒绝、验收后文件变化、交付确认和幂等性回归通过；新增验证者在检查后改动成果的用例，确认不保存通过记录、不生成交付清单，原始下载快照保留。
- 真实已配置 AGY / `gemini-4-hydrogen-medium` 的独立验证通过：执行指定 PowerShell 哈希命令、真实输出匹配宿主 SHA256、读取合成文件并保留 Strength=0 与 Untested=null、提交 passed 检查，进入 awaiting_delivery_approval。工作目录始终只有 fixture.txt，文件字节未变。制作步骤为受控夹具，不将其称为真实模型制作验证。证据 `.cache/verifier-permissions/live-evidence.json`。两次合成会话都完成了验证；汇总脚本曾对没有 rawOutput 的事件调用 toLowerCase，修正后只读复核已完成会话，未再调用模型。真实业务、其他四类接入的真实账号和复杂成果质量未在本轮重测。
- 类型检查、本地构建和插件构建通过。候选使用现有运行构建为基底，仅替换 NativeDispatcher 与 agyNative 区域；另一项并发主控提示词变更未纳入本次部署，其他区域逐字节保持。隔离端口 18483 的首页、脚本及两项只读 API 均返回 200，验收服务已关闭。证据 `.cache/verifier-permissions/deployment-scope.json`、`smoke.json` 和两份构建日志。
- 初次文档检查 **4/6 通过**，当时 `src/cluster/master-prompts.ts`、`src/executor/adapters/agent-instructions.ts` 和 `tests/master-prompts.spec.ts` 尚未列入架构索引。该历史结果和当时未变的索引表核对记录分别保留于 `.cache/verifier-permissions/docs-tests.json`、`docs-baseline.json`。
- 后续按用户要求完成文档收尾：补齐上述模块和测试索引，将测试职责描述改为权限继承、显式只读和变化成果拒绝；根开发文档补充权限来源、审批入口、AGY 拒绝事件和 TaskDelivery 版本保护的对应实现，并纠正当前功能表中交付确认 / 成果记录仍待实现的旧描述。保留历史轮次的实际验证边界，不将合成 AGY 验收扩大为全部供应商或真实业务通过。
- 当前文档检查 **6/6 通过**，报告 `.cache/verifier-permissions/docs-final.json`；根 README、开发文档、项目介绍与配套文档共 7 份、**241 个本地链接全部有效**，报告 `.cache/verifier-permissions/docs-sync-links.json`。本次收尾仅修改文档和生成检查记录，不重启服务、不恢复业务任务、不重新调用模型。

## 本机更新

2026-11-30 23:49（香港时间）确认 4178 的任务、消息、记忆作业和原生连接空闲后完成 SQLite 在线备份及旧构建备份，再更新服务。仅替换 local-host.js，105 个候选文件核对一致，20 张业务表和密钥摘要保持，首页及 API 正常。证据 `.cache/verifier-permissions/host-preserved.json`，备份路径记在该文件中。

原业务任务保持停止，未自动恢复、重试或重放，原验收结果没有被改成通过。
