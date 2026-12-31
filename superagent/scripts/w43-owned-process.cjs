const { existsSync, appendFileSync, writeFileSync, renameSync } = require('node:fs')
const { spawn } = require('node:child_process')
const role = process.argv[2]
if (!['wrapper','executor','descendant'].includes(role)) throw new Error('Bad role')
function announce(name) {
  writeFileSync(name + '.tmp',JSON.stringify({pid:process.pid,parent:process.ppid,cwd:process.cwd(),exe:process.execPath}),{flag:'wx'})
  renameSync(name + '.tmp',name + '.json')
}
announce(role)
let launched = false
setInterval(()=>{
  if (existsSync('cleanup')) process.exit(0)
  if (!launched && role!=='descendant' && existsSync('start-'+role)) {
    launched = true
    const child=spawn(process.execPath,[__filename,role==='wrapper'?'executor':'descendant'],
      {windowsHide:true,detached:true,stdio:'ignore'})
    child.unref()
  }
  if (existsSync('finish-'+role)) {
    if (role!=='wrapper') appendFileSync('writes.txt',role+'\n',{flush:true})
    process.exit(0)
  }
},25)
setTimeout(()=>process.exit(18),65000)
