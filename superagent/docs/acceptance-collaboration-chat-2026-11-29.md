# 协作群聊交流验收（2026-11-29）

总控实际派发工作项时，将任务、验收要求、依赖和执行指令保存为 `collaboration.command`。子 Agent 的原生问题文字保存为 `collaboration.question`；通过输出合同校验的结果摘要保存为 `collaboration.reply`，区分工作项完成、受阻和失败。

运行时会话及任务协作区显示收发方、正文、消息类型和时间，消息来源保留工作项、执行尝试及可用会话引用。成员名称与身份来自已批准执行包快照。消息复用持久事件、活动接口、轮询和分页；无额外模型调用，不改变记忆隔离、用户答复表单或执行授权。

## 验证

- `npx vitest run tests/native-execution.spec.ts tests/runtime-conversation.spec.tsx tests/cluster-workspace.spec.ts tests/panel-cluster.spec.tsx tests/docs.spec.ts`：5 个文件、93 项通过。
- 本次开发文档同步后复核同一组 93 项，全部通过；独立报告为文档同步检查 (local evidence excluded from source export)，与 1.21 的 179 项或其他重复组合不相加。根开发文档、运行记录、架构和本记录的本地链接均已检查。
- 覆盖实际派发前保存指令、原生提问及结果、已冻结成员身份、执行回滚不产生消息、取消后迟到结果丢弃、原始来源和日志脱敏；界面覆盖两处群聊、任务隔离、刷新去重、同时间事件数字排序以及收发方标签的样式可见性。
- `npm run typecheck`、`npm run local:build`、`npm run build` 通过。
- 未重跑全仓，未调用真实模型验证这次交流，也未进行浏览器截图或人工视觉验收。派发测试使用受控 Reasoner 与真实 SQLite / Engine / Effects，界面使用真实活动路由与 JSDOM。

## 本地服务

已核对 4178 的原进程入口，确认无活动任务、执行尝试或记忆作业后在线备份 SQLite，并隐藏重启本项目后台。2026-11-29 15:15（香港时间）核对 API 返回 200，实际网页脚本与本轮构建哈希一致，原 20 张表及密钥文件保持一致。备份路径和哈希比较证据保存在 `.cache/group-chat-host-before.json`、`.cache/group-chat-host-evidence.json`，检查脚本为 `.cache/group-chat-host-update.mjs`。

本次记录适用于更新后的新交流。历史任务中没有保存的总控指令或子 Agent 交流不补造；工作项返回 ready 不等于正式成果已通过验收。

本次文档同步仅修改说明并运行隔离检查，未再次重启正式服务或调用真实模型。只读复核 4178 网页返回 200，已包含 collaboration.command 群聊实现；该检查不替代真实多 Agent 模型会话或浏览器视觉验收。
