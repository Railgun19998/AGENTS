/** Build an offline inventory from the immutable sources and Vitest JSON reports.
 * No test is run and no result is inferred from a filename. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'
import { inputDigest, readVerifiedBuild } from './build-manifest.ts'

const [before, candidate, ...runs] = process.argv.slice(2)
const area = name => {
  assert.match(name, /^(?:resource-suite-baseline|wi-[a-z0-9-]+)-[\w-]+$/i)
  const base = resolve('.cache', name)
  assert.equal(realpathSync(base), base)
  return base
}
const source = name => join(area(name), 'AGENTS/superagent')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const pathOf = path => path.replaceAll('\\','/')
const text = file => readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
const json = file => JSON.parse(text(file))
const inventory = (root, testsOnly = false) => {
  const items = new Map()
  function scan(dir) {
    if (!existsSync(join(root, dir))) return
    for (const f of readdirSync(join(root,dir), {withFileTypes:true})) {
      const path = dir+'/'+f.name
      if (path==='docs/workspace-integration-evidence') continue
      if (f.isDirectory()) scan(path)
      else if (f.isFile()) items.set(path,hash(readFileSync(join(root,path))))
    }
  }
  scan('tests')
  if (testsOnly) return items
  for (const dir of ['src','scripts','docs','../tools','../docs']) scan(dir)
  for (const file of ['../开发文档.md','package.json','pnpm-lock.yaml','tsconfig.json','tsdown.local.config.ts'])
    items.set(file,hash(readFileSync(join(root,file))))
  return items
}
const old = inventory(source(before)), current = inventory(source(candidate)), live = inventory('.')
const changes = [...new Set([...old.keys(),...current.keys(),...live.keys()])].sort()
  .filter(p=>old.get(p)!==current.get(p) || current.get(p)!==live.get(p))
  .map(path=>({path, baseline:old.get(path)??null,candidate:current.get(path)??null,now:live.get(path)??null}))
const app = join(area(candidate),'candidate/app')
const entries = readVerifiedBuild(source(candidate),app,json(join(source(candidate),'package.json')).version)
const build = { area:candidate, source:inputDigest(source(candidate)), live:inputDigest('.'),
  hashes:Object.fromEntries([...entries].map(([name,bytes])=>[name,hash(bytes)])) }
// The application digest excludes the installer, test fixtures and architecture
// index. A rerun with any of those changed must remain distinguishable.
const verificationInputs = new Map()
function inputs(tree) {
  if (!verificationInputs.has(tree)) {
    const tests = [...inventory(tree, true)].sort(([a],[b])=>a<b?-1:a>b?1:0)
    verificationInputs.set(tree, {
      input: inputDigest(tree),
      testFiles: tests.length,
      testsSha256: hash(JSON.stringify(tests)),
      installerSha256: hash(readFileSync(join(tree,'scripts/apply-update.ps1'))),
      architectureSha256: hash(readFileSync(join(tree,'docs/007-architecture.md'))),
    })
  }
  return verificationInputs.get(tree)
}
const reports = [], incomplete = [], cases = new Map()
for (const run of runs) {
  const [dir,direct,...extra]=run.split(':')
  assert.equal(extra.length,0)
  if (direct!==undefined) assert.match(direct,/^[\w-]+\.json$/)
  const root=source(dir), cache=join(root,'.cache')
  for (const name of direct?[direct]:readdirSync(cache).sort()) {
    if (!direct && !/^resource-suite-(p0|p1|p3|all|candidate|docs)-/.test(name)) continue
    const file=direct?join(area(dir),name):join(cache,name,'results.json')
    const key=dir+'/'+name
    if (!direct && !existsSync(file)) {
      incomplete.push({key, report:pathOf(relative('.',file)), reason:'missing result'})
      continue
    }
    assert.equal(realpathSync(file),file)
    const bytes=readFileSync(file)
    if (!bytes.some(value=>value!==0)) {
      incomplete.push({key, report:pathOf(relative('.',file)), reason:'no JSON bytes', length:bytes.length, sha256:hash(bytes)})
      continue
    }
    const report=json(file)
    assert(!reports.some(r=>r.key===key))
    const tree=direct?root:join(cache,name,'AGENTS/superagent')
    const info={key, report:pathOf(relative('.',file)), sha256:hash(bytes),...inputs(tree), start:report.startTime,
      files:report.testResults.length, tests:report.numTotalTests,passed:report.numPassedTests,failed:report.numFailedTests,
      pending:report.numPendingTests,todo:report.numTodoTests,success:report.success, failedFiles:[]}
    reports.push(info)
    for (const result of report.testResults) {
      const path=pathOf(relative(tree,result.name)).replace(/^tests\//, '')
      assert.match(path,/^[\w./-]+\.spec\.tsx?$/)
      assert(!path.includes('..'))
      if (result.status==='failed') info.failedFiles.push(path)
      const duplicates = new Map()
      for (const test of result.assertionResults) {
        const title=test.fullName, n=(duplicates.get(title)??0)+1
        duplicates.set(title,n)
        const id=JSON.stringify([path,title,n])
        if (!cases.has(id)) {
          const tags=new Set(title.match(/\bW(?:0[1-9]|[1-3]\d|4[0-8])\b/g)??[])
          if (/^(resource-(scheduling|recovery|panel|tools)|workspace-concurrency)\./.test(path))
            for (const tag of (title.match(/^(?:W?\d\d[+/ ]*)+/)?.[0]??'').match(/\b(?:0[1-9]|1[0-5])\b/g)??[]) tags.add(tag)
          cases.set(id,{file:'tests/'+path,title,n,tags:[...tags],runs:{}})
        }
        cases.get(id).runs[key]=test.status
      }
    }
  }
}
const data={build,changes,reports,incomplete,cases:[...cases.values()]}
for (const run of reports) {
  const results=data.cases.map(t=>t.runs[run.key]).filter(Boolean)
  assert.equal(results.length,run.tests)
  assert.equal(results.filter(s=>s==='passed').length,run.passed)
  assert.equal(results.filter(s=>s==='failed').length,run.failed)
  assert.equal(results.filter(s=>s==='skipped'||s==='pending').length,run.pending)
  assert.equal(results.filter(s=>s==='todo').length,run.todo)
}
// Keep the full (potentially large) table in the evidence area. The compact
// copy contains no failure text, stack traces, database rows or test payloads.
const runNumbers=new Map(reports.map((r,i)=>[r.key,i+1]))
const compact={
  build, changes, reports, incomplete,
  cases:data.cases.filter(c=>c.tags.length || /tests\/(workspace-|resource-|project-environment-workspace)/.test(c.file)
    || Object.values(c.runs).some(s=>s!=='passed')).map(({runs,...test})=>({
      ...test,runs:Object.fromEntries(Object.entries(runs).map(([key,status])=>[runNumbers.get(key),status]))
    }))
}
const out=join(area(candidate),'evidence-index.json')
writeFileSync(out,JSON.stringify(data,null,2))
writeFileSync(join(area(candidate),'review-index.json'),JSON.stringify(compact,null,2)+'\n')
console.log(JSON.stringify({out,hash:hash(readFileSync(out)),build:build.source,live:build.live,
  changes:changes.length, cases:cases.size, incomplete, reports:reports.map(r=>[r.key,r.files,r.tests,r.passed,r.failed,r.pending,r.todo])},null,2))
// An interrupted historical run stays visible and can never count as a pass.
if (incomplete.some(r=>r.key.startsWith(candidate+'/'))) process.exitCode=1
