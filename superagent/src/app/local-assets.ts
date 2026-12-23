/** Revalidate the stable module entry; content-hashed chunks can be cached immutably. */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'

interface Asset { stamp: string; data: Buffer; hash: string; gzip?: Buffer }
/** Serves local application assets. */
export class LocalAssets {
  private readonly files = new Map<string, Asset>()
  constructor(private readonly directory: string) {}
  private read(name: string): Asset {
    const path = resolve(this.directory, name), stat = statSync(path), stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
    const cached = this.files.get(name)
    if (cached?.stamp === stamp) return cached
    const data = readFileSync(path), hash = createHash('sha256').update(data).digest('hex').slice(0, 16)
    const asset = { stamp, data, hash }
    this.files.set(name, asset)
    return asset
  }
  serve(path: string, req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): boolean {
    if (path !== '/local-ui.js' && !/^\/visual-[A-Za-z0-9_.-]+\.js$/.test(path)) return false
    let asset: Asset
    try { asset = this.read(path.slice(1)) }
    catch { res.writeHead(404, { ...headers, 'cache-control': 'no-store' }); res.end(); return true }
    const responseHeaders = { ...headers, 'content-type': 'text/javascript; charset=utf-8', vary: 'Accept-Encoding',
      'cache-control': path === '/local-ui.js' ? 'no-cache' : 'public, max-age=31536000, immutable', etag: `W/"${asset.hash}"` }
    if (req.headers['if-none-match']?.split(',').some(tag => tag.trim().replace(/^W\//, '') === `"${asset.hash}"` || tag.trim() === '*')) {
      res.writeHead(304, responseHeaders); res.end(); return true
    }
    const gzip = req.headers['accept-encoding']?.split(',').some(part => {
      const [name, ...parameters] = part.trim().split(';')
      return name === 'gzip' && !parameters.some(parameter => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(parameter))
    })
    const data = gzip ? asset.gzip ??= gzipSync(asset.data) : asset.data
    res.writeHead(200, { ...responseHeaders, ...(gzip ? { 'content-encoding': 'gzip' } : {}), 'content-length': String(data.length) })
    res.end(data); return true
  }
}
