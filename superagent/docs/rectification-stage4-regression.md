# 阶段 4 返工与合入回归

2026-12-22，Windows，Node 24.16.0，Vitest 4.1.8。执行方自检。默认终端因缺少可写根 SID 未启动，获批后在本机 superagent 目录使用已安装工具。未加载或替换 4178 服务。

## 对照与修复

修改前逐文件运行 vitest run --no-file-parallelism，会议 UI 12/12、会议引导 7/7、任务排队 14/14。默认并行全量中这三个文件也全部通过。此前验收的环境和时序无法原样还原，以下为在临时测试副本上的故障注入，不能据此确定当时的具体系统错误。

- meetings-ui.spec.tsx 第 7 项要求出现测试审批。指定不存在的项目目录，并将该轮 act 内等待改为 1100 ms，超过 vi.waitFor 默认 1000 ms。Vitest 超时会拒绝外层 Promise，仍在执行的 act 与卸载重叠。实测出现 overlapping act 警告、审批失败及随后五项按钮或 details 缺失，复现 6/12。现按顺序等待每轮 act 完成再检查断言与 2.5 秒期限，异步卸载完成后清容器，审批集成用例限时 10 秒。相同受限目录和延迟下只有审批项失败，后五项全部通过，历史折叠无需改业务逻辑。
- meetings-steering.spec.ts 同样使用不存在的目录复现 6/7。PlanningProbe 前置失败会禁用 meeting_test，无法进入 pending，此时尚未执行嵌套命令。现在先检查创建响应和真实能力并输出受限原因，等待 pending 上限 4 秒，组合用例 10 秒。故障注入仍明确失败。正常运行验证排队、手动引导 409 和 meeting_check_active、拒绝后按序消费及 unknown 不重发。
- queued-messages.spec.ts 经由原生子进程、SQLite、附件批次与 Effects。原用例单跑 1380 ms、并行 2761 ms。在读取协议前注入 4100 ms 额外等待，原用例 5061 ms 超时，修改后 5577 ms 通过。仅将此用例总限时对齐夹具 15 秒，两处就绪等待各 5 秒。保留同进程、仅一次引导、两批输入、附件隔离和授权撤销断言。未证明历史慢点具体位于哪个环节。
- 两次故障注入分别为 25 通过 8 失败、31 通过 2 失败。后两项是刻意禁用目录导致的审批失败。临时副本均已删除。
- store.ts 保持 kv_prefix_like ON kv(key COLLATE NOCASE) 加速默认 LIKE。前缀仍转义，ORDER BY key 保留二进制键序。store.spec.ts 覆盖重开建索引、查询计划、大小写和特殊字符。四个登记的产品源码沿用现有版本，无需修改。

## Windows 回归

默认并行执行 vitest run，未添加跳过、重试或全局超时选项。

|轮次|通过/失败/跳过文件|通过/失败/跳过用例|时长|退出码|
|---|---|---|---|---|
|修改前|180/1/1|3009/1/29|69.60 s|1|
|目标修复后|180/1/1|3009/1/29|68.28 s|1|
|最终|181/0/1|3010/0/29|67.97 s|0|

最终 182 文件共 3039 项，0 未处理错误。三项目标文件并行分别 12/12、7/7、14/14。折叠历史 6 ms，审批组合 907 ms，附件批次 2663 ms。

首轮唯一失败为 visible-output.spec.ts 仍断言旧提示，现严格匹配“接收结果未知，未自动重发”。次轮 task-messages.spec.ts 在校验运行中任务拒绝未提供操作之前，ready 等待目标可用返回 false。该夹具也启动原生工作进程，将就绪等待从默认 1 秒改为 4 秒，保留拒绝与授权不变断言。

tsc --noEmit 退出 0。vitest run --no-file-parallelism 串行 38.15 秒，9 文件 107/107，退出 0。指定七文件为 meetings-ui 12、meetings-steering 7、queued-messages 14、docs 6、class-docs 1、controls 7、store 18，合计 65。另含 visible-output 14、task-messages 28。

