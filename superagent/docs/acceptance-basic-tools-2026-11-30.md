# DSH 原生工具与模型 API 本地工具验收

日期：2026-11-30。对应开发文档 1.49，schema 14。正常 Agent 配置、模型选择、对话和项目数据不用于测试写入。

## 实现

- DeepSeek Harness 使用官方 Agent 循环及官方文件、搜索、命令、网页读取和提问插件。新增挂载 glob、grep、web_fetch、ask_user_question；文件与命令的原接入继续使用。
- 模型 API 直接请求保存的地址与模型，改由 AGENTS 的 local-tools.ts 定义 read、write、edit、glob、grep、pwsh / bash、web_fetch、request_user_input。list_directory 和 Conda / Docker 的 run_command 桥接继续可用。API 不挂载 DSH 原生工具定义。
- 两者共用现有注册、规范路径检查、宿主命令沙箱和匿名公共 HTTP 后端，调用工厂分别选择工具面。API 文件内容由本地 Node 文件操作处理，精确替换拒绝歧义并检查读取后内容变化；不更改模型调用协议。
- 工具集与角色名无关：总控、researcher、executor、analyst、document_builder、verifier、reporter 和自定义角色均可使用。具体权限由调用会话、项目和所选档位决定。普通对话不允许原生子 Agent；正式成员派发、无工具规划、自检、诊断、记忆和风险审查保持原工作流。
- DSH 原生提问答案转换为 selected / custom，API 问答使用宿主字典。两者均走已存在的消息审批或总控通信队列；回答不会自动扩大目录、写入或网络授权。
- 搜索固定会话 cwd，使用打包 rg 和普通 argv；追加受保护路径排除项、禁止链接跟随、保留超时 / 输出上限。Windows 父目录判断改为实际路径分隔符，防止本地文件工具绕过目录边界。

## 自动化

核心定向组合 **9 文件 172 项通过**，证据 `.cache/basic-tools-core.json`。覆盖真实文件 / 命令、API 工具协议、推理字段和编号、取消、目录穿越、junction、递归密钥排除、单次提权、自动审批、只读、网络拒绝、提问映射和环境路由。角色矩阵包括 API 工具调用、DSH 官方循环实际执行搜索和文件工具，以及 DSH 各角色的无工具路径。

界面单独执行 **2 项通过**，证据 `.cache/basic-tools-ui.json`；同文件其他 47 项被筛选跳过，不作为通过。检查 API 工具说明、自定义角色、模型选择和手写 AGENTS.md 保留。

最早较宽组合 218 项中 214 通过、4 失败，其中 2 项为本轮工具说明与默认提示的旧断言，更新断言后定向通过。另 2 项为已有界面入口检查：`keeps explicit reachability checks in the shared group chat and reopens their history`、`defaults the composer to ordinary replies and retains the explicit planning control`。复制源码 / 测试 / 项目资源并移除本轮运行时说明后，两项仍失败，证据 `.cache/basic-tools-ui-baseline/baseline.json`；该副本保留其他当前实现，不称为完整历史提交基线。未修复或计入核心通过，也未运行全仓测试。

类型检查、本机构建与插件构建通过。本机候选为 `.cache/basic-tools-build/app/`；既有前端功能保留。

## 真实模型与打包验证

| 路径 | 观察到的结果 | 证据 |
| --- | --- | --- |
| DSH 自定义“材料工程师” | 官方 glob → grep → read → write → edit → pwsh → read；实际文件 beta，命令输出 verified-beta，7 次成功工具回执 | `.cache/basic-tools-live-1796027692265/dsh/` |
| API 自定义“材料工程师” | 相同闭环由 AGENTS 本地定义执行，实际文件与命令结果匹配，7 次成功工具回执 | `.cache/basic-tools-live-1796027692265/provider_api/` |
| DSH 总控普通聊天 | 实际文件复制与读回，回复含可下载成果快照，无正式任务 | `.cache/basic-tools-master-1796027826576/dsh/` |
| API 总控普通聊天 | 实际文件复制与读回，回复含可下载成果快照，无正式任务 | `.cache/basic-tools-master-1796027826576/provider_api/` |
| 最终候选 | 候选 API 本地工具真实写入和沙箱命令通过；候选 DSH worker 以 reporter 角色真实读取合成标记并返回 | `.cache/basic-tools-built-1796028025407/evidence.json` |
| 公共网页读取 | DSH 与 API 各自实际匿名读取 https://example.com，正文均包含 Example Domain | `.cache/basic-tools-web-live.json` |

真实模型为隔离配置显式选择的 deepseek-flash。DSH 正常运行时尚未保存默认模型，本轮只在隔离验收中按官方目录选择，不更改正常配置。所有预设角色的覆盖来自受控矩阵，不能扩大为每个角色都经过真实模型业务验收，也不代表所有供应商模型都支持工具调用。

