# 阶段 3 全量回归基线

2026-12-22，香港时间。工作项 s3_baseline_fix，计划修订 3。Windows 自动回归通过，29 项环境跳过，仍待独立验收。

## 修订 3 修复结果

|检查|文件通过/失败/跳过|用例通过/失败/跳过|未处理错误|退出码|
|---|---:|---:|---:|---:|
|修复前两次全量，每次|167/15/0|2970/59/0|19|1|
|修复后第一次，架构表残留两项|180/1/1|3000/2/29|0|1|
|第二次，SQLite 重开超时|180/1/1|3002/1/29|0|1|
|第三次，HTTP 取消轮询失败|180/1/1|3002/1/29|1|1|
|最终全量 68.28 s|181/0/1|3003/0/29|0|0|

完整 typecheck 退出 0。生产构建在第二次回归期间执行，退出 0，耗时 10.833 秒。其后仅调整测试时限、HTTP 取消夹具与清理重试及更新报告。构建目录 tests/.s3-build-e88dcc7b 共 20 个文件，已核验路径并清理。index.js 和 client.js 的 SHA-256 分别为 2dc91cbf31e9924601e2992eab58d7dc616f327f71742d8deda312603b96c331 和 35bc2651c3d2c16fcc2097b54e11896c056c10cbfe0a864ae37a8b780c3ba2c0。保留 CommonJS 建议和插件耗时警告。

### 第一类 19 项已通过

- 任务重试只在匹配成员的直发分支读取 token。导航与提及解析进入 meeting-mentions.ts，解除循环引用。两个接收方断言和改名用例核验当前输入框实际显示的默认接收方。
- 四种 AGY 场景检查受限 Agent 只列 finish，夹具要求 strict、沙箱、禁用危险权限及工具拒绝列表。将已停用的钩子模拟换成当前 ACP 默认 Agent 回退信号，含图和纯文本均验证未提交目标。保留工具事件、授权请求拒绝与图片能力检查。未改生产保护逻辑，模拟不证明真实 CLI 一定报告回退。
- 三种权限分别捕获规划会议和自检任务的 POST，核对任务持久化权限及无执行授权。工作记录仅统计活动分页请求，第二页注入错误并在告警内点击重试，保留去重断言。原生续轮省略 conversation 且不重复发送图表，丢失绑定后恢复历史。
- 21 个类补齐说明，架构表补 6 个既有模块、1 个新增模块及 7 个测试，移除两个已不存在的 agy-preflight 条目。

### 环境与安全边界

- Docker 只读预检按实际联网权限验证。模拟检查只读挂载、可写拒绝及离线 network=none。预览提示执行时复核，缺失入口与 AGY 容器受限纠正继续阻断。Docker 命令测试仍禁用。复核 planning-probe.ts 的固定卷与逐层重解析点检查、meeting-check.ts 的独立临时写范围，二者未改动。
- Node 子进程覆盖环境变量、退出码、取消及输出，POSIX 保留 SIGKILL 断言。Git 来源使用 NUL 分隔，PATH 使用平台分隔符，Windows 目录使用 junction。jsdom 验证滚动目标并恢复原型。大分页用例限时 20 秒，两项多进程测试限时 30 秒，临时目录删除允许短暂重试。本地 API 取消测试由服务端收到首个请求触发取消，直接等待拒绝断言，另一次超时窗口从 80 ms 调至 500 ms，并核对两次请求无重试。未改全局时限或自动重跑失败断言。
- Windows 跳过 29 项，须在具备 /bin/sh、sleep、cat、touch、python3、fcntl、Git 和符号链接权限的 POSIX 环境复跑。service-script 15，sources 飞书脚本 7，deployment 脚本 3，environment 脚本 3，另 1 项文件链接因 EPERM 跳过。配置校验、非链接文件保护仍执行。新增 3 项来自独立链接用例、纯文本保护与 Docker 检查。跳过不计为通过。

## 修订 2 修复前记录

以下范围限制、诊断与建议均为修复前历史记录。

## 环境与复现

