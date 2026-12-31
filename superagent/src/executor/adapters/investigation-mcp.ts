/** Per-invocation MCP stdio relay. The CLI receives no file handles, server credentials or host environment. */
import { createServer, type Socket } from 'node:net'
import { createServer as httpServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { projectFileOperation } from '../../cluster/investigation-tools.ts'
import { chmodSync, mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callHost, failedReceipt, hostDefinitions, isHostTool } from './host-tools.ts'
import type { NativeSession } from './native-session.ts'
import { investigationServer } from '../../cluster/tool-names.ts'
export { investigationServer, claudeMcpName } from '../../cluster/tool-names.ts'

// No project code, module resolution or executable content from requests.
const relay = "const s=require('node:net').connect(process.argv[1]);s.on('error',()=>process.exit(1));s.on('close',()=>process.exit());process.stdin.pipe(s).pipe(process.stdout)"
/** Optional protocol-specific correlation, local to this pipe. A relay id is not an ACP toolCallId. */
export interface McpObserver {
  waitForStart?(name: string, args: unknown): Promise<void>
  begin(thread: string, name: string, args: unknown, meta: unknown): ((text: string, error: boolean) => void) & { callId?: string }
  reject(): void
}
export async function openInvestigationMcp(session: NativeSession, signal: AbortSignal, confined = false) {
  const api = session.investigation_tools
  const host = hostDefinitions(session)
  if (!api && !host.length) return
  if (api && (api.definitions.some(tool => projectFileOperation(tool.name)) || session.purpose !== 'master_readonly' || !session.read_only || session.permission_mode === 'full'))
    throw new Error('只读工具与当前调用范围不匹配。')
  if (!api?.definitions.length && !host.length) return
  if (session.environment?.kind === 'docker') throw new Error('只读工具不允许跨容器连接宿主管道。')
  signal.throwIfAborted()
  const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'agents-read-'))
  const path = directory ? join(directory, 'mcp') : '\\\\.\\pipe\\agents-read-' + randomUUID()
  const definitions = [...api?.definitions ?? [], ...host].map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters,
    annotations: isHostTool(session, name) ? { readOnlyHint: name.startsWith('agents_read_') }
      : { readOnlyHint: name !== 'project_snapshot', destructiveHint: false } }))
  const clients = new Set<Socket>()
  let closed = false, thread: string | undefined, listed = false
  const ready = Promise.withResolvers<void>(), attached = Promise.withResolvers<void>()
  let observer: McpObserver | undefined
  const seen = new Set<unknown>()
  function protocol() {
    let initialized = false
    return async (line: string, socket: Socket, respond: (id: unknown, payload: object) => void) => {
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
      const bound = method === 'tools/call' && isHostTool(session, params?.name)
      if (bound && !thread && initialized && listed && !closed) {
        // MCP and CLI stdout are independent pipes. Wait only for this invocation's
        // authenticated native events; a timer or MCP frame alone never grants access.
        let timer: NodeJS.Timeout | undefined
        try { await Promise.race([attached.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, 1500) })]) }
        finally { clearTimeout(timer) }
      }
      if (!initialized || !listed || !thread || closed || method !== 'tools/call' || !definitions.some(t => t.name === params?.name)) {
        rejected()
        return respond(id, { error: { code: -32601, message: 'Tool unavailable' } })
      }
      try {
        signal.throwIfAborted()
        if (bound && observer?.waitForStart) await observer.waitForStart(params.name, params.arguments)
        if (closed || socket.destroyed) return
        signal.throwIfAborted()
        session.assertWork?.()
        const finish = observer?.begin(thread, params.name, params.arguments, params._meta)
        // A relay JSON-RPC id is not a native tool call id. Require a matching native start.
        const value = bound ? await callHost(session, params.name, params.arguments, finish?.callId ?? '', thread)
          : await api!.execute(params.name, params.arguments, thread)
        signal.throwIfAborted()
        session.assertWork?.()
        const text = JSON.stringify(value), isError = bound ? failedReceipt(value) : !!value.error
        finish?.(text, isError)
        respond(id, { result: { isError, content: [{ type: 'text', text }] } })
      } catch {
        rejected()
        respond(id, { error: { code: -32603, message: 'Tool execution stopped' } })
      }
    }
  }
  const server = createServer(socket => {
    if (clients.size || closed) { socket.destroy(); return }
    clients.add(socket)
    const processLine = protocol()
    let buffer = ''
    socket.on('error', () => socket.destroy()).once('close', () => clients.delete(socket))
    socket.setEncoding('utf8')
    const respond = (id: unknown, payload: object) => {
      if (!socket.destroyed && !closed && !signal.aborted) socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
    }
    socket.on('data', data => {
      buffer += data
      if (buffer.length > 1024 * 1024) { socket.destroy(); return }
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
        if (line.trim()) void processLine(line, socket, respond).catch(() => socket.destroy())
      }
    })
  })
  // Low-integrity Windows children cannot create stdio pipes. Keep the same
  // one-turn MCP protocol and native call correlation over authenticated loopback.
  let address = ''
  const key = randomUUID(), channel = protocol()
  const local = confined ? httpServer(async (req, res) => {
    const end = (code: number) => { res.writeHead(code); res.end() }
    if (closed || signal.aborted || req.headers.origin || req.headers.host !== address ||
        req.url !== '/mcp' || req.headers.authorization !== 'Bearer ' + key) return end(403)
    if (req.method !== 'POST') return end(405)
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return end(415)
    try {
      req.setEncoding('utf8')
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024 * 1024) return end(413)
      }
      if (closed || signal.aborted || req.socket.destroyed) return end(410)
      await channel(body, req.socket, (id, payload) => {
        if (closed || signal.aborted || req.socket.destroyed) return
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
      })
      if (!res.headersSent) end(202)
    } catch { if (!res.headersSent) end(400) }
  }) : undefined
  const close = () => {
    if (closed) return
    closed = true
    ready.resolve()
    attached.resolve()
    signal.removeEventListener('abort', close)
    for (const client of clients) client.destroy()
    if (local) { local.close(); local.closeAllConnections() }
    else server.close()
    if (directory) { try { rmdirSync(directory) } catch { /* never remove other files */ } }
  }
  try {
    if (directory) chmodSync(directory, 0o700)
    if (local) {
      if (process.platform !== 'win32' || api || !session.network_access || session.read_only ||
          !session.isolated_workspace && !session.direct_workspace || !session.resource || !session.assertWork || session.resourceBoundary !== 'workspace')
        throw new Error('本轮未授权当前工作区的宿主协作工具。')
      session.assertWork()
      await new Promise<void>((yes, no) => { local.once('error', no); local.listen(0, '127.0.0.1', yes) })
      local.on('error', close)
      const endpoint = local.address()
      if (!endpoint || typeof endpoint === 'string' || endpoint.address !== '127.0.0.1') throw new Error('无法确认本机宿主协作工具地址。')
      address = '127.0.0.1:' + endpoint.port
    } else {
      await new Promise<void>((yes, no) => { server.once('error', no); server.listen(path, yes) })
      server.on('error', close)
    }
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    return { close, ready: ready.promise, get listed() { return listed && !closed },
      bind(id: string, monitor?: McpObserver) {
        if (!id || closed || thread && (thread !== id || observer !== monitor)) throw new Error('调查工具会话已失效。')
        thread = id
        observer = monitor
        attached.resolve()
      },
      http: local ? { type: 'http', url: 'http://' + address + '/mcp', headers: { Authorization: 'Bearer ' + key } } : undefined,
      config: { command: process.execPath, args: ['--no-addons', '-e', relay, path] } }
  } catch (error) { close(); throw error }
}
