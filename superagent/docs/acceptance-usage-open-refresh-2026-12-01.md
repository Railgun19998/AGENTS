# 用量圆环打开自动刷新验收（2026-12-01）

点击侧栏用量圆环打开面板时，自动检查额度查询冷却。无缓存或上次查询完成已满 300 秒时查询；冷却内继续显示上次结果。面板内刷新 / 重试复用相同限制，失败仍计入冷却，在途读取合并。未增加页面加载、定时器或标签页切回时的额度查询。

源码只修改 `src/client/provider-usage.tsx` 的打开条件和提示文字；宿主额度缓存与浏览器缓存逻辑保持。相关交互测试覆盖普通与紧凑入口、299999 / 300000 毫秒边界、重挂载恢复、失败与并发。

- 4 个相关文件共 52 项检查通过，包含 6 项文档检查；报告：tests.json (local evidence excluded from source export)。类型检查、隔离本地构建通过。
- 隔离无头 Edge 的 18 项检查通过，覆盖打开自动更新、5 分钟边界、刷新共用冷却、失败保留与重试、网页重载、慢请求合并及桌面 / 390px 布局；报告：ui.json (local evidence excluded from source export)。响应使用合成数据，未触发真实账号额度查询。
- 2026-12-01 02:18:41（香港时间）仅替换本机 4178 前端中的 `ProviderUsageControl`，两处改动之外的界面代码保持；实际返回的脚本与候选一致。其他 97 个构建文件、20 张业务表及密钥摘要保持，未重启后台。证据：scope.json (local evidence excluded from source export)、deployment.json (local evidence excluded from source export)。

已经打开的网页需刷新一次以加载新前端，之后点击圆环即可按上述规则刷新额度。