跳过构成与阶段 3 一致。service-script 整文件 15、sources 7、deployment 3、environment 脚本 3 依赖 POSIX，另 environment 文件符号链接权限 1。跳过不计通过。

## 隔离生产构建

使用本地 tsdown --out-dir tests/.s4-build-<随机标识>，退出 0，保留 CommonJS 格式建议。构建后逐文件计算 SHA-256，核对绝对路径与父目录后仅删除本次临时目录，确认已不存在。构建之后仅调整 task-messages 测试和本报告。阶段 3 的 .cache/prompt-slimming-tests/run-hqeSlz 保留。

```text
client.js 84418965B0C46E480BA303343FA43B01014D5F3377467D37E61B99675406EB2D
document-worker.d.ts F4C5CF9BB78E85F15DC27180260637CF24B2A24BC39E0788783A3ACCC4DDE614
document-worker.js D2E4FED9E948C5B788B4CF7F0FB264A36CA0871898FD0EA3BC61D480B304B82A
dsh-reasoner-C3bv5ebL.js CA8D7DC3D21FAC7369796D7722395AA1748ADD71338DAB002503509D0391D58D
dsh-worker.d.ts 7B1CE90F7285F22FAA084CA2F8F123EB6E60C46DC333FDF220AD2F2E3162EED5
dsh-worker.js B9B5FBFB0E3EE495A38B8EDC031D79D4A84CFD2AA7E9DFEDC0285D84179C4BB4
feishu-C6yT8KR2.js 79BA5FD583DB45BA6E2AEFA8A9F45A8597B40E655787586C9B830A2E2CCBA7A9
feishu-watch.d.ts 6DFAFBA218B06CFFFBA0D9685380942F5AC6E691742618DF6E2C7728A1637DB5
feishu-watch.js F00779455E56796B703E5A9EF2B7153BE606988EAA2F57ACC7CC2750C1C951AD
github-pull-CfvLHGIn.js EE3F15EA19F0F7502CC924C868BC46390D5E14DEF1DAF8FC77B8A46083FBBDFA
github-watch.d.ts 27EC54FFC6930CA2442FB2B532C8B349081EFB12731F191E99AD756A610EEAB6
github-watch.js 4B3EDDA72BC804534411800C5D9F72748797318C7F061F534645B20CF61B6620
index.d.ts F27893C2CD06FADD6AB4DCA26E8C18ADB6890DC84AFD82F2EB39D7D9899275DA
index.js 38FA08C6DF612DC6B61972A840E2617340A948670F676E6733E6B1C0F9FD3F43
kv-BnjYENuW.js 96476E078D34DA884A6821878B24A23646EB3FFB406D48B4C09381FD0307AA12
office-input-DqcGEx6N.js 89C8B3195C9901C5BB649FCE24FD6382EFAF741AC322A11E8E203F485B8F4E99
pdf-worker.d.ts F4C5CF9BB78E85F15DC27180260637CF24B2A24BC39E0788783A3ACCC4DDE614
pdf-worker.js 6071BC7CF6DE7D26EA5DB3B45548F3A6D62AC2FFA9DDFB7DC585CB09FB0202BE
poll-B7Ur2jh7.js 4195703F4745BA1D60969DC531B74A52D9B603279FDF760F569FC4768CFCA0A0
progress-broadcast-DavNjDoJ.d.ts 87F4864F61050CDC9F11BC06DBA39D9E00B0D872D953BA1BD4061F326CD80C68
```

未实测真实模型账号、第二物理磁盘、网络映射盘或 SUBST、Docker、Conda、QQ、生产库冷盘和并发锁、真实浏览器绘制。没有执行发布、Git 写操作或变更用户配置、锁文件。此记录不代替独立验收。
