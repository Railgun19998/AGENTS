# 阶段 4 · 对话分页性能对照

2026-12-22 · s4_perf_optimize · [测量基线](rectification-stage4-perf-benchmark.md)

**混合库中收益最稳定的是空增量。** 5,000 条消息和 20,000 条无关 KV 下，两组配对的分页 p50 分别降低 61% 和 53%，最新页降低 12% 和 11%。代价是额外 584 KiB 内存库空间以及每次插入维护第二个键索引。没有无关 KV 时收益不稳定。

## 改动与适用范围

Store 初始化事务内幂等创建 kv_prefix_like，按 key COLLATE NOCASE 排序，兼容 SQLite 默认 LIKE 的 ASCII 大小写规则。两种分页 SQL 均从 SCAN kv 转为 SEARCH kv USING INDEX kv_prefix_like (key>? AND key<?)，仍需临时排序和读取命中消息的 JSON。保留二进制主键、参数绑定、原有转义和排他游标。Store.keys 显式 ORDER BY key，保持原主键扫描的二进制顺序。索引覆盖所有 KV 键，未复制正文。已存在的库下次打开时需首次建索引。

不改 conversations.ts 和 LIKE 语义。原本仅差 ASCII 大小写的前缀仍会互相匹配，不能靠该索引区分此类 ID。未把实验 GLOB 推广到产品。未改 api.ts、任务或记忆索引。没有真实会议大快照重复率数据，单靠会议版本跳过比较可能漏掉权限或关联任务变化。

## 同机配对复测

Windows、Node 24.16.0。沿用基线脚本、内存库、每条正文 256 汉字、预热 8 次和 50 批第 25/48 项。A 为无新索引，B 为有索引，顺序 A1、B1、B2、A2。两边均使用当前 Store.keys 的显式排序，以隔离索引效果。原报告的最新页和空增量 p50 为 22.612 和 10.660 ms，跨时段波动明显，降幅仅按本次同组 A、B 计算。

下表为 5,000 + 20,000 样本，单位 ms/次，p50 / p95。

|路径|A1|B1|A2|B2|
|---|---:|---:|---:|---:|
|最新 50 条|12.577 / 18.877|11.095 / 13.233|12.637 / 17.036|11.214 / 13.946|
|前页|14.047 / 19.110|9.245 / 13.309|12.940 / 18.824|7.970 / 12.576|
|空增量|8.482 / 9.801|3.296 / 4.939|8.488 / 9.888|4.018 / 5.069|
|最新页含编解码|14.282 / 19.666|9.662 / 12.219|13.654 / 18.642|8.611 / 11.204|
|最新页 LIKE 单句|11.464 / 17.062|11.871 / 12.837|12.585 / 16.881|8.195 / 12.984|
|空增量 LIKE 单句|5.088 / 7.136|4.222 / 5.098|7.095 / 7.932|3.320 / 4.674|

单句与整页独立计时，第一组最新页单句 p50 略升。只有 5,000 条消息时，最新页 p50 分别为 9.840 → 12.729、11.949 → 8.089 ms，空增量 4.364 → 4.511、3.451 → 3.542 ms。100 条消息时最新页 0.703 → 0.680、0.379 → 0.380 ms。索引主要减少无关键扫描。

- 最大库页数两组均从 5,441 增至 5,587（每页 4,096 字节，增加 2.68%）。追加 20,000 个无关键的整批造数时间含 JSON 和事务，分别为 48.19 → 65.85、72.73 → 82.90 ms。每轮只测一次，不能推算生产写入延迟。
- 最新页和空增量仍各 prepare 13 次。虚拟 180 秒普通对话空闲可见/隐藏仍调用 12/2 次，会议讨论中 139/6 次。1,576,903 字节模拟快照比较 p50 分别为 2.496 → 3.156、3.077 → 2.379 ms，未归为优化收益。事件与记忆空增量 p50 均低于 0.04 ms。
- 四轮脚本断言均通过，包括最新页条数、末条序号、空增量及规范 ID 的 LIKE/GLOB 原值等价。tsc --noEmit 退出 0。Vitest 的 store、client、conversations、conversation-workspace、meetings-ui、cluster-history、controls 共 7 文件 96 项通过。新增用例覆盖旧库重开、特殊字符与近似前缀、大小写、键顺序、游标和执行计划。
- 未测生产库、冷盘、并发锁、首次建索引耗时、浏览器绘制或真实网络。未运行全量回归或替换服务。

## 复跑

从项目根目录执行，读取原基线代码块并仅在内存中插入索引与资源计数。输入报告 SHA-256 为 b538fe0b749ff9eccb846392d99e79e05ea4ef303630b69689389660d6ec8a53。

```powershell
Set-Location superagent
@'
import {readFileSync} from 'node:fs'
const s=readFileSync('docs/rectification-stage4-perf-benchmark.md','utf8').split("@'")[1].split("'@")[0]
const ddl=readFileSync('src/app/store.ts','utf8').match(/CREATE INDEX IF NOT EXISTS kv_prefix_like .*?;/)[0]
let i=0; for(const indexed of [false,true,true,false]){
 console.log({indexed})
 const code=('//'+i+++'\n'+s).replace('migrateCluster(db);', (indexed?'db.exec('+JSON.stringify(ddl)+');':'')+'migrateCluster(db);').replace("db.exec('BEGIN')","const start=performance.now();db.exec('BEGIN')").replace("db.exec('COMMIT')","db.exec('COMMIT');console.log('seed ms',performance.now()-start,'pages',prep('pragma page_count').get().page_count,prep('pragma page_size').get().page_size)")
 await import('data:text/javascript;base64,'+Buffer.from(code.replaceAll("from './src/","from '"+new URL('./src/',import.meta.url))).toString('base64'))
}
'@ | node --experimental-transform-types --input-type=module
```
