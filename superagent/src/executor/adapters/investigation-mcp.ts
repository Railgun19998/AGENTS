/** Per-invocation MCP stdio relay. The CLI receives no file handles, server credentials or host environment. */
import { createServer, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { ProjectReadLimit } from '../../cluster/investigation-tools.ts'
import { chmodSync, mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeSession } from './native-session.ts'

// No project code, module resolution or executable content from requests.
const relay = "const s=require('node:net').connect(process.argv[1]);s.on('error',()=>process.exit(1));s.on('close',()=>process.exit());process.stdin.pipe(s).pipe(process.stdout)"
export const investigationServer = 'agents_read'
/** Optional protocol-specific correlation, local to this pipe. A relay id is not an ACP toolCallId. */
export interface McpObserver {
  begin(thread: string, name: string, args: unknown, meta: unknown): (text: string, error: boolean) => void
  reject(): void
}
export async function openInvestigationMcp(session: NativeSession, signal: AbortSignal) {
  const api = session.investigation_tools ?? session.agy_lookup
  if (!api) return
  const lookup = session.agy_lookup
  if (lookup ? !session.agy_search || session.investigation_tools || session.purpose || session.peer_answer || !session.assertWork ||
      (!session.no_subagents && !(session.formal_worker && session.delegation_policy)) || session.environment && session.environment.kind !== 'local' ||
      lookup.definitions.some(tool => !['project_list', 'project_find', 'project_search'].includes(tool.name))
    : session.purpose !== 'master_readonly' || !session.read_only || session.permission_mode === 'full')
    throw new Error('只读工具与当前调用范围不匹配。')
  if (!api.definitions.length) return
  if (session.environment?.kind === 'docker') throw new Error('只读工具不允许跨容器连接宿主管道。')
  signal.throwIfAborted()
  const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'agents-read-'))
  const path = directory ? join(directory, 'mcp') : '\\\\.\\pipe\\agents-read-' + randomUUID()
  const definitions = api.definitions.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters,
    annotations: { readOnlyHint: name !== 'project_snapshot', destructiveHint: false } }))
  const clients = new Set<Socket>()
  let closed = false, thread: string | undefined, listed = false
  const ready = Promise.withResolvers<void>()
  let observer: McpObserver | undefined
  const seen = new Set<unknown>()
  const server = createServer(socket => {
    if (clients.size || closed) { socket.destroy(); return }
    clients.add(socket)
    let initialized = false, buffer = ''
    socket.on('error', () => socket.destroy()).once('close', () => clients.delete(socket))
    socket.setEncoding('utf8')
    const respond = (id: unknown, payload: object) => {
      if (!socket.destroyed && !closed && !signal.aborted) socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
    }
    const processLine = async (line: string) => {
      const { jsonrpc, id, method, params } = JSON.parse(line)
      const rejected = () => { if (method === 'tools/call') observer?.reject() }
      if (jsonrpc !== '2.0' || id === undefined) return rejected()
      if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || seen.has(id) || seen.size >= 256) {
        rejected()
        return respond(id, { error: { code: -32600, message: 'Invalid or duplicate request' } })
      }
      seen.add(id)
      if (method === 'initialize' && !initialized) {
        initialized = true
        return respond(id, { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: investigationServer, version: '1' } } })
      }
      if (method === 'ping') return respond(id, { result: {} })
      if (initialized && method === 'tools/list') {
        if (closed || socket.destroyed || signal.aborted) return
        respond(id, { result: { tools: definitions } })
        listed = true
        ready.resolve()
        return
      }
      if (!initialized || !listed || !thread || closed || method !== 'tools/call' || !definitions.some(t => t.name === params?.name)) {
        rejected()
        return respond(id, { error: { code: -32601, message: 'Tool unavailable' } })
      }
      try {
        signal.throwIfAborted()
        session.assertWork?.()
        const finish = observer?.begin(thread, params.name, params.arguments, params._meta)
        const value = await api.execute(params.name, params.arguments, thread).catch(error => {
          // A valid MCP request can exhaust the same budget as read_file.
          // Finish the paired error receipt without reissuing the operation.
          if (!observer || !(error instanceof ProjectReadLimit)) throw error
          return { error: 'project_probe_budget', limit: error.limit }
        })
        signal.throwIfAborted()
        session.assertWork?.()
        const text = JSON.stringify(value), isError = !!value.error
        finish?.(text, isError)
        respond(id, { result: { isError, content: [{ type: 'text', text }] } })
      } catch {
        rejected()
        respond(id, { error: { code: -32603, message: 'Tool execution stopped' } })
      }
    }
    socket.on('data', data => {
      buffer += data
      if (buffer.length > 1024 * 1024) { socket.destroy(); return }
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
        if (line.trim()) void processLine(line).catch(() => socket.destroy())
      }
    })
  })
  const close = () => {
    if (closed) return
    closed = true
    ready.resolve()
    signal.removeEventListener('abort', close)
    for (const client of clients) client.destroy()
    server.close()
    if (directory) { try { rmdirSync(directory) } catch { /* never remove other files */ } }
  }
  try {
    if (directory) chmodSync(directory, 0o700)
    await new Promise<void>((yes, no) => { server.once('error', no); server.listen(path, yes) })
    server.on('error', close)
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    return { close, ready: ready.promise, get listed() { return listed && !closed },
      bind(id: string, monitor?: McpObserver) {
        if (!id || closed || thread && (thread !== id || observer !== monitor)) throw new Error('调查工具会话已失效。')
        thread = id
        observer = monitor
      },
      config: { command: process.execPath, args: ['--no-addons', '-e', relay, path] } }
  } catch (error) { close(); throw error }
}
