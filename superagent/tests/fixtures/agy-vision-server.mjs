/** ACP transport with the same preflight and native deny hook as restricted master turns. */
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const scenario = process.argv[2], args = process.argv.slice(3)
const rules = args[args.indexOf('--add-dir') + 1]
if (args.includes('--version')) { process.stdout.write('1.5.20'); process.exit(0) }
const settings = JSON.parse(args[args.indexOf('--settings') + 1])
if (settings.toolPermission !== 'strict' || args[args.indexOf('--agent') + 1] !== 'cluster-text'
  || args.includes('--dangerously-skip-permissions')) process.exit(2)
if (args.includes('--print')) {
  const hooks = JSON.parse(readFileSync(join(rules, '.agents/hooks.json'), 'utf8'))
  if (scenario !== 'missing-hook') process.stdout.write('cluster-text-guard\tenabled\tPreToolUse\t*\tcommand\t' + hooks['cluster-text-guard'].PreToolUse[0].hooks[0].command + '\n')
  process.exit(0)
}
if (!args.includes('acp') || !args.includes('--sandbox') || args.includes('--json-schema')) process.exit(3)
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const sessionId = 'vision-session', configOptions = [{ id: 'thought_level', currentValue: 'high' }]
let mode, model, effort, turns = 0, guidedImages = []
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), p = m.params
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: scenario !== 'no-image' } } } })
  else if (['session/new', 'session/load'].includes(m.method)) {
    if (m.method === 'session/load' && p.sessionId !== sessionId) process.exit(4)
    if (m.method === 'session/load') {
      const replay = update => send({ method: 'session/update', params: { sessionId, update } })
      replay({ sessionUpdate: 'tool_call', toolCallId: 'old-finish', name: 'finish', kind: 'other', status: 'pending' })
      replay({ sessionUpdate: 'tool_call_update', toolCallId: 'old-finish', status: 'completed' })
      replay({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"reply":"old answer"}' } })
      replay({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' })
    }
    send({ id: m.id, result: { sessionId, modes: { availableModes: [{ id: 'plan' }] }, configOptions } })
  } else if (m.method === 'session/set_mode') { mode = p.modeId; send({ id: m.id, result: {} }) }
  else if (m.method === 'session/set_model') { model = p.modelId; send({ id: m.id, result: {} }) }
  else if (m.method === 'session/set_config_option') { effort = p.value; send({ id: m.id, result: { configOptions: [{ id: 'thought_level', currentValue: effort }] } }) }
  else if (m.method === 'session/prompt') {
    if (mode !== 'plan' || model !== 'selected-vision-model' || effort !== 'high') process.exit(5)
    turns++
    writeFileSync(`prompt-${turns}.json`, JSON.stringify(p))
    if (scenario === 'tool' || scenario === 'tool-update') {
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: scenario === 'tool' ? 'tool_call' : 'tool_call_update', kind: 'read', toolCallId: 'forbidden' } } }); return
    }
    if (scenario === 'permission') {
      send({ id: 'forbidden', method: 'session/request_permission', params: { sessionId, options: [{ kind: 'allow_once', optionId: 'yes' }] } }); return
    }
    const finish = () => {
      const instructions = scenario === 'planning-host-action' ? readFileSync(join(rules, '.agents/agents/cluster-text.md'), 'utf8') : ''
      if (scenario === 'planning-host-action' && (!instructions.includes('宿主结构化动作') || !instructions.includes('规划联网搜索')
        || !instructions.includes('planning_web_search') || !instructions.includes('project_read'))) process.exit(12)
      const output = scenario === 'planning-host-action' ? { response: p.prompt[0].text.includes('"phase":"web"')
        ? { action: 'planning_web_search', query: 'public docs' } : { action: 'project_read', path: 'README.md', start_line: 1, lines: 10 } }
        : { reply: 'vision accepted', images: [...p.prompt.filter(block => block.type === 'image').map(block => block.data), ...guidedImages], turns }
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(output) } } } })
      send({ id: m.id, result: { stopReason: 'end_turn' } })
    }
    if (scenario === 'guidance') {
      if (turns === 1) setTimeout(finish, 150)
      else { guidedImages.push(...p.prompt.filter(block => block.type === 'image').map(block => block.data)); send({ id: m.id, result: { stopReason: 'end_turn' } }) }
    } else finish()
  }
})
