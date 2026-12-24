import { GuidanceInbox } from '../src/executor/adapters/guidance-inbox.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner, SteeringDelivery } from '../src/executor/adapters/codex-reasoner.ts'

describe('meeting room steering', () => {
  let host: ReturnType<typeof clusterHost> | undefined
  afterEach(async () => {
    if (host) {
      await host.orchestrator.closeAndDrain()
      host.close()
      host = undefined
    }
  })

  const project_id = 'fixture-project'
  const owner = 'local-owner'
  const post = (path: string, body: unknown, key: string = crypto.randomUUID()) =>
    host!.request('POST', path, body, { 'idempotency-key': key })
  const get = (id: string) => host!.orchestrator.meetings.get(id, owner)
  async function waitState(id: string, state: string) {
    await vi.waitFor(() => expect(get(id).state).toBe(state))
    return get(id)
  }

  it.each(['failure', 'restart', 'pause'])('keeps accepted steering and files after %s without delivering them twice', async interruption => {
    let release!: () => void
    const delivered: string[] = [], contexts: string[] = []
    host = clusterHost({ supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run: async (_role, input, _schema, signal, _config, _session, observe) => {
        contexts.push(input)
        if (contexts.length === 1) {
          observe?.({ thread_id: 'failed-room', turn_id: 'first', delivery: 'native', steer: async text => {
            delivered.push(text)
            return { state: 'delivered', code: 'native_accepted', message: '已接收' }
          } })
          await new Promise<void>(resolve => { release = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
          throw new Error('model disconnected')
        }
        return { thread_id: 'retried', turn_id: 'retry', output: { response: { text: '已保留单位', next: 'done', draft: '' }, attachment_notes: [] } }
      } })
    const upload = await post('attachments', { name: 'units.txt', data: Buffer.from('units').toString('base64') })
    const { body: { id } } = await post('meetings', { project_id, text: '核对图表' })
    await vi.waitFor(() => expect(get(id).guidance?.targets.some(t => t.available)).toBe(true))
    await post('meetings/' + id, { action: 'send', expected_version: get(id).version, text: '请保留单位 MPa', attachment_ids: [upload.body.id] })
    await vi.waitFor(() => expect(get(id).queued_messages?.[0]?.steering?.state).toBe('delivered'))
    if (interruption === 'restart') {
      // Simulate a host exit after the receipt was committed but before the queue was updated.
      const row = get(id).queued_messages![0]!
      host.store.set('meeting-queued:' + id + ':' + row.id, { ...row, state: 'steering', steering: undefined })
      host.orchestrator.meetings.recover()
    } else if (interruption === 'pause') {
      await post('meetings/' + id, { action: 'pause', expected_version: get(id).version })
    }
    release()
    const paused = await waitState(id, 'paused')
    expect(paused.end_reason).toBe(interruption === 'pause' ? 'paused_by_user' : 'turn_failed')
    expect(paused.entries.at(-1)).toMatchObject({ author: 'user', text: '请保留单位 MPa', files: ['units.txt'], steering: { state: 'delivered' } })
    expect(paused.attachment_ids).toEqual([upload.body.id])
    expect(paused.queued_messages).toBeUndefined()
    host.orchestrator.meetings.recover()
    await post('meetings/' + id, { action: 'continue', expected_version: paused.version })
    const done = await waitState(id, 'idle')
    expect(done.entries.filter(entry => entry.text === '请保留单位 MPa')).toHaveLength(1)
    expect(contexts[1]).toContain('请保留单位 MPa')
    expect(delivered).toHaveLength(1)
  })

  it('auto-steers into the active speaker turn without aborting and folds receipt + attachments into entries', async () => {
    const steered: { role: string; text: string }[] = []
    const seenAttachments: string[][] = []
    let release!: () => void
    let callCount = 0
    const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, signal, config, _session, observe) => {
      callCount++
      seenAttachments.push((config?.attachments ?? []).map(file => file.name))
      const thread = config?.text_session?.id ?? `th-${role}`
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:${callCount}`,
        delivery: 'native',
        steer: async text => {
          steered.push({ role, text })
          return { state: 'delivered', code: 'native_accepted', message: '原生运行时已接收。' }
        },
      })
      if (callCount === 1) {
        await new Promise<void>(r => {
          release = r
          signal.addEventListener('abort', () => r(), { once: true })
        })
        expect(signal.aborted).toBe(false)
      }
      observe?.(undefined)
      return { thread_id: thread, turn_id: `${thread}:${callCount}`, output: { response: { text: '已结合补充要求完成方案', next: 'ready', draft: '含补充约束的方案' }, attachment_notes: [] } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run,
    })
    const chat = host.orchestrator.conversations.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
    const reference = await post('attachments', { name: 'reference.txt', data: Buffer.from('prior context').toString('base64') })
    const upload = await post('attachments', { name: 'extra.txt', data: Buffer.from('extra context').toString('base64') })
    const started = await post('meetings', { project_id, conversation_id: chat.id, text: '制定发布方案' })
    const id = started.body.id
    await vi.waitFor(() => expect(get(id).guidance?.targets.some(t => t.available && t.agent_id === 'orchestrator')).toBe(true))

    // Reference an attachment bound to the same chat after this speaker's turn began.
    host.store.cluster.attachments.bind([reference.body.id], chat.id, owner)
    const versionBefore = get(id).version
    const sent = await post(`meetings/${id}`, {
      action: 'send',
      expected_version: versionBefore,
      text: '请加上灰度放量步骤',
      reference_attachment_ids: [reference.body.id],
      attachment_ids: [upload.body.id, reference.body.id],
    })
    expect(sent.status).toBe(200)
    expect(get(id).version).toBe(versionBefore)

    await vi.waitFor(() => expect(steered).toHaveLength(1))
    expect(steered[0]!.role).toBe('orchestrator')
    expect(steered[0]!.text).toContain('请加上灰度放量步骤')
    expect(steered[0]!.text).toContain('extra.txt')
    expect(run.mock.calls[0]![3].aborted).toBe(false)

    // Live view shows steered item with receipt before turn finishes
    await vi.waitFor(() => expect(get(id).queued_messages?.[0]?.state).toBe('steered'))
    expect(get(id).queued_messages?.[0]?.steering?.state).toBe('delivered')
    expect(get(id).queued_messages?.[0]?.files).toEqual(['reference.txt', 'extra.txt'])

    release()
    const done = await waitState(id, 'ready')
    expect(seenAttachments).toEqual([[], ['reference.txt', 'extra.txt']])
    expect(done.queued_messages).toBeUndefined()
    expect(done.attachment_ids).toContain(upload.body.id)
    expect(done.entries.map(e => [e.author, e.text])).toEqual([
      ['user', '制定发布方案'],
      ['user', '请加上灰度放量步骤'],
      ['orchestrator', '已结合补充要求完成方案'],
    ])
    expect(done.entries[1]?.steering?.state).toBe('delivered')
    expect(done.entries[1]?.files).toEqual(['reference.txt', 'extra.txt'])
    expect(done.entries[1]?.attachment_ids).toEqual([reference.body.id, upload.body.id])
  })

  it('queues @planner while orchestrator is speaking without aborting, then hands off to planner', async () => {
    const steered: string[] = []
    const calls: string[] = []
    let releaseFirst!: () => void
    const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, config, _session, observe) => {
      calls.push(role)
      const thread = config?.text_session?.id ?? `th-${role}`
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:${calls.length}`,
        delivery: 'native',
        steer: async text => {
          steered.push(`${role}:${text}`)
          return { state: 'delivered', code: 'native_accepted', message: '已接收' }
        },
      })
      if (calls.length === 1) {
        await new Promise<void>(r => { releaseFirst = r })
        observe?.(undefined)
        return { thread_id: thread, turn_id: `${thread}:1`, output: { text: '总控初稿', next: 'ready', draft: '总控草稿' } }
      }
      observe?.(undefined)
      return { thread_id: thread, turn_id: `${thread}:2`, output: { text: '规划按点名补充', next: 'ready', draft: '规划修订草稿' } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run,
    })

    const { body } = await post('meetings', { project_id, text: '先出个方案' })
    await vi.waitFor(() => expect(get(body.id).guidance?.targets.some(t => t.available && t.agent_id === 'orchestrator')).toBe(true))

    await post(`meetings/${body.id}`, { action: 'send', expected_version: get(body.id).version, text: '@规划 评估迁移风险' })
    // Must stay queued for planner, not steer or abort orchestrator
    expect(steered).toEqual([])
    expect(run.mock.calls[0]![3].aborted).toBe(false)
    expect(get(body.id).queued_messages?.[0]).toMatchObject({ state: 'queued', addressed: 'planner', text: '@规划 评估迁移风险' })
    const queued = get(body.id).queued_messages![0]!
    const target = get(body.id).guidance!.targets.find(t => t.available && t.agent_id === 'orchestrator')!
    await expect(host.orchestrator.meetings.steer(body.id, queued.id, { target_id: target.id },
      { actor: 'local-owner', idempotency_key: crypto.randomUUID() })).rejects.toThrow('指定另一位发言人')
    expect(get(body.id).queued_messages![0]!.state).toBe('queued')

    releaseFirst()
    const final = await waitState(body.id, 'ready')
    expect(calls).toEqual(['orchestrator', 'planner'])
    expect(steered).toEqual([])
    expect(final.draft).toBe('规划修订草稿')
    expect(final.entries.map(e => [e.author, e.text])).toEqual([
      ['user', '先出个方案'],
      ['orchestrator', '总控初稿'],
      ['user', '@规划 评估迁移风险'],
      ['planner', '规划按点名补充'],
    ])
  })

  it('steers @总控 @规划 into active speaker and still schedules the peer afterward', async () => {
    const calls: string[] = []
    const steered: string[] = []
    let releaseFirst!: () => void
    const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, config, _session, observe) => {
      calls.push(role)
      const thread = config?.text_session?.id ?? `th-${role}`
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:${calls.length}`,
        delivery: 'native',
        steer: async text => {
          steered.push(`${role}:${text}`)
          return { state: 'delivered', code: 'native_accepted', message: '已接收' }
        },
      })
      if (calls.length === 1) {
        await new Promise<void>(r => { releaseFirst = r })
        observe?.(undefined)
        return { thread_id: thread, turn_id: `${thread}:1`, output: { text: '总控回应双人问题', next: 'ready', draft: '草稿 v1' } }
      }
      observe?.(undefined)
      return { thread_id: thread, turn_id: `${thread}:2`, output: { text: '规划补充意见', next: 'ready', draft: '草稿 v2' } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run,
    })

    const { body } = await post('meetings', { project_id, text: '聊聊架构', budget: 2 })
    await vi.waitFor(() => expect(get(body.id).guidance?.targets.some(t => t.available)).toBe(true))

    await post(`meetings/${body.id}`, { action: 'send', expected_version: get(body.id).version, text: '@总控 @规划 各自给出数据库选型建议' })
    await vi.waitFor(() => expect(steered).toHaveLength(1))
    expect(steered[0]).toContain('orchestrator:@总控 @规划')

    releaseFirst()
    const final = await waitState(body.id, 'ready')
    expect(calls).toEqual(['orchestrator', 'planner'])
    expect(final.draft).toBe('草稿 v2')
  })

  it('supports delivery=queue, manual withdraw, and manual steer via API', async () => {
    const steered: string[] = []
    let release!: () => void
    const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, config, _session, observe) => {
      const thread = config?.text_session?.id ?? `th-${role}`
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:1`,
        delivery: 'native',
        steer: async text => {
          steered.push(text)
          return { state: 'delivered', code: 'native_accepted', message: '已接收' }
        },
      })
      await new Promise<void>(r => { release = r })
      observe?.(undefined)
      return { thread_id: thread, turn_id: `${thread}:1`, output: { text: '完成', next: 'done', draft: '' } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run,
    })

    const { body } = await post('meetings', { project_id, text: '初始问题' })
    await vi.waitFor(() => expect(get(body.id).guidance?.targets.some(t => t.available)).toBe(true))
    const targetId = get(body.id).guidance!.targets[0]!.id

    await post(`meetings/${body.id}`, { action: 'send', expected_version: get(body.id).version, text: '待删除消息', delivery: 'queue' })
    await post(`meetings/${body.id}`, { action: 'send', expected_version: get(body.id).version, text: '手动引导消息', delivery: 'queue' })
    expect(steered).toEqual([])
    const queued = get(body.id).queued_messages!
    expect(queued).toHaveLength(2)

    const withdrawn = await post(`meetings/${body.id}/messages/${queued[0]!.id}/withdraw`, {})
    expect(withdrawn.status).toBe(200)
    expect(withdrawn.body.state).toBe('withdrawn')

    const manual = await post(`meetings/${body.id}/messages/${queued[1]!.id}/steer`, { target_id: targetId }, 'manual-key')
    expect(manual.status).toBe(200)
    expect(manual.body.state).toBe('steered')
    expect(steered).toEqual(['手动引导消息'])

    // Idempotent retry returns the same result without re-delivering
    const retry = await post(`meetings/${body.id}/messages/${queued[1]!.id}/steer`, { target_id: targetId }, 'manual-key')
    expect(retry.status).toBe(200)
    expect(steered).toEqual(['手动引导消息'])

    release()
    const done = await waitState(body.id, 'idle')
    expect(done.entries.map(e => e.text)).toEqual(['初始问题', '手动引导消息', '完成'])
    const interrupted = { ...queued[0]!, state: 'steering', steering_key: 'pending' }
    host.store.set('meeting-queued:' + body.id + ':' + interrupted.id, interrupted)
    host.orchestrator.meetings.recover()
    expect(get(body.id).queued_messages?.[0]).toMatchObject({ state: 'unknown' })
    expect(steered).toEqual(['手动引导消息'])
  })

  it('persists non-native intermediate assistant_messages and requeues unanswered non-native steers', async () => {
    let releaseFirst!: () => void
    let steeredInputId: string | undefined
    let shouldEmitIntermediate = true
    let callCount = 0
    const run = vi.fn<Reasoner['run']>(async (role, input, _schema, signal, config, _session, observe) => {
      callCount++
      const parsed = JSON.parse(input)
      const thread = config?.text_session?.id ?? `th-${role}`
      if (parsed.visible_message_results?.length) {
        return { thread_id: thread, turn_id: `${thread}:final`, output: { response: { text: '主讨论已完成', next: 'done', draft: '' } } }
      }
      if (callCount === 1) {
        observe?.({
          thread_id: thread,
          turn_id: `${thread}:1`,
          delivery: 'next_step',
          steer: async text => {
            steeredInputId = /\[AGENTS input_id=([^;\]]+)/.exec(text)?.[1]
            return { state: 'delivered', code: 'runtime_accepted', message: '已接收' }
          },
        })
        await new Promise<void>(r => {
          releaseFirst = r
          signal.addEventListener('abort', () => r(), { once: true })
        })
        observe?.(undefined)
        if (shouldEmitIntermediate && steeredInputId) {
          return {
            thread_id: thread,
            turn_id: `${thread}:mid`,
            output: {
              response: {
                action: 'emit_user_message',
                id: 'short-1',
                reply_to_input_id: steeredInputId,
                text: '收到插话，先简短答复：支持平滑升级。',
                completes_input: true,
              },
            },
          }
        }
        return { thread_id: thread, turn_id: `${thread}:1`, output: { response: { text: '原轮次结束未答复插话', next: 'done', draft: '' } } }
      }
      return { thread_id: thread, turn_id: `${thread}:${callCount}`, output: { response: { text: '补跑答复：已处理未答复插话', next: 'done', draft: '' } } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'next_step', intermediate: 'explicit', attribution: 'explicit', streaming: false },
      run,
    })

    // Case A: intermediate reply answers the steered input -> no requeue, assistant_messages preserved
    const r1 = await post('meetings', { project_id, text: '讨论升级策略' })
    await vi.waitFor(() => expect(get(r1.body.id).guidance?.targets.some(t => t.available)).toBe(true))
    await post(`meetings/${r1.body.id}`, { action: 'send', expected_version: get(r1.body.id).version, text: '支持平滑升级吗？' })
    await vi.waitFor(() => expect(steeredInputId).toBeTruthy())
    releaseFirst()
    const m1 = await waitState(r1.body.id, 'idle')
    expect(m1.entries.map(e => e.text)).toEqual(['讨论升级策略', '支持平滑升级吗？', '主讨论已完成'])
    expect(m1.entries[1]?.assistant_messages?.[0]?.text).toBe('收到插话，先简短答复：支持平滑升级。')

    // Case B: non-native steer ends without answer -> automatically requeues and runs follow-up turn
    shouldEmitIntermediate = false
    steeredInputId = undefined
    callCount = 0
    const r2 = await post('meetings', { project_id, text: '讨论备份策略' })
    await vi.waitFor(() => expect(get(r2.body.id).guidance?.targets.some(t => t.available)).toBe(true))
    await post(`meetings/${r2.body.id}`, { action: 'send', expected_version: get(r2.body.id).version, text: '需要异地容灾' })
    await vi.waitFor(() => expect(steeredInputId).toBeTruthy())
    releaseFirst()
    const m2 = await waitState(r2.body.id, 'idle')
    expect(m2.entries.map(e => e.text)).toEqual(['讨论备份策略', '原轮次结束未答复插话', '需要异地容灾', '补跑答复：已处理未答复插话'])
  })

  it('restores a deferred refusal to the meeting queue and accepts withdrawal', async () => {
    const inbox = new GuidanceInbox()
    let release!: () => void
    host = clusterHost({ supportsSteering: true, run: async (_role, _input, _schema, _signal, _config, _session, observe) => {
      observe?.({ thread_id: 'room', turn_id: 'turn', steer: async text => inbox.enqueue(text) })
      await new Promise<void>(resolve => { release = resolve })
      return { thread_id: 'room', turn_id: 'turn', output: { text: '完成', next: 'done', draft: '' } }
    } })
    const { body } = await post('meetings', { project_id, text: '开始' })
    await vi.waitFor(() => expect(get(body.id).guidance?.targets.some(t => t.available)).toBe(true))
    const row = () => get(body.id).queued_messages?.[0]
    await post('meetings/' + body.id, { action: 'send', expected_version: get(body.id).version, text: '补充', delivery: 'auto' })
    await vi.waitFor(() => expect(row()?.steering?.state).toBe('queued'))
    inbox.close()
    await vi.waitFor(() => expect(row()).toMatchObject({ state: 'queued', steering: { state: 'rejected' } }))
    expect((await post('meetings/' + body.id + '/messages/' + row()!.id + '/withdraw', {})).body.state).toBe('withdrawn')
    release()
    expect((await waitState(body.id, 'idle')).entries.map(entry => entry.text)).toEqual(['开始', '完成'])
  })

  it('requeues on rejected steering, keeps unknown without resending, and blocks steering during meeting_test approval', { timeout: 10000 }, async () => {
    let mode: 'reject' | 'unknown' = 'reject'
    let release!: () => void
    let calls = 0
    const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, config, _session, observe) => {
      calls++
      const thread = config?.text_session?.id ?? `th-${role}`
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:${calls}`,
        delivery: 'native',
        steer: async (): Promise<SteeringDelivery> => mode === 'reject'
          ? { state: 'rejected', code: 'turn_ended', message: '目标轮次刚结束。' }
          : { state: 'unknown', code: 'receipt_lost', message: '未收到确认。' },
      })
      if (calls === 1 || mode === 'unknown') {
        await new Promise<void>(r => { release = r })
      }
      observe?.(undefined)
      return { thread_id: thread, turn_id: `${thread}:${calls}`, output: { text: `回复#${calls}`, next: 'done', draft: '' } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run,
    })

    // 1) Rejected steer rolls back to queued and executes on next turn
    const r1 = await post('meetings', { project_id, text: '第一问' })
    await vi.waitFor(() => expect(get(r1.body.id).guidance?.targets.some(t => t.available)).toBe(true))
    await post(`meetings/${r1.body.id}`, { action: 'send', expected_version: get(r1.body.id).version, text: '被拒绝的插话' })
    await vi.waitFor(() => expect(get(r1.body.id).queued_messages?.[0]?.state).toBe('queued'))
    release()
    const m1 = await waitState(r1.body.id, 'idle')
    expect(m1.entries.map(e => e.text)).toEqual(['第一问', '回复#1', '被拒绝的插话', '回复#2'])

    // 2) Unknown steer never auto-resends
    mode = 'unknown'
    const r2 = await post('meetings', { project_id, text: '第二问' })
    await vi.waitFor(() => expect(get(r2.body.id).guidance?.targets.some(t => t.available)).toBe(true))
    await post(`meetings/${r2.body.id}`, { action: 'send', expected_version: get(r2.body.id).version, text: '结果未知的插话' })
    await vi.waitFor(() => expect(get(r2.body.id).queued_messages?.[0]).toMatchObject({ state: 'unknown', steering: { state: 'unknown' } }))
    release()
    const m2 = await waitState(r2.body.id, 'idle')
    expect(m2.entries.map(e => e.text)).toEqual(['第二问', '回复#3'])
    expect(m2.queued_messages?.[0]).toMatchObject({ state: 'unknown', text: '结果未知的插话' })

    // 3) During meeting_test pending approval, new send stays queued and manual steer returns 409
    await host.orchestrator.closeAndDrain()
    host.close()
    const checkRun = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, config, _session, observe) => {
      const ctx = JSON.parse(input)
      const thread = config?.text_session?.id ?? `th-${role}`
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:check`,
        delivery: 'native',
        steer: async () => ({ state: 'delivered', code: 'native_accepted', message: '已接收' }),
      })
      if (!ctx.inspection_results?.length && ctx.transcript.length === 1) {
        return { thread_id: thread, turn_id: `${thread}:check`, output: { response: { action: 'meeting_test', command: 'node --version', description: '检查版本' } } }
      }
      observe?.(undefined)
      return { thread_id: thread, turn_id: `${thread}:done`, output: { response: { text: ctx.transcript.length > 1 ? '已处理测试期间排队的插话' : '测试已拒绝', next: 'done', draft: '' } } }
    })
    host = clusterHost({
      supportsSteering: true,
      capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
      run: checkRun,
    })
    const project = host.store.cluster.projects.get(project_id)!
    host.store.cluster.projects.save({ ...project, working_directory: resolve('tests') })

    const r3 = await post('meetings', { project_id, text: '先跑测试' })
    expect(r3.status).toBeGreaterThanOrEqual(200)
    expect(r3.status).toBeLessThan(300)
    const capability = get(r3.body.id).capabilities?.meeting_test
    expect(capability?.available, capability?.reason).toBe(true)
    await vi.waitFor(() => expect(get(r3.body.id).check?.state).toBe('pending'), { timeout: 4000 })
    await post(`meetings/${r3.body.id}`, { action: 'send', expected_version: get(r3.body.id).version, text: '测试审批期间的插话' })
    const q = get(r3.body.id).queued_messages!
    expect(q).toHaveLength(1)
    expect(q[0]!.state).toBe('queued')
    const blockedSteer = await post(`meetings/${r3.body.id}/messages/${q[0]!.id}/steer`, { target_id: 'any-target' })
    expect(blockedSteer.status).toBe(409)
    expect(blockedSteer.body.code).toBe('meeting_check_active')

    await post(`meetings/${r3.body.id}`, {
      action: 'decide_test',
      expected_version: get(r3.body.id).version,
      request_id: get(r3.body.id).check!.id,
      decision: 'reject',
    })
    const m3 = await waitState(r3.body.id, 'idle')
    expect(m3.entries.map(e => e.text)).toEqual(['先跑测试', '测试已拒绝', '测试审批期间的插话', '已处理测试期间排队的插话'])
  })
})
