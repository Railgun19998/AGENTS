/** Controlled model responses, real dispatcher, private trees, SQLite, publication and cleanup. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { hasUnresolvedResources } from '../src/app/resource-schema.ts'
import { NativeExitUnconfirmed } from '../src/cluster/runtime-pool.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { listWorkspaces, loadWorkspace, prepareWorkspace, recycleWorkspace, referenceWorkspace, workspaceDigest, workspaceManifest } from '../src/cluster/workspace-store.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

const steps: PlanStep[] = [
  { id:'survey',role:'researcher',title:'调研输入',acceptance:'报告原文',depends_on:[],write_paths:[] },
  { id:'build',role:'executor',title:'撰写文件',acceptance:'标明轮次',depends_on:['survey'],write_paths:['result.txt'],output_files:['result.txt'] },
  { id:'verify',role:'verifier',title:'核对输入及结果',acceptance:'文件和报告一致',depends_on:['build'],
    acceptance_items:[{id:'both',outcome:'两者均符合当前批次',required_environment:'real'}] },
]
const input = '研究输入', file = 'result.txt'
function fixture(onReview?: (source: string, round: number) => void) {
  let n = 0, source = '', reviews = 0
  const h = deliveryHost({ run: async (role, body, _, signal, settings, session) => {
    const root = session!.directory, thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    const summary = input + '-' + n
    const reply = (delivery?: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary, ...(delivery !== undefined && { delivery }) } })
    expect(readFileSync(join(root,'input.txt'),'utf8')).toBe(input)
    if (role === 'researcher') return reply()
    if (role === 'executor') {
      source = root
      writeFileSync(join(root,file),summary)
      return reply({ files:[{ name:file,path:file }],checks:[] })
    }
    const rows = JSON.parse(body).delivery_candidates as { path?: string; id: string; sha256: string }[]
    expect(rows).toHaveLength(2)
    const actual = readFileSync(join(root,file),'utf8')
    expect(root).not.toBe(source)
    expect(actual).toBe(summary)
    expect(rows.filter(f => f.path === file)).toHaveLength(1)
    for (const f of rows) expect(f.sha256).toBe(workspaceSha(f.path ? actual : summary))
    onReview?.(source,n)
    reviews++
    return reply({ files: [], checks: rows.map(f => ({ artifact_id:f.id, sha256:f.sha256,status:'passed',method:'独立核对',evidence:actual })),
      scenarios:[{ item_id:'both',artifact_ids:rows.map(f=>f.id),method:'读取与摘要校验',status:'passed',environment:'real',
        cases:2,input,expected:summary,actual,reproduce:'核对文件和报告',untested:'其他项目' }] })
  } }, undefined, true)
  writeFileSync(join(h.directory,'input.txt'), input)
  initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['input.txt'])
  const run = async (beforeDelivery?: (id: string, round: number) => void) => {
    n++
    const { task } = h.prepare(steps)
    await h.effects.idle()
    const detail = h.engine.taskGroup(task.id,task.owner)
    expect(reviews,JSON.stringify([detail.task.blocker,detail.work_items])).toBe(n)
    expect(readFileSync(join(h.directory,file),'utf8')).toBe(input + '-' + n)
    beforeDelivery?.(task.id, n)
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    await h.effects.idle()
    return task
  }
  const reopen = async () => {
    await h.reopen()
    recoverIntegrations(h.store)
    expect(h.store.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
    h.effects.start()
  }
  h.effects.start()
  return { h, run, reopen }
}

function otherProject(h: ReturnType<typeof deliveryHost>) {
  const root = join(dirname(h.directory), 'other'), projectId = 'other', owner = 'local-owner'
  mkdirSync(root)
  writeFileSync(join(root,'input.txt'), input)
  const worktreeGrant = initializeFixtureGit(h.store, root, projectId, owner, ['input.txt'])
  return { root, projectId, owner, worktreeGrant, nativeGit: true as const }
}

it('reserves survey, writer, integration and verification capacity before checkout, including across projects', async () => {
  const { h } = fixture()
  try {
    const { task, envelope } = h.prepare(steps)
    const key = h.store.tickets.get(task.ticket_ids[0]!)!.assignments.at(-1)!.id
    const size = Buffer.byteLength(input)
    const request = { root:h.directory, taskId:task.id, projectId:task.project_id!, owner:task.owner,
      nativeGit: true as const, worktreeGrant: envelope!.workspace_policy,
      key, authorization:envelope!.hash, writes:[], valid:()=>true, maxCount:4, maxTotalBytes:size*4 }
    for (const limit of [{ maxCount:3 }, { maxTotalBytes:size*4-1 }, { minFreeBytes:Number.MAX_SAFE_INTEGER }]) {
      expect(() => prepareWorkspace(h.store,{ ...request, ...limit })).toThrowError(expect.objectContaining({ code:'workspace_limit' }))
      expect(listWorkspaces(h.store)).toEqual([])
    }
    const tree = prepareWorkspace(h.store,request)
    expect(tree.state).toBe('ready')
    expect(tree.bytes).toBe(size)
    const other = { ...request, ...otherProject(h), taskId:undefined, key:crypto.randomUUID() }
    expect(() => prepareWorkspace(h.store,other)).toThrowError(expect.objectContaining({ code:'workspace_limit' }))
    expect(prepareWorkspace(h.store,{ ...other,maxCount:5,maxTotalBytes:size*5 }).state).toBe('ready')
    expect(existsSync(tree.directory)).toBe(true)
  } finally { await h.close() }
}, 180_000)

it('refuses a three-worktree task before starting its writer if 126 active trees are protected', async () => {
  let calls = 0
  const h = deliveryHost({ async run() { calls++; throw Error('the writer must not start') } }, undefined, true)
  try {
    const project = otherProject(h)
    const trees = Array.from({ length:126 },() => prepareWorkspace(h.store,{
      ...project, key:crypto.randomUUID(),
      authorization:crypto.randomUUID(), writes:[], valid:()=>true,
    }))
    const { task } = h.prepare()
    h.effects.start()
    await h.effects.idle()
    const detail = h.engine.taskGroup(task.id,task.owner)
    expect(detail.task.stage).toBe('waiting_input')
    expect(detail.task.blocker).toContain('预计共 129 份，上限 128 份')
    expect(detail.task.blocked_items?.[0]?.diagnostic?.code).toBe('workspace_limit')
    expect(calls).toBe(0)
    expect(listWorkspaces(h.store)).toHaveLength(126)
    expect(trees.every(w=>existsSync(w.directory))).toBe(true)
  } finally { await h.close() }
}, 1_800_000)

it('rechecks a closed project after deferred cleanup before rejecting a different project for lack of space', async () => {
  const { h, run, reopen } = fixture()
  try {
    const task = await run(id => {
      const target = integrationHead(h.store,id)!.targetId
      const key = loadWorkspace(h.store,target).key
      h.store.set('native-peer-pending:'+key,{ state:'unknown' })
    })
    const target = loadWorkspace(h.store,integrationHead(h.store,task.id)!.targetId)
    await reopen()
    const request = { ...otherProject(h), key:crypto.randomUUID(),
      authorization:crypto.randomUUID(), writes:[], valid:()=>true,maxCount:1 }
    expect(() => prepareWorkspace(h.store,request)).toThrowError(expect.objectContaining({ code:'workspace_limit' }))
    expect(existsSync(target.directory)).toBe(true)
    h.store.delete('native-peer-pending:'+target.key)
    expect(prepareWorkspace(h.store,request).state).toBe('ready')
    expect(loadWorkspace(h.store,target.id).state).toBe('recycled')
    expect(existsSync(target.directory)).toBe(false)
    expect(readFileSync(join(h.directory,file),'utf8')).toBe(input+'-1')
  } finally { await h.close() }
}, 180_000)

it('WS-02 W37 W38 W45 J17 J35 J37 J40 bounds 129 mixed survey tasks across Store reopens without losing reports', async () => {
  const { h, run, reopen } = fixture()
  const reports: { ticket: string; hash: string }[] = []
  try {
    for (let i = 1; i <= 129; i++) {
      const task = await run()
      const work = listWorkspaces(h.store)
      const survey = work.find(w => w.taskId === task.id && w.attempt?.reportHash)
      expect(survey, JSON.stringify(work.filter(w=>w.taskId===task.id).map(w=>[w.state,w.retention,w.attempt]))).toMatchObject({
        state:'recycled',writes:[],attempt:{settled:true,reportHash:workspaceSha(input + '-' + i)},
      })
      reports.push({ ticket:survey!.attempt!.ticketId, hash:survey!.attempt!.reportHash! })
      expect(hasUnresolvedResources(h.store.db)).toBe(false)
      expect(work.filter(w=>w.state!=='recycled')).toEqual([])
      if (i === 3 || i === 65 || i === 129) {
        await reopen()
        expect(hasUnresolvedResources(h.store.db)).toBe(false)
        console.log('WS-02', { round:i, total:work.length, archived:work.filter(w=>w.state==='delivered').length,
          recycled:work.filter(w=>w.state==='recycled').length, schema:h.store.get('schema') })
      }
    }
    for (const row of reports) {
      const report = h.store.tickets.get(row.ticket)!.assignments.at(-1)!.report!
      expect(report.state).toBe('ready')
      expect(workspaceSha(report.summary)).toBe(row.hash)
    }
  } finally { await h.close() }
}, 7_200_000)

it('WS-03 W17 W20 W37 W45 J29 protects a late source, identical replacement, user directory and post-publication edits', async () => {
  const late = '未采纳的私有内容'
  const { h, run, reopen } = fixture((source,n) => {
    if (n === 1) writeFileSync(join(source,file),late)
    if (n === 2) {
      renameSync(join(source,file),join(h.directory,'..','unlinked'))
      writeFileSync(join(source,file),input+'-2')
    }
    if (n === 3) {
      renameSync(source,source+'-original')
      mkdirSync(source)
      writeFileSync(join(source,file),'用户自建目录')
    }
  })
  const ids:string[] = []
  try {
    for (let i=1; i<=8; i++) {
      const task = await run((id, round) => {
        if (round !== 4) return
        const source = integrationHead(h.store,id)!.sources[0]!
        writeFileSync(join(loadWorkspace(h.store,source.id).directory, file), late)
      })
      const c = integrationHead(h.store,task.id)!
      const source = c.sources[0]!, w = loadWorkspace(h.store,source.id)
      expect(c.state).toBe('published')
      expect(w.sealed).toBe(source.seal)
      expect(workspaceDigest(w.inventory!)).toBe(source.seal)
      if (i <= 3) {
        expect(w.state).toBe('uncertain')
        const retained = h.engine.taskGroup(task.id,task.owner).workspace_retention
        expect(retained?.[0]?.id).toBe(w.id)
        if (i <= 2) {
          expect(retained?.[0]?.paths).toEqual([file])
          expect(workspaceDigest(workspaceManifest(w.directory, true, w))).not.toBe(w.sealed)
        }
      }
      if (i <= 4) ids.push(w.id)
      if (i === 4 || i === 8) await reopen()
    }
    for (const [n,id] of ids.entries()) {
      const w=loadWorkspace(h.store,id)
      expect(w.state).toBe('uncertain')
      expect(() => recycleWorkspace(h.store,id)).toThrow()
      expect(readFileSync(join(w.directory,file),'utf8')).toBe([late,input+'-2','用户自建目录',late][n])
    }
  } finally { await h.close() }
}, 900_000)

it('WS-02 J35 J37 preserves an active answer, pending actions and a late edit in a report-only tree', async () => {
  const { h, run, reopen } = fixture()
  try {
    const task = await run(id => {
      const survey = listWorkspaces(h.store).find(w=>w.taskId===id && w.attempt?.reportHash)!
      referenceWorkspace(h.store,survey.id,'peer:question',true)
    })
    const survey = listWorkspaces(h.store).find(w=>w.taskId===task.id && w.attempt?.reportHash)!
    expect(h.engine.taskGroup(task.id,task.owner).workspace_retention).toContainEqual(
      expect.objectContaining({id:survey.id,reason:expect.stringContaining('答疑')}))
    await reopen()
    for (let n=0;n<3;n++) await run()
    expect(existsSync(survey.directory)).toBe(true)
    expect(() => recycleWorkspace(h.store,survey.id)).toThrow()
    h.store.set('native-peer-pending:'+survey.key,{ state:'unknown' })
    referenceWorkspace(h.store,survey.id,'peer:question',false)
    expect(() => recycleWorkspace(h.store,survey.id)).toThrow()
    h.store.delete('native-peer-pending:'+survey.key)
    writeFileSync(join(survey.directory,'input.txt'),'私有批注')
    expect(() => recycleWorkspace(h.store,survey.id)).toThrow()
    await reopen()
    expect(loadWorkspace(h.store,survey.id).retention?.paths).toEqual(['input.txt'])
    expect(readFileSync(join(survey.directory,'input.txt'),'utf8')).toBe('私有批注')
  } finally { await h.close() }
}, 600_000)

it.each(['failed','unknown','cancelled'] as const)('WS-02 J35 J37 preserves %s survey before any integration exists', async mode => {
  let id = ''
  const h = deliveryHost({run:async (role, body, schema, signal, settings, session) => {
    expect(role).toBe('researcher')
    const thread_id = crypto.randomUUID()
    session!.event('session.started',{thread_id})
    if (mode === 'unknown') throw new NativeExitUnconfirmed()
    if (mode === 'cancelled') h.engine.stopTaskGroup(id, { expected_version:h.store.cluster.groups.get(id)!.version }, deliveryIdentity())
    return {thread_id,turn_id:crypto.randomUUID(),output:{state:'failed',summary:'调研未完成'}}
  }},undefined,true)
  try {
    writeFileSync(join(h.directory,'input.txt'),input)
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['input.txt'])
    id = h.prepare(steps).task.id
    h.effects.start()
    await h.effects.idle()
    await h.reopen()
    recoverIntegrations(h.store)
    const detail = h.engine.taskGroup(id,'local-owner')
    expect(detail.integration).toBeUndefined()
    expect(detail.workspace_retention).toHaveLength(1)
    const survey = loadWorkspace(h.store,detail.workspace_retention![0]!.id)
    expect(['uncertain','stopped']).toContain(survey.state)
    expect(() => recycleWorkspace(h.store,survey.id)).toThrow()
    expect(readFileSync(join(survey.directory,'input.txt'),'utf8')).toBe(input)
    expect(hasUnresolvedResources(h.store.db)).toBe(true)
  } finally { await h.close() }
}, 30000)

it('WS-03 W37 will not collect a source from an unbound historical seal', async () => {
  const { h, run, reopen } = fixture()
  try {
    const task = await run(id => {
      const source = integrationHead(h.store,id)!.sources[0]!
      referenceWorkspace(h.store,source.id,'review',true)
    }), source = integrationHead(h.store,task.id)!.sources[0]!
    const w = loadWorkspace(h.store,source.id)
    expect(w.adoptedBy).toBeTruthy()
    writeFileSync(join(w.directory,file),'审查时的晚到修改')
    delete w.adoptedBy
    delete w.inventory
    w.sealed = workspaceDigest(workspaceManifest(w.directory, true, w))
    h.store.set('workspace:'+w.id,w)
    referenceWorkspace(h.store,w.id,'review',false)
    await reopen()
    expect(() => recycleWorkspace(h.store,w.id)).toThrow()
    expect(loadWorkspace(h.store,w.id).retention?.reason).toBe('unverified')
    expect(readFileSync(join(w.directory,file),'utf8')).toBe('审查时的晚到修改')
    expect(readFileSync(join(h.directory,file),'utf8')).toBe(input+'-1')
  } finally { await h.close() }
}, 180_000)
