/** Real CLI framing: init lists the inventory; strict mode and explicit tools constrain execution. */
import { createInterface } from 'node:readline'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const scenario = process.argv[2], args = process.argv.slice(3)
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
if (args.includes('--version') || args.includes('--print')) process.exit(7)
const rules = args[args.indexOf('--add-dir') + 1]
const profile = readFileSync(join(rules, '.agents/agents/cluster-text.md'), 'utf8')
const settings = JSON.parse(args[args.indexOf('--settings') + 1])
if (settings.toolPermission !== 'strict' || settings.agentMode !== '' || !settings.trustedWorkspaces.includes(process.cwd())
  || !['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'].every(rule => settings.permissions.deny.includes(rule))) process.exit(6)
if (existsSync(join(rules, '.agents/hooks.json')) || existsSync(join(rules, '.agents/deny-tools.cjs'))
  || !profile.includes('excludeDefaultComponents: true') || !profile.includes('tools: [finish]')) process.exit(25)
if (scenario === 'meeting-image') {
  const acp = args.indexOf('acp')
  if (acp < 0 || args.indexOf('--add-dir') < acp || args.indexOf('--agent') < acp
    || args[args.indexOf('--agent') + 1] !== 'cluster-text') process.exit(26)
  const { serveAgy } = await import('./agy-acp-server.mjs')
  serveAgy(scenario, args.slice(acp))
  await new Promise(() => {})
}
if (scenario === 'tls-failed') {
  process.stderr.write('private-stderr: stream reading error: local error: tls: bad record MAC')
  process.exit(1)
}
if (scenario === 'schema-rejected') {
  process.stderr.write('private-stderr token=synthetic-secret\nError: invalid --json-')
  setTimeout(() => { process.stderr.write('schema: schema root must specify "type": "object"\n'); process.exit(1) }, 20)
  await new Promise(() => {})
}
if (scenario === 'persistent-resume' && args[args.indexOf('--conversation') + 1] !== 'agy-native') process.exit(24)
if (scenario.endsWith('-model') && args[args.indexOf('--model') + 1] !== (scenario === 'selected-model' ? 'agent-model' : 'runtime-model')) process.exit(4)
if (scenario.endsWith('-model') && args[args.indexOf('--effort') + 1] !== 'high') process.exit(5)
if (scenario === 'agent-network' && (args.includes('--mode') || !profile.includes('普通 Agent 模式') || process.env.HTTP_PROXY !== 'http://127.0.0.1:7890' || process.env.no_proxy !== 'localhost')) process.exit(3)
if (!profile.includes('tools: [finish]') || !profile.includes('inheritMcp: false') || !profile.includes('commandExecutionPolicy: off')
  || args.includes('--dangerously-skip-permissions') || args.includes('--mode') || !args.includes('--json-schema')) process.exit(2)
