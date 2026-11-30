/** Metadata-only double. Any attempt to send user content or run an agent exits with failure. */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const [runtime, scenario, ...args] = process.argv.slice(2)
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
if (runtime === 'claude') {
  if (!args.includes('--no-session-persistence') || !args.includes('--strict-mcp-config') || args[args.indexOf('--tools') + 1] !== ''
    || JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks !== true) process.exit(7)
  createInterface({ input: process.stdin }).on('line', line => {
    const value = JSON.parse(line)
    if (value.type !== 'control_request' || value.request.subtype !== 'initialize') process.exit(8)
    if (scenario === 'hang') return
    if (scenario === 'broken') { process.stdout.write('invalid\n'); return }
    if (scenario === 'permission') { send({ type: 'control_request', request_id: 'tool', request: { subtype: 'can_use_tool' } }); return }
    send({ type: 'control_response', response: { subtype: 'success', request_id: scenario === 'foreign' ? 'foreign' : value.request_id, response: { models: [
      { value: 'default', displayName: 'Current default', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'future-effort'] },
      { value: 'fixed', displayName: 'Fixed', supportsEffort: false }, { value: 'unknown', displayName: 'Unknown' },
    ] } } })
  })
} else {
  const journal = args[0], command = args.slice(1)
  appendFileSync(journal, JSON.stringify(command) + '\n')
  if (command[0] === '--version') { process.stdout.write(scenario === 'old' ? 'agy 1.1.10' : 'agy 1.5.12'); process.exit(0) }
  if (command[0] === 'models') {
    if (command.length !== 1) process.exit(10) // Real agy models does not accept --output-format.
    if (scenario === 'tabular') { process.stdout.write('account-model-high\tAccount High\r\naccount-model-low    Account Low\r\n'); process.exit(0) }
    if (scenario === 'malformed') { process.stdout.write('unexpected response\n'); process.exit(0) }
    if (scenario === 'empty') process.exit(0)
    send({ models: [{ id: 'account-model-high', displayName: 'Account High' }, { id: 'account-model-low', displayName: 'Account Low' },
      { id: 'fixed', displayName: 'Fixed' }, { id: 'opaque', displayName: 'Opaque' }], default_model: 'account-model-high' }); process.exit(0)
  }
  if (command[0] !== '--print' || command[1] !== '/effort' || scenario === 'old') process.exit(9)
  if (scenario === 'failed') process.exit(3)
  send(command[command.indexOf('--model') + 1] === 'fixed' ? { adjustable: false } : scenario === 'unknown' ? { format: 'unrecognized' }
    : { adjustable: true, available_efforts: ['medium', 'max'], current_effort: 'medium' })
}
