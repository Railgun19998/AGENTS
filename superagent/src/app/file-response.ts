/** Explicit binary responses keep ordinary management endpoints JSON-only. */
export class FileResponse {
  constructor(readonly data: Buffer, readonly headers: Record<string, string>) {}
}
