# 普通对话原生工具与禁止子 Agent 验收

日期：2026-11-30。对应开发文档 1.46，沿用 schema 14。保留此前 1.45 的群聊阅读和附件收纳改动。

## 实现范围

- 普通对话和旧普通聊天入口使用运行时自身工具；不要求创建正式计划或派发工作项。每条消息冻结界面所选权限档位；项目目录与本机 / Conda / Docker 环境继续应用，无目录时使用应用内独立工作区。
- Codex 关闭 multi_agent；Claude 禁用 Agent、Task 与团队工具；AGY 使用会话专用原生 PreToolUse 钩子并在发送目标前验证加载；DSH/API 不暴露委派工具并在执行前拒绝。保留其他实际已接入的工具和原生配置。
- 普通聊天原生权限和补充信息请求通过独立的 `tool-requests/:request/respond` 路由处理，绑定所有者、对话、消息、请求存活状态与幂等键。停止、失败或服务恢复使待处理请求失效，迟到批准不放行操作。
- AGY 图片通过 ACP 发送原图并核对能力；Codex 普通聊天兼容严格输出 Schema；API 可在保留已有工具回执的同一上下文纠正最终格式，纠正轮不再开放工具。
- 当前工作目录内实际生成的本机 / Conda 成果可形成归属明确的快照；Docker 成果使用内联内容。规划、自检、诊断、故障说明、风险审查和记忆仍使用无工具路径。

## 已完成验证

功能回归最终为 17 文件 247 项通过，包含协议进程、真实 SQLite / Engine / HTTP / JSDOM、工具目录边界、原生权限档位、附件、成果与项目删除等检查。补充界面与文档组为 6 文件 46 项通过，包含审批卡片、权限选择、当前聊天展示与完整模块清单；与功能回归存在重叠，不相加。类型检查、隔离本机构建和插件构建均通过。

另行执行的类注释检查仍报告 7 个现有类缺少紧邻 JSDoc：AttachmentError、TaskAttachments、Conversations、ProjectMemory、TaskSteering、RpcRejection、ProviderReasoner。该检查不计入以上通过项；本轮没有扩展修改这些类的既有注释。

隔离无头 Edge 验收通过 1197 × 888 与 390 × 844 两档视口的审批显示、页面无横向溢出及输入框完整可见检查，并完成一次审批和一次原生问题答复。截图已目视核对；证据和截图位于 `.cache/chat-tools-ui-1796026383844/`。未操作用户桌面。

真实账号验证使用 `node --experimental-transform-types scripts/verify-chat-tools.mjs <runtime>`，每次创建隔离 SQLite、项目目录、合成 PNG 和 JSON；不改正常聊天、任务、供应商配置或密钥。

| 运行时 | 本轮真实结果 | 证据 |
|---|---|---|
| Antigravity CLI 1.5.20 / ACP | 成功识别图片随机卡片编号，读取 input.json，写入 result.json，运行 node 断言并生成 verified.txt，返回文件快照；无正式任务 | `.cache/chat-tools-live-1796025188549/evidence.json` 及其 antigravity_cli 子目录 |
| Codex App Server | 同样完成图片、文件、命令校验及快照；无正式任务 | `.cache/chat-tools-live-1796025519295/evidence.json` 及其 codex_app_server 子目录 |
| Claude CLI | 本轮完成受控 CLI 的原生工具、图片协议与委派拒绝测试；未新增真实账号验收 | `chat-native-tools.spec.ts`、`native-cli.spec.ts` |
| DSH / 直接模型 API | 本轮完成工具注册表、隔离文件 / 命令、兼容模型端点与普通对话路由测试；未新增真实模型账号验收 | `runtime-tools.spec.ts`、`provider-reasoner.spec.ts`、`provider-orchestrator.spec.ts` |

Codex 初次真实调用暴露严格 Schema 的可选字段与 oneOf 限制；修正后通过。失败样本保留在各自 `.cache/chat-tools-live-*` 目录，不计为成功。AGY 的钩子拒绝测试仅提交合成工具名，没有实际启动子 Agent。

## 验证边界

真实识图仅涵盖本轮清晰合成卡片，不能扩大为所有图片或扫描质量均已通过。Conda / Docker 的本轮修改沿用已有环境封装与协议检查，未新增真实容器模型会话验收。普通聊天的“完全访问”沿用当前运行时与操作系统实际能力；其他档位继续处理原生审批。正式计划仍按原授权工作流派发成员，本次子 Agent 禁令作用于普通对话。

## 本机服务

16:15（香港时间）更新本项目 4178 服务。更新前任务、记忆和普通聊天的进行中数量均为 0；在线备份为 `.cache/chat-tools-update-1796026506515.sqlite`，旧程序保存于 `.cache/chat-tools-app-backup-1796026506760/`。核对监听进程确为项目的 `.local-cluster/app/local-host.js` 后，仅替换本机构建并重启该服务；新进程为 98724。

16:16 复核 HTTP 200、实际提供的 UI 与隔离候选哈希一致，新工具界面与对话工具状态字段已上线。20 张业务表的行数和完整内容摘要与更新前一致，密钥文件哈希保持，schema 仍为 14；7 个已有对话保留。证据为 `.cache/chat-tools-update-after.json` 和 `.cache/chat-tools-live-host.json`。正常数据中未创建合成验收任务或对话。

## 开发文档同步

按用户后续要求，根开发文档补充普通对话的当前接口合同、消息级权限、单次工具批准和恢复行为，并校正附件能力表、Codex / AGY 接入说明、当前状态与后续工作清单。拆分 agy 的 ACP 图片能力和专用 stream-json 文本限制，明确 Claude 普通聊天已接入而专用无工具文本入口仍有限制。保留后续 1.47 / 1.48 的展示更新记录。

本次文档一致性检查 6 项通过；功能、真实模型、界面和本机更新证据继续对应前述各自验收轮次，检查数量不重复累加。
