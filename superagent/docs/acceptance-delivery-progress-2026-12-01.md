# 总控收尾答复生成提示验收

日期：2026-12-01。对应工作区开发文档 1.59。

## 行为

- 总控实际生成交付收尾时，在群聊原规划进度位置显示“总控正在整理收尾答复”和动态圆点。确认交付前的结果说明对应“总控正在整理验收结果”。按用户最新要求，排队期间不显示等待提示。
- 成功、失败或旧快照失效后清除动态状态；任务的 completed、验收与交付凭据保持。chatOnly 群聊也展示原 `orchestrator.notice_failed`，避免失败时只有状态消失。
- API `activity.communication` 是只读快照：当前任务、汇报类型、queued / running。运行中来自 Effects 的实际活动集合，不把历史 `communication.started` 当作当前运行。轮询不新增模型调用、任务消息、计划、授权或执行。

## 验证

4 文件 81 项定向回归通过，包括真实 SQLite / Effects 的结果汇报生成中、确认后排队、收尾生成中及完成后状态，所有者拒绝；界面覆盖排队隐藏、运行圆点、成功后结束和失败回执。证据：定向报告 (local evidence excluded from source export)。

本地候选仅向现有运行后端加入 Effects.running、Orchestrator.communicationStatus 和活动接口字段，前端只替换 agents.tsx 区域。反向还原与原运行构建逐字相同，不借本次加载其他源码差异。证据：候选范围 (local evidence excluded from source export)。

最终组合 7 文件 **135/135 通过**，含前述 81 项，不相加；另含原总控、群聊审批和 6 项文档检查。类型检查、本地隔离构建与插件构建通过。证据：最终回归 (local evidence excluded from source export)、本地构建 (local evidence excluded from source export)、插件构建 (local evidence excluded from source export)。

隔离 Edge 在 1197 / 390 / 320px 验证排队隐藏、运行中文字与三个动态圆点可见、完成后移除，无页面错误或横向溢出；已查看桌面和手机截图。排队来自候选后台真实活动接口，浏览器运行中和完成状态为受控载荷，实际调用生命周期另由 SQLite / Effects 回归验证，不混称真实模型验收。证据：界面验收 (local evidence excluded from source export)。临时后台和验收浏览器已关闭。

01:43（香港时间）在本机 4178 空闲时在线备份并加载两份候选产物。20 张业务表、密钥摘要和其他 105 个已有构建文件保持，实际前端与候选一致，HTTP 200。复查已完成任务的活动接口没有遗留生成状态。证据：加载核对 (local evidence excluded from source export)、进程更新 (local evidence excluded from source export)。

本轮不新增真实模型调用、不重跑业务任务。候选以更新时正在运行的构建为基底，只加入本次进度接口和前端展示，未加载其他源码差异。

## 本次文档收尾

按用户要求同步工作区开发文档的完成表、主控交流说明、数据 / 队列 / API 合同、模块映射、AC89 / AC90 和验收索引，并修正当前配置表中的旧服务更新时间。根 README、集群开发记录和架构说明使用相同的实际生成提示、排队隐藏、结束 / 失败处理合同。

文档专项检查单独 **6/6 通过**；5 份文档的本地链接、围栏与源码合同另行核对。证据：文档检查 (local evidence excluded from source export)、同步核对 (local evidence excluded from source export)。此次只修改文档，不重跑功能组合、模型、构建或部署，原 135 项和已加载服务证据保持其原验证时间与范围。
