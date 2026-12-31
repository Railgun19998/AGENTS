import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createProgressBroadcast, progressReasoner, reportAssistantText, reportProgress, type ProgressBroadcast } from '../src/cluster/progress-broadcast.ts'
import { CodexReasoner, codexProgress, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli, claudeProgress } from '../src/executor/adapters/cli-native.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { steeringHost, identity } from './fixtures/steering.ts'
import { MASTER_PLAN_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { QQBridge } from '../src/cluster/qq-bridge.ts'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); for (const close of cleanup.splice(0).reverse()) await close() })
function directory() {
  const base = resolve('.cache/progress-tests'); mkdirSync(base, { recursive: true })
  const path = mkdtempSync(join(base, 'run-'))
  cleanup.push(() => rmSync(path, { recursive: true, force: true })); return path
}
function configuration(runtime: 'codex_app_server' | 'antigravity_cli' | 'claude_cli' = 'codex_app_server'): ReasoningConfiguration {
  return { runtime: { version: 0, path: process.execPath, model: '', api_key_env: '' },
    agent: { id: 'executor', name: '实现', description: '', role: 'executor', runtime, model: '', enabled: true,
      version: 0, agent_md: '', skills: [], prompts: [] } }
}
const schema = { type: 'object', properties: { state: { type: 'string' }, summary: { type: 'string' } }, required: ['state', 'summary'], additionalProperties: false }