if (['default-timeout', 'long-progress'].includes(scenario) && args[args.indexOf('--print-timeout') + 1] !== '900s') process.exit(9)
if (scenario === 'startup-hang') { setInterval(() => {}, 1000); await new Promise(() => {}) }
if (scenario === 'slow-plan-init') await new Promise(resolve => setTimeout(resolve, 350))
send({ event: 'init', conversation_id: 'agy-native', init: { tools: ['run_command', 'send_message'], agent: scenario === 'meeting-fallback' ? 'default' : 'cluster-text', permission_mode: scenario === 'unsafe' ? 'request-review' : 'strict' } })
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  writeFileSync('received.txt', message.message.content, { flag: scenario.startsWith('stream-') ? 'a' : 'w' })
  if (scenario === 'persistent-resume') send({ event: 'step_update', step_update: {
    conversation_id: 'agy-native', step_index: 3, step_type: 'system_message', state: 'DONE' } })
  if (scenario === 'guidance') {
    const guided = message.message.content.includes('supplement-marker')
    setTimeout(() => send({ event: 'result', result: { conversation_id: 'agy-native', status: 'SUCCESS', num_turns: guided ? 2 : 1,
      structured_output: { role: 'researcher', reply: guided ? 'supplement-marker' : 'initial', pid: process.pid } } }), guided ? 0 : 100)
    return
  }
  if (scenario === 'hang') { setInterval(() => {}, 1000); return }
  if (scenario.startsWith('stream-')) {
    const update = step => send({ event: 'step_update', step_update: { conversation_id: 'agy-native', ...step } })
    const detail = 'stream reading error: local error: tls: bad record MAC private-diagnostic'
    update({ step_index: 0, step_type: 'user_input', state: 'DONE' })
    update({ step_index: 1, step_type: 'agent_response', state: 'ERROR',
      ...(scenario === 'stream-response-only' ? { error: { message: detail } } : {}) })
    const notice = { step_index: 2, step_type: 'error_message', state: scenario === 'stream-error-state' ? 'ERROR' : 'DONE',
      ...(scenario === 'stream-response-only' ? {} : { text_delta: 'API error (attempt 1): ' + detail }) }
    const invalid = {
      'stream-tool': { tool_info: { name: 'run_command' } },
      'stream-name': { tool_name: 'run_command' },
      'stream-agent': { subagent_info: { subagents: [] } },
      'stream-foreign': { conversation_id: 'foreign' },
      'stream-index': { step_index: -1 },
      'stream-state': { state: 'unknown' },
      'stream-unknown': { step_type: 'unknown' },
    }[scenario]
    update({ ...notice, ...invalid })
    if (scenario === 'stream-exit') return
    if (scenario === 'stream-hang') { setInterval(() => update(notice), 100); return }
    if (scenario === 'stream-failed' || scenario === 'stream-response-only') {
      send({ event: 'result', result: { conversation_id: 'agy-native', status: 'ERROR', error: 'private-terminal' } })
      return
    }
    update({ step_index: 3, step_type: 'agent_response', state: 'DONE' })
    update({ step_index: 4, step_type: 'finish', state: 'DONE' })
    send({ event: 'result', result: { conversation_id: 'agy-native', status: 'SUCCESS', num_turns: 1,
      structured_output: { response: { title: 'recovered' } } } })
    return
  }
  if (scenario === 'silent-success') {
    send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_index: 0, step_type: 'user_input', state: 'DONE' } })
    setTimeout(() => {
      send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_index: 2, step_type: 'finish', state: 'DONE' } })
      send({ event: 'result', result: { conversation_id: 'agy-native', status: 'SUCCESS', num_turns: 1, structured_output: { role: 'researcher', reply: 'ready' } } })
    }, 700)
    return
  }
  if (['progress', 'long-progress', 'endless-progress', 'foreign-progress', 'invalid-progress'].includes(scenario)) {
    let count = 0
    const timer = setInterval(() => {
      send({ event: 'step_update', step_update: { conversation_id: scenario === 'foreign-progress' ? 'other' : 'agy-native',
        step_index: 1, step_type: 'agent_response', state: scenario === 'invalid-progress' ? 'unknown' : 'ACTIVE' } })
      if (++count === (scenario === 'long-progress' ? 95 : 12) && ['progress', 'long-progress'].includes(scenario)) {
        clearInterval(timer)
        send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_index: 2, step_type: 'finish', state: 'DONE' } })
        send({ event: 'result', result: { conversation_id: 'agy-native', status: 'SUCCESS', num_turns: 1, structured_output: { role: 'researcher', reply: 'ready' } } })
      }
    }, scenario === 'long-progress' ? 1000 : 100)
    return
  }
  if (scenario === 'tool') { send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_type: 'tool', state: 'ACTIVE' } }); return }
  if (scenario === 'broken') { process.stdout.write('broken\n'); return }
  const failedFinish = { conversation_id: 'agy-native', step_index: 4, step_type: 'finish', state: 'ERROR',
    error: { message: "invalid arguments: at '/response': got string, want object" } }
  if (['finish-recovered', 'finish-unrecovered', 'finish-unrecovered-error', 'finish-stale-done', 'finish-exhausted', 'finish-cancel', 'finish-hang', 'finish-tool-after-error'].includes(scenario)) {
    send({ event: 'step_update', step_update: failedFinish })
    if (scenario === 'finish-exhausted') {
      for (const step_index of [6, 8]) send({ event: 'step_update', step_update: { ...failedFinish, step_index } })
      setInterval(() => {}, 1000); return
    }
    if (scenario === 'finish-cancel' || scenario === 'finish-hang') { setInterval(() => {}, 1000); return }
    if (scenario === 'finish-tool-after-error') { send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command' } }); return }
    if (scenario === 'finish-recovered') {
      for (let i = 0; i < 3; i++) send({ event: 'step_update', step_update: failedFinish }) // Repeated updates are one failed attempt.
      send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_index: 5, step_type: 'agent_response', state: 'DONE' } })
    }
  }
  if (!scenario.startsWith('finish-unrecovered')) send({ event: 'step_update', step_update: { conversation_id: 'agy-native', step_index: scenario === 'finish-stale-done' ? 3 : 6, step_type: 'finish', state: scenario === 'finish-failed' ? 'ERROR' : 'DONE',
    ...scenario === 'finish-tool' ? { tool_info: { name: 'run_command' } } : {} } })
  send({ event: 'result', result: { conversation_id: scenario === 'foreign' ? 'other' : 'agy-native', status: ['failed', 'finish-unrecovered-error'].includes(scenario) ? 'ERROR' : 'SUCCESS', num_turns: 1,
    structured_output: { role: 'researcher', reply: 'ready' } } })
})
