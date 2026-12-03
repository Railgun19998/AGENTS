# AGY 引导回复与格式纠正修复验收

日期：2026-12-03，香港时间。代码、定向回归、类型、两种隔离构建、真实 AGY 合成验证及本机 4178 在线加载完成。原任务的成果版本阻塞独立保留。

部署补充：11:45:41 的加载记录有效，但 11:45:57 的历史结果增量更新使用了 11:44:32 制作的旧候选，覆盖了本修复的两个运行文件。源码未丢失；后续恢复、过期候选拦截与最新上线状态见[恢复验收](acceptance-agy-recovery-2026-12-03.md)。以下为首次修复时的历史记录，不能单独证明当前运行包包含修复。

## 原因与处理

原任务的“继续”输入为 b4ad29fb-92c7-428d-b9e9-01e5b4f980b4，补充输入为 aa309f2d-58bd-4780-b301-5a50718fac59；原生会话 b5bcd2a1-4e8d-4e3c-9d29-4c5408654555。11:16:02 中间答复完成补充输入，11:16:03 原生确认接收引导，11:16:10 父输入被记为失败。原生数据库 steps 61 / 63 的公开回复各含一个最终 JSON，后者另含独立动作帧；ACP 缺少 messageId 时旧代码累计两份文本。历史未保存宿主校验前的完整输出，因此原次拼接是结合原生记录和代码作出的判断，新增受控协议用例已复现同一错误。

纠正调用的原生拒绝可直接复现：`invalid --json-schema: schema root must specify "type": "object"`。旧代码丢弃 stderr，因无 result 返回通用登录 / 模型 / CLI 提示；原日志的静默认证实际成功。补充中间答复与父输入失败分别持久化，不是同一输入同时成功和失败。

- `src/executor/adapters/agy-native.ts`：仅有本轮有效 end_turn 引导确认后，扫描完整 JSON 文档边界，逐份按原完整 Schema 校验、限制份数不超过已确认引导加一，返回最后一份。括号和转义引号在字符串中不参与边界。任何非法文档或尾部保留原文交给原校验 / 受限纠正；不截取部分报告，不执行较早控制请求。
- `src/executor/adapters/visible-output.ts`：AGY 无已有外壳时，最终报告与动作联合置于对象根 response 属性；与 Codex 采用同一包装 / 解包路径，已有外壳及附件元数据保持。
- `src/executor/adapters/agy-reasoner.ts`：有界扫描 stderr，只将已知 schema 拒绝标记映射为固定诊断；不回显原始诊断、账户或凭据。原本的权限钩子、环境、取消及总时限保持。
- 测试位于 `tests/agy-native.spec.ts`、`agy-reasoner.spec.ts`、`runtime-output-format.spec.ts` 与现有三个 AGY / 输出格式协议 fixture；无新增业务数据库结构。
- `scripts/verify-agy-guided-live.mjs`：隔离纯文本验证，使用当前 AGY 配置与持久原生会话；禁止业务工具、文件访问、联网和委派，不改真实任务，不发送 QQ。
- `scripts/load-input-output-upgrade.mjs` / `.ps1`：增加 agy-guided 阶段，复用空闲检查、在线备份、安装前复核及逐表 / 原始 KV / 密钥保持性检查。

## 受控验证

新增回归在旧代码上 67 项中 64 通过、3 失败，分别为多份引导结果拼接、Schema 拒绝具体原因、含中间动作的 AGY 纠正链路。修复后 11 文件 164 项全部通过，覆盖 AGY 原生权限与历史、严格文本提交、引导、可见输出、跨运行时纠正、环境、计划图片和附件。无引导、引导拒绝、缺字段及不完整尾部的用例继续拒绝结果；逐字符输出、正文引号 / 括号、中间动作一次发送、0 / null 和最新控制字段保持均通过。

证据：`.cache/agy-guided-fix-before.json`、`.cache/agy-guided-fix-tests.json`。TypeScript、隔离本机构建 `.cache/agy-guided-fix/build/` 及插件构建 `.cache/agy-guided-fix/plugin/` 通过。插件候选配置首次相对路径写错导致构建入口未加载，改正后完整构建通过；未修改项目构建配置或在线产物。

## 真实 AGY 隔离验证

首轮探针 `.cache/agy-guided-fix/live-1796269220573/evidence.json` 已保存失败：独立动作生成、引导接收均成功，但测试直接调用适配器而没有提供产品使用的持久会话，动作续接新建会话，最终值回到 before，不能据此声明引导结果通过。探针随后补上 text_session 和续接条件；不修改首轮证据或重放原业务任务。

修正后的 `.cache/agy-guided-fix/live-1796269380174/evidence.json` 通过：两次 ACP 提交续接同一线程 e476ec2f-3f1b-474d-8882-3afb8e87a9d8，补充输入收到 delivered，独立中间答复保存一次，最终 reply=after、control=pause，随机 marker、values=[0,null] 保持。随后独立 stream-json 受限文本纠正使用对象根 action/report Schema，原生成功提交相同完整结果，共两次 ACP 和一次纠正提交。模型本轮选择结构化独立动作后续接，真实验证没有强制复现原次的两份最终 JSON 拼接；该边界由受控协议用例覆盖。业务工具始终禁用，未调用 QQ、宿主业务控制或真实用户任务。

## 候选与在线状态

候选 `.cache/input-output-upgrade/agy-guided/app/` 从当前运行包复制，仅替换 local-host.js 内 AGY 两个模块以及当前共享包的 visible-output 模块，合计两个文件，其余 102 个文件保持。完整新构建另含工作区已有的 runtime-session.ts 改动，未纳入本次加载。模块边界和排除项见 `.cache/agy-guided-fix/candidate.json`。首次全量一致性保护发现该未上线改动后停止候选生成；确认范围后按明确的模块排除重新生成，没有覆盖该改动。

候选在隔离端口 4198 / 独立数据库成功启动，首页及 Agent 接口返回 200，测试进程已关闭，证据 `.cache/agy-guided-fix/smoke.json`。文档检查独立 6/6，通过证据 `.cache/agy-guided-fix-docs.json`，与功能 164 项不相加。

11:45:34 在线备份开始，11:45:41 完成加载及保持性验收。本机监听进程 PID 59796，入口仍为本项目 `.local-cluster/app/local-host.js`。全部 20 张业务表内容及行数、976 条原有 KV 和密钥摘要保持，没有新增派生索引；104 个候选文件逐一匹配，两个产物变化，其余 102 文件保持，实际前端摘要相同。首页及对话接口返回 200。证据 `.cache/input-output-upgrade/agy-guided-loaded.json`，安装前快照 `.cache/input-output-upgrade/agy-guided-before.json`，数据库 / 原包备份 `.cache/input-output-upgrade/agy-guided-backup-1796269534293/`。

原 PPT 任务仍是 version=44、waiting_input，既有成果版本阻塞、事件与失败消息保留，本轮不发恢复、重规划、审批或业务验收命令。此修复解决后续回复处理，不能将旧失败消息改写为成功，也不证明原 PPT 已完成独立验收。
