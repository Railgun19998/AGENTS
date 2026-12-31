import { initializeFixtureGit } from '../tests/fixtures/workspace-git.ts'
/** Real process termination at every side of the per-file publication receipt.
 * The child can act only on newly created fixture inputs. Parent never replays an operation. */
import assert from 'node:assert/strict'
import { writeSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { integrateWorkspaces, recordAcceptance, getIntegration } from '../src/cluster/workspace-integration.ts'
import { publishIntegration, recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { resourceClaims, resourcesFor } from '../src/cluster/resource-coordinator.ts'
import { fileObjectId } from '../src/cluster/file-storage.ts'

const base=resolve('.cache')
mkdirSync(base,{recursive:true})
const points=['checked','staged','before','retired','installed','recorded','complete','user']
const child=process.argv[2]
if(child){
  const index=Number(process.argv[3])
  assert.ok(points.includes(child))
  const home=mkdtempSync(join(base,'power-loss-'))
  const root=join(home,'project')
  mkdirSync(root)
  const store=new Store(join(home,'host.sqlite'))
  for(const name of ['a','b']) writeFileSync(join(root,name),'old',{flag:'wx'})
  const valid=()=>true
  const scope={taskId:'sample',planHash:'plan',grantId:'grant',authorization:'test',owner:'local',projectId:'sample',root,
    nativeGit:true,worktreeGrant:initializeFixtureGit(store,root,'sample','local',['a','b'])}
  const w=prepareWorkspace(store,{...scope,key:'worker',writes:['a','b'],valid})
  transitionWorkspace(store,w.id,'running')
  for(const name of ['a','b']) writeFileSync(join(w.directory,name),'new')
  transitionWorkspace(store,w.id,'stopped')
  const c=integrateWorkspaces(store,scope,[{id:w.id,actor:'dev'}],valid)
  recordAcceptance(store,c.id,{digest:c.digest,assignment:'verified',reviewer:'qa',evidence:'both',environment:'test',paths:c.paths,passed:true},valid)
  store.set('fixture:evidence',{approvals:1,attempts:1,tools:2,messages:1,receipt:'unknown'})
  publishIntegration(store,c.id,valid,(phase,i)=>{
    if ((phase===child || phase==='installed' && child==='user') && i===index){
      writeSync(1,JSON.stringify({home,id:c.id,pid:process.pid,phase,index})+'\n')
      // process.exit is deliberate. Do not unwind finally blocks.
      process.exit(48)
    }
  })
  throw Error('missed checkpoint')
}
const evidence=[]
for(const point of points) for (const index of ['staged','checked'].includes(point)?[-1]:point==='complete'?[2]:[0,1]){
  const r=spawnSync(process.execPath,['--experimental-transform-types',import.meta.filename,point,String(index)],
    {encoding:'utf8',windowsHide:true,timeout:60000})
  assert.equal(r.status,48,r.stderr)
  const row=JSON.parse(r.stdout.trim())
  const {home,id}=row
  assert.ok(home.startsWith(join(base,'power-loss-')))
  const root=join(home,'project')
  if(point==='user')writeFileSync(join(root,['a','b'][index]),'third')
  const state=()=>['a','b'].map(n=>join(root,n)).map(p=>existsSync(p)?[fileObjectId(p),readFileSync(p,'utf8')]:null)
  const before=state()
  const opens=[]
  for(let n=0;n<2;n++){
    const s=new Store(join(home,'host.sqlite'))
    recoverIntegrations(s)
    const a=resourcesFor(s)
    a.probe(true)
    const c=getIntegration(s,id)
    const claims=['a','b','else'].map(k=>{
      const request={key:k,owner:'other',authorization:'test',mode:'host',root:projectFileScope(root,'.'),
        claims:resourceClaims(root,[k]),resources:[],reason:'review'}
      const ready=a.ready(request,()=>true)
      a.forget(k)
      return ready
    })
    const expected=['retired','user'].includes(point)?[index!==0,index!==1,true]:[true,true,true]
    assert.deepEqual(claims,expected)
    assert.equal(c.state,point==='checked'?'verified':'review')
    assert.deepEqual(state(),before)
    assert.deepEqual(s.get('fixture:evidence'),{approvals:1,attempts:1,tools:2,messages:1,receipt:'unknown'})
    assert.equal(s.db.prepare('select count(*) n from effect').get().n,0)
    assert.equal(s.db.prepare('pragma integrity_check').get().integrity_check,'ok')
    opens.push({state:c.state,items:c.journal?.items.map(i=>i.state),claims})
    s.close()
  }
  assert.deepEqual(opens[0],opens[1])
  evidence.push({...row,point,before,opens})
  console.log(point,index,JSON.stringify(opens[0]))
}
const output=mkdtempSync(join(base,'power-evidence-'))
writeFileSync(join(output,'reopens.json'),JSON.stringify(evidence,null,2))
console.log('PASS',evidence.length,output)