首次总控实测使用原测试 fixture 的临时密钥目录而失败，没有成功执行工具；显式只读加载现有项目密钥后，上表两条总控路径通过。失败资料保留在 `.cache/basic-tools-master-1796027796117/`，不计为成功。

## 边界

未配置搜索供应商，因此不发布 web_search；有网页读取不等于有搜索引擎。抓取只接受匿名公共 HTTP(S) 文本，拒绝本机 / 私网、二进制及危险重定向，限制 1 MiB 响应、24000 字符正文、30 秒。自动化包含真实私网拒绝及受控公共 HTML 返回；额外公开示例页实测通过，不扩大为搜索服务或真实供应商研究任务验收。

命令继续使用既有写权限沙箱；它不是完整全局读取或网络隔离。未允许网络时本机命令拒绝执行，单次提权仍需有效请求回执；明确 full 沿原语义扩大能力。Conda / Docker 本轮沿用已有封装与协议回归，未新增真实环境模型验收。DSH 图片 / PDF 输入、API 实际视觉能力、外部 DSH 可执行宿主和正式成果发布未在本轮扩展。

## 本机服务

候选已构建到 `.cache/basic-tools-build/app/`。只读检查确认当前 4178 服务的进行中任务、记忆作业和聊天均为 0。更新方案复用已有流程：核对监听进程属于本项目，在线备份数据库、保存旧程序，更新后逐表核对业务内容与密钥摘要，异常时恢复旧程序。

自动审批曾在启动更新脚本前拒绝部署；用户随后明确回复“重启一下”，批准本次更新与短暂重启。

17:11（香港时间）完成 4178 服务更新，17:12 复核首页、运行时和 Agent API 均为 HTTP 200，实际网页脚本与已验证候选的 SHA-256 一致。原进程 98724 已由本项目新进程 89060 替换；`/.env.local` 返回 404。20 张业务表的行数与完整内容摘要、密钥文件摘要均保持，schema 仍为 14；未在正式服务触发模型验收或新建测试对话。

在线数据库备份为 `.cache/basic-tools-update-1796029895676.sqlite`，旧程序保存在 `.cache/basic-tools-app-backup-1796029895966/`。保全证据为 `.cache/basic-tools-update-after.json`，运行服务与资源核对见 `.cache/basic-tools-host-deployment.json`。候选文件和源文件均在更新前与已有验证摘要核对一致。

文档 6 项检查通过；5 份同步文档的 191 个本地链接、冲突标记与 UTF-8 替换字符检查通过。源码与候选文件摘要保存在 `.cache/basic-tools-final-check.json`。文档检查不与功能回归相加。

## 接入状态显示修复

卡片此前将固定的 `unverified` 适配器状态与 `last_check` 连接回执混用；没有保存过连接检查就始终显示“待接入 / 待验收”。现将已实现的适配器标为 integrated，按实际入口是否可用返回 integrated / not_installed；卡片主标显示“已接入”，连接未检查、上次成功 / 失败和不支持该检查分别显示。入口消失时不能由旧成功回执覆盖“入口不可用”，API 地址缺失显示“待配置接入地址”。不写入或伪造连接回执，不自动发起模型调用。

新增用例先复现 7 项失败；修复及补充检查不支持用例后，配置 / HTTP / 状态界面的 3 文件 49 项通过，另 2 项卡片展开与保存交互通过。证据分别为 `.cache/runtime-status-before.json`、`.cache/runtime-status-tests.json`、`.cache/runtime-status-panel-tests.json`。类型检查和本机构建通过；未重跑全部业务工具模型验收。

17:20（香港时间）更新 4178，新进程 94268；20 张业务表、密钥摘要和 schema 14 保持。17:21 独立无头 Edge 在 1197px 与 390px 页面实测 DSH 卡片均显示“已接入”和“连接未检查”，无横向溢出，截图已目视核对，没有提交写请求或控制用户桌面。实际提供的网页脚本与候选哈希一致，五条运行时 API 状态均为 integrated。证据为 `.cache/runtime-status-host.json`、`.cache/runtime-status-update-after.json`，截图位于 `.cache/runtime-status-visual-1796030482684/`。

## 文档收尾

根开发文档、Windows 记录、架构模块与测试说明、README 和本验收记录共 5 份文档同步。正文补齐 DSH / API 工具归属、角色范围、状态字段与显示映射、主动连接检查、当前完成情况及 AC78–AC80；旧版本静态状态与工具限制保留为历史，不覆盖当前合同。

独立 6 项文档测试通过，证据 `.cache/basic-tools-docs-final.json`；193 个本地链接、20 个代码围栏、冲突标记、UTF-8 替换字符和 10 份既有功能 / 部署证据路径核对通过，见 `.cache/basic-tools-doc-sync-final.json`。本次只同步文档，没有重启服务、修改配置或调用模型；未把先前各组合数量累加为全仓通过。