Windows 10.0.26300 x64，dsh-superagent 1.4.2，Node 24.16.0，Corepack pnpm 11.7.0，TypeScript 6.0.3，Vitest 4.1.8，tsdown 0.22.14。普通工作区沙箱缺少可写根 SID，经审批执行。独立 pnpm 不在 PATH，使用现有依赖，未安装或变更配置。

从项目根运行以下 PowerShell。先核对版本与锁文件，确保依赖已按锁文件安装、测试临时目录可写，构建输出必须选用不存在的独立目录。每条命令后检查 $LASTEXITCODE。Vitest 默认包含 tests/**/*.spec.{ts,tsx}，未过滤、未重试或调整超时。

~~~powershell
Set-Location superagent
$env:PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN='false'
$env:NO_COLOR='1'
node -v
corepack pnpm -v
Get-FileHash pnpm-lock.yaml
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test
corepack pnpm build --out-dir tests/.s3-build-055f4880
corepack pnpm test tests/controls.spec.tsx tests/visuals.spec.ts tests/runtime-conversation.spec.tsx tests/group-chat-progress.spec.tsx tests/chat-approvals.spec.tsx tests/work-records.spec.tsx tests/prompt-slimming.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts
~~~

SHA-256 核对值

- pnpm-lock.yaml 6b984c486786ec4e1b3c7fd8fa8d9aee55b2b9c797ef41d7f0b7b9c1435f1af2
- src/cluster/planning-probe.ts d670fdec5f6fcb839028869903659671b0f3c1b8f3ec9ca1c844e96dbd2c23eb
- src/cluster/meeting-check.ts 7d34d94fefa050ce6b60f731af104bd9152971aef8da8ab5b2b27728e86c5656

## 实测

|检查|文件通过/失败|用例通过/失败/跳过|未处理错误|退出码|耗时|
|---|---:|---:|---:|---:|---:|
|typecheck|—|—|无编译诊断|0|未计时|
|全量 14:41:05|167/15|2970/59/0|19|1|73.58 s|
|全量 14:42:29|167/15|2970/59/0|19|1|74.09 s|
|生产构建|—|—|无构建错误|0|7.332 s|
|定向 14:46:09|1/8|135/14/0|1|1|31.03 s|

错误独立于失败用例计数。首轮仅保留尾部诊断，以下逐项依据第二轮，重复的断言和清理错误按同一用例计一次。第二轮期间并行执行了构建，首轮未并行构建。生产 build 使用原 tsdown 双目标配置，仅覆盖输出路径，未运行 local:build 或替换服务。20 个临时文件已清理。index.js SHA-256 为 443d01174d13c3715b0f02ff3a1216ffeebb18311a65f679df5a2c264edd4e2b，client.js 为 695065037ae00bf521dab68ebcb4bd59ff5c717c1f9c6d63b1d186462ed2526a。警告包括 CJS 格式建议、native-session 同时静态和动态引入、插件耗时。

## 一、产品、契约与文档问题（19 项失败，1 个未处理错误）

文件均相对 tests/。未确认的契约差异需对照当前行为，不能直接放宽断言。

|文件|失败|证据与处理边界|
|---|---:|---|
|runtime-conversation.spec.tsx|3|585、831 行读取空控件 value，660 行重试未发请求。另有未处理 token 异常。src/client/task-steering.tsx:437 在空文本重试且未选择成员时提前读取 matchedWorker!.token，确认产品缺陷。应仅在 direct 分支构造成员文本，复测重试和仅附件。客户端超出写入范围。|
|controls.spec.tsx|1|33 行确认 task-steering.tsx → meetings.tsx → task-steering.tsx 循环依赖，客户端越界。|
|planning-vision.spec.ts|5|plan、task_message、diagnostic、chat 四例找不到 .agents/deny-tools.cjs，missing-hook 场景仍返回成功。夹具通过 --print 模拟缺钩子，当前 agy-reasoner.ts 使用 cluster-text 配置。需核对 ACP 发送前保护契约，不能据模拟结果推断真实工具已执行或安全等价。适配器越界。|
|chat-approvals.spec.tsx|3|256 行 ask、auto、full 均未取得带 permission_mode 的请求，需核查创建流程及测试捕获条件。|
|group-chat-progress.spec.tsx|1|370 行接收人名称为 undefined，需核对控件与配置名称。|
|work-records.spec.tsx|2|109 行预期 3 条实际 4 条，143 行历史重试节点为空，需复核分页去重与选择器。|
|visuals.spec.ts|1|114 行续轮 conversation 为 undefined，预期空数组。核对增量协议省略语义与历史隔离。|
|class-docs.spec.ts|1|18 行检出 21 个类缺 JSDoc，包括允许范围内 src/cluster/steering.ts 的 TaskSteering，其余涉及多处越界文件。|
|docs.spec.ts|2|60、65 行架构表缺 6 个源码与 7 个测试条目，架构文档越界。|

