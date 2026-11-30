/** Real installed Conda verification in an isolated project workspace; does not alter saved workbench settings. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { environmentCatalog, verifyEnvironment } from '../src/cluster/project-environment.ts'
import { spawnEnvironment } from '../src/executor/adapters/environment-process.ts'
import { stopOwnedProcess } from '../src/executor/adapters/native-session.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'

const base = resolve('.cache/environment-workspaces'); mkdirSync(base, { recursive: true })
const directory = mkdtempSync(join(base, 'live-'))
const catalog = await environmentCatalog(directory)
const candidates = catalog.conda.environments.filter(item => !item.label.includes('tensorflow')).slice(0, 2)
if (!candidates.length) throw new Error(catalog.conda.detail || 'No installed Conda environment')
writeFileSync(join(directory, 'verify.py'), 'import json, os, sys\nfrom pathlib import Path\nvalue={"executable":sys.executable,"prefix":sys.prefix,"conda_prefix":os.environ.get("CONDA_PREFIX"),"cwd":os.getcwd()}\nPath(sys.argv[1]).write_text(json.dumps(value), encoding="utf-8")\nprint(json.dumps(value))\n')
const evidence = { directory, conda: [], docker: { available: catalog.docker.available, detail: catalog.docker.detail, live_tested: false } }
for (const { value: environment } of candidates) {
  await verifyEnvironment(environment, directory, false, true)
  const output = join(directory, `native-${evidence.conda.length}.json`)
  const child = spawnEnvironment('python', [join(directory, 'verify.py'), output], { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, environment)
  child.stdin.end(); child.stdout.resume(); let stderr = ''; child.stderr.on('data', data => { stderr += data })
  const timer = setTimeout(() => { void stopOwnedProcess(child) }, 30000)
  const code = await new Promise((yes, no) => { child.once('error', no); child.once('close', yes) }); clearTimeout(timer)
  if (code !== 0) throw new Error(`Native Conda launch failed: ${stderr.slice(-2000)}`)
  const native = JSON.parse(readFileSync(output, 'utf8'))
  if (native.prefix.toLowerCase() !== environment.prefix.toLowerCase()) throw new Error('Wrong Python environment')
  const tools = await HarnessTools.create({ directory, read_only: false, network_access: true, environment, event: () => {}, request: async () => undefined }, new AbortController().signal)
  let result
  try { result = await tools.execute(`conda-${evidence.conda.length}`, 'run_command', { command: `python ./verify.py tool-${evidence.conda.length}.json` }) } finally { await tools.close() }
  if (result.isError || result.value?.exitCode !== 0) throw new Error(`Conda command tool failed: ${JSON.stringify(result).slice(-3000)}`)
  const tool = JSON.parse(readFileSync(join(directory, `tool-${evidence.conda.length}.json`), 'utf8'))
  if (tool.prefix.toLowerCase() !== environment.prefix.toLowerCase()) throw new Error('Wrong tool environment')
  evidence.conda.push({ prefix: environment.prefix, native, tool })
}
writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
console.log(JSON.stringify(evidence, null, 2))
