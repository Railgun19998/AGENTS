// A real Claude session may use only synthetic local files. Never reuse a production task or its grants.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { environmentCli } from '../src/cluster/project-environment.ts'

const base = resolve('.cache/native-workspaces'); mkdirSync(base, { recursive: true })
const directory = mkdtempSync(join(base, 'claude-offline-live-'))
const conda = process.argv.includes('--conda') ? { kind: 'conda', executable: environmentCli('conda'), prefix: 'E:\\Ancona\\envs\\pytorch' } : undefined
if (conda) assert.ok(conda.executable && existsSync(join(conda.prefix, 'conda-meta')), 'Selected existing Conda environment is required')
const marker = randomUUID(); writeFileSync(join(directory, 'input.txt'), `marker=${marker}\nStrength=0\nmissing=null\n`)
const events = [], tools = [], diagnostics = []
const schema = { type: 'object', properties: { state: { type: 'string', enum: ['ready', 'blocked'] }, summary: { type: 'string' } }, required: ['state', 'summary'], additionalProperties: false }
const configuration = { runtime: { version: 0, path: runtimeEntry('claude_cli').path, model: 'haiku', api_key_env: '' },
  agent: { id: 'offline-check', version: 0, role: 'verifier', name: '本地合成文件验收', description: '', runtime: 'claude_cli',
    model: 'haiku', enabled: true, agent_md: '', skills: [], prompts: [] } }
const evidence = { directory, environment: conda ?? { kind: 'local' }, network_access: false, cli: configuration.runtime.path, tools, diagnostics, success: false }
try {
  const result = await new NativeCli('claude_cli', { prefix: ['--max-budget-usd', '0.25', '--max-turns', '6'], timeout_ms: 55000 }).run('verifier',
    '只处理当前项目合成文件。必须用 Read 读取 input.txt（不使用命令），保留 Strength=0 和 missing=null。然后用 Write 创建 output.txt，逐字复制读取到的完整内容。实际读取 output.txt 核对后，返回 state=ready，summary 包含读到的 marker；无法执行时返回 blocked。禁止联网、委派或操作其它目录。',
    schema, new AbortController().signal, configuration, { directory, read_only: false, network_access: false, environment: conda,
      event: (type, data) => {
        if (type === 'session.tool_policy') events.push(data)
        if (type === 'native.tool' && data.type === 'assistant') for (const block of data.message?.content ?? [])
          if (block.type === 'tool_use') tools.push(block.name)
        if (type === 'native.tool' && data.type === 'user') for (const block of data.message?.content ?? [])
          if (block.type === 'tool_result' && block.is_error) diagnostics.push({ tool_error: String(block.content).slice(0, 1000) })
        if (type === 'native.tool' && data.type === 'system' && data.subtype?.startsWith('hook_'))
          diagnostics.push({ hook: data.subtype, name: data.hook_name, stdout: data.stdout, stderr: data.stderr, exit_code: data.exit_code })
      }, request: async () => ({ decision: 'decline' }) })
  evidence.result = result.output
  assert.equal(result.output.state, 'ready')
  assert.ok(result.output.summary.includes(marker))
  assert.ok(tools.includes('Read') && tools.includes('Write'))
  assert.equal(readFileSync(join(directory, 'output.txt'), 'utf8'), readFileSync(join(directory, 'input.txt'), 'utf8'))
  assert.ok(tools.every(tool => ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'StructuredOutput'].includes(tool)))
  assert.equal(events[0]?.network_access, false)
  evidence.success = true
} catch (error) {
  evidence.error = error.message
  evidence.output_exists = existsSync(join(directory, 'output.txt'))
  process.exitCode = 1
} finally {
  evidence.policies = events
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
}
