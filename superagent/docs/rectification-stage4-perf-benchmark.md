# 阶段 4 性能基线与优化优先级

2026-12-22 · s4_perf_measure · 计划修订 3。承接[阶段 3 基线](rectification-stage3-baseline.md)和独立复核的沙箱限制。数据取自本工作项首次完整成功运行。恢复时 cluster/meetings.ts 的 SHA-256 前缀为 fe9a5a82，与阶段 3 登记的 34330ba7 不同，目录查询仍为下述 GLOB。未回滚并行改动，未假定整个工作区与阶段 3 完全相同。

**优先缩小普通对话消息的扫描范围。** 5,000 条消息加 20,000 个无关 KV 时，空增量分页仍耗时 10.66 ms。仅改变消息 SQL 的前缀匹配就使该语句中位耗时减少 3.27 ms。建议保留当前轮询节奏和任务索引，另查大会议重复快照的出现频率。

## 测量口径

Windows 10.0.26300，i7-14700K，Node 24.16.0，SQLite 3.53.0。单进程串行、内存库、临时表驻内存。按 src/app/store.ts 建 KV 表，调用 cluster/store.ts 和 cluster/memory-store.ts 的建表函数。用 Store 原型避开磁盘初始化，调用真实 Conversations.page，未挂接咨询服务。合成正文每段 256 个汉字，无附件、工具历史或关联任务。未访问生产数据和 4178。

耗时为 **p50 / p95，毫秒每次**。每项预热 8 次，performance.now 采 50 批，批均值排序取第 25、48 项。默认每批一次，空任务增量 100 次，新对象比较 5 次，同引用 10,000 次。含语句准备及取回，造数和执行计划不计时。各列独立采样，受调度和 GC 波动影响，含编解码的样本也可能更快，不能相减推算编解码成本。未测网络、浏览器绘制、冷盘与并发锁竞争。

## 单实例轮询与比较

从 src/client/api.ts 提取 usePoll，以替身 Hook、虚拟定时器和立即成功的 loader 计数。固定页面状态和调用点延时，在 [0,180 s) 内含首次加载，无手动刷新。统计 loader 调用，整页 HTTP 流量未测。

|场景|可见间隔 s|可见次数|隐藏间隔 s|隐藏次数|
|---|---:|---:|---:|---:|
|默认|5|36|30|6|
|conversation-feed.ts 空闲|15|12|90|2|
|普通对话活跃|1|180|30|6|
|meetings.tsx 详情空闲|12|15|72|3|
|会议讨论中|1.3|139|30|6|

请求完成后才计时，隐藏取 max(30 s, 6 倍延时)，恢复可见会主动刷新。会议列表另有 5、12、30 s 三种调用点，持续可见时每实例理论约 12、5、2 次/分。普通对话每次加载至少一次 page，有 has_more 时继续取页。

|same 输入|UTF-8 字节|同内容独立对象，两次 JSON.stringify 加字符串比较|
|---|---:|---:|
|普通对话首页 50 条|44,270|0.077 / 0.089|
|模拟会议 50 条|39,353|0.047 / 0.062|
|模拟会议 500 条|393,903|0.638 / 1.547|
|模拟会议 2,000 条|1,576,903|4.218 / 5.390|

同引用均短路，批均 p95 ≤ 0.00002 ms，接近计量和 JIT 优化极限。新对象在计时前解析。conversation-feed.ts 对无变化增量可返回 previous，仍有字段比较和 Map 构建，不能把整页双序列化算到每轮。模拟会议只含 entries，最大样本若持续以 1.3 s 返回相同内容的新对象，按中位数估算约 195 ms/分，仅代表比较开销。

## 长对话加载

|消息数 / 无关 KV|最新 50 条|前一页 50 条|空增量|最新页含 JSON 编解码|
|---|---:|---:|---:|---:|
|100 / 0|0.752 / 1.195|0.625 / 0.931|0.258 / 0.389|1.018 / 1.648|
|5,000 / 0|15.301 / 17.747|15.748 / 16.714|6.179 / 6.710|16.254 / 17.933|
|5,000 / 20,000|22.612 / 30.832|20.947 / 25.578|10.660 / 12.172|19.798 / 22.676|

另有对话和 revision 两个键。seq 和 revision 从 1 递增，前页按首条 seq 排他取数。每次首屏或空增量观测到 13 次 prepare，含 7 次 KV 点查、2 次任务点查、1 次消息分页、1 次事件读取、2 次 Store.keys 前缀查询。空闲每分钟约 4 次 page 即约 52 次 prepare。未模拟滚动加载全部历史。

