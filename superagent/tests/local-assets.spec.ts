import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { LocalAssets } from '../src/app/local-assets.ts'

const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agents-assets-')); directories.push(dir)
  writeFileSync(join(dir, 'local-ui.js'), 'export const data = ' + JSON.stringify('repeat '.repeat(500)))
  writeFileSync(join(dir, 'visual-example-hash.js'), 'export const chart = true')
  const assets = new LocalAssets(dir)
  const get = (path: string, headers: Record<string, string> = {}) => {
    let status = 0, responseHeaders: Record<string, string> = {}, body: Buffer | undefined
    const handled = assets.serve(path, { headers } as IncomingMessage, {
      writeHead(code: number, value: Record<string, string>) { status = code; responseHeaders = value },
      end(value?: Buffer) { body = value },
    } as unknown as ServerResponse, { 'cache-control': 'no-store' })
    return { handled, status, headers: responseHeaders, body }
  }
  return { dir, assets, get }
}
it('revalidates the module entry, compresses JavaScript and returns an empty conditional response', () => {
  const { get } = fixture(), version = '/local-ui.js'
  const plain = get(version), compressed = get(version, { 'accept-encoding': 'br, gzip' })
  expect(plain.headers['cache-control']).toBe('no-cache')
  expect(compressed.headers['content-encoding']).toBe('gzip')
  expect(compressed.body!.length).toBeLessThan(plain.body!.length)
  expect(gunzipSync(compressed.body!)).toEqual(plain.body)
  const conditional = get(version, { 'if-none-match': compressed.headers.etag! })
  expect(conditional.status).toBe(304); expect(conditional.body).toBeUndefined()
  expect(get('/local-ui.js').headers['cache-control']).toBe('no-cache')
  expect(get('/visual-example-hash.js').headers['cache-control']).toContain('immutable')
  expect(get(version, { 'accept-encoding': 'gzip;q=0' }).headers['content-encoding']).toBeUndefined()
})
it('changes the ETag when the bundle is replaced and rejects arbitrary paths', () => {
  const { dir, get } = fixture(), previous = get('/local-ui.js').headers.etag!
  writeFileSync(join(dir, 'local-ui.js'), 'export const changed = true')
  expect(get('/local-ui.js').headers.etag).not.toBe(previous)
  expect(get('/local-ui.js', { 'if-none-match': previous }).status).toBe(200)
  expect(get('/../.env.local').handled).toBe(false)
  expect(get('/visual-missing.js').status).toBe(404)
})
