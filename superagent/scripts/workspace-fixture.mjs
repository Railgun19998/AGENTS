/** Fresh offline fixture. No personal configuration, database, credentials or Git metadata. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import p from 'node:path'
import { fileURLToPath } from 'node:url'
const phase = process.argv[2] || 'host'
assert.match(phase, /^[a-zA-Z0-9-]+$/)
const here = fileURLToPath(new URL('..', import.meta.url))
process.chdir(here)
fs.mkdirSync('.cache', { recursive: true })
const area = fs.mkdtempSync(p.resolve('.cache/wi-' + phase + '-'))
const dest = p.join(area, 'AGENTS', 'superagent')
fs.mkdirSync(dest, { recursive: true })
const copy=(source,target)=>fs.cpSync(source,target,{recursive:true,force:true,preserveTimestamps:true,filter:src=>!fs.lstatSync(src).isSymbolicLink()})
for(const name of ['src','tests','docs','scripts','skills','prompts','locale','examples','package.json','README.md','tsdown.local.config.ts','tsdown.config.ts','tsconfig.json','vitest.config.ts','pnpm-lock.yaml','pnpm-workspace.yaml','.env.example','cordis.patch.yml','SETUP.md','LICENSE','.gitignore']) copy(name,p.join(dest,name))
for(const name of ['tools','docs','开发文档.md','README.md','启动AGENTS.cmd','终止AGENTS.cmd','使用说明.txt','LICENSE','.gitignore','项目介绍.md']) copy('../'+name,p.join(dest,'..',name))
if(!fs.existsSync(dest+'/node_modules'))fs.symlinkSync(p.resolve('node_modules'),dest+'/node_modules','junction')

console.log(dest)
