# Codex 桌面入口自动发现验收

日期：2026-12-05（Asia/Hong_Kong）。已加载正式本地服务。

- 根因：配置指向已移除的 `OpenAI.Codex_26.1120.6357.0`，当前注册包为 `26.1123.13983.0`；历史连接回执不是当前入口状态。
- 统一入口支持稳定选择 `codex-desktop`，并兼容旧 WindowsApps 桌面版本路径；仅查询当前用户 `OpenAI.Codex` 注册信息和文件状态。
- 安装发现缓存 30 秒，缓存路径移除时立即失效；明确桌面版配置不回退到 VS Code。自定义路径及环境覆盖保留。
- 设置提供可保存的自动发现选项；状态与实际执行使用同一解析函数。

## 验证

- 6 文件 120 项通过：入口发现、配置、Codex App Server、模型目录、设置 UI 与文档。测试模拟注册包升级移除旧文件、缓存到期保留旧包、旧手动版本路径、包查询失败、桌面版缺失不换到 VS Code、自定义路径与环境覆盖。
- `npm run typecheck`、隔离 `npm run local:build` 通过。最终入口 / 文档 / 发布保护 3 文件 30 项通过，最终选项保存 1 项通过；以上集合有重叠，不相加为独立用例数。
- 隔离候选的真实 HTTP 定位到注册桌面版，1440px / 390px 页面无脚本错误或横向溢出；保存选项后重读仍为 `codex-desktop`，手动切换仍可用。截图已查看；实际前端摘要与候选一致。
- 证据：`.cache/codex-discovery-tests.json`、`.cache/codex-discovery-final-tests.json`、`.cache/codex-discovery-layout-tests.json`、`.cache/codex-discovery-validation/result.json`。

## 正式加载与接通

- 00:06:58 空闲检查、在线 SQLite / 应用备份与完整候选清单核对后加载 4178。100 个应用文件一致，仅 `local-host.js` 的入口模块及 `local-ui.js` 的来源标签 / 编辑器变化；98 个其他文件保持。加载期间 20 张业务表与密钥保持。
- 通过配置 API 的当前版本和新幂等键将 Codex 从旧路径切到 `codex-desktop`，配置版本 3 → 4，模型与凭据字段保留。只读兼容逻辑本身不回写配置。
- 00:07:36 新的真实 App Server / 模型文本检查 reachable，耗时 6330 ms；实际入口为 `OpenAI.Codex_26.1123.13983.0/app/resources/codex.exe`，`source=installation`、`available=true`、运行时 integrated；账号检查 available / ChatGPT / plus。
- 00:08:20 正式服务只读页面检查：1440px / 390px 显示“已接入”“桌面版自动发现”“上次连接检测：已接通”，自动发现已勾选，无脚本错误或横向溢出，实际前端摘要与候选一致。未从页面提交任务或连接检查；模型目录请求由浏览器拦截，避免无关目录刷新，账号读取是真实接口。
- 证据：`.cache/input-output-upgrade/codex-discovery-loaded.json`、`.cache/input-output-upgrade/codex-discovery/prepared.json`、`.cache/codex-discovery-validation/live-result.json`、`.cache/codex-discovery-validation/live-ui-result.json`；备份目录为 `.cache/input-output-upgrade/codex-discovery-backup-1796400408875`。

## 边界

- 操作系统真实安装升级未在本轮执行，升级兼容由模拟注册信息与文件移除测试验证；当前注册包和真实模型连接已现场验证。
- 这次不修改 Token 用量统计，不重放旧任务，也不将文本连接通过扩展为全部业务工具或权限场景通过。
