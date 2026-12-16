# CLI 账号持久缓存与按需读取（2026-12-12）

## 行为

- 账号卡片取消60秒和页面可见性轮询。首次展开获取后台快照，前端先显示同入口已保存身份；手动“刷新账号”才要求原生更新。关闭重开、页面重载和后台实例重建不使成功身份过期。
- `ClusterSettings.account()` 在项目KV的 `cluster-runtime-account-cache` 保存每个运行时的当前入口和公开身份。缓存按运行时/解析后的CLI路径隔离，代理和模型变化不触发原生查询；同入口的并发读取/刷新共用在途请求。每个运行时只保留当前入口，旧入口迟到的结果不能覆盖当前入口。
- 网络、版本或身份横幅暂时读取失败时保留上次成功身份和原 `checked_at`，通过公开的 `refresh_error` 记录本次失败时间/安全提示。前端请求失败也保留已有身份，显示“刷新失败，显示上次读取的账号”。明确 `logged_out` 或 `not_installed` 替换旧身份，成功读取新账号清除失败标记。
- 浏览器仅存公开身份、读取时间、失败状态和入口范围，不保存令牌或原始CLI诊断；存储不可用时使用当前会话内存。入口变更重建卡片状态，旧请求不得回填新卡片。
- 外部CLI重新登录/退出登录不会主动推送给此页面，需手动刷新。首次/手动AGY读取仍沿用无推理原生鉴权前置检查，通过后才读取自有隐藏终端；未新增独立结构化身份接口，没有取消鉴权、读取凭据文件或启动模型任务。额度面板与其300秒冷却保持原实现，额度暂不可用不再抹掉已缓存身份。

## 验证

新增用例先在旧实现复现4个失败（其余42项通过），再完成修复。最终账号相关4文件81项通过，另3文件64项集成检查通过，合计7文件145项通过：

```powershell
node node_modules/vitest/vitest.mjs run tests/provider-usage.spec.ts tests/provider-usage-ui.spec.tsx tests/agy-metadata.spec.ts tests/cluster-configuration.spec.ts
node node_modules/vitest/vitest.mjs run tests/docs.spec.ts tests/panel-cluster.spec.tsx tests/cluster-http.spec.ts
node node_modules/typescript/bin/tsc --noEmit
```

覆盖持久快照、跨日/跨实例/代理变化不重读、手动刷新及并发合并、失败保留、明确退出、AGY鉴权成功但身份缺失、新账号替换、入口切换和迟到请求隔离、页面完整重建、无定时/可见性轮询及损坏浏览器存储。原AGY版本/原生零轮回执/无提示词终端与关闭边界测试保持通过。

证据：`.cache/runtime-account-cache-20261212/red.json`、`green.json`、`integration.json`；修改前7个文件副本位于同目录 `before/`。测试最初在受限环境启动时遇到 `spawn EPERM`，随后在允许启动子进程的环境执行，断言实际通过。集成测试中的技能导入用例仍输出React `act(...)`警告，但断言通过，未顺带修改技能界面。

## 文件与交付状态

修改 `src/cluster/runtime-account.ts`、`src/cluster/configuration.ts`、`src/client/cluster-profiles.tsx` 和两个现有provider-usage测试；新增 `src/client/runtime-account-cache.ts`。同步根开发文档、007架构索引及本记录。未修改账号、代理、密钥或额度查询实现。

最终类型检查通过。本地隔离构建位于 `.cache/runtime-account-cache-20261212/build/app`，插件/声明隔离构建位于同目录 `plugin/`，两者均通过。构建仍有动态导入与CommonJS格式提示，无构建错误。最终9个新增/修改文件的前后大小、摘要及测试结果索引见 `changes.json`。

本轮不重放用户任务，不修改运行服务应用目录，不手工写生产SQLite；尚未加载4178，没有把离线回归视作运行服务验收。未跑全仓测试或实际浏览器验收，真实CLI读取沿用此前实现，本轮未调用真实模型或修改登录状态。
