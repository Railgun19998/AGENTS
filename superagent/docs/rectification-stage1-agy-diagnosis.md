# 阶段 1 · AGY 会议 Schema 拒收诊断

2026-12-22 ｜ Windows · AGY 1.5.32 · Node 24.16.0 ｜ 仅诊断

## 结论

本机 CLI 对会议测试命令的正则表达式报错。定位到 `/properties/response/anyOf/1/properties/command/pattern`，归类为 `invalid --json-schema:` → 元 Schema 校验失败 → `invalid escape sequence`，具体为正则中的反斜杠加字母 u。分支序号只对本样本有效。

来源为 `src/cluster/meeting-check.ts:15` 的 MeetingCheckSchema。命令排除字符类含 `\u202a-\u202e` 和 `\u2066-\u2069`。JSON 序列化会转义反斜杠，CLI 解码 JSON 后正则仍收到字面转义序列。最小复现和单字段替换均支持这一定位。只要开放该分支，整份 Schema 就可能在纠正启动时被拒，即使待纠正的内容只是普通发言。此结果无法解释 ACP 最初为何输出了不合规文本。

## 本地复核方法与结果

在独立临时目录以 Node 直接启动同一 agy.exe，参数为 `--mode plan --disable-slash-commands --input-format stream-json --output-format stream-json --json-schema <临时文件>`。文件为紧凑 UTF-8 JSON。向 stdin 写入单个感叹号和换行后关闭，故意令输入解析失败，未提供有效用户消息或运行测试命令。下表每例一轮，退出码均为 1。以 stderr 的失败阶段判读，出现 `invalid character` 表示已进入输入解析，仅证明启动时未拒收 Schema。

| 样本 | UTF-8 字节 | 首个失败阶段 |
|---|---:|---|
| 最小对象，必填字符串 x，禁止额外字段 | 100 | 输入解析 |
| 最小对象，x 增加 JSON 字段 `"pattern":"\\u202a"` | 120 | Schema，x.pattern 同一转义错误 |
| 无目录，启用网络分支、无历史 | 3119 | 输入解析 |
| 原始完整会议 | 5688 | Schema，command.pattern 转义错误 |
| 完整会议，仅将四个范围端点换成对应 Unicode 码位字符 | 5672 | 输入解析 |

先导内联参数实验中，空对象 Schema 触发根类型缺失，完整样本复现上述正则拒收。空 stdin 的最小与无目录样例在 4.5 秒超时，未计作通过，故改用表中输入哨兵。首轮临时空目录清理遇占用，未强制终止其他进程。

样本取自当前源码，使用 Node 的 TypeScript 转换与项目 Zod，在内存中按下列次序组合，未读取生产会话。

1. 取 `cluster/meetings.ts` 的严格 answer 定义（text、next、draft），调用 z.toJSONSchema。下述路径相对 src。
2. 按 `cluster/master-readonly.ts:62–68` 调用 extendHostEnvelope。完整组依次加入 MeetingCheckSchema、PlanningProbeActionSchema 各选项、PlanningWebActionSchema、HistoryQuerySchema 各选项。无目录组仅加入 Web。
3. 按 `cluster/attachment-context.ts:12–19,117–119` 追加附件 query 各选项、必填 attachment_notes 与可选 attachment_handoff。完整 response.anyOf 共 12 支，含答复、meeting_test、project_list/read/search、planning_web_search、search/inspect/read_history、list/read/continue_attachments。
4. 修正组保留嵌套 `$schema`、`const`、`format: "uuid"`、`anyOf` 和全部 4 个 pattern，包括原命令的十六进制 x 转义。这些结构在本组合中未阻断启动。用 Node RegExp 逐个比较全部 65,536 个 UTF-16 单码元的原式和替换式，差异 0。该检查不证明其他正则、引擎或 CLI 版本等价。

## 调用链及续轮风险

- `executor/adapters/host-envelope.ts:39` 用宿主 Symbol 识别包装，根已显式为 object，动作进入 response.anyOf，本地引用重定位到根 $defs。根类型报错与本例需分开处理。
- 有目录时 meetings.run 创建只读 native 会话。按 `agy-reasoner.ts:29–39` 首次走 agyNative，格式纠正走 runRaw。后者在纯文本时将序列化 Schema 写入 output-schema.json，经 --json-schema 提交。现有 205–210 行仅保留最近 4096 字符，识别根类型，其余拒收统一泛化。不能据此断言所有首次发言都经过该参数。
- `master-readonly.ts:68–87` 验证 meeting_test 后把结果放入 inspection_results 并继续循环，同一外壳可重复使用。`cluster/runtime-session.ts` 仅在续用时提供 previous，保存时核对 delivered 线程。`native-session.ts:98–106` 在恢复线程、场景、Schema 指纹匹配时清空 schemaText，continued 还要求指令指纹匹配。format_correction 不使用 previous。`agy-native.ts:459–460` 的非 tool_free ACP 会据此省掉完整格式提示，测试回执本身不保证触发重发。这是静态风险，尚未实测为首次输出异常的成因。
- 无工作目录时 native、probe 缺席，check 不开放。Web、历史随能力变化，附件包装仍存在。meeting 无图片时走 runRaw 的 stream-json，首轮和纠正均须覆盖。图片触发 tool_free ACP，其 schemaText 被显式略过，依赖 cluster-text 配置中的 Schema。Docker 受限文本纠正当前明确报错，保持隔离。
- `output-format.ts:285` 起按原 Schema 读取，允许修复时最多再纠正两次，移除附件、文本会话与自定义技能等并检查已有值。CLI 启动拒收应单独分类。保留 MeetingCheckSchema.safeParse、answer.parse 及原权限检查，禁止从带前言文本抽取动作。

## 建议给实现与验收

1. 先在 stderr 分块接收时识别固定前缀并锁定分类，有限状态累计后续字段位置和原因。仅输出白名单枚举（根类型、正则转义、其他）、受限数字索引和已知字段名组成的有界路径。未知字段省略，未知错误保留通用提示。不要回显原文、正则、输入或环境信息。覆盖跨块、超长、混入敏感内容及非 Schema 错误。
2. 建议 AGY 专用纯函数在 runRaw 的 CLI 文件生成前复制传输结构，仅匹配受信宿主外壳内 action.const 为 meeting_test 且 command.pattern 与基准完全相同的节点。用 String.fromCharCode 生成四个端点，避免在源码直接嵌入方向控制字符。保留原 Zod、宿主标识和指纹，避免修改原对象。拒绝全局反转义。若同步生成 cluster-text 说明，应保持语义一致并避免裸方向字符进入可读提示。参考 `codex-chat-schema.ts` 的递归复制，勿套用其 oneOf 改写和可选字段强制必填可空规则。
3. 在非 tool_free AGY ACP 会议续轮且 schemaText 为空时附短提醒，要求最终只交一个符合本轮外壳的纯 JSON 对象，答复放在 response 内并含 text、next、draft，保留必填附件字段，禁止前言和围栏。完整提示恢复、工具审批、用户自定义配置与其他运行时保持原逻辑。
4. 后续回归覆盖分支重排、同名业务字段、未知正则、原对象不变、控制字符拒绝、无目录有无网络、测试回执续轮、线程或 Schema 改变后完整重发。另用获准的合成会话验证真实 ACP 与纠正输出、宿主拒绝非法动作及测试仅执行一次。本次没有验证登录可用性、模型生成、实际工具执行、线上服务或修复后的端到端稳定性。