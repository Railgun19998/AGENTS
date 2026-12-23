/** Explicit binary responses keep ordinary management endpoints JSON-only. */
import type { Readable } from 'node:stream'

/** Carries a buffered download and its response headers. */
export class FileResponse {
  constructor(readonly data: Buffer, readonly headers: Record<string, string>) {}
}
/** Pairs a streamed download with its headers and cleanup callback. */
export class StreamFileResponse {
  constructor(readonly stream: Readable, readonly headers: Record<string, string>, readonly close: () => void | Promise<void>) {}
}
export function fileHeaders(name: string, mediaType: string, bytes: number, preview = false): Record<string, string> {
  return { 'content-type': mediaType + (preview && /^(?:text\/|application\/json$)/.test(mediaType) ? '; charset=utf-8' : ''), 'content-length': String(bytes), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-disposition': `${preview && /^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(mediaType) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts" }
}
