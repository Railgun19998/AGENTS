/** Writable HTTP response double: exercises streaming/backpressure instead of only res.end(Buffer). */
import { Writable } from 'node:stream'
import type { ServerResponse } from 'node:http'
export function captureResponse() {
  let status = 0, headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  const response = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done() } }) as Writable & {
    headersSent: boolean; writeHead(code: number, value?: Record<string, string>): void
  }
  response.headersSent = false
  response.writeHead = (code, value = {}) => { status = code; headers = value; response.headersSent = true }
  return { response: response as unknown as ServerResponse, result: () => ({ status, headers, content: Buffer.concat(chunks) }) }
}
