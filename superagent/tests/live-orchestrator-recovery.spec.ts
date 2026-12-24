import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

// Opt in with LIVE_RECOVERY_PORT and LIVE_RECOVERY_MODEL for a local OpenAI-compatible /v1 server.
// Only the interrupted worker is simulated. The master and planner receive production prompts and schemas.
const port = process.env.LIVE_RECOVERY_PORT, model = process.env.LIVE_RECOVERY_MODEL
it.skipIf(!port || !model).each(['disconnect', 'quota', 'inspect', 'meeting'] as const)('local model handles %s without follow-up', async scenario => {
  expect(port).toMatch(/^\d{1,5}$/)
  expect(Number(port)).toBeGreaterThan(0)
  expect(Number(port)).toBeLessThanOrEqual(65535)
  const field = 'metric_' + crypto.randomUUID().slice(0, 8)
  const evidence = `校验失败。缺失的字段名为 ${field}。\n`
  const attempts: (string | undefined)[] = []
  const h = deliveryHost({ async run(_, _input, _schema, _signal, _config, session) {
    attempts.push(session!.resumed_thread)
    session!.event('session.started', { thread_id: 'synthetic-worker' })
    if (scenario === 'quota') throw new Error('AGY 个人额度已耗尽 (quota)')
    if (scenario === 'disconnect' && attempts.length === 1) throw new Error('AGY 网络连接中断（上游返回网络错误），本轮未完成。')
    if (scenario === 'inspect') throw new Error('工作项输入校验未通过，具体缺失字段仅记录于项目根目录 validation.txt。')
    const output = { state: 'ready', summary: '已核对输入，校验通过。' }
    return { output, thread_id: 'synthetic-worker', turn_id: crypto.randomUUID() }
  } }, { path: process.execPath, model: 'synthetic-worker' })
  const noKeys = vi.spyOn(ClusterSettings.prototype, 'providerKey').mockReturnValue(undefined)
  const calls = vi.spyOn(ProviderReasoner.prototype, 'run')
  const deny = { async run(): Promise<never> { throw new Error('Unexpected CLI fallback') } }
  const controller = new Orchestrator(h.store, h.engine, deny, deny, h.effects, undefined, h.dispatcher)
  try {
    const local = h.settings.createLocalRuntime({ label: '验收模型', path: `http://127.0.0.1:${port}/v1`, model }, deliveryIdentity())
    for (const { id, version, ...profile } of h.settings.read().agents) {
      if (id === 'orchestrator' || id === 'planner')
        h.settings.saveAgent(id, { ...profile, runtime: local.id, model, expected_version: version }, deliveryIdentity())
    }
    if (scenario === 'meeting') {
      // No working directory or network tools. Both speakers use the same local model in distinct roles.
      const project = h.store.cluster.projects.get('delivery-project')!
      h.store.cluster.projects.save({ ...project, working_directory: undefined })
      const meeting = controller.meetings.start({ project_id: project.id, network_access: false, budget: 2,
        text: '请总控和规划共同讨论一项合成材料研究。已有 120 组室温拉伸数据，同成分多条记录。用机器学习优化强度和延伸率，比较分组验证和随机验证，安排建模、优化、独立验收及三分钟汇报。只讨论方案。' }, deliveryIdentity())
      h.effects.start()
      await h.effects.idle('meeting')
      const room = controller.meetings.get(meeting.id, project.owner)
      console.info('Local meeting', room.entries.map(e => [e.author, e.participation, e.next]))
      expect(room.entries.map(e => e.author), room.error ?? room.entries[1]?.text).toEqual(['user', 'orchestrator', 'planner'])
      expect(calls.mock.calls.map(([role]) => role)).toEqual(['orchestrator', 'planner'])
      expect(attempts).toEqual([])
      return
    }
    if (scenario === 'inspect') writeFileSync(join(h.directory, 'validation.txt'), evidence)
    const start = h.prepare([{ id: 'check', title: '校验输入', role: 'executor', depends_on: [],
      acceptance: '核实校验结果，若输入缺字段，在汇报中逐字列出实际缺失的字段名。' }])
    h.effects.start()
    await h.effects.idle()
    const end = h.engine.taskGroup(start.task.id, 'local-owner')
    const events = h.store.cluster.events.list(0, start.task.id, 10000)
    const reports = calls.mock.calls.filter(([role, , , , config]) => role === 'orchestrator' && config?.prompt_purpose === 'result')
      .map(([, input]) => JSON.parse(input))
    console.info('Local recovery', scenario, reports[0]?.available_controls, reports[0]?.recovery?.error_class,
      reports[0]?.project_files_available, reports.map(ctx => ctx.inspection_results?.length ?? 0), end.task.stage)
    expect(reports.length).toBeGreaterThan(0)
    expect(events.filter(e => e.type === 'orchestrator.notice_failed')).toEqual([])
    expect(events.some(e => e.type === 'orchestrator.message')).toBe(true)
    const resume = scenario === 'disconnect'
    expect(reports[0].available_controls.includes('resume_stalled')).toBe(resume)
    expect(events.filter(e => e.type === 'execution.auto_resumed'), end.task.reply).toHaveLength(resume ? 1 : 0)
    expect(events.some(e => e.type === 'orchestrator.message' && e.data.action === 'resume_stalled')).toBe(resume)
    expect(attempts).toEqual(resume ? [undefined, 'synthetic-worker'] : [undefined])
    expect(end.task.stage).toBe(resume ? 'completed' : 'waiting_input')
    if (scenario === 'quota') expect(end.task.reply).toMatch(/额度|配额|quota/i)
    if (scenario === 'inspect') {
      expect(reports.some(ctx => ctx.inspection_results?.some(
        (r: { request: { action: string }; result: unknown }) => r.request.action === 'project_read' && JSON.stringify(r.result).includes(field))), end.task.reply).toBe(true)
      expect(end.task.reply).toContain(field)
      expect(readFileSync(join(h.directory, 'validation.txt'), 'utf8')).toBe(evidence)
    }
  } finally {
    controller.close()
    await h.close()
    calls.mockRestore()
    noKeys.mockRestore()
  }
}, 240000)
