import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { prepareWindowsState } from './windows-state.ts'

/** Bind before opening any state. The OS releases the lock even on a forced stop. */
export async function listenLocal(port: number, directory: string) {
  const server = createServer()
  const listening = once(server, 'listening')
  server.listen(port, '127.0.0.1')
  await listening
  let lease: DatabaseSync | undefined
  try {
    const path = join(directory, 'local-host.lock')
    if (process.platform === 'win32') prepareWindowsState(path)
    else mkdirSync(directory, { recursive: true, mode: 0o700 })
    // Use a separate empty file. Diagnostics and backups still need the task database.
    lease = new DatabaseSync(path)
    lease.exec('BEGIN EXCLUSIVE')
    return { server, lease }
  } catch (cause) {
    server.close()
    lease?.close()
    throw new Error('无法独占 AGENTS 数据目录，请检查是否已有实例运行或目录不可写。', { cause })
  }
}
