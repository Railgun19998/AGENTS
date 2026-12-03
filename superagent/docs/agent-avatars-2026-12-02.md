# Agent 头像实现与验收

日期：2026-12-02；对应根开发文档 1.72。

## 行为

总控、预设成员和自定义成员均可在 Agents 配置中上传 / 更换头像并恢复默认。头像独立立即保存；不要求保存运行时配置、不触发模型连接检查。新建成员先保存，再在自动展开的配置中上传。没有头像、缺少可靠成员 ID、成员已删除或图片加载失败时显示名称首字。

PNG、JPEG、WebP 原图不超过 4 MiB，解码后不超过 1600 万像素。服务端按中心裁成正方形，输出 256×256、半径 24px 圆角、角部透明的 PNG；原图不持久化。聊天 / 成员列表、配置卡片和预览分别为 40×40、64×64、96×96，全部使用圆角正方形。已有横向缩略图在方形容器中居中显示，保存资料不自动重写，重新上传采用新规格。头像不使用外部地址，也不复用任务附件，避免作为模型输入。

聊天消息按实际 Agent ID 识别作者；总控固定 `orchestrator`，子成员从协作事件透传 ID。用户与系统消息不冒用成员身份。旧记录没有 ID 时不通过名字或角色猜测。历史消息跟随成员当前头像，不改写原事件和文本。

## 数据与接口

复用 schema 14 的 KV：`agent-avatar:<agent-id>` 保存标准化 PNG 的 Base64 和 SHA-256 revision；`agent-avatar-command:<actor,key>` 只保存命令摘要及 revision / null 回执。`ClusterConfiguration`、`AgentFields`、Agent 版本、批准快照和执行授权都不加入头像字段。删除成员在原配置事务内删除其头像。

| 接口 | 作用 |
| --- | --- |
| `GET agent-avatars` | 仅返回现有成员的 `{id: {revision}}`，前端每 15 秒读取，隐藏页遵循已有退避 |
| `GET agent-profiles/:id/avatar/preview` | 返回标准化 PNG，核对成员仍存在；不存在头像则 404 |
| `PUT agent-profiles/:id/avatar` | `{name, data, expected_revision}`，新增时 revision 为 null；返回 revision |
| `DELETE agent-profiles/:id/avatar` | `{expected_revision}`，成功返回 null，恢复默认 |

写入使用本机管理边界、`Idempotency-Key`、独立 revision 校验和 Store 事务；相同命令重试返回原回执，不同内容复用编号拒绝，过期 revision 拒绝。图片请求沿用既有预览边界：允许本机同源 `img` 请求，不放宽其他 GET 或写接口。返回 PNG 使用 `nosniff` 和 `no-store`，revision URL 防止更换后沿用旧图。

## 文件

- `src/cluster/avatar-model.ts`、`avatars.ts`：字段、限制、裁切、存储和幂等操作。
- `src/app/cluster-http.ts`、`http.ts`：四个接口和同源图片读取。
- `src/cluster/configuration.ts`：删除成员时清理头像。
- `src/client/agent-avatar.tsx`、`agent-avatar-editor.tsx`：共享头像、轻量引用轮询和独立上传 / 恢复。
- `src/client/provider.tsx`、`cluster-profiles.tsx`、`agents.tsx`、`workspace.tsx`、`fluent.css`：上下文、配置 / 成员 / 消息接入、作者 ID 与圆角矩形样式。
- `tests/avatars.spec.ts`、`avatars-ui.spec.tsx`、`fixtures/panel-server.ts`：后端与 UI 验证及完整 API fixture。
- 根 `README.md`、`开发文档.md`、`docs/007-architecture.md`：使用说明、当前合同和模块清单。

## 验证

以下为 1.71 初次接入的历史证据；其中 4:3 形状已按用户更正改为 1:1，当前正方形验收单独追加记录。

定向回归 9 文件 182 项通过，新增共享上下文后补查原面板根组件、概览与设置 3 文件 27 项通过，合计 12 个不同文件 209 项；类型检查、独立本机宿主和正式插件构建通过。原新建成员测试同步为保存后展开编辑器并允许上传头像。

隔离无头 Edge 浏览器 11 项检查通过：真实文件上传与 PNG 解码、同名成员独立头像、刷新后保留、恢复默认隔离，以及 1197 / 390 / 320px 下的配置页、普通聊天与任务群聊。三种宽度均无横向溢出，Agent 消息头像在小屏可见。已查看配置页与 320px 任务页截图。证据：浏览器记录 (local evidence excluded from source export)、配置截图 (local evidence excluded from source export)、任务截图 (local evidence excluded from source export)。回复为合成数据，不代表真实模型能力或真实手机网络验收。

2026-12-02 13:34（香港时间）确认无活动任务 / 对话 / 工作项 / 记忆整理后创建 SQLite 在线备份并加载本机 4178。19 张非 KV 业务表及既有 KV 内容、项目密钥摘要保持，头像接口为 HTTP 200，实际返回的前端脚本与验收候选及磁盘构建摘要相同。未给用户成员设置示例头像。证据：加载核对 (local evidence excluded from source export)、定向回归 (local evidence excluded from source export)、面板回归 (local evidence excluded from source export)。

实际 4178 页面已只读检查上传入口可用、预览为 96×72 / 9px 圆角、没有页面脚本异常，原 QQ 连接恢复为 connected；该检查没有写入用户配置。见实际页面检查 (local evidence excluded from source export)。

### 1.72 圆角正方形更正

上传输出改为 256×256，预览 / 卡片 / 聊天和成员列表统一 1:1 圆角正方形。现有横向头像由 `object-fit: cover` 在方形区域内居中裁切显示，保留既有图片记录与 revision。

正方形隔离浏览器 11 项通过，核对真实上传 PNG 为 256×256、刷新持久化、恢复默认、同名成员，以及 1197 / 390 / 320px 配置 / 普通聊天 / 任务群聊；聊天图片实际显示为 38×38（外框 40×40），无横向溢出。已查看手机配置页与任务群聊截图。证据：正方形浏览器记录 (local evidence excluded from source export)、正方形配置截图 (local evidence excluded from source export)、正方形群聊截图 (local evidence excluded from source export)。

最终头像专项 / 文档 3 文件 16 项、类型检查、本机与插件构建通过；构建期间共享聊天发送组件的并行编辑已保留，完成集成后重新构建和检查。2026-12-02 13:47（香港时间）空闲备份后加载本机 4178，19 张非 KV 业务表、既有 KV（含用户头像）及密钥摘要保持。实际页面确认预览为 96×96 / 9px 圆角、没有脚本异常，QQ 连接为 connected。未重写用户头像资料。见正方形回归 (local evidence excluded from source export)、加载核对 (local evidence excluded from source export)、实际页面核对 (local evidence excluded from source export)。
