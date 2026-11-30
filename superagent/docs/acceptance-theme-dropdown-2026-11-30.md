# 下拉菜单主题配色修复（2026-11-30）

在当前 VS Code 内置浏览器的设置页复现用户截图：切换深色后展开“外观主题”，未选中项仍使用白色背景，文字继承深色页面的浅色，导致无法辨认。

## 修改

仅在共享 `fluent.css` 增加三条规则：工作区和弹窗中的原生 select 按当前主题使用 light / dark color-scheme；option / optgroup 明确使用现有 `--fc-text` 和 `--fc-surface`。主题选择、系统跟随、同源同步、菜单键盘交互及表单保存逻辑保留。

## 验证

- 现有 theme、panel-cluster 两个文件共 50 项通过，报告 `.cache/theme-dropdown/tests.json`。本轮不新增重复 CSS 实现的测试。
- 隔离前端构建和插件构建通过，产物 `.cache/theme-dropdown/app/local-ui.js`；更新前备份旧脚本。另有 6 项既有文档检查通过，报告 `.cache/theme-dropdown/docs-tests.json`，不计入上述 50 项界面回归。
- 在同一 VS Code 内置浏览器刷新后，实际展开深色主题菜单：未选中项显示深底浅字，选中项保留浏览器高亮。深色代理菜单也清晰可读；仅展开后用 Escape 关闭，未改变代理设置。
- 实际切换浅色并展开主题菜单，确认浅底深字及选中高亮正常；核对后恢复检查开始前的“跟随系统”，没有保存后台表单或启动任务。
- 10:44（香港时间）仅更新原 4178 前端脚本，实际 HTTP 脚本哈希与构建一致。后台文件、20 张业务表及密钥哈希保持，没有重启服务。证据 `.cache/theme-dropdown/deployment.json`；Computer Use 会话已重置，保留用户原窗口。

实机核对限当前 Windows / VS Code 内置浏览器；未将其表述为全部浏览器或所有操作系统的视觉验收。