架构表缺项按文件名列出。源码为 planning-setup.tsx、meeting-check.ts、runtime-pool.ts、agy-schema.ts、agy-tool-policy.ts、resident-cli.ts。测试为 agy-schema、agy-tool-policy、meeting-check、meeting-context-delta、meetings-steering、runtime-pool、task-plan-drawer-ui 对应 spec 文件。

## 二、环境、外部依赖和时序（40 项失败，18 个未处理错误）

|文件|失败|前置检查与建议|
|---|---:|---|
|service-script.spec.ts|15|另有 16 个 spawn sleep ENOENT。检查 POSIX 可执行脚本、sleep、Python fcntl。Windows 出现 9009、空 JSON 与超时，应在 POSIX 环境完整复跑。|
|environment.spec.ts|7|另有 1 个 spawn sh ENOENT。3 项 shim 脚本执行失败，1 项链接保护、1 项 PATH 链接遇 EPERM，1 项 Git 配置来源路径引号差异，1 项 sh 退出码超时。检查符号链接权限、PATH 分隔符与 Git 输出格式，用 Node 子进程测试退出码。|
|commands.spec.ts|4|env、sh、sleep、echo 不可执行或 EINVAL。检查外部程序而非 PowerShell 别名。可迁移至 Node 子进程，保留 POSIX 信号验证。|
|deployment.spec.ts|5|公共初始化 symlink EPERM，断言尚未运行。将配置测试与依赖 /bin/sh 的部署夹具分开。|
|sources.spec.ts|6|飞书假 CLI 依赖 #!/bin/sh，启动、就绪、事件、退出和重启断言失败，伴随 EPERM 清理错误。需在支持脚本直接执行的环境复验。|
|prompt-slimming.spec.ts|2|agy-reasoner、native-cli 多轮超过 5 秒，伴随清理 EPERM。定向通过，需测并发负载及子进程退出。|
|runtime-conversation.spec.tsx|1|历史分页超过 5 秒，定向通过，未确认根因。|
|app-update-ui.spec.tsx|0|另有 1 个未处理错误，jsdom 缺 scrollIntoView。补测试替身并等待动画帧校验目标。|

复跑前用 Get-Command -CommandType Application 检查 node、corepack、git、sh、sleep、env、echo、python3。另需确认 POSIX shebang、fcntl 和链接权限，单有同名程序不足。以上为诊断和建议，本次没有新增跳过。环境问题消除后仍应复核原断言。

## 三、实机人工回归（本步骤未执行）

- 在隔离项目验证 AGY、Codex、Claude、DSH 和 API 的真实权限与拒绝路径，重点检查 AGY 缺少保护时是否阻止发送、续轮与格式纠正是否遵守工具限制。
- Windows OS 沙箱验证源码拒写、临时目录可写和清理、pnpm 不可用诊断，使用真实第二固定盘、网络映射盘和 junction 核对探查边界。
- Docker 核对只读挂载、禁网和预检拒绝，实测 master-readonly.ts 对只读、可写及断网配置的判断。Conda 核对激活、可执行文件解析与离线行为。
- QQ 使用另行授权的测试账号验证收发、审批拒绝、超时和去重。不得重放生产对话。

本轮未修改运行中 4178 服务或用户配置。第二次回归超时后测试缓存 .cache/prompt-slimming-tests/run-hqeSlz 未清理，位于本工作项文件写入范围外。
