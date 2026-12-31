// Check executable names only. Never run an environment manager or enumerate environments.
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
const drives = process.argv.slice(2)
assert.ok(drives.length > 0 && drives.every(x=>/^[A-Za-z]:\\$/.test(x)))
const path = process.env.Path.split(';').map(p=>p.replaceAll('"','')).filter(p=>drives.some(d=>p.toUpperCase().startsWith(d)))
const conda = ['conda.exe','_conda.exe','conda.bat','conda.cmd','mamba.exe','micromamba.exe']
const containers = ['docker.exe','podman.exe','nerdctl.exe','containerd.exe','ctr.exe','crictl.exe','finch.exe','dockerd.exe']
const names = conda.concat(containers)
const checked = new Set(), files = [], inaccessible = []
function check(root,names) {
  for(const item of names) {
    const f = join(root,item)
    if(checked.has(f.toLowerCase())) continue
    checked.add(f.toLowerCase())
    try { if(statSync(f,{throwIfNoEntry:false})?.isFile()) files.push(f) }
    catch(e) { if(e.code!=='ENOENT' && e.code!=='ENOTDIR') inaccessible.push(e.code) }
  }
}
path.forEach(d=>check(d,names))
const {LOCALAPPDATA,USERPROFILE,ProgramData,ProgramFiles} = process.env
for(const parent of [USERPROFILE,LOCALAPPDATA,join(LOCALAPPDATA,'Programs'),join(USERPROFILE,'scoop/apps'),ProgramData,ProgramFiles,
  ...drives.flatMap(d=>['','Program Files','Program Files (x86)','Tools','Apps'].map(n=>join(d,n)))]) {
  for(const n of ['Anaconda3','Miniconda3','Miniforge3','Mambaforge','Miniconda','Anaconda','micromamba']) {
    for(const dir of ['','Scripts','condabin','bin']) check(join(parent,n,dir),conda)
  }
  for(const dir of ['Docker/Docker/resources/bin','DockerDesktop/resources/bin','Docker','Docker/resources/bin',
    'Rancher Desktop/resources/resources/win32/bin','RedHat/Podman','podman','containerd','nerdctl','chocolatey/bin','scoop/shims','bin'])
    check(join(parent,dir),containers)
}
console.log(JSON.stringify({at:new Date().toISOString(),fixedVolumes:drives.length,pathEntries:path.length,names,checked:checked.size,files,inaccessible,clientsLaunched:0}))
