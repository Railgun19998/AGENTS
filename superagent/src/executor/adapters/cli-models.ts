/** Native CLI capability discovery. No user prompt, inference turn or static model registry. */
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ProxySettings, RuntimeConfiguration, RuntimeModels, RuntimeModel } from '../../cluster/configuration-model.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { stopOwnedProcess } from './native-session.ts'

type Options = { prefix?: string[]; timeout_ms?: number; directory?: string }
const execute = promisify(execFile)
const effortRows = (values: unknown): NonNullable<RuntimeModel['reasoning_efforts']> | undefined => Array.isArray(values)
  && values.every(value => typeof value === 'string' && value.length > 0 && value.length <= 80)
  ? [...new Set(values)].map(id => ({ id, label: id })) : undefined

export async function claudeModels(path: string, proxy?: ProxySettings, options: Options = {}): Promise<RuntimeModels> {
  const entry = runtimeEntry('claude_cli', path)
  if (!entry.available) throw new Error('找不到 Claude CLI 入口。')
  const directory = resolve(options.directory ?? '.local-cluster/model-discovery/claude')
  mkdirSync(directory, { recursive: true })
  const child = spawn(entry.path, [...options.prefix ?? [], '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence', '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}'],
  { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(proxy) })
  const closed = new Promise<void>(yes => child.once('close', () => yes())), lines = createInterface({ input: child.stdout })
  let bytes = 0, reject!: (error: Error) => void
  const fail = () => reject(new Error('Claude 模型与思考强度查询失败，请检查入口、登录和 CLI 版本。'))
  const result = new Promise<RuntimeModels>((yes, no) => {
    reject = no
    lines.on('line', line => {
      bytes += Buffer.byteLength(line)
      if (bytes > 2 * 1024 * 1024) { fail(); return }
      try {
        const message = JSON.parse(line)
        if (message.type !== 'control_response' || message.response?.request_id !== 'model-discovery' || message.response.subtype !== 'success') { fail(); return }
        const rows = message.response.response?.models
        if (!Array.isArray(rows) || !rows.every(row => typeof row.value === 'string' && row.value.length > 0 && row.value.length <= 200)) { fail(); return }
        const models: RuntimeModel[] = rows.map(row => {
          const efforts = row.supportsEffort === false ? [] : effortRows(row.supportedEffortLevels)
          return { id: row.value, label: row.displayName || row.value, ...efforts ? { reasoning_efforts: efforts } : {},
            reasoning_status: row.supportsEffort === false || efforts?.length === 0 ? 'unsupported' : efforts?.length ? 'supported' : 'unknown' }
        })
        yes({ models, default_model: models.some(model => model.id === 'default') ? 'default' : '' })
      } catch { fail() }
    })
  })
  child.on('error', fail); child.on('exit', fail); child.stdin.on('error', fail); child.stderr.resume()
  const timer = setTimeout(fail, options.timeout_ms ?? 15000)
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'model-discovery', request: { subtype: 'initialize', hooks: {}, sdkMcpServers: [] } })}\n`)
  try { return await result }
  finally { clearTimeout(timer); lines.close(); child.stdin.end(); await stopOwnedProcess(child); await closed }
}

export async function agyModels(configuration: RuntimeConfiguration, proxy: ProxySettings, selected = '', options: Options = {}): Promise<RuntimeModels> {
  const entry = runtimeEntry('antigravity_cli', configuration.path)
  if (!entry.available) throw new Error('找不到 agy 入口。')
  const directory = resolve(options.directory ?? '.local-cluster/model-discovery/agy')
  mkdirSync(directory, { recursive: true })
  const read = async (args: string[]) => {
    const { stdout } = await execute(entry.path, [...options.prefix ?? [], ...args],
      { cwd: directory, windowsHide: true, timeout: options.timeout_ms ?? 15000, maxBuffer: 2 * 1024 * 1024, env: runtimeEnvironment(proxy) })
    return stdout
  }
  const catalog = await read(['models'])
  let value: any
  try { value = JSON.parse(catalog) }
  catch {
    value = { models: catalog.trim().split(/\r?\n/).map(line => {
      const match = /^([\w][\w.:/-]*)(?:\t+| {2,})(.+)$/.exec(line)
      if (!match) throw new Error('AGY 模型目录格式无效。')
      return { id: match[1], displayName: match[2]!.trim() }
    }) }
  }
  const rows = Array.isArray(value) ? value : value?.models
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => typeof (typeof row === 'string' ? row : row?.id) === 'string')) throw new Error('AGY 模型目录格式无效。')
  const models: RuntimeModel[] = rows.map(row => typeof row === 'string' ? { id: row, label: row } : { id: row.id, label: row.displayName || row.name || row.id })
  if (models.some(model => !model.id || model.id.length > 200)) throw new Error('AGY 模型目录格式无效。')
  // The CLI publishes effort variants as native slugs. Group only variants actually returned by this account.
  const variant = (id: string) => /^(.*)-(low|medium|high|xhigh|max)$/.exec(id)
  for (const model of models) {
    const match = variant(model.id), family = match?.[1] ?? model.id
    const levels = models.flatMap(item => { const other = variant(item.id); return other?.[1] === family ? [other[2]!] : [] })
    const efforts = effortRows(levels)
    if (efforts?.length) Object.assign(model, { reasoning_efforts: efforts, reasoning_status: 'supported', default_reasoning_effort: match?.[2] ?? '' })
    else model.reasoning_status = 'unknown'
  }
  const defaultModel = configuration.model || (typeof value.default_model === 'string' ? value.default_model : '')
  const current = models.find(model => model.id === (selected || defaultModel))
  if (current?.reasoning_status === 'unknown') {
    try {
      const { stdout } = await execute(entry.path, [...options.prefix ?? [], '--version'],
        { cwd: directory, windowsHide: true, timeout: options.timeout_ms ?? 15000, maxBuffer: 4096, env: runtimeEnvironment(proxy) })
      const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(stdout)
      if (!version || !(Number(version[1]) > 1 || Number(version[1]) === 1 && (Number(version[2]) > 1 || Number(version[2]) === 1 && Number(version[3]) >= 12)))
        throw new Error('Version lacks read-only print commands')
      // Never send a read-only slash query to a version that might interpret it as a model prompt.
      const response = JSON.parse(await read(['--print', '/effort', '--model', current.id, '--output-format', 'json']))
      const data = response.effort ?? response.data ?? response
      const efforts = effortRows(data.available_efforts ?? data.availableEfforts ?? data.available_levels ?? data.availableLevels)
      if (data.adjustable === false) Object.assign(current, { reasoning_status: 'unsupported', reasoning_efforts: [] })
      else if (efforts?.length) Object.assign(current, { reasoning_status: 'supported', reasoning_efforts: efforts,
        default_reasoning_effort: typeof data.current_effort === 'string' ? data.current_effort : typeof data.currentEffort === 'string' ? data.currentEffort : '' })
      else current.reasoning_detail = 'CLI 未返回可识别的思考强度元数据。'
    } catch { current.reasoning_detail = '思考强度查询失败，请检查 CLI 版本并重试。' }
  }
  return { models, default_model: defaultModel }
}
