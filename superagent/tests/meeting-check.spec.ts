import { expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { checkDiagnostic, MeetingCheckSchema, runMeetingCheck, safeCheck } from '../src/cluster/meeting-check.ts'

it('diagnoses missing pnpm without exposing stderr or mislabeling test failures', () => {
  for (const message of ['pnpm: command not found', '无法将 pnpm 识别为命令', 'pnpm CommandNotFoundException']) {
    const hint = checkDiagnostic(message + ' private-directory')
    expect(hint).toContain('Corepack')
    expect(hint).not.toContain('private-directory')
  }
  expect(checkDiagnostic('pnpm test failed')).toBeUndefined()
})

it('accepts only the fixed command schema and rejects sensitive approval text', () => {
  const action = { action: 'meeting_test' as const, description: '测试', command: 'node test.cjs' }
  expect(MeetingCheckSchema.safeParse({ ...action, sandbox_permissions: 'all' }).success).toBe(false)
  expect(MeetingCheckSchema.safeParse({ ...action, workdir: '..' }).success).toBe(false)
  expect(safeCheck({ ...action, description: 'fake-credential' }, ['fake-credential'])).toBe(false)
  expect(safeCheck({ ...action, command: 'node test.cjs --token=abcde' }, [])).toBe(false)
})

it('runs a real project check, limits writes to scratch, reports failure and cleans up', async () => {
  const base = resolve('.cache/test-meeting-check')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'project-'))
  try {
    writeFileSync(join(dir, 'source.txt'), 'original')
    writeFileSync(join(dir, 'test.cjs'), `
      const fs = require('node:fs'), path = require('node:path')
      const tmp = process.env.AGENTS_TEST_DIR
      fs.writeFileSync(path.join(tmp, 'temporary.txt'), 'ok')
      console.log(tmp)
      console.log(fs.readFileSync('source.txt','utf8'))
      try { fs.writeFileSync('source.txt','modified') } catch { console.log('write blocked') }
      console.log('fake-sensitive-result')
      console.log('x'.repeat(6400))
      process.exitCode = 7
    `)
    const out = await runMeetingCheck({ action: 'meeting_test', description: '测试', command: 'node test.cjs' },
      dir, undefined, new AbortController().signal, () => {}, ['fake-sensitive-result'])
    expect(readFileSync(join(dir, 'source.txt'), 'utf8')).toBe('original')
    expect(out, JSON.stringify(out)).toMatchObject({ status: 'failed', exit_code: 7 })
    expect(out.stdout?.text).toContain('original')
    expect(out.stdout?.text).toContain('write blocked')
    expect(out.stdout?.text).not.toContain('fake-sensitive-result')
    expect(out.stdout?.truncated).toBe(true)
    expect(out.stdout?.text.length).toBe(6000)
    expect(existsSync(out.stdout!.text.split(/\r?\n/)[0]!)).toBe(false)
  } finally { rmSync(dir, { force: true, recursive: true }) }
}, 30000)
