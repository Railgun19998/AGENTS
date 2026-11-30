/** M0 probe: version and initialize/initialized only. Never creates a thread or starts a model turn. */
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const binary = process.argv[2] ?? execFileSync('where.exe', ['codex.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0]
const report = { checked_at: new Date().toISOString(), binary, version: '', initialize: 'pending', initialized: false,
  model_turns_started: 0, execution_verified: false, detail: '' }
try {
  report.version = execFileSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  await new Promise((complete, reject) => {
    const child = spawn(binary, ['app-server', '--stdio'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines = createInterface({ input: child.stdout })
    let settled = false
    const done = error => {
      if (settled) return
      settled = true; clearTimeout(timeout); lines.close(); child.stdin.end()
      // Only this probe's own child is stopped. Existing Codex applications and sessions are untouched.
      child.kill()
      error ? reject(error) : complete()
    }
    const timeout = setTimeout(() => done(new Error('initialize timed out after 15 seconds')), 15000)
    child.on('error', done)
    child.on('exit', code => { if (!settled) done(new Error(`App Server exited before initialization (${code})`)) })
    child.stderr.on('data', () => {}) // Do not copy host configuration, account details or stderr into the report.
    lines.on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message.id !== 1) return
      if (message.error) { done(new Error(`initialize rejected (${message.error.code ?? 'unknown'})`)); return }
      report.initialize = 'passed'
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`, error => {
        if (error) { done(error); return }
        report.initialized = true
        done()
      })
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      clientInfo: { name: 'windows_agent_cluster', title: 'Windows Agent Cluster', version: '0.1.0' }, capabilities: { experimentalApi: false },
    } })}\n`)
  })
  report.detail = 'stdio handshake passed; account, tools, permissions, turns, interruption and recovery remain unverified.'
} catch (error) { report.initialize = 'failed'; report.detail = error instanceof Error ? error.message : String(error); process.exitCode = 1 }
mkdirSync(resolve('.cache'), { recursive: true })
writeFileSync(resolve('.cache/codex-probe.json'), `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
