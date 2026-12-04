# 原生文件交接 M2+M3 联合验收

日期：2026-12-04（香港时间）。对应方案 1.3、开发文档 1.92；schema 15。本文分别记录实现、协议/文件检查、真实账号、编译候选和正式加载；末尾的加载记录才是正式服务证据。

## 实现与文件

- `cluster/master-readonly.ts`、`orchestrator.ts`：规划、任务讨论共用当前项目和消息绑定的只读原生会话及项目探查/公开搜索补齐。讨论查看后直接回答，不借读取覆写计划、批准或派发；诊断、自检、记忆、纠正不获得业务工具。普通聊天权限保留。
- `executor/adapters/native-session.ts`、`codex-reasoner.ts`、`agy-reasoner.ts`、`agy-native.ts`、`cli-native.ts`、`single-agent.ts`、`dsh-runtime.ts`：Codex只读Shell及搜索、AGY plan/读取/公开检索与有效钩子、Claude只读工具白名单、DSH官方插件、API独立工具表。任务讨论不提权。API/DSH额外输入精确到文件，拒绝兄弟路径和写入；不声称CLI所有读取都被宿主逐次校验。
- `cluster/native-file-context.ts`、`attachment-context.ts`、`attachments.ts`、`input-read-guard.ts`、`runtime-session.ts`：原件路径优先，最多3张本轮小图直传、每张1MiB，不能把第4张在下一请求补进来。Windows原件完整性核验后以FileShare.Read保护整次模型调用，关闭/取消释放；保护进程丢失则取消调用。不复制成果字节，不把路径索引当作已识图。新逻辑输入退休含原图的旧会话。附件引导在安全边界补入，不重跑已完成工具。
- `executor/adapters/file-read-tools.ts`、`local-tools.ts`：大UTF-8文本按行/字节读取、超长单行精确续读；字面搜索返回真实覆盖/匹配上限/续读位置。原read的2MiB整文件拒绝取消；写入/edit原有预算保持。
- `cluster/document-range.ts`、`document-read.ts`、`document-worker.ts`、`office-input.ts`、`provider-reasoner.ts`：PDF按页文字及选定页渲染；DOCX段落/表格，XLSX工作表和行列，PPTX实际页序、表格文字和备注。API把PDF选定页图作为视觉输入，工具记录不存图像Base64。保留0、null、原公式及已有缓存和单元格格式，不重新计算。文字提取不等于版式/图片检查。
- `output-format.ts`：唯一必需response信封且内部内容已匹配schema时可恢复外层封装。AGY原有四项失败不是钩子误拒绝读取，而是报告封装缺失后进入纠正链；保留有效拒绝钩子，未放宽业务权限。同步失效测试夹具与M2新规划字段，自动完成后原grant撤销属于原生命周期。
- `client/cluster.tsx`：明确“规划与任务讨论默认只读查看项目，可检索公开资料；修改与执行仍需确认”。M2现有文件状态、排队、历史检查和工作版/验收版界面保留。
- 两种tsdown构建包含document-worker；新增 `tests/native-file-m3.spec.ts`、真实账号检查脚本、M2+M3候选准备脚本；加载器增加native-file-m23阶段，沿用空闲、完整来源绑定、在线SQLite/app备份及实际前端/业务/密钥保持性。

## 预算与边界

原件接收/登记/下载继续沿用M1流式通道，没有恢复8MiB原件限制。日常读取不要求每次读取几行重算整文件摘要。交接、验收和已验收下载沿用M2实际完整核验。

文本单次输出24000字符，读取/搜索扫描64MiB或5秒；字面搜索最多100匹配，有明确续读，不将未覆盖范围说成无匹配。文档worker最多64MiB原件、Office解压32MiB/4096项、512MiB堆、30秒、2并发。范围输出最多24000字符；PDF最多10页文字或2页渲染，最多600万像素/2MiB图像。超限返回明确错误、缩小范围或续读位置，不默认OCR，不安装转换依赖。

Windows输入原件的实际读取句柄保护已实现；其他系统无法提供同等保证时文档说明实际约束。原生CLI仍按自身沙箱/plan工具权限运行，不宣称全面限制所有读取或所有外部程序。Docker项目路径由M2精确bind预检；没有已验证的外部输入只读挂载时明确不可用，未把宿主路径当作容器路径。Conda/Docker实机、Office应用占用及提前交接不由源码/协议检查替代。

