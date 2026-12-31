import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { claudeOfflineEnvironment, claudeOfflinePolicy } from '../src/executor/adapters/claude-offline.ts'

const clean: string[] = []
const policies: (() => void)[] = []
afterEach(() => { for (const close of policies.splice(0)) close(); for (const directory of clean.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function fixture(readOnly = false, questions = false) {
  const base = resolve('.cache/native-workspaces'); mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'offline-files-')); clean.push(directory)
  const root = join(directory, 'project'); mkdirSync(root)
  writeFileSync(join(root, 'input.txt'), 'Strength=0; missing=null')
  const policy = claudeOfflinePolicy({ directory: root, read_only: readOnly, network_access: false, event: () => {}, request: async () => ({}) }, questions)
  policies.push(policy.close)
  const settings = JSON.parse(readFileSync(policy.args[policy.args.indexOf('--settings') + 1]!, 'utf8'))
  const source = policy.source
  const check = (tool_name: string, tool_input: unknown) => JSON.parse(execFileSync(process.execPath, ['-e', source], {
    input: JSON.stringify({ tool_name, tool_input }), encoding: 'utf8', timeout: 5000, windowsHide: true,
  })).hookSpecificOutput.permissionDecision
  return { directory, root, check, policy, settings }
}
it('defers only the explicit offline AskUserQuestion to the host without approving operations', () => {
  const restricted = fixture(true), questions = fixture(true, true)
  expect(restricted.check('AskUserQuestion', {})).toBe('deny')
  expect(questions.check('AskUserQuestion', {})).toBe('ask')
  expect(questions.check('Write', { file_path: 'unsafe' })).toBe('deny')
  expect(questions.check('Bash', {})).toBe('deny')
})
it('passes valid local reads and writes to the host after validating the native file scope', () => {
  const { root, check, policy, settings } = fixture()
  expect(check('Read', { file_path: join(root, 'input.txt') })).toBe('ask')
  expect(check('Write', { file_path: join(root, 'new', 'output.txt'), content: 'ok' })).toBe('ask')
  expect(check('Edit', { file_path: join(root, 'input.txt') })).toBe('ask')
  expect(check('Glob', { pattern: '**/*.txt' })).toBe('ask')
  expect(check('Grep', { pattern: 'Strength', path: root })).toBe('ask')
  expect(policy.args).toContain('--strict-mcp-config')
  expect(settings.permissions.deny).toContain('mcp__*')
  expect(settings.hooks.PreToolUse[0].hooks[0].command).toMatch(/\|\| exit 2$/)
  expect(settings.permissions.ask).toEqual(['Read','Glob','Grep','Edit','Write'])
  expect(policy.args[policy.args.indexOf('--permission-mode') + 1]).toBe('default')
  expect(policy.args).toContain('--setting-sources=')
})
it.each(['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill', 'mcp__server__tool'])('denies %s before a tool executes', tool => {
  expect(fixture().check(tool, { command: 'node -e fetch(...)', url: 'https://example.com' })).toBe('deny')
})
it('keeps read-only execution read-only even when asked directly to write', () => {
  const { root, check, policy } = fixture(true)
  expect(check('Read', { file_path: join(root, 'input.txt') })).toBe('ask')
  expect(check('Write', { file_path: join(root, 'output.txt') })).toBe('deny')
  expect(check('Edit', { file_path: join(root, 'input.txt') })).toBe('deny')
  expect(policy.tools).not.toContain('Write')
})
it('denies traversal, network paths, protected config, malformed input and absolute glob escapes', () => {
  const { root, check } = fixture()
  for (const file_path of ['../outside.txt', '\\\\server\\share\\file', '//server/share/file', join(root, '.env'), join(root, '.claude/settings.json')])
    expect(check('Read', { file_path })).toBe('deny')
  expect(check('Read', {})).toBe('deny')
  expect(check('Read', null)).toBe('deny')
  expect(check('Glob', { pattern: '../**' })).toBe('deny')
  expect(check('Glob', { pattern: '//server/share/**' })).toBe('deny')
})
it('rejects junction escapes and recursive searches containing them without visiting the target', () => {
  const { directory, root, check } = fixture()
  const outside = join(directory, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'secret.txt'), 'outside')
  symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  expect(check('Read', { file_path: join(root, 'link', 'secret.txt') })).toBe('deny')
  expect(check('Grep', { pattern: 'outside' })).toBe('deny')
  expect(check('Glob', { pattern: '**/*' })).toBe('deny')
})
it('retains only native model connection environment without loading executable settings', () => {
  const { directory } = fixture(), config = join(directory, 'config'); mkdirSync(config)
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://model.invalid',
    ANTHROPIC_AUTH_TOKEN: 'synthetic-token', NODE_OPTIONS: '--require unsafe.cjs', PATH: 'unsafe' },
    hooks: { SessionStart: [{ command: 'unsafe' }] }, apiKeyHelper: 'unsafe', enabledPlugins: { unsafe: true } }))
  const env = claudeOfflineEnvironment({ CLAUDE_CONFIG_DIR: config, PATH: 'original' })
  expect(env.ANTHROPIC_BASE_URL).toBe('https://model.invalid'); expect(env.ANTHROPIC_AUTH_TOKEN).toBe('synthetic-token')
  expect(env.PATH).toBe('original'); expect(env.NODE_OPTIONS).toBeUndefined()
})
