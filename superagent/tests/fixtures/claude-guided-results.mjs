import { createInterface } from 'node:readline'

const scenario = process.argv[2], session_id = 'guided-session'
const send = event => process.stdout.write(JSON.stringify({ session_id, ...event }) + '\n')
const inputs = []
let resultIndex = 0, controls = 0
const result = (summary, ids, extra = {}) => send({
  type: 'result', uuid: 'out-' + ++resultIndex, subtype: 'success', structured_output: { summary },
  ...(ids && { user_message_uuid: ids.at(-1), user_message_uuids: ids }), ...extra,
})
const control = question => send({ type: 'control_request', request_id: question ? 'ask' : 'approval',
  request: { subtype: 'can_use_tool', tool_name: question ? 'AskUserQuestion' : 'Read',
    input: question ? { questions: [{ question: 'Which fixture?', options: [{ label: 'First' }] }] } : { file_path: 'private-file' } } })
const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  const input = JSON.parse(line)
  if (input.type === 'control_response') {
    if (input.response.response.behavior !== 'allow') process.exit(21)
    if (++controls === 1 && input.response.request_id === 'approval') control(true)
    else if (controls === 2 && input.response.request_id === 'ask' && input.response.response.updatedInput.answers['Which fixture?'] === 'First')
      result('supplement only', scenario === 'legacy-controls' ? undefined : [inputs[1].uuid])
    else process.exit(22)
    return
  }
  if (input.type !== 'user' || !process.argv.includes('--replay-user-messages')) process.exit(23)
  inputs.push(input)
  if (inputs.length === 1) {
    send({ type: 'system', subtype: 'init', permissionMode: 'default', tools: ['Read', 'AskUserQuestion'], mcp_servers: [] })
    return
  }
  if (input.session_id !== session_id || !input.uuid) process.exit(24)
  const root = inputs[0].uuid, supplement = input.uuid
  if (scenario === 'legacy-controls') {
    result('original')
    setTimeout(() => { send(input); control(false) }, 30)
  } else if (scenario === 'controls') {
    send(input)
    result('original', [root])
    setTimeout(() => control(false), 30)
  } else if (scenario === 'approval-overlap') {
    send(input)
    control(false)
    result('original', [root])
  } else if (scenario === 'active' || scenario === 'queued') {
    result('original', [root], scenario === 'queued' ? { queued_turn_count: 1 } : {})
    if (scenario === 'active') send({ type: 'assistant', message: { id: 'next', content: [{ type: 'thinking', thinking: 'private' }] } })
    setTimeout(() => {
      if (scenario === 'active') send(input)
      control(false)
    }, 320)
  } else if (scenario === 'lost') {
    setTimeout(() => result('original', [root]), 280)
  } else if (scenario === 'legacy-intermediate' || scenario === 'legacy-intermediate-only') {
    send(input)
    result(undefined, undefined, { structured_output: undefined, result: 'thanks for the update' })
    if (scenario !== 'legacy-intermediate-only') result('original')
  } else if (scenario === 'mixed') {
    send(input)
    result('supplement only')
    result('original', [root])
  } else if (scenario === 'merged') {
    if (inputs.length === 3) result('combined', inputs.map(item => item.uuid))
  } else if (scenario === 'separate') {
    send(input)
    result('original', [root])
    result('supplement only', [supplement])
  } else if (scenario === 'legacy') {
    send(input)
    result('original')
    result('supplement only')
  } else if (scenario === 'single-field') {
    send(input)
    result('original', undefined, { user_message_uuid: root })
    result('supplement only', undefined, { user_message_uuid: supplement })
  } else if (scenario === 'guidance-first') {
    send(input)
    result('supplement only', [supplement])
    result('original', [root])
  } else if (scenario === 'no-original') {
    send(input)
    result('supplement only', [supplement])
    lines.close()
    process.stdin.destroy()
  } else if (scenario === 'unrelated') {
    result('unknown', [root, 'foreign'])
  } else if (scenario === 'conflict') {
    result('unknown', [root], { user_message_uuid: supplement })
  } else if (scenario === 'duplicate') {
    result('original', [root])
    result('overwritten', [root])
  } else if (scenario === 'denied') {
    result('original', [root])
    result('supplement only', [supplement], { permission_denials: [{ tool_name: 'Read' }] })
  } else if (scenario === 'late-error') {
    result('original', [root])
    result('supplement only', [supplement], { is_error: true, errors: ['private diagnostic'] })
  } else process.exit(25)
})