describe('display-only progress boundary', () => {
  it.each(['provider_api', 'local_api_ollama', 'codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'] as const)(
    'keeps a complete %s text-channel preamble outside the diagnostic transcript', runtime => {
      const rows: ProgressBroadcast[] = [], stream = createProgressBroadcast(row => rows.push(row))
      const config = configuration()
      config.agent.runtime = runtime
      config.output_mode = 'text'
      config.on_progress = stream.push
      reportAssistantText(config, false, '我会检查证据。', 'thread', 'message')
      expect(rows).toMatchObject([{ text: '我会检查证据。', kind: 'progress', assistant_text: true, state: 'completed' }])
      stream.close()
    })
  it('keeps identified messages distinct across interleaved deltas, repeated completions and equal text', () => {
    const rows: ProgressBroadcast[] = [], stream = createProgressBroadcast(row => rows.push(row))
    const send = (message_id: string, text: string, state: 'streaming' | 'completed') =>
      stream.push({ kind: 'progress', thread_id: 'thread', message_id, text, state })
    send('a', '甲', 'streaming'); send('b', '乙', 'streaming')
    send('a', '完成', 'completed'); send('b', '完成', 'completed')
    const config = { ...configuration('antigravity_cli'), on_progress: stream.push }
    for (const [thread, id] of [['t', 'a'], ['t', 'a'], ['t', 'b'], ['t2', 'a']] as const)
      reportAssistantText(config, false, '同文', thread, id)
    stream.close()
    expect(rows.map(item => [item.message_id, item.text])).toEqual([['a', '甲完成'], ['b', '乙完成'], ['a', '同文'], ['b', '同文'], ['a', '同文']])
  })
  it('keeps full assistant prose, fenced examples and formatting separate from private protocol and process limits', () => {
    const rows: ProgressBroadcast[] = [], stream = createProgressBroadcast(row => rows.push(row), { secrets: ['sensitive-marker'] })
    const config = { ...configuration('antigravity_cli'), on_progress: stream.push }
    stream.push({ kind: 'progress', text: 'x '.repeat(24000) })
    const example = '    code\n\n```json\n{ "action": "resume" }\n```\n' + '文'.repeat(8400) + '\n'
    reportAssistantText(config, false, example, 'thread', 'example')
    reportAssistantText(config, true, '收到 sensitive-marker', 'thread', 'ask')
    for (const text of ['{"tool_calls":[{"function":{"arguments":"private_args"}}]}', '{"response":{"reply":"private_reply"}}',
      '{"reasoning":"private_thought"}', '<agents-message>{"action":"emit_user_message"}</agents-message>'])
      reportAssistantText(config, true, text, 'thread', 'private')
    stream.close()
    expect(rows.map(item => item.message_id)).toEqual([null, 'example', 'ask'])
    expect(rows[1]).toMatchObject({ text: example, truncated: false })
    expect(rows[2]!.text).toBe('收到 [REDACTED]')
    expect(JSON.stringify(rows)).not.toMatch(/private_|sensitive-marker/)
  })
  it('protects an explicit legacy channel from raw envelopes and keeps all independent text replies outside progress limits', () => {
    const rows: ProgressBroadcast[] = [], stream = createProgressBroadcast(row => rows.push(row))
    const config = { ...configuration('antigravity_cli'), on_progress: stream.push }
    const legacy = { ...config, visible_output: { input_id: 'root', emit: vi.fn() } }
    for (const text of ['{"response":{"reply":"private"}}', '<think>private</think>'])
      reportAssistantText(legacy, false, text, 't', 'private')
    for (let index = 0; index < 45; index++) reportAssistantText(config, true, '收到', 't', String(index))
    stream.close()
    expect(rows.map(row => row.text)).toEqual(Array(45).fill('收到'))
  })
  it('keeps JSON code samples in the public text channel, including steered answers, without displaying runtime envelopes', () => {
    const rows: ProgressBroadcast[] = [], stream = createProgressBroadcast(row => rows.push(row))
    const config = { ...configuration('antigravity_cli'), output_mode: 'text' as const, on_progress: stream.push }
    const sample = '```json\r\n{\r\n  "action": "resume", "items": [0, null]\r\n}\r\n```'
    reportAssistantText(config, false, sample, 't', 'example')
    reportAssistantText(config, true, '~~~json\n[1, 2]\n~~~', 't', 'answer')
    reportAssistantText({ ...config, output_mode: 'record' }, false, sample, 't', 'record')
    reportAssistantText(config, false, '```` json\n{"tool_calls":[{"arguments":"private"}]}\n````', 't', 'hidden')
    for (const [id, value] of ['{"response":{"reply":"private"}}', '{"tool_calls":[{"function":{"arguments":"private"}}]}',
      '{"action":"emit_user_message","text":"private"}', '{"state":"ready","summary":"private"}', '{"reasoning":"private"}'].entries())
      reportAssistantText(config, true, '```json\n' + value + '\n```', 't', String(id))
    stream.close()
    expect(rows.map(row => [row.message_id, row.text])).toEqual([['example', sample], ['answer', '~~~json\n[1, 2]\n~~~']])
  })
  it('emits each complete assistant message once immediately and keeps system notices separate', () => {
    const rows: ProgressBroadcast[] = [], stream = createProgressBroadcast(row => rows.push(row))
    const config = { ...configuration('antigravity_cli'), on_progress: stream.push }
    stream.push({ kind: 'progress', text: '等待输出', state: 'completed' })
    for (const id of ['one', 'two']) reportAssistantText(config, false, '核对中。', 't', id)
    reportAssistantText(config, true, '你好！', 't', 'three')
    reportAssistantText(config, false, '{"state":"ready","summary":"done"}', 't', 'four')
    expect(rows.map(p => [p.text, p.assistant_text, p.message_id])).toEqual([
      ['等待输出', undefined, null], ['核对中。', true, 'one'], ['核对中。', true, 'two'], ['你好！', undefined, 'three']])
    stream.close()
    expect(rows).toHaveLength(4)
  })
  it('merges native chunks and completed paragraphs within one time window', () => {
    vi.useFakeTimers()
    const emit = vi.fn(), broadcast = createProgressBroadcast(emit, { window_ms: 100 })
    broadcast.push({ kind: 'progress', text: '检查' }); broadcast.push({ kind: 'progress', text: '依赖。', state: 'completed' })
    broadcast.push({ kind: 'progress', text: '开始实现。', state: 'completed' })
    vi.advanceTimersByTime(99); expect(emit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(emit).toHaveBeenCalledOnce()
    expect(emit.mock.calls[0]![0]).toMatchObject({ kind: 'progress', text: '检查依赖。\n\n开始实现。', state: 'completed', truncated: false })
    broadcast.close(); vi.runAllTimers(); expect(emit).toHaveBeenCalledOnce()
  })
  it('redacts merged secrets before truncation and drops encryptedContent recursively', () => {
    vi.useFakeTimers(); vi.stubEnv('PROGRESS_TEST_SECRET', 'environment-credential')
    const output: ProgressBroadcast[] = [], broadcast = createProgressBroadcast(value => output.push(value), { secrets: ['known-credential'] })
    broadcast.push({ kind: 'thinking', text: 'known-cred' })
    broadcast.push({ kind: 'thinking', text: 'ential environment-credential password=hunter2 密钥：abc123\n' })
    broadcast.push({ kind: 'thinking', text: JSON.stringify({ text: 'safe', nested: { encryptedContent: 'PRIVATE-REASONING' } }),
      ...{ encryptedContent: 'NEVER-FORWARD' } })
    broadcast.close()
    const text = JSON.stringify(output)
    for (const secret of ['known-credential', 'environment-credential', 'hunter2', 'abc123', 'PRIVATE-REASONING', 'encryptedContent', 'NEVER-FORWARD']) expect(text).not.toContain(secret)
    expect(text).toContain('[REDACTED]'); expect(text).toContain('safe')
    const small: ProgressBroadcast[] = [], limited = createProgressBroadcast(value => small.push(value), { message_chars: 8, secrets: ['known-credential'] })
    limited.push({ kind: 'progress', text: 'known-credential tail' }); limited.close()
    expect(small[0]).toMatchObject({ text: '[REDACTE', truncated: true })
  })
  it('holds credentials and encrypted/PEM fragments across timed flushes until they can be redacted', () => {
    vi.useFakeTimers()
    const events: ProgressBroadcast[] = [], broadcast = createProgressBroadcast(value => events.push(value), { window_ms: 10, secrets: ['known-credential'] })
    broadcast.push({ kind: 'thinking', text: 'known-cred' }); vi.advanceTimersByTime(10); expect(events).toEqual([])
    broadcast.push({ kind: 'thinking', text: 'ential ' }); vi.advanceTimersByTime(10)
    expect(events[0]!.text).toBe('[REDACTED]')
    broadcast.push({ kind: 'thinking', text: '{"encryptedContent":"cipher with spaces' }); vi.advanceTimersByTime(10)
    expect(events).toHaveLength(1)
    broadcast.push({ kind: 'thinking', text: ' and tail","text":"safe"} ' }); vi.advanceTimersByTime(10)
    broadcast.push({ kind: 'thinking', text: '-----BEGIN PRIVATE KEY-----\nprivate key bytes\n' }); vi.advanceTimersByTime(10)
    expect(events).toHaveLength(2)
    broadcast.push({ kind: 'thinking', text: '-----END PRIVATE KEY----- ' }); broadcast.close()
    const text = JSON.stringify(events)
    for (const word of ['known-cred', 'cipher', 'and tail', 'encryptedContent', 'private key bytes']) expect(text).not.toContain(word)
    expect(text).toContain('safe'); expect(events[0]).toMatchObject({ thread_id: null, message_id: null })
  })
  it('keeps a separate bounded and redacted native display channel after long tool work', () => {
    const updates: ProgressBroadcast[] = []
    const broadcast = createProgressBroadcast(update => updates.push(update), { round_messages: 1, secrets: ['private-marker'] })
    broadcast.push({ kind: 'thinking', text: 'earlier work' })
    broadcast.flush()
    for (const text of ['{"response":{"reply":"internal"}}', '<agents-message>{"action":"emit_user_message"}</agents-message>', '处理 private-marker', 'ignore overflow'])
      broadcast.push({ kind: 'native_message', state: 'completed', text })
    broadcast.close()
    expect(updates.map(update => update.kind)).toEqual(['thinking', 'native_message'])
    expect(updates[1]!.text).toContain('处理')
    expect(JSON.stringify(updates)).not.toMatch(/private-marker|internal|agents-message|overflow/)
  })
  it('bounds one message, one round and count, with a short multiline thinking summary', () => {
    const values: ProgressBroadcast[] = [], broadcast = createProgressBroadcast(value => values.push(value),
      { message_chars: 100, round_chars: 130, round_messages: 2, summary_chars: 18, summary_lines: 2 })
    broadcast.push({ kind: 'thinking', text: '第一行\n第二行\n第三行\n' + 'x'.repeat(300) }); broadcast.flush()
    broadcast.push({ kind: 'progress', text: 'y'.repeat(100) }); broadcast.flush()
    broadcast.push({ kind: 'progress', text: 'must be discarded' }); broadcast.close()
    expect(values).toHaveLength(2); expect(values.map(value => value.text.length)).toEqual([100, 30])
    expect(values[0]!.summary).toBe('第一行\n第二行'); expect(values.every(value => value.truncated)).toBe(true)
    const count = vi.fn(), two = createProgressBroadcast(count, { round_messages: 1 })
    two.push({ kind: 'progress', text: 'one' }); two.flush(); two.push({ kind: 'thinking', text: 'two' }); two.close()
    expect(count).toHaveBeenCalledOnce()
  })
  it('preserves thought/commentary order and bounds oversized native paragraphs', () => {
    const events: ProgressBroadcast[] = [], broadcast = createProgressBroadcast(value => events.push(value), { round_chars: 100, message_chars: 30 })
    broadcast.push({ kind: 'thinking', text: 'first' }); broadcast.push({ kind: 'progress', text: 'second' })
    broadcast.push({ kind: 'thinking', text: 'known-credential ' + 'x'.repeat(1000), ...{ encryptedContent: 'CIPHER' } })
    broadcast.close()
    expect(events.map(value => value.kind)).toEqual(['thinking', 'progress', 'thinking'])
    expect(events[2]!.truncated).toBe(true); expect(events[2]!.text.length).toBeLessThanOrEqual(30)
  })
  it('ignores observer failures, flushes on failure, and keeps the output/schema unchanged', async () => {
    const output = { state: 'ready', summary: 'final answer' }, native = vi.fn<Reasoner['run']>(async (_r, _i, received, _s, config) => {
      expect(received).toBe(schema)
      reportProgress(config, { kind: 'thinking', text: 'not valid output JSON', ...{ encryptedContent: 'discarded' } })
      return { output, thread_id: 'thread', turn_id: 'turn' }
    })
    const emit = vi.fn(() => { throw new Error('display failed') })
    const result = await progressReasoner({ run: native }, emit).run('executor', 'input', schema, new AbortController().signal, configuration())
    expect(result.output).toBe(output); expect(emit).toHaveBeenCalledOnce(); expect(JSON.stringify(emit.mock.calls)).not.toContain('discarded')
    const failed = progressReasoner({ run: async (_r, _i, _f, _s, config) => {
      config?.on_progress?.({ kind: 'progress', text: 'before failure' }); throw new Error('native error')
    } }, emit)
    await expect(failed.run('executor', 'input', schema, new AbortController().signal, configuration())).rejects.toThrow('native error')
    expect(emit).toHaveBeenCalledTimes(2)
  })
})

describe('native public stream extraction', () => {
  it('extracts Codex public summaries/text and commentary while excluding final answers and encrypted state', () => {
    const base = { threadId: 't', itemId: 'm', encryptedContent: 'CIPHER' }
    expect(codexProgress('item/reasoning/summaryTextDelta', { ...base, delta: 'summary' })[0]).toMatchObject({ kind: 'thinking', text: 'summary', thread_id: 't', message_id: 'm' })
    expect(codexProgress('item/reasoning/textDelta', { ...base, delta: 'public text' })[0]!.text).toBe('public text')
    const values = codexProgress('item/completed', { ...base, item: { id: 'm', type: 'reasoning', summary: [{ text: 'first' }], content: [{ text: 'second' }], encryptedContent: 'CIPHER' } })
    expect(values[0]!.text).toBe('first\nsecond'); expect(JSON.stringify(values)).not.toContain('CIPHER')
    expect(codexProgress('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text: 'final' } })).toEqual([])
    expect(codexProgress('item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: 'checking' } })[0]!.kind).toBe('progress')
  })
  it('forwards real Codex protocol reasoning and leaves the final JSON intact', async () => {
    const events: ProgressBroadcast[] = [], adapter = progressReasoner(new CodexReasoner({ directory: directory(), binary: process.execPath,
      prefix: [resolve('tests/fixtures/codex-server.mjs'), 'native-commentary'], timeout_ms: 10000 }), update => events.push(update))
    const result = await adapter.run('executor', 'input', { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] }, new AbortController().signal, configuration())
    expect(result.output).toEqual({ reply: 'final result' })
    expect(events.some(event => event.kind === 'thinking')).toBe(true)
    expect(events.filter(event => event.kind === 'progress').map(event => event.text)).toEqual(['Checking the file.'])
    expect(events.map(event => event.text).join('')).not.toContain('final result')
  })
  it('deduplicates Codex completed items and forwards unstreamed public text from turn completion', async () => {
    const script = `const rl=require('node:readline').createInterface({input:process.stdin});
      const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
      rl.on('line',line=>{const m=JSON.parse(line); if(m.id===undefined)return;
        if(m.method==='turn/start'){
          send({id:m.id,result:{turn:{id:'turn'}}});
          const base={threadId:'t',turnId:'turn'};
          send({method:'item/reasoning/summaryTextDelta',params:{...base,itemId:'r',delta:'public summary'}});
          send({method:'item/reasoning/textDelta',params:{...base,threadId:'foreign',itemId:'r',delta:'FOREIGN'}});
          const frame='<agents-message>'+JSON.stringify({action:'emit_user_message',id:'hello',reply_to_input_id:'root',text:'Visible message',completes_input:false})+'</agents-message>';
          const commentary={id:'m',type:'agentMessage',phase:'commentary',text:frame+'\\nChecking inputs.'};
          send({method:'item/completed',params:{...base,item:commentary}});
          send({method:'turn/completed',params:{threadId:'t',turn:{id:'turn',status:'completed',items:[
            {id:'r',type:'reasoning',summary:[{text:'public summary'}],content:[{text:'unstreamed text'}],encryptedContent:'CIPHER'},
            commentary,{id:'final',type:'agentMessage',phase:'final_answer',text:JSON.stringify({reply:'final JSON'})}]}}});
        }else send({id:m.id,result:m.method==='thread/start'?{thread:{id:'t'},approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false}}
          :m.method==='config/read'?{config:{mcp_servers:{},plugins:{}}}:{}});
      });`
    const events: ProgressBroadcast[] = [], visible = vi.fn()
    const adapter = progressReasoner(new CodexReasoner({ directory: directory(), binary: process.execPath, prefix: ['--eval', script, '--'], timeout_ms: 10000 }), value => events.push(value))
    const result = await adapter.run('executor', 'input', { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] },
      new AbortController().signal, { ...configuration(), visible_output: { input_id: 'root', emit: visible } })
    expect(result.output).toEqual({ reply: 'final JSON' }); expect(visible).toHaveBeenCalledOnce()
    const text = events.map(value => value.text).join('\n')
    expect(text.match(/public summary/g)).toHaveLength(1); expect(text).toContain('unstreamed text')
    expect(text.match(/Checking inputs/g)).toHaveLength(1); expect(text).not.toContain('CIPHER'); expect(text).not.toContain('FOREIGN')
  })
  it('routes AGY thought chunks and pre-tool commentary separately from final answer and visible actions', async () => {
    const updates: ProgressBroadcast[] = [], frames = vi.fn(), broadcast = createProgressBroadcast(value => updates.push(value))
    const config = { ...configuration('antigravity_cli'), on_progress: broadcast.push, visible_output: { input_id: 'root', emit: frames } }
    const result = await agyNative('test', schema, new AbortController().signal, config,
      { directory: directory(), read_only: false, network_access: true, event: () => {}, request: async () => ({ decision: 'decline' }) },
      { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'intermediate'], timeout_ms: 10000 })
    broadcast.close()
    expect(JSON.parse(String(result.output))).toEqual({ state: 'ready', summary: 'original task continued' })
    expect(updates.some(value => value.kind === 'thinking' && value.text.includes('private-thought'))).toBe(true)
    expect(frames).toHaveBeenCalledOnce(); expect(JSON.stringify(updates)).not.toContain('tool-argument')
    expect(JSON.stringify(updates)).not.toContain('original task continued')
  })
  it('extracts plain AGY pre-tool commentary without adding it to the final answer', async () => {
    const script = `const rl=require('node:readline').createInterface({input:process.stdin});
      const send=v=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...v})+'\\n');
      const update=v=>send({method:'session/update',params:{sessionId:'agy-test',update:v}});
      rl.on('line',line=>{const m=JSON.parse(line);let result={};
        if(m.method==='initialize') result={protocolVersion:1,agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}};
        if(m.method==='session/new') result={sessionId:'agy-test',modes:{availableModes:[{id:'default'}]}};
        if(m.method==='session/prompt'){
          update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'public thought'},encryptedContent:'CIPHER'});
          update({sessionUpdate:'agent_message_chunk',messageId:'before',content:{type:'text',text:'Inspecting files.'}});
          update({sessionUpdate:'tool_call',toolCallId:'read',kind:'read',rawInput:{text:'PRIVATE-TOOL-INPUT'}});
          update({sessionUpdate:'agent_message_chunk',messageId:'final',content:{type:'text',text:JSON.stringify({state:'ready',summary:'final JSON'})}});
          result={stopReason:'end_turn'};
        }
        send({id:m.id,result});
      });`
    const events: ProgressBroadcast[] = [], broadcast = createProgressBroadcast(value => events.push(value))
    const result = await agyNative('input', schema, new AbortController().signal, { ...configuration('antigravity_cli'), on_progress: broadcast.push },
      { directory: directory(), read_only: false, network_access: true, event: () => {}, request: async () => ({ decision: 'decline' }) },
      { binary: process.execPath, prefix: ['--eval', script, '--'], timeout_ms: 10000 })
    broadcast.close()
    expect(events.map(value => value.text)).toEqual(['public thought', 'Inspecting files.'])
    expect(JSON.parse(String(result.output))).toEqual({ state: 'ready', summary: 'final JSON' })
    expect(JSON.stringify(events)).not.toContain('CIPHER'); expect(JSON.stringify(events)).not.toContain('PRIVATE-TOOL-INPUT')
  })
  it('extracts Claude thinking and tool-accompanying text without copying tool inputs or structured output', () => {
    const values = claudeProgress({ type: 'assistant', session_id: 't', message: { id: 'm', content: [
      { type: 'thinking', thinking: 'public thought', encryptedContent: 'CIPHER', signature: 'private signature' },
      { type: 'text', text: 'before tool' }, { type: 'tool_use', name: 'Read', input: { secret: 'TOOL-INPUT' } },
    ] } })
    expect(values.map(value => value.kind)).toEqual(['thinking', 'progress'])
    for (const word of ['CIPHER', 'private signature', 'TOOL-INPUT']) expect(JSON.stringify(values)).not.toContain(word)
    expect(claudeProgress({ type: 'assistant', message: { content: [{ type: 'text', text: 'final' }, { type: 'tool_use', name: 'StructuredOutput' }] } })).toEqual([])
    expect(claudeProgress({ type: 'result', structured_output: { summary: 'final' } })).toEqual([])
  })
  it('forwards Claude native assistant blocks and keeps process text out of tool audit receipts', async () => {
    const script = `const rl=require('node:readline').createInterface({input:process.stdin});
      const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
      rl.once('line',()=>{
        const frame='<agents-message>'+JSON.stringify({action:'emit_user_message',id:'hello',reply_to_input_id:'root',text:'Visible message',completes_input:false})+'</agents-message>\\n';
        send({type:'system',subtype:'init',session_id:'claude-test'});
        send({type:'assistant',session_id:'claude-test',message:{id:'a',content:[
          {type:'thinking',thinking:'THOUGHT password=hunter2',encryptedContent:'CIPHER'},
          {type:'text',text:frame+'checking files'}, {type:'tool_use',name:'Read',input:{path:'file'}}]}});
        send({type:'result',subtype:'success',session_id:'claude-test',structured_output:{state:'ready',summary:'final JSON'}});
      });`
    const updates: ProgressBroadcast[] = [], audit = vi.fn(), visible = vi.fn()
    const adapter = progressReasoner(new NativeCli('claude_cli', { binary: process.execPath, prefix: ['--eval', script, '--'], timeout_ms: 10000 }), update => updates.push(update))
    const result = await adapter.run('executor', 'input', schema, new AbortController().signal,
      { ...configuration('claude_cli'), visible_output: { input_id: 'root', emit: visible } },
      { directory: directory(), read_only: false, network_access: true, event: audit, request: async () => ({ decision: 'decline' }) })
    expect(result.output).toEqual({ state: 'ready', summary: 'final JSON' })
    expect(updates.map(value => value.kind)).toEqual(['thinking', 'progress'])
    expect(visible).toHaveBeenCalledOnce(); expect(JSON.stringify(updates)).not.toContain('agents-message')
    expect(JSON.stringify(updates)).toContain('[REDACTED]'); expect(JSON.stringify(updates)).not.toContain('hunter2')
    const receipts = JSON.stringify(audit.mock.calls)
    for (const word of ['THOUGHT', 'checking files', 'CIPHER']) expect(receipts).not.toContain(word)
  })
})

describe('work item and chat isolation', () => {
  it('never turns chat progress into QQ deliveries for an actual bound inbound message', () => {
    const host = steeringHost(); cleanup.push(() => host.close())
    const chat = host.orchestrator.conversations.start({ text: 'queued chat' }, identity())
    const at = new Date().toISOString(), target = { kind: 'chat', id: chat.conversation.id, title: 'chat', project: '' }
    host.store.set('qq-config', { enabled: true, app_id: '12345', version: 0, sandbox: true })
    host.store.set('qq-binding', { app_id: '12345', user: 'synthetic-user', generation: 'g', at, target })
    const bridge = new QQBridge(host.store, host.engine, host.orchestrator, host.effects, join(host.directory, '.env.local'))
    cleanup.push(() => bridge.close())
    const send = vi.fn(async () => ({ id: 'never-sent' })); bridge.start({ send })
    host.store.set('qq-inbound:progress-input', { id: 'progress-input', app_id: '12345', user: 'synthetic-user', generation: 'g',
      external_id: 'qq-input', at, target, message_id: chat.messages[0]!.id })
    const progress = host.orchestrator.conversations.tools.progress(chat.conversation.id, chat.messages[0]!.id,
      { id: 'orchestrator', name: '总控' }, new AbortController().signal)
    progress.push({ kind: 'thinking', text: 'PRIVATE-PROCESS' }); progress.close(); bridge.reconcile()
    expect(bridge.delivery.list()).toEqual([]); expect(send).not.toHaveBeenCalled()
    expect(host.orchestrator.conversations.page(chat.conversation.id, 'local-owner').messages[0]!.state).toBe('queued')
    expect(host.store.memory.entries.list(chat.conversation.id)).toEqual([])
  })
  it('numbers concurrent work items by plan position and increments only the retried attempt', async () => {
    const waiting = new Map<string, () => void>(), contexts: { id: string; attempt: number }[] = []
    const worker: Reasoner = { supportsSteering: true, run: async (_r, input, _f, _s, config, session, observe) => {
      const step = JSON.parse(input).work_item ?? { id: session!.resumed_thread }
      const attempt = contexts.filter(value => value.id === step.id).length + 1
      contexts.push({ id: step.id, attempt })
      session!.event('session.started', { thread_id: step.id })
      // A retry resumes the thread and starts a new turn. Replaying its old ID must remain invalid.
      const turn_id = `turn-${attempt}`
      observe?.({ thread_id: step.id, turn_id, steer: async () => ({ state: 'delivered', code: 'ok', message: 'ok' }) })
      config!.on_progress!({ kind: 'thinking', text: `PROCESS-ONLY-${step.id} password=not-public`, state: 'completed' })
      await new Promise<void>(yes => { waiting.set(step.id, yes); _s.addEventListener('abort', () => yes(), { once: true }) })
      return { thread_id: step.id, turn_id, output: { state: step.id === 's0' && attempt === 1 ? 'blocked' : 'ready', summary: 'Final work result' } }
    } }
    const host = steeringHost('', worker); cleanup.push(() => host.close())
    let task = host.engine.createTaskGroup({ title: '并行测试', goal: '检查过程播报隔离' }, identity())
    task = host.engine.saveTaskPlan(task.task.id, { expected_version: task.task.version,
      steps: ['executor', 'analyst'].map((role, index) => ({ id: `s${index}`, role: role as 'executor' | 'analyst',
        title: `检查步骤 ${index + 1}`, acceptance: 'final result', depends_on: [], write_paths: [] })) }, identity())
    task = host.engine.approveTaskStage(task.task.id, { expected_version: task.task.version, stage: 'plan', target_hash: task.plan!.hash, decision: 'approve' }, identity())
    task = host.engine.saveTaskEnvelope(task.task.id, { expected_version: task.task.version, runtime: 'agent_profiles', working_directory: host.directory,
      tools: ['native'], external_data: 'synthetic', max_workers: 2, network_access: false }, identity())
    task = host.engine.approveTaskStage(task.task.id, { expected_version: task.task.version, stage: 'execution', target_hash: task.envelope!.hash, decision: 'approve' }, identity())
    const id = task.task.id
    host.effects.start()
    await vi.waitFor(() => expect(waiting.size).toBe(2))
    const targets = taskSteering(host.store).view(id, 'local-owner').targets.filter(value => value.agent_id !== 'orchestrator')
    expect(targets.map(value => value.label)).toEqual(expect.arrayContaining([expect.stringContaining('#1'), expect.stringContaining('#2')]))
    expect(targets.map(value => (value as unknown as { step_index: number }).step_index).sort()).toEqual([1, 2])
    const before = JSON.stringify(host.engine.taskGroup(id, 'local-owner').envelope)
    expect(before).not.toContain('on_progress')
    waiting.get('s1')!(); waiting.get('s0')!(); waiting.clear()
    await vi.waitFor(() => expect(host.engine.taskGroup(id, 'local-owner').task.stage).toBe('waiting_input'))
    await host.effects.idle()
    let events = host.store.cluster.events.list(0, id, 1000).filter(event => event.type === 'collaboration.progress')
    expect(events.map(event => event.data.step_index).sort()).toEqual([1, 2])
    expect(events.every(event => event.data.attempt === 1 && event.data.step_title)).toBe(true)
    expect(JSON.stringify(events)).not.toContain('not-public')
    const fresh = host.engine.taskGroup(id, 'local-owner')
    host.engine.resumeTaskExecution(id, { expected_version: fresh.task.version }, identity())
    await vi.waitFor(() => expect(waiting.has('s0')).toBe(true))
    const retried = taskSteering(host.store).view(id, 'local-owner').targets.find(value => value.ticket_id === task.task.ticket_ids[0])!
    expect(retried.label).toContain('#1'); expect(retried.label).toContain('第 2 次')
    waiting.get('s0')!(); await host.effects.idle()
    events = host.store.cluster.events.list(0, id, 1000).filter(event => event.type === 'collaboration.progress')
    expect(events.map(event => [event.data.step_index, event.data.attempt])).toEqual(expect.arrayContaining([[1, 1], [2, 1], [1, 2]]))
    const memory = host.store.memory.entries.list(id)
    expect(JSON.stringify(memory)).not.toContain('PROCESS-ONLY')
    const final = host.engine.taskGroup(id, 'local-owner')
    expect(final.work_items.every(item => item.outcome === 'completed')).toBe(true)
    expect(JSON.stringify(final.delivery)).not.toContain('PROCESS-ONLY')
    expect(JSON.stringify(final.envelope)).toBe(before)
    const collaboration = host.store.cluster.events.list(0, id, 1000).filter(event => event.type.startsWith('collaboration.'))
    expect(collaboration.every(event => event.data.step_index && event.data.step_title && event.data.attempt)).toBe(true)
    expect(host.store.db.prepare("SELECT count(*) AS n FROM effect WHERE kind LIKE 'qq%'").get()!.n).toBe(0)
  })
  it('broadcasts ordinary chat and planning without #1 and leaves memory, acceptance and QQ unchanged', async () => {
    const master: Reasoner = { run: async (_r, input, _f, _s, config) => {
      config!.on_progress!({ kind: 'thinking', text: 'MASTER-PROCESS-ONLY token=private-value' })
      const purpose = JSON.parse(input).purpose
      return { thread_id: 'master', turn_id: 'turn', output: purpose === 'chat' ? { title: '聊天', reply: '聊天完成' }
        : purpose === 'task_message' ? { reply: '任务回复完成', forward: null }
        : { title: '计划', steps: [{ id: 'one', role: 'executor', agent_id: 'executor', title: '检查实现范围', acceptance: 'check', depends_on: [] }],
          execution: { runtime: 'agent_profiles', working_directory: host.directory, tools: ['native'], network_access: false, external_data: 'synthetic', max_workers: 1 } } }
    } }
    const host = steeringHost('', undefined, master); cleanup.push(() => host.close())
    host.store.cluster.projects.add({ id: 'project', owner: 'local-owner', name: 'Project', created_at: new Date().toISOString(), working_directory: host.directory })
    const chat = host.orchestrator.conversations.start({ text: '聊天', project_id: 'project' }, identity())
    host.effects.start()
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(chat.conversation.id, 'local-owner').messages[0]!.state).toBe('replied'))
    const page = host.orchestrator.conversations.page(chat.conversation.id, 'local-owner')
    const events = page.tools!.events.filter(event => event.type === 'conversation.progress')
    expect(events).toHaveLength(1); expect(JSON.stringify(events)).not.toContain('private-value')
    expect(events[0]).not.toHaveProperty('step_index'); expect(JSON.stringify(events)).not.toContain('#1')
    expect(JSON.stringify(host.store.memory.entries.list(chat.conversation.id))).not.toContain('MASTER-PROCESS-ONLY')
    const task = host.engine.submitTaskGoal({ goal: '规划工作', project_id: 'project', mode: 'plan' }, identity())
    host.orchestrator.wake()
    await vi.waitFor(() => expect(host.engine.taskGroup(task.task.id, 'local-owner').task.stage).toBe('awaiting_plan_approval'))
    const planning = host.store.cluster.events.list(0, task.task.id, 1000).filter(event => event.type === 'collaboration.progress')
    expect(planning).toHaveLength(1); expect(planning[0]!.data.agent_id).toBe('orchestrator')
    expect(JSON.stringify(host.store.memory.entries.list(task.task.id))).not.toContain('MASTER-PROCESS-ONLY')
    const reply = host.orchestrator.message(task.task.id, { text: '检查状态' }, identity())
    await vi.waitFor(() => expect(host.store.cluster.events.list(0, task.task.id, 1000).some(event => event.type === 'conversation.replied' && event.data.id === reply.id)).toBe(true))
    expect(host.store.cluster.events.list(0, task.task.id, 1000).filter(event => event.type === 'collaboration.progress')).toHaveLength(2)
    expect(JSON.stringify(host.store.memory.entries.list(task.task.id))).not.toContain('MASTER-PROCESS-ONLY')
    expect(host.store.db.prepare("SELECT count(*) AS n FROM effect WHERE kind LIKE 'qq%'").get()!.n).toBe(0)
    expect(MASTER_PLAN_INSTRUCTIONS).toContain('6-12')
    expect(JSON.stringify(new ClusterSettings(host.store).reasoning(new ClusterSettings(host.store).agents()[0]!))).not.toContain('on_progress')
  })
})
