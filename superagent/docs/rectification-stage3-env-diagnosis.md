# 阶段 3 环境诊断与修复建议

2026-12-22 · s3_env_diag · Windows 工作区源码与本机只读对照。以下路径相对 superagent。仅做诊断，未变更执行策略。行号对应检查时工作区，以函数名为准。

## 一、pnpm 在哪里失去可用性

**当前进程在进入会议沙箱之前就解析不到裸 pnpm。** 相同环境可通过 Corepack 离线启动指定版本。优先报告命令入口缺失，再核查实际沙箱是否还有独立限制。没有当时服务的进程环境和内层回执，不能断定历史事件必然同因，也没有证据归因于沙箱删除 PATH。

### 只读实测

当前工具的 workspace-write 启动在创建进程前报告缺少 writable root capability SIDs。以下为获准运行的宿主对照，未改变产品权限。未连接 4178。没有运行项目脚本、安装依赖或写入全局 shim。rg 在此环境同样无法解析，源码检查使用 Select-String 和 Node。

| 检查 | 实测 | 解释 |
|---|---|---|
| 项目根 node -v、where.exe pnpm、where.exe corepack | v24.16.0，pnpm 无匹配，Corepack 有无扩展名入口和 .cmd | 可找到 Node 工具目录，缺少可发现的 pnpm 入口 |
| superagent 下新开无配置 PowerShell | Get-Command 找到 node.exe、corepack.cmd，pnpm --version 报未识别命令 | 去除交互配置后仍复现，未进入 pnpm |
| 同一父进程禁用 Corepack 联网后显式指定版本 | corepack pnpm@11.7.0 --version 输出 11.7.0，退出 0 | 与 package.json 的 packageManager 一致，仅证明该用户环境可启动，未证明测试依赖齐全 |

复核命令按组观察各自输出，末条成功不能抵消前条失败。在独立 PowerShell 进程内执行，变量仅对该进程和子进程生效。

~~~powershell
Set-Location superagent
$env:COREPACK_ENABLE_NETWORK='0'
node -v
where.exe pnpm
where.exe corepack
powershell.exe -NoProfile -Command 'Get-Command node,corepack,pnpm -ErrorAction SilentlyContinue | Select-Object Name; pnpm --version'
corepack pnpm@11.7.0 --version
~~~

### 源码链路与定位

1. src/cluster/meetings.ts 的 run 在 666、698–748 行合并会议和原任务网络授权。无目录、禁网、Docker、原任务缺 native 或目录/环境不符、仅总结都会关闭测试。通过授权检查才调用 runMeetingCheck。不能用运行时自身的 Shell 替代会议测试。
2. src/cluster/meeting-check.ts 38–76 行拒绝 Docker，核验环境和真实目录。在 .cache/meeting-checks 下创建独立 scratch，仅给它 workspace-write，ask 且内部追加授权拒绝。Windows 先把初始目录记入 AGENTS_TEST_DIR，再 Set-Location 到项目。命令原样拼接并处理最后命令失败。切换目录不提供包管理器入口，指定 AGENTS_TEST_DIR 也不会自动迁移所有工具缓存。结束关闭工具并清理 scratch。
3. src/executor/adapters/dsh-runtime.ts 80–89 行经 AgentsTools 挂载 dsh-shell-env、sandbox-local、pwsh-sandbox 和 tool-pwsh。项目层没有显式补入 pnpm、PNPM_HOME 或项目 .bin。已安装 dsh-tool-pwsh 的 lib/index.js:638 传递 ctx.shellEnv.collect(exec)，这不足以证明底层 runner 最终继承哪些变量。结果 isError、无输出或 sandbox.denied 统一为 blocked，正常得到非零退出码为 failed，超时/取消独立，输出各最多 6000 字符。不能从 blocked 推断命令已执行。
4. src/executor/adapters/environment-process.ts 的 condaShellCommand 在外层沙箱内执行指定 Conda 的 run --prefix … --no-capture-output，Windows 再开 powershell.exe -NoProfile -EncodedCommand。要分别验证外层和激活后入口。该文件的 spawnEnvironment 用于原生进程，含 Conda Node 参数转交和 Docker exec，不负责给本机 meeting_test 注入 PATH。src/executor/dispatcher.ts:86–109、368–414 是正式任务派发与环境复检，不在本机会议测试启动链上。

### 建议及补证

