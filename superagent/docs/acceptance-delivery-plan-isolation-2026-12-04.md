# 交付计划隔离与聊天反馈验收

日期：2026-12-04。当前状态：09:46:19（香港时间）已加载正式 4178。

## 问题与实现

旧逻辑仅在 completed 后重规划才归档成果，候选池又包含所有未归档版本。被作废计划的报告及已移除文件因 not_applicable 或文件缺失阻断后续计划，令其停在 verifying。

`TaskDelivery.state` 为存量数据按当前计划计算历史标记，`requestPlan` 和 `savePlan` 同时清除过期清单并隔离旧成果。新步骤以 `reuse_artifact_ids` 明确选择同任务已正常结束的历史版本，宿主校验来源并纳入计划哈希；计划确认展示文件名 / 版本。未选择的历史成果仍可在历史列表查看，不能通过同名旧步骤混入 input_files。复用仍需本轮结构化验收，原有来源独立性、SHA-256、文件存在及不变性门禁保持。

删除 `TaskDeliveryPanel` 及其在群聊 / 详情中的引用，保留文件菜单的 `DeliveryResults`。总控的结果汇报和任务消息上下文包含实际 blocker，提示通过聊天解释问题，用户继续用现有输入框回应。普通讨论不创建新计划，明确返工 / 复验才走原 replan 和阶段确认。

## 验证

- 修改前新增回归复现两条失败：verifying 重规划仍保留三个旧候选；旧文件缺失使新计划无法进入 completed。
- 修复后定向四项通过：新旧存量归档、仅复验历史版本、按 ID 限定复用及跨任务 / 未知 ID 拒绝。
- 最终 9 文件 167 项全部通过：组合报告 (local evidence excluded from source export)。覆盖旧未归档文件 / 报告、来源独立性、当前验收状态、文件变更、SQLite 重开、普通消息讨论 / 复验重规划及三种交付阶段下只有原聊天输入框。
- 类型检查、本机及插件 / 类型声明隔离构建通过：本机构建 (local evidence excluded from source export)、插件构建 (local evidence excluded from source export)。编译包确认专用表单文本不存在、文件菜单保留、新复用合同存在、QQ 按钮权限修复保留：编译检查 (local evidence excluded from source export)。
- 发布阶段登记与文档修改后，2 文件 17 项通过：保护与文档回归 (local evidence excluded from source export)，与前述组合有重叠，不相加。

## 加载

用户要求直接加载后，现有项目加载器在实际空闲窗口完成来源清单校验、在线 SQLite / 应用备份、再次 guard、替换及验证。09:46:19 正式 4178 返回 200，完整 112 文件与封存候选一致，实际提供的 local-ui.js 摘要匹配。20 张业务表、1215 条原 KV、密钥保持，无派生 KV 新增。保留已加载的 QQ 按钮修复，未重放工作项。

加载证据：正式加载报告 (local evidence excluded from source export)。备份位于 `superagent/.cache/input-output-upgrade/delivery-plan-isolation-backup-1796348769387`。

## 范围

使用项目内隔离 SQLite、合成文件及受控模型验证宿主合同，不调用真实模型账号或重放用户工作。数据库仍为 schema 15，无成果删除、原文件修改或历史检查改写。当前被选中的不通过状态继续阻断完成，不将 not_applicable 当作 passed。
