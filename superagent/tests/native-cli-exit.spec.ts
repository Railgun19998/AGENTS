import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { ResidentCli } from '../src/executor/adapters/resident-cli.ts'

async function isolated(script: string) {
  const child = spawn(process.execPath, ['-e', [
    'process.stdin.resume()',
    script,
    'process.stdout.write("ready\\n")',
  ].join('\n')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const cli = new ResidentCli(child)
  await once(cli.lines, 'line')
  cli.isolatedTurnComplete = true
  return cli
}

it('drains late isolated output and waits for a normal exit before releasing the CLI', async () => {
  const cli = await isolated('process.stdin.once("end", () => { process.stdout.write("x".repeat(1024 * 1024)); process.exitCode = 17 })')
  const late: string[] = []
  cli.listen(cli.lines, 'line', line => late.push(line))
  await Promise.all([cli.close(), cli.close()])
  expect(await cli.closed).toBe(17)
  expect(cli.child.exitCode).toBe(17)
  expect(late).toEqual([])
  expect(cli.healthy()).toBe(false)
})

it('still stops a local isolated server that refuses EOF and verifies close', async () => {
  const cli = await isolated('setInterval(() => {}, 1000)')
  await cli.close()
  await cli.closed
  expect(cli.child.exitCode != null || cli.child.signalCode != null).toBe(true)
  expect(cli.healthy()).toBe(false)
})
