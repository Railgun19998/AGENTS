/** Native zero-turn reports, with failures that must never be interpreted as quota or identity. */
const scenario = process.argv[2], args = process.argv.slice(3)
if (args.includes('--version')) { console.log(scenario === 'old' ? '1.5.19' : '1.5.20'); process.exit(0) }
if (scenario === 'old') process.exit(10)
if (scenario === 'logged-out') { console.error('authentication required'); process.exit(1) }
if (['network', 'timeout', 'rate_limited'].includes(scenario)) {
  console.error('fixture-private', { network: 'connection reset by peer', timeout: 'deadline exceeded', rate_limited: 'HTTP 429' }[scenario])
  process.exit(1)
}
const command = args[args.indexOf('--print') + 1]?.slice(1)
if (!['usage', 'credits'].includes(command) || JSON.parse(args[args.indexOf('--settings') + 1]).disableSlashCommands !== false) process.exit(11)
if (scenario === 'proxy' && process.env.HTTPS_PROXY !== 'http://127.0.0.1:7890') process.exit(12)
const result = { status: 'SUCCESS', conversation_id: '', num_turns: 0, usage: { total_tokens: 0 }, command: { name: command, data: { remaining_credits: 0 } } }
if (scenario === 'model') Object.assign(result, { conversation_id: 'generated', num_turns: 1, response: 'secret-generated-answer' })
if (scenario === 'foreign') result.command.name = 'other'
if (scenario === 'broken') console.log('secret-invalid-output')
else console.log(JSON.stringify(result))