## SQL 对照与建议

|路径|原查询|对照或空增量|
|---|---:|---:|
|消息最新页 LIKE，取 51 行原值|16.727 / 19.606|GLOB 13.123 / 14.038|
|消息空增量 LIKE，取 0 行|8.200 / 9.047|GLOB 4.935 / 5.559|
|会议目录 GLOB，20 场返回 2 场|0.167 / 0.224|—|
|会议目录 GLOB，500 场返回 50 场|4.135 / 4.613|—|
|事件 json_extract，尾页 101 条|2.224 / 2.443|空增量 0.034 / 0.039|
|记忆 json_extract，尾页 101 条|1.235 / 1.560|空增量 0.028 / 0.032|

1. 消息 SQL 取自 conversations.ts 的 page。最大样本下 EXPLAIN QUERY PLAN 显示 LIKE 为 SCAN kv，GLOB 使用 sqlite_autoindex_kv_1 键范围，两者均有临时排序。原始结果逐行相等，首屏与空增量 SQL 中位数分别下降约 22% 与 40%。先验证固定规范 ID 的前缀范围，保留参数绑定。GLOB 区分大小写且识别星号、问号、方括号，须覆盖旧 ID、大小写、通配符、跨会话隔离及游标边界，不能全局替换 Store.keys。也可验证 afterRevision 等于当前值时仅跳过消息查询，须证明所有消息变更均推进版本并保留工具、引导和咨询刷新。
2. meetings.ts 列表每次一条 GLOB，走主键范围和临时排序。每场 20 段正文，项目命中 10%。先核实大会议实际响应体和重复率，再考虑覆盖权限、能力及关联任务状态的条件请求。单用草稿版本可能漏掉变化。暂不改全局 same 或轮询周期。
3. app/cluster-http.ts 的 chat 过滤每轮事件与记忆各一条，单组各 5,000 行，每十条命中一条，记忆 scope 为空。尾页和增量均命中 cluster_event_group 或 cluster_memory_scope，增量带 seq 范围。没有依据增设通用 JSON 索引、重写存储或对全部查询做缓存。未测低命中率极端分布、全局历史搜索及写放大。

## 复跑

在 superagent 目录的 PowerShell 执行下方代码块。按原生历史重建相同负载，计数器只统计总次数。依赖现有项目依赖和当前源码标记。若修改 SQL，需同步检查提取条件和对照语句是否仍匹配。复测固定数据量和机器，比较多轮中位数及结果等价性。GLOB 仅用于内存实验，未实施产品优化。

