interface WorkerChannel extends Pick<NodeJS.Process, 'connected' | 'disconnect' | 'exitCode'> {
  send?(message: object, callback: (error: Error | null) => void): boolean
}

/** A one-shot worker must flush the final IPC write before closing the pipe.
 * On Windows an immediate disconnect can lose even a two-page scan with exit code 0. */
export function finishWorker(message: object, channel: WorkerChannel = process) {
  if (!channel.connected || !channel.send) return
  channel.send(message, (error: Error | null) => {
    if (error) channel.exitCode = 1
    if (channel.connected) channel.disconnect()
  })
}
