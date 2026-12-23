import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'

// Some Windows hosts allocate low ephemeral ports that Fetch rejects before
// sending a request. Bind a high loopback port directly, without a probe race.
export async function listenForFetch(server: Server): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(20000, 49000)
    try {
      const ready = once(server, 'listening')
      server.listen(port, '127.0.0.1')
      await ready
      return port
    } catch (error) {
      if (attempt >= 12 || !['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
}
