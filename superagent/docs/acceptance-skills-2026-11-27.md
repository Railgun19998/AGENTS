# 项目 Skill 管理验收

日期：2026-11-27（Asia/Hong_Kong）。对应开发文档 1.7。

## 使用

1. 进入 Agents → Skill → 安装 Skill，导入单个 SKILL.md 或填写名称、描述与正文，再确认安装。
2. 回到 Agent 配置，展开总控或任一子 Agent，在“启用项目 Skill”中独立勾选，保存 Agent 配置。
3. Skill 列表显示正文和启用者；卸载需要界面确认，成功后取消所有 Agent 对它的启用。已确认执行包保留原 Skill 快照。
4. 也可向总控提供名称、描述和正文，明确要求安装或卸载。总控通过宿主协议执行，收到实际回执再汇报；无需工具或业务执行授权。

## 实现边界

库归当前工作台应用实例所有，与现有全局 Agents 同范围；不按侧栏 TaskProject 复制。定义正文保存在现有 SQLite KV 中，已有 Agent 独立 Skill 文本继续保留，schema 为 13。初次列表包含项目自带的 GitHub / 飞书定义；卸载后不重新出现。

安装仅导入定义正文，不自动下载远程仓库或附带脚本 / 资源。正文上限 16000 字符，库最多 128 项，每个 Agent 最多选择 32 项共享 Skill。已有原生运行时自行发现的外部 Skill 不属于此库。

总控管理动作最多 8 次，检查库版本，沿用宿主身份和持久幂等回执，并保存 skill.management 原文。子 Agent、自检及记忆整理不提供管理协议。新会话解析所选正文，原生执行准备阶段将正文纳入现有执行包快照与哈希。

## 验证

- 定向配置、界面、Skill、历史协议与原生执行测试 57 / 57 通过，覆盖独立选择、文件导入、版本 / 来源边界、重放、卸载清理、重开持久化、总控成功 / 失败回执和已确认快照保持。
- 真实 Codex 在 4185 隔离数据库上完成安装和卸载合成 Skill。两个管理回执均保存 thread / turn，库版本到 2，Skill 已移除，任务为 replied，审批与业务工作项均为 0。证据：`.cache/skills-validation/live.json`。
- Edge 已实际显示 Agents 的 Skill 项、内置定义、安装 / 卸载入口和使用者状态。随后用户要求玩 Overwatch 时不操控电脑，桌面 / 浏览器输入已停止，后续验证仅使用文件与后台接口。
- 最终全量 1348 项：1309 通过，39 项既有失败，与修改前 1338 项 / 1299 通过 / 39 失败逐项比较，无新增失败。新增 10 项通过；完整记录：`.cache/skills-final.json`、`.cache/skills-validation/test-summary.json`。TypeScript 类型检查与插件 / 本机两种构建通过。
- 隔离后台重启后，库版本 3、合成 Skill 与研究 Agent 的选择保持，分析 Agent 未启用该 Skill。证据：`.cache/skills-validation/persistence-before.json`、`persistence-after.json`。
- 原 4178 服务仅在后台更新，API 返回初始项目自带 Skill，前端资源包含新管理项与独立选择表单。原数据库 20 张表逐表哈希与行数一致，未混入隔离验收数据；证据：`.cache/skills-validation/original-before.json`、`original-after.json`。4185 隔离服务验证完成后停止。