```powershell
@'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import assert from 'node:assert/strict'
import {Store} from './src/app/store.ts'
import {Conversations} from './src/cluster/conversations.ts'
import {migrateCluster,clusterRepository} from './src/cluster/store.ts'
import {migrateMemory,memoryRepository} from './src/cluster/memory-store.ts'
const src=p=>readFileSync('src/'+p+'.ts','utf8')
const db=new DatabaseSync(':memory:')
db.exec('PRAGMA temp_store=MEMORY; CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
migrateCluster(db);migrateMemory(db)
const s=Object.assign(Object.create(Store.prototype),{db,cluster:clusterRepository(db),memory:memoryRepository(db)})
const c=new Conversations(s,{},{}), J=JSON.stringify,P=JSON.parse
const text='\u6d4b\u8bd5'.repeat(128), prep=db.prepare.bind(db)
const plan=(q,...a)=>console.log(prep('EXPLAIN QUERY PLAN '+q).all(...a).map(r=>r.detail))
let sink
function bench(name,f,k=1){
 for(let i=0;i<8;i++)sink=f()
 const v=Array.from({length:50},()=>{
  const t=performance.now()
  for(let j=0;j<k;j++)sink=f()
  return (performance.now()-t)/k
 }).sort((a,b)=>a-b)
 console.log(name,v[24].toFixed(5),v[47].toFixed(5))
}
const api=src('client/api')
const code=stripTypeScriptTypes(api.slice(api.indexOf('const HIDDEN_FACTOR'),api.indexOf('export const DECISION_FILTERS')).replace('export function','function'))
const same=Function(code+';return same')()
for(const ms of [undefined,15000,1000,12000,1300])for(const hidden of [false,true]){
 let timer,t=0,count=0
 const hook=Function('useState','useRef','useEffect','useCallback','document','setTimeout','clearTimeout',code+';return usePoll')(
 x=>[x,()=>{}],current=>({current}),f=>f(),f=>f,{hidden,addEventListener(){}},(f,d)=>timer={f,d},()=>{})
 hook(async()=>++count,[],ms)
 await new Promise(setImmediate)
 while((t+=timer.d)<180000)await timer.f()
 console.log(ms,hidden,timer.d,count)
}
function compare(x){
 const str=J(x),y=P(str)
 assert(same(x,y));console.log('bytes',Buffer.byteLength(str))
 bench('same',()=>same(x,x),10000)
 bench('clone',()=>same(x,y),5)
}
const page=(before,after)=>c.page('a','o',before,after,0)
const put=prep('INSERT INTO kv VALUES(?,?)')
let n=0
const queries=new Set()
for(const [size,other] of [[100,0],[5000,0],[5000,20000]]){
 db.exec('BEGIN')
 while(n<size){
  n++
  put.run('master-chat-message:a:'+n,J({id:String(n),conversation_id:'a',seq:n,revision:n,state:'done',text}))
 }
 for(let i=0;i<other;i++)put.run('other:'+i,J({text}))
 prep('REPLACE INTO kv VALUES(?,?)').run('master-chat:a',J({id:'a',owner:'o',next_seq:n}))
 prep('REPLACE INTO kv VALUES(?,?)').run('master-chat-revision:a',String(n))
 db.exec('COMMIT')
 const first=()=>page(),idle=()=>page(undefined,n)
 let calls=0
 db.prepare=q=>{calls++;queries.add(q);return prep(q)}
 const x=first()
 console.log(size,other,'first calls',calls);calls=0
 assert.equal(x.messages.length,50);assert.equal(x.messages.at(-1).seq,n)
 assert.equal(idle().messages.length,0);console.log('idle calls',calls)
 db.prepare=prep
 bench('first',first);bench('older',()=>page(n-49));bench('idle',idle);bench('load',()=>P(J(first())))
 if(other)compare(x)
}
for(const q of queries)if(q.includes('LIKE')&&q.includes('LIMIT 51')){
 const a=['master-chat-message:a:%',q.includes('COALESCE')?n:Number.MAX_SAFE_INTEGER]
 const alt=q.replace(/LIKE .*? AND/,'GLOB ? AND'),b=['master-chat-message:a:*',a[1]]
 console.log(q);plan(q,...a);plan(alt,...b)
 const run=()=>prep(q).all(...a),test=()=>prep(alt).all(...b)
 assert.deepEqual(run(),test());bench('LIKE',run);bench('GLOB',test)
}
for(const count of [50,500,2000])compare({entries:Array.from({length:count},(_,i)=>({i,text}))})
const list=src('cluster/meetings').match(/SELECT value ->> '\$\.id' id,[^\x60]*?ORDER BY updated_at DESC/)[0]
plan(list,'o','p')
let m=0
for(const size of [20,500]){
 while(m<size)put.run('meeting:'+m,J({id:String(m),owner:'o',project_id:m++%10?'q':'p',entries:Array(20).fill({text})}))
 const f=()=>prep(list).all('o','p')
 assert.equal(f().length,size/10);bench('list'+size,f)
}
const filters=src('app/cluster-http').split('const filter = (table: string)')[1].split('\x60')
for(const [table,filter] of [['cluster_event',filters[1]],['cluster_memory_entry',filters[3]]]){
 const evt=table==='cluster_event'
 const ins=prep(evt?"INSERT INTO cluster_event(group_id,value) VALUES('a',?)":"INSERT INTO cluster_memory_entry(group_id,scope,value,entry_key) VALUES('a','',?,?)")
 for(let i=1;i<=5000;i++){
  const hit=i%10===0
  ins.run(...(evt?[J({type:hit?'conversation.message':'other',text})]:[J({kind:hit?'user.note':'other',content:text}),String(i)]))
 }
 for(const tail of [true,false]){
  const sql='SELECT seq,value FROM '+table+' WHERE group_id=? '+(tail?'':'AND seq>? ')+filter+' ORDER BY seq '+(tail?'DESC':'')+' LIMIT 101'
  const args=tail?['a']:['a',5000]
  plan(sql,...args)
  const f=()=>prep(sql).all(...args).map(r=>({...P(r.value),seq:r.seq}))
  assert.equal(f().length,tail?101:0);bench(table+tail,f,tail?1:100)
 }
}
db.close()
'@ | node --experimental-transform-types --input-type=module
```