- 在同身份服务进程和真正的 meeting_test 内分别采集 node、pnpm、corepack 的 Get-Command -All 命中类型、可信安装位置类别、版本与退出码。Conda 加一组激活后结果。只记录 PATH 条目数量和可信目录是否在列，勿保存完整环境、路径、命令正文或凭据。一次只测一个命令，避免最后成功掩盖之前失败。当前写入范围仅有本报告，未调用会创建缓存和临时目录的 runMeetingCheck。
- 父子都缺入口时提示“此环境找不到 pnpm，请核对已配置的 Corepack 和项目版本”。仅子进程缺失时核查 runner 环境过滤、PATHEXT、脚本策略和激活顺序。能解析却不能启动时区分访问拒绝、缓存未命中和版本不符。启动前拒绝显示“沙箱未启动，未取得测试结果”。退出码 0 原样保留，无退出码用 null。
- 先上线诊断。若要提供受控启动器，仅允许已验证的可信绝对入口及批准版本，在原沙箱内显式调用，禁止自动下载、自动安装依赖和全局 enable。只读预置缓存不可用时停止，需写的缓存和输出限定在 scratch。不得盲加用户 PATH、优先执行项目同名脚本、改写任意命令或失败后自动重跑。保留原审批、超时、截断和清理。回归需覆盖空缓存、同名文件、只读源码写入拒绝及临时目录清理。

## 二、跨盘探查

src/cluster/planning-probe.ts:35–103 的构造器先 resolve，再由 localRoot 拒绝 UNC，并要求 Windows 根与 SystemRoot 或 windir 同盘。由此可推导其他本地固定盘也会被拒。现有逐级 lstat、目录与链接检查、根身份和 realpath 复核、文件单硬链接、打开前后身份/大小/时间复核均应保留。meetings.ts:679–686 捕获构造失败只调用 live()，但 782 行用 !!directory 表示文件可用。原生读取可能仍可用，宿主 project_* 已缺失，两者需分列。

**本机验证** 在 superagent 用已声明的 koffi 3.1.1 执行以下只读调用，当前项目卷返回 3。只测当前卷，未访问网络盘、创建链接或验证真实第二卷。

~~~js
const k = require('koffi')
const driveType = k.load('kernel32.dll').func('uint32_t __stdcall GetDriveTypeW(str16)')
console.log(driveType(require('node:path').parse(process.cwd()).root))
~~~

### 推荐判定顺序

1. 先对原始输入做纯字符串校验，仅接受明确盘符绝对路径，拦截 UNC、正斜杠变体、设备及扩展命名空间、盘符相对路径、备用数据流和歧义段。规范化后再次核对根。检查应前移至任何 realpath、stat 或目录枚举之前，包括 master-readonly.ts 的 readonlyInvestigation 和会议测试入口。仅修 localRoot 无法覆盖先行路径访问。
2. Windows 延迟加载系统库，向 GetDriveTypeW 传带末尾反斜杠的盘根，仅 3（DRIVE_FIXED）进入下一步。0/1 不明或无根、2 可移动、4 远程、5 光驱、6 RAM 盘及异常一律拒绝。避免命令行探盘和长期缓存。为满足拒绝映射与别名的目标，建议先用本机 DOS 设备映射信息排除 SUBST、重定向器及无法证明来源的映射，再判卷型。固定卷返回值本身不证明路径安全或物理介质属性。
3. 每级先检查重解析点属性，拒绝所有未经支持的重解析点，包括 junction、卷挂载点和链接，再进入子级。保留原有根及文件身份检查，对列举、搜索、读取共用。卷映射或对象身份改变立即失效。路径检查与打开之间仍可能竞争，建议按句柄复验实际卷、最终路径和对象身份，无法可靠确认时拒绝。非 Windows 保持原逻辑。
4. 将拒绝原因区分为非本地卷、卷型未知、链接或重解析点、目录变化、权限不足。取消和授权过期继续中止。向界面与模型提供同一脱敏原因，禁止输出原路径、映射目标及异常栈。

| 待执行隔离用例 | 预期 |
|---|---|
| 系统固定盘和第二固定盘，大小写、中文、空格 | 均可列举、搜索和读取合规文件 |
| UNC、设备路径、映射 SMB、SUBST、未知映射 | 拒绝，断言未枚举目标或读取共享文件 |
| 注入非 3、FFI 缺失或调用异常、盘符重映射 | 关闭能力并返回明确原因 |
| 祖先、根、子级 junction 或符号链接，挂载点，多硬链接文件 | 拒绝访问相关对象，搜索和枚举不得跟随 |
| 检查后替换目录或文件、越界相对路径、权限收回 | 中止且不返回内容，保留调用和字节预算 |

先以可注入卷型和文件系统调用计数做单测，再在独立 Windows 测试机验证第二卷与链接。映射盘测试使用模拟映射，真实 SMB 验证需另有获准环境。

## 三、运行时能力矩阵

下表是源码条件，未使用真实账号或启动 Conda、Docker。离线列指工具 network_access=false，模型推理端点、登录与代理可达性需另判。正式任务按 dispatcher 检查，会议按 readonlyInvestigation 与 inspectionReasoner 检查。无项目时会议不创建原生调查会话和项目探查器，可按授权提供公开检索，不开放测试。

