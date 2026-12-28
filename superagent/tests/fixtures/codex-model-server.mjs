import { createInterface } from 'node:readline'
const scenario = process.argv[2]
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialized') return
  if (!['initialize', 'config/read', 'model/list', 'account/read', 'account/rateLimits/read'].includes(method)) process.exit(9)
  if (method === 'initialize') { send({ id, result: {} }); return }
  if (method === 'account/read') { if (params.refreshToken !== false) process.exit(11); send({ id, result: { account: { type: 'chatgpt', email: 'fixture@example.com', planType: 'plus' } } }); return }
  if (method === 'account/rateLimits/read') {
    if (scenario === 'quota-exit') process.exit(12)
    if (scenario === 'quota-malformed') return send({ id })
    if (scenario === 'quota-stderr') process.stderr.write('marketplace: error sending request for url https://private.invalid/\n')
    if (scenario.startsWith('quota-rpc:')) return send({ id, error: JSON.parse(scenario.slice('quota-rpc:'.length)) })
    send({ id, result: { rateLimits: { primary: { usedPercent: 92, windowDurationMins: 300 } } } }); return
  }
  if (method === 'config/read') { send({ id, result: { config: { model: scenario === 'configured' ? 'chosen' : null, model_reasoning_effort: scenario === 'configured' ? 'ultra' : null,
    service_tier: scenario === 'speed' ? 'priority' : null, features: { fast_mode: scenario !== 'disabled' } } } }); return }
  if (scenario === 'hang') return
  if (scenario === 'broken') { process.stdout.write('bad\n'); return }
  if (scenario === 'permission') { send({ id: 999, method: 'item/commandExecution/requestApproval', params: {} }); return }
  if (params.includeHidden !== false) process.exit(10)
  if (scenario === 'speed' || scenario === 'disabled') {
    send({ id, result: { data: [
      { model: 'modern', serviceTiers: [{ id: 'priority', name: 'Fast' }], defaultServiceTier: 'default', isDefault: true },
      { model: 'legacy', additionalSpeedTiers: ['fast'] },
      { model: 'standard', serviceTiers: [], additionalSpeedTiers: ['fast'] },
      { model: 'other', serviceTiers: [null, { id: 'flex', name: 'Fast' }] },
    ] } })
    return
  }
  if (!params.cursor) send({ id, result: { data: [{ model: 'native', displayName: 'Native', isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'high', description: 'Thorough' }], defaultReasoningEffort: 'high' }, { model: 'hidden', hidden: true }], nextCursor: 'page2' } })
  else send({ id, result: { data: [{ model: 'chosen', displayName: 'Chosen', supportedReasoningEfforts: [{ reasoningEffort: 'ultra', description: 'Extended' }], defaultReasoningEffort: 'ultra' }, { model: 'native' }], nextCursor: scenario === 'loop' ? 'page2' : null } })
})
