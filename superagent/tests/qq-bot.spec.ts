/** Official wire shapes and recovery, without connecting to QQ. */
import { afterEach, expect, it, vi } from 'vitest'
import { QQApiError, QQBot, qqIndex } from '../src/cluster/qq-bot.ts'
import { createServer } from 'node:http'

const bots: QQBot[] = []
afterEach(() => { for (const bot of bots.splice(0)) bot.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers() })
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
function bot(request: typeof fetch, event = vi.fn(), report = vi.fn()) {
  const value = new QQBot('123', 'fixture-secret', false, event, report, request); bots.push(value); return value
}
it.each(['manual', 'environment'] as const)('routes token and WebSocket traffic through %s proxy without changing the global dispatcher', async mode => {
  const connections: string[] = [], server = createServer()
  server.on('connect', (request, socket) => { connections.push(request.url!); socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  if (mode === 'environment') {
    for (const name of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) vi.stubEnv(name, `http://127.0.0.1:${port}`)
    vi.stubEnv('no_proxy', ''); vi.stubEnv('NO_PROXY', '')
  }
  const client = new QQBot('123', 'fixture-secret', false, vi.fn(), vi.fn(), undefined,
    { mode, url: mode === 'manual' ? `http://127.0.0.1:${port}` : '', no_proxy: '' })
  bots.push(client)
  try {
    await expect(client.accessToken()).rejects.toBeInstanceOf(QQApiError)
    expect(connections).toContain('bots.qq.com:443')
    vi.spyOn(client, 'accessToken').mockResolvedValue('fixture-token')
    Object.assign(client, { request: vi.fn(async () => response({ url: 'wss://api.sgroup.qq.com/websocket/' })) })
    client.start(); await vi.waitFor(() => expect(connections).toContain('api.sgroup.qq.com:443'))
  } finally { client.stop(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
it('preserves safe network diagnostics without leaking request secrets or arbitrary exception messages', async () => {
  const request = vi.fn<typeof fetch>(async () => { throw Object.assign(new TypeError('fixture-secret fixture-token private-url'), { cause: { code: 'ECONNRESET' } }) })
  const client = bot(request)
  const error = await client.accessToken().catch(error => error)
  expect(error).toBeInstanceOf(QQApiError)
  expect(error.message).toContain('ECONNRESET')
  expect(error.message).toContain('耗时')
  expect(error.message).not.toMatch(/fixture-secret|fixture-token|private-url/)
})
it('bounds the entire ACK including token refresh and never sends a late ACK after its deadline', async () => {
  const request = vi.fn<typeof fetch>(() => new Promise(() => {})), client = bot(request)
  vi.useFakeTimers()
  const pending = client.acknowledge('slow-auth').catch(error => error)
  await vi.advanceTimersByTimeAsync(2100)
  expect(await pending).toMatchObject({ status: 0 })
  expect((await pending).message).toContain('超时')
  expect(request).toHaveBeenCalledOnce()
})
it('bounds ACK response-body reads and classifies them without replaying the request', async () => {
  const request = vi.fn<typeof fetch>(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'fixture-token', expires_in: 7200 })
    : { status: 200, ok: true, text: () => new Promise<string>(() => {}) } as Response)
  const client = bot(request); await client.accessToken(); vi.useFakeTimers()
  const pending = client.acknowledge('slow-body').catch(error => error)
  await vi.advanceTimersByTimeAsync(2100)
  expect((await pending).message).toContain('响应读取：超时')
  expect(request).toHaveBeenCalledTimes(2)
})
it('single-flights token refresh and rejects HTTP 200 business errors without leaking credentials', async () => {
  const request = vi.fn<typeof fetch>(async () => response({ access_token: 'fixture-token', expires_in: '7200' }))
  const client = bot(request)
  expect(await Promise.all([client.accessToken(), client.accessToken()])).toEqual(['fixture-token', 'fixture-token'])
  expect(request).toHaveBeenCalledOnce()
  expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({ appId: '123', clientSecret: 'fixture-secret' })
  const failed = bot(vi.fn(async () => response({ code: 100016, message: 'fixture-secret must not escape' })))
  await expect(failed.accessToken()).rejects.toThrow('100016')
  await expect(failed.accessToken()).rejects.not.toThrow('fixture-secret')
})
it('uses C2C official endpoints, QQBot auth and response reference indexes; times out as unknown', async () => {
  const request = vi.fn<typeof fetch>(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'fixture-token', expires_in: '7200' }) : response({ id: 'sent-id', ext_info: { ref_idx: 'official-ref' } }))
  const client = bot(request)
  expect(await client.send('external-openid', 'answer', 3, 'original-id')).toEqual({ id: 'sent-id', ref_idx: 'official-ref' })
  const [url, options] = request.mock.calls[1]!
  expect(url).toBe('https://api.sgroup.qq.com/v2/users/external-openid/messages')
  expect(options!.headers).toMatchObject({ Authorization: 'QQBot fixture-token' })
  expect(JSON.parse(String(options!.body))).toEqual({ msg_type: 2, markdown: { content: 'answer' }, msg_seq: 3, msg_id: 'original-id' })
  request.mockRejectedValueOnce(new Error('network timed out'))
  await expect(client.send('external-openid', 'late', 4)).rejects.toMatchObject({ unknown: true })
  request.mockResolvedValueOnce(response({}, 200))
  await expect(client.send('external-openid', 'missing receipt', 5)).rejects.toBeInstanceOf(QQApiError)
  expect(qqIndex({ message_scene: { ext: ['msg_idx=own', 'ref_msg_idx=quoted'] } }, 'ref_msg_idx')).toBe('quoted')
})
it('sends ordinary bold replies as Markdown without requiring a keyboard, and text only when explicitly selected', async () => {
  const request = vi.fn<typeof fetch>(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'fixture-token', expires_in: 7200 }) : response({ id: 'sent' }))
  const client = bot(request), text = '如果你是想**切换会话线程**，请在客户端操作。'
  await client.send('owner', text, 1, 'incoming')
  expect(JSON.parse(String(request.mock.calls[1]![1]!.body))).toEqual({ msg_type: 2, markdown: { content: text }, msg_seq: 1, msg_id: 'incoming' })
  await client.send('owner', text, 2, 'incoming', undefined, false)
  expect(JSON.parse(String(request.mock.calls[2]![1]!.body))).toEqual({ msg_type: 0, content: text, msg_seq: 2, msg_id: 'incoming' })
})
it.each([6, 7, 25])('packs %i keyboard buttons into at most five rows and five columns', async count => {
  const request = vi.fn<typeof fetch>(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'fixture-token', expires_in: 7200 }) : response({ id: 'sent' }))
  const client = bot(request), buttons = Array.from({ length: count }, (_, i) => ({ label: '选择 ' + i, token: 'opaque-' + i }))
  await client.send('owner', '菜单', 1, 'incoming', buttons)
  const body = JSON.parse(String(request.mock.calls[1]![1]!.body)), rows = body.keyboard.content.rows
  expect(rows.length).toBeLessThanOrEqual(5)
  expect(rows.flatMap((row: { buttons: unknown[] }) => row.buttons)).toHaveLength(count)
  expect(rows.every((row: { buttons: unknown[] }) => row.buttons.length <= 5)).toBe(true)
  for (const row of rows) for (const button of row.buttons) expect(button.action.permission).toEqual({ type: 2 })
  expect(rows[0].buttons[0].action).toEqual({ type: 2, data: 'opaque-0', permission: { type: 2 }, enter: true, unsupport_tips: '请发送卡片中的文字指令' })
  expect(rows.flatMap((row: any) => row.buttons).every((button: any) => button.action.type === 2 && button.action.enter === true)).toBe(true)
})
it('uses short canonical button.id while forwarding button.token in action.data, and uses event_id for event passive replies', async () => {
  const request = vi.fn<typeof fetch>(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'fixture-token', expires_in: 7200 })
    : String(url).endsWith('/files') ? response({ file_info: 'uploaded-media', ttl: 300 }) : response({ id: 'sent' }))
  const client = bot(request)
  const buttons = [
    { label: '查看详情', token: '查看审批 abcdef1234567890 2' },
    { label: '下一页', token: '菜单 deadbeef 0 下一页' },
  ]
  await client.send('owner', '审批页', 1, 'INTERACTION_CREATE:inter-1', buttons, true, 'event')
  const msgBody = JSON.parse(String(request.mock.calls[1]![1]!.body))
  expect(msgBody).toMatchObject({ msg_type: 2, msg_seq: 1, event_id: 'INTERACTION_CREATE:inter-1' })
  expect(msgBody.msg_id).toBeUndefined()
  const wireButtons = msgBody.keyboard.content.rows[0].buttons
  expect(wireButtons.map((b: { id: string }) => b.id)).toEqual(['btn-1', 'btn-2'])
  for (let i = 0; i < wireButtons.length; i++) {
    expect(wireButtons[i].id).toMatch(/^[a-z0-9-]+$/)
    expect(wireButtons[i].id).not.toBe(buttons[i]!.token)
    expect(wireButtons[i].action.data).toBe(buttons[i]!.token)
  }
  await client.sendImage('owner', 'uploaded-media', 2, 'INTERACTION_CREATE:inter-2', 'event')
  const imgBody = JSON.parse(String(request.mock.calls[2]![1]!.body))
  expect(imgBody).toEqual({ msg_type: 7, media: { file_info: 'uploaded-media' }, msg_seq: 2, event_id: 'INTERACTION_CREATE:inter-2' })
})
it('acknowledges pure interaction_id and tolerates HTTP 204 or empty response bodies', async () => {
  const request = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes('getAppAccessToken')) return response({ access_token: 'fixture-token', expires_in: 7200 })
    if (init?.method === 'PUT' && String(url).endsWith('/interactions/inter-204')) return new Response(null, { status: 204 })
    if (init?.method === 'PUT' && String(url).endsWith('/interactions/inter-empty')) return new Response('', { status: 200 })
    return new Response(null, { status: 500 })
  })
  const client = bot(request)
  await expect(client.acknowledge('inter-204')).resolves.toBeUndefined()
  await expect(client.acknowledge('INTERACTION_CREATE:inter-empty')).resolves.toBeUndefined()
  expect(request.mock.calls[1]![0]).toBe('https://api.sgroup.qq.com/interactions/inter-204')
  expect(request.mock.calls[1]![1]!.method).toBe('PUT')
  expect(JSON.parse(String(request.mock.calls[1]![1]!.body))).toEqual({ code: 0 })
  expect(request.mock.calls[2]![0]).toBe('https://api.sgroup.qq.com/interactions/inter-empty')
  await expect(client.acknowledge('inter-fail')).rejects.toMatchObject({ status: 500 })
})
it('uploads images/files without publishing them, then sends the returned media receipt', async () => {
  const request = vi.fn<typeof fetch>(async url => String(url).includes('getAppAccessToken') ? response({ access_token: 'token', expires_in: 7200 })
    : String(url).endsWith('/files') ? response({ file_info: 'uploaded-media', ttl: 300 }) : response({ id: 'sent-media', ext_info: { ref_idx: 'media-ref' } }))
  const client = bot(request)
  await client.uploadImage('owner', 'image-bytes')
  await client.uploadFile('owner', 'file-bytes', 'result.xlsx')
  expect(JSON.parse(String(request.mock.calls[1]![1]!.body))).toEqual({ file_type: 1, srv_send_msg: false, file_data: 'image-bytes' })
  expect(JSON.parse(String(request.mock.calls[2]![1]!.body))).toEqual({ file_type: 4, srv_send_msg: false, file_data: 'file-bytes', file_name: 'result.xlsx' })
  expect(await client.sendImage('owner', 'uploaded-media', 3, 'original-question')).toEqual({ id: 'sent-media', ref_idx: 'media-ref' })
  expect(JSON.parse(String(request.mock.calls[3]![1]!.body))).toEqual({ msg_type: 7, media: { file_info: 'uploaded-media' }, msg_seq: 3, msg_id: 'original-question' })
})
it('identifies, checks heartbeat ACKs, resumes, then discards an invalid session', async () => {
  vi.useFakeTimers()
  const sockets: FakeSocket[] = []
  class FakeSocket {
    static OPEN = 1
    readyState = 1
    onmessage?: (event: { data: string }) => void
    onclose?: (event: { code: number }) => void
    onerror?: () => void
    sent: { op: number; d: any }[] = []
    constructor(readonly url: URL) { sockets.push(this) }
    send(text: string) { this.sent.push(JSON.parse(text)) }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code }) }
    receive(packet: unknown) { this.onmessage?.({ data: JSON.stringify(packet) }) }
  }
  vi.stubGlobal('WebSocket', FakeSocket)
  const receive = vi.fn(), client = bot(vi.fn(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'token', expires_in: 7200 }) : response({ url: 'wss://api.sgroup.qq.com/websocket/' })), receive)
  client.start(); await vi.waitFor(() => expect(sockets).toHaveLength(1))
  sockets[0]!.receive({ op: 10, d: { heartbeat_interval: 1000 } })
  expect(sockets[0]!.sent[0]).toMatchObject({ op: 2, d: { intents: (1 << 25) | (1 << 26), shard: [0, 1] } })
  sockets[0]!.receive({ op: 0, t: 'READY', s: 10, d: { session_id: 'session' } })
  sockets[0]!.receive({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 11, d: { id: 'message' } })
  expect(receive).toHaveBeenCalledWith({ id: 'message', type: 'C2C_MESSAGE_CREATE', data: { id: 'message' } })
  await vi.advanceTimersByTimeAsync(1000); expect(sockets[0]!.sent.at(-1)).toEqual({ op: 1, d: 11 })
  sockets[0]!.receive({ op: 11 }); await vi.advanceTimersByTimeAsync(1000)
  sockets[0]!.receive({ op: 11 }); sockets[0]!.close()
  await vi.advanceTimersByTimeAsync(1000); expect(sockets).toHaveLength(2)
  sockets[1]!.receive({ op: 10, d: { heartbeat_interval: 1000 } })
  expect(sockets[1]!.sent[0]).toEqual({ op: 6, d: { token: 'QQBot token', session_id: 'session', seq: 11 } })
  sockets[1]!.receive({ op: 9, d: false }); await vi.advanceTimersByTimeAsync(2000)
  expect(sockets).toHaveLength(3); sockets[2]!.receive({ op: 10, d: { heartbeat_interval: 1000 } })
  expect(sockets[2]!.sent[0]!.op).toBe(2)
  await vi.advanceTimersByTimeAsync(2000); expect(sockets[2]!.readyState).toBe(3)
  client.stop(); const total = sockets.length; await vi.advanceTimersByTimeAsync(120000); expect(sockets).toHaveLength(total)
})
it('preserves outer packet.id and inner d.id on WebSocket INTERACTION_CREATE events', async () => {
  const sockets: { onmessage?: (event: { data: string }) => void; close: () => void; readyState: number; send: (text: string) => void }[] = []
  class FakeSocket {
    static OPEN = 1
    readyState = 1
    onmessage?: (event: { data: string }) => void
    onclose?: () => void
    sent: unknown[] = []
    constructor() { sockets.push(this) }
    send(text: string) { this.sent.push(JSON.parse(text)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  vi.stubGlobal('WebSocket', FakeSocket)
  const receive = vi.fn(), client = bot(vi.fn(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'token', expires_in: 7200 }) : response({ url: 'wss://api.sgroup.qq.com/websocket/' })), receive)
  client.start(); await vi.waitFor(() => expect(sockets).toHaveLength(1))
  sockets[0]!.onmessage?.({ data: JSON.stringify({ op: 0, t: 'INTERACTION_CREATE', id: 'INTERACTION_CREATE:inter-1', s: 1, d: { id: 'inter-1', user_openid: 'owner' } }) })
  expect(receive).toHaveBeenCalledWith({ id: 'INTERACTION_CREATE:inter-1', type: 'INTERACTION_CREATE', data: { id: 'inter-1', user_openid: 'owner' } })
  sockets[0]!.onmessage?.({ data: JSON.stringify({ op: 0, t: 'INTERACTION_CREATE', s: 2, d: { id: 'inter-2', user_openid: 'owner' } }) })
  expect(receive).toHaveBeenCalledWith({ id: 'inter-2', type: 'INTERACTION_CREATE', data: { id: 'inter-2', user_openid: 'owner' } })
})
it('reports only callback shape metadata before dispatch, without exposing identities or button data', async () => {
  let socket: { onmessage?: (event: { data: string }) => void }
  class FakeSocket { static OPEN = 1; readyState = 1; onmessage?: (event: { data: string }) => void; constructor() { socket = this } send() {} close() {} }
  vi.stubGlobal('WebSocket', FakeSocket)
  const report = vi.fn(), receive = vi.fn(), client = bot(vi.fn(async url => String(url).includes('getAppAccessToken')
    ? response({ access_token: 'fixture-token', expires_in: 7200 }) : response({ url: 'wss://api.sgroup.qq.com/websocket/' })), receive, report)
  client.start(); await vi.waitFor(() => expect(socket).toBeDefined())
  socket!.onmessage?.({ data: JSON.stringify({ op: 0, t: 'INTERACTION_CREATE', id: 'private-event', d: {
    id: 'private-id', user_openid: 'private-owner', scene: 'c2c', chat_type: 2, data: { resolved: { button_data: 'private-command' } },
  } }) })
  const detail = report.mock.calls.find(call => call[0] === 'interaction_received')![1]
  expect(detail).toContain('"user_openid":"string"')
  expect(detail).not.toMatch(/private-event|private-id|private-owner|private-command/)
  expect(receive).toHaveBeenCalledOnce()
})
