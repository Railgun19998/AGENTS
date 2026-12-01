# 总控交付收尾修复验收

日期：2026-12-01。对应工作区开发文档 1.56。

## 问题与处理

真实任务在 11 月 30 日 23:57:08（香港时间）启动验收汇报，23:57:25 用户确认交付后进入 completed 并撤销 Grant。原总控汇报的保存校验同时要求任务未完成和 Grant 有效，导致晚返回结果无法保存，也没有另行安排完成后的答复。

修复在完成事务排入绑定任务、计划和已确认清单哈希的持久 `communication` 作业。总控收尾仅用当前配置的无工具文本会话，不依赖执行 Grant，不重新执行或自动确认任何工作。晚返回的确认前报告保存为 master-only `model.output`，最终显示最新 completed 收尾；重复确认 / 重放按清单键去重。原生问题和审批继续要求原有效授权。

排队作业重启后可恢复；已开始但因退出中断的调用不自动重发，生成可见失败回执。收尾失败保留交付状态及证据，通过原 `orchestrator.notice_failed` 群聊事件解释。任务删除、计划或清单变化使旧回包失效，永久删除项目同时清理 taskId 类型的 communication 作业。不批量补发历史任务或改写原回复。

## 已完成验证

- 修复前两个复现用例均失败（缺少最终答复 / 未调用收尾），修复后通过。证据：修复前 (local evidence excluded from source export)、首轮修复 (local evidence excluded from source export)。
- 交付、群聊、项目删除、提示词及总控组合回归：6 个测试文件、116 项全部通过，覆盖生成期间确认、排队期间确认、持久恢复、重复确认 / 队列重放、失败可见、失效清单和删除任务。证据：回归报告 (local evidence excluded from source export)。
- TypeScript 类型检查、本地隔离构建及插件构建通过。构建日志：本地 (local evidence excluded from source export)、插件 (local evidence excluded from source export)。
- 部署候选以现有运行后端为基底，仅替换 orchestrator、project purge 和总控交付规则三个区域；反向替换逐字恢复原后端，前端和其他运行区域保持。证据：部署范围 (local evidence excluded from source export)。
- 最终组合增加 Effects、原生执行与文档检查，9 个测试文件 **187/187 通过**，含前述 116 项，不相加。证据：最终报告 (local evidence excluded from source export)。
- 真实配置的 AGY / `gemini-4-neon-xhigh` 在隔离端口 4187 处理持久收尾作业，生成已完成交付汇报，并在 `activity?view=chat` 返回对应原文；文件可原字节下载，0 / null 语义保留，原 Grant 已撤销，两个合成工作项各仍只有一次尝试。原生模型只处理收尾文本，制作及验收工作项为受控合成响应。证据：真实收尾验收 (local evidence excluded from source export)。隔离服务已关闭。
- 00:19（香港时间）空闲检查、在线 SQLite 与构建备份后加载本机 4178。20 张业务表和密钥摘要逐项保持，另 105 个已有构建文件及实际返回前端哈希保持，HTTP 200。证据：更新后核对 (local evidence excluded from source export)、进程更新 (local evidence excluded from source export)。

## 待完成与边界

只对用户本次指出的缺失汇报任务排入一次收尾补发，不扫描或重放其他历史任务；本机更新的数据保持核对在该追加消息前完成。00:20（香港时间）已确认真实总控回复作为原文 #192 进入该任务群聊，说明正式交付已完成并保留未验证边界。原任务仍为 completed，原成果确认和 Grant 撤销保持，原验证工作项仍仅一次尝试。证据：补发结果 (local evidence excluded from source export)。

5 份入口及配套文档的 244 个本地链接核对通过，详见链接核对 (local evidence excluded from source export)。

受控工作项的文件生成 / 检查不等同于真实业务任务质量，未批量调用其他运行时，也未进行新的浏览器视觉验收。旧版本已经丢弃的原始返回正文不伪造补回，本轮补发由真实总控依据当前已确认成果重新汇报。