| 运行时 | 本机 | Conda | Docker | 工具禁网与限制 |
|---|---|---|---|---|
| AGY | 原生 ACP，会议只读白名单 | 经指定前缀启动 CLI | 容器 agy，规则缓存需容器 node 和可用 /tmp，受限文本纠正明确拒绝 | 正式任务本机和 Conda 由 dispatcher:103 拒绝。会议 master_readonly 仅 read_file，允许联网时追加 search_web。白名单不能证明进程断网 |
| Codex | app-server，按授权 readOnly 或 workspaceWrite | 同策略，经 Conda 启动 | 容器 codex，使用容器目录 | 非 full 时检查 networkAccess，禁网关闭 web_search 并限制外接工具。full 分支 dangerFullAccess 不可作为禁网保证 |
| Claude | CLI，会议限制 Read、Glob、Grep，联网可增加网页工具 | CLI 在前缀下启动 | 容器 claude，不走本机离线白名单分支 | 本机及 Conda 非纯文本、非 full 禁网走 claudeOfflinePolicy，校验初始化和调用白名单，允许写时增加 Edit、Write，无命令。容器需独立网络隔离 |
| DSH | 宿主原生循环，HarnessTools 文件与受控命令 | 文件在宿主，run_command 包装 Conda | 宿主运行，run_command 进入容器 | 普通未扩权范围禁用本机 Shell 和 web_fetch，Conda 内层亦受限。会议禁用命令，正式任务需区分逐次审批和容器网络策略 |
| API（provider_api、local_api 系列） | 宿主请求模型，AgentsTools 桥接，需端点及模型 | 工具桥经 run_command 选前缀 | 文件仍在宿主，命令走容器 | 同 DSH 工具守卫，端点需另行可达。拒绝工具协议时明确失败，文本纠正不带工具，不能用纯文字替代正式工具成功 |

**核对入口** 均位于 src/executor/adapters。agy-tool-policy.ts:8–19、agy-native.ts:pinnedAgent、agy-rule-cache.ts:172–178、agy-reasoner.ts:66–72 分别管工具、原生规则、容器规则和受限文本。codex-reasoner.ts:98–104、262–273，cli-native.ts:64–91、139–149 与 claude-offline.ts 管原生策略。dsh-runtime.ts:116–196、container-command.ts、provider-reasoner.ts:200–316 管命令路由、逐次授权与 API 工具。容器命令启动失败不得改用本机。模型在 network=none 容器内可能无法连接远端，即使工具策略符合也需单独提示。

### 只读挂载与能力偏差

- src/cluster/project-environment.ts:76–92 核对 Conda 入口和前缀。Docker 要求指定 ID 的 Linux 容器运行且未暂停，项目映射一致，非特权，仅允许当前项目 bind 和 tmpfs。只读要求只读根文件系统及只读挂载，唯一可写例外为 /tmp 的 tmpfs。写模式要求项目挂载 RW。禁网要求 network=none。正式派发按 envelope 的 native-read-only 与网络标志检查，补充工作项还有会话级只读，挂载检查和会话权限需分别展示。
- **优先修正会议预检参数。** master-readonly.ts:22–36 在创建只读会话前调用 verifyEnvironment(..., false, true, signal)，因此合规只读项目挂载会被写模式预检拒绝，RW 挂载可能通过且未按实际禁网要求检查。AGY 容器规则操作又调用 containerCommand，按 session.read_only 和实际网络复检，RW 项目可能在此被拒。此结论来自分支推导，未实机启动。建议以真实只读及网络参数统一入口和执行前复核，禁止以切换到可写挂载解决。即使调查通过，Docker 的 meeting_test 仍由独立规则禁用。
- 会议可用性应按发言方、目录、环境、任务授权、轮次和网络交集计算。在空白页标注待选择或未探测，进入会议后分别返回宿主 project_*、原生只读、公开网页、meeting_test 和受限纠正的 available、reason、检查时间。公开检索按 PlanningWeb 是否开放及执行错误反馈区分授权与可达性。工具链缺失仅影响对应命令。界面、模型说明、Schema 动作列表与执行守卫共用判定，权限或环境变化即重算，未知状态不宣称可用。
- 回归优先覆盖只读根和只读项目配 /tmp tmpfs、RW 项目、额外挂载、容器已停、网络不符、Conda 前缀消失、无项目、探查器构造异常、AGY 禁网及 Docker 纠正拒绝、API 拒绝工具协议。断言原因可见、未启动未授权命令、没有回退宿主或重放业务工具。

## 四、结论边界

已核实宿主命令解析差异、Corepack 指定版本离线启动、当前卷 FFI 返回值和以上代码路径。建议先补诊断与会议权限预检，再增加固定卷判定和工具链受控解析。未实测原服务及产品沙箱内层 PATH、其他卷和链接、五种运行时端到端组合，也未执行全量回归。本文不构成修复、上线或阶段验收记录。
