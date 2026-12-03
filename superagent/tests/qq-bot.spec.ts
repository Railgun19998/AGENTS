/** Official wire shapes and recovery, without connecting to QQ. */
import { afterEach, expect, it, vi } from 'vitest'
import { QQApiError, QQBot, qqIndex } from '../src/cluster/qq-bot.ts'

const bots: QQBot[] = []
afterEach(() => { for (const bot of bots.splice(0)) bot.stop(); vi.unstubAllGlobals(); vi.useRealTimers() })
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
function bot(request: typeof fetch, event = vi.fn(), report = vi.fn()) {
  const value = new QQBot('123', 'fixture-secret', false, event, report, request); bots.push(value); return value
}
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
  expect(rows[0].buttons[0].action).toMatchObject({ type: 1, permission: { type: 0, specify_user_ids: ['owner'] }, unsupport_tips: '请使用文字菜单' })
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
