/** Project-local API keys stay outside SQLite, command receipts and API responses. */
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { ClusterError } from './model.ts'

/** Project dotenv credentials, kept outside configuration records and HTTP response bodies. */
export class RuntimeSecrets {
  constructor(readonly file: string) {}
  private source(): string | undefined {
    try { return readFileSync(this.file, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new ClusterError(503, 'secret_read_failed', '无法读取项目的 .env.local 密钥文件，请检查文件权限。')
    }
  }
  read(name: string): string | undefined {
    const source = this.source()
    return source === undefined ? undefined : parseEnv(source)[name] || undefined
  }
  private replace(source: string): void {
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, source, { mode: 0o600, flag: 'wx' })
      renameSync(temporary, this.file)
    } catch {
      throw new ClusterError(503, 'secret_write_failed', '无法保存项目的 .env.local 密钥文件，请检查文件权限。')
    } finally { rmSync(temporary, { force: true }) }
  }
  /** Returns a rollback used if the enclosing SQLite transaction fails. */
  save(name: string, value: string): () => void {
    const previous = this.source(), source = previous ?? '', newline = source.includes('\r\n') ? '\r\n' : '\n'
    const assignment = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*(?:"[^"]*"|'[^']*'|[^\\r\\n]*)[^\\r\\n]*(?:\\r?\\n|$)`, 'gm')
    const entry = `${name}=${value}${newline}`
    const updated = assignment.test(source) ? source.replace(assignment, () => entry)
      : `${source}${source && !source.endsWith('\n') ? newline : ''}${entry}`
    this.replace(updated)
    return () => { if (previous === undefined) rmSync(this.file, { force: true }); else this.replace(previous) }
  }
}