## 真实账号与环境

`.cache/native-file-m3-live-1796344687442/result.json`：Codex `gpt-6.1-sol`、AGY `gemini-4-neon-high`、模型API `deepseek-flash` 均实际读取隔离随机标记文件，保留Strength=0与Untested=null，识别本轮随机图片编号；下一逻辑纯文字输入没有重发旧图。Codex记录commandExecution，AGY记录read_file，API记录read/file_inspect等实际工具。含原图的旧会话在下轮退休。未使用正式任务或向QQ/其他用户发消息。

Claude、DSH、本地API当前没有配置模型：真实账号验收为unavailable，未猜测模型、借其他运行时或把协议结果列为真实账号成功。其所选身份、工具权限及路径合同由自动回归分别覆盖；DSH没有视觉直传，不因保存原件就声称新增识图能力。

## 自动回归与编译候选

`.cache/native-file-m23-regression.json`：最终24文件530/530项通过，覆盖M2交接/失效/下载/UI、M3大文本/文档/权限/附件/讨论、六类运行时协议、API/本地路由、恢复、文档索引与部署保护。新增API选定PDF页视觉测试发现官方工具结果为冻结对象，已改为创建去图像的文字副本，不修改原结果；选定页图实际进入后续视觉消息，工具审计记录不包含图像Base64。Windows真实原件保护在调用中拒绝覆盖，调用结束后释放。中间失败、重复与重叠集合不累加；没有宣称全库测试全部通过。

`tsc --noEmit`、`.cache/native-file-m23-build/app` 本机隔离构建和 `.cache/native-file-m23-plugin` 插件/声明隔离构建均通过。最终 `.cache/native-file-m23-http/result.json` 和 `.cache/native-file-m23-status/result.json` 在08:53（香港时间）通过编译宿主的16MiB原件上传/下载、SHA一致、零BLOB、幂等/跨源拒绝、变化/移除拒绝、恢复旧字节不复活旧检查、显式工作版及历史完成保留。

候选由最新运行包完整来源清单加已验证构建封存，`prepared.json`记录6个新增/变动文件；上线前核对所有提示词，除M2需要的文件声明规则外，当前已部署提示词保持一致。按已明确授权的PPT XML文本替换只改9个相关slide/notes XML部件，其他ZIP部件内容摘要完全保持；PowerPoint以隐藏只读副本实际渲染2、7、9、11页，与原件对比无溢出，随后写回原PPT。文案和证据见[演示文稿同步](native-file-m23-presentation-copy-2026-12-04.md)及 `.cache/native-file-m23-presentation/result.json`。原先其余页的历史版本标记保留，不冒充全库/全部账号现状。

## 正式加载

2026-12-04 08:54:24（香港时间）M2、M3已按同一候选加载正式 `http://127.0.0.1:4178/`，PID 32052；不是仅交付隔离候选。`.cache/input-output-upgrade/native-file-m23-loaded.json` 核对111个应用文件与封存候选一致，20张业务表、1132条原KV与密钥保持，派生KV新增0，schema15保持，实际前端与候选一致。未重放历史任务或重发QQ消息。

备份位于 `.cache/input-output-upgrade/native-file-m23-backup-1796345655077`，含在线SQLite备份和原应用树。前端SHA-256为 `3385f91348853e7157703cd1e8c3ccb4d9c6c1e82dd6201befd8ce345ec8ac91`。回退应保留本轮之后新接收原件和新增业务数据，不能盲目覆盖回旧数据库。

08:55:50的 `.cache/native-file-m23-formal-ui/result.json` 对正式服务只读检查1440/390像素宽度，实际前端摘要匹配，无页面脚本错误或横向溢出，自建浏览器已关闭。`.cache/native-file-m23-compiled/result.json` 验证已安装的document-worker真实XLSX范围读取保留0/null/公式缓存0；实际公开搜索 `site:typescriptlang.org TypeScript-handbook` 返回8个来源，未发生错误，来源仅作公开搜索摘要，不称为全文核验。

09:00:43收尾再次只读核对，111个应用文件、实际前端、20张业务表、1132条原KV和密钥继续匹配，没有新增派生KV。同步最终模型接入指南和提示词合同后，文档检查6/6通过（与530项组合中的文档集合重叠，不累加）。临时浏览器、独立检查宿主和PowerPoint只读渲染副本已关闭；正式4178保留运行。
