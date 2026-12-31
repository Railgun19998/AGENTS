import { afterEach, expect, it, vi } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixedVolume, PlanningProbe } from '../src/cluster/planning-probe.ts'
import { bindProjectCompatibility, routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { inspectionReasoner } from '../src/cluster/master-readonly.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import type { ReviewRead } from '../src/cluster/read-approval.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { PlanningWeb } from '../src/cluster/planning-web.ts'
import * as inputs from '../src/cluster/attachment-input.ts'
import { docx, xlsx, pptx } from './fixtures/office.ts'
import { scanPdf } from './fixtures/scan-pdf.ts'
import { createCanvas } from '@napi-rs/canvas'
import { attachmentImages } from '../src/cluster/attachments.ts'

it('accepts secondary fixed volumes and rejects UNC, mappings, aliases and unknown drives', () => {
  const volume = (target: string, type: number) => ({
    query: (_drive: string, buffer: Buffer) => buffer.write(target + '\0', 'utf16le'),
    type: () => type,
  })
  const local = '\\Device\\HarddiskVolume12'
  expect(fixedVolume('D:\\', volume(local, 3))).toBe(true)
  for (const code of [0, 1, 2, 4, 5, 6]) expect(fixedVolume('X:\\', volume(local, code))).toBe(false)
  for (const target of ['\\Device\\Mup\\server', '\\??\\C:\\alias', '\\Device\\LanmanRedirector', ''])
    expect(fixedVolume('X:\\', volume(target, 3))).toBe(false)
  expect(fixedVolume('\\\\server\\share\\', volume(local, 3))).toBe(false)
})

const io = vi.hoisted(() => ({ beforeOpen: undefined as (() => void) | undefined,
  afterRead: undefined as (() => void) | undefined, reads: 0 }))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => { io.beforeOpen?.(); return actual.openSync(...args) },
    readSync: (...args: Parameters<typeof actual.readSync>) => { io.reads++; const count = actual.readSync(...args); io.afterRead?.(); return count },
  }
})

const directories: string[] = []
let host: ReturnType<typeof clusterHost> | undefined
afterEach(() => {
  io.beforeOpen = undefined; io.afterRead = undefined; io.reads = 0
  host?.close(); host = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function fixture(workspace = false) {
  const base = workspace ? join(process.cwd(), '.cache') : tmpdir()
  if (workspace) mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'planning-probe-')); directories.push(directory)
  const root = join(directory, 'project'); mkdirSync(root)
  mkdirSync(join(root, 'src')); writeFileSync(join(root, 'README.md'), 'Project overview\nStrength=0\nUntested=null\n')
  writeFileSync(join(root, 'src/main.ts'), 'export const value = 42\n// literal a.*b\n')
  writeFileSync(join(directory, 'outside.txt'), 'outside-marker')
  return { directory, root, probe: new PlanningProbe(root, () => {}, new AbortController().signal) }
}
const read = (path: string) => ({ action: 'project_read', path, start_line: 1, lines: 10 })
it.runIf(process.platform === 'win32')('rejects excluded and external paths before opening either file, preserving the scope boundary', () => {
  const { root, directory, probe } = fixture()
  mkdirSync(join(root, 'build'))
  writeFileSync(join(root, 'build/manifest.json'), '{}')
  const denied = (path: string, kind: string) => expect(() => probe.authorizeNativeText(path, 1).close())
    .toThrow(expect.objectContaining({ reason: 'scope', kind }))
  denied(join(root, 'build/manifest.json'), 'excluded')
  denied(join(root, 'src/.env'), 'excluded')
  denied(join(directory, 'build/manifest.json'), 'scope')
  denied(join(directory, 'outside.txt'), 'scope')
  denied(join(root, 'README.md:stream'), 'scope')
  expect(io.reads).toBe(0)
})

it.runIf(process.platform === 'win32')('isolates a missing native read only beneath verified project directories', () => {
  const { root, probe } = fixture()
  const open = (path: string) => () => probe.authorizeNativeText(join(root, path), 1).close()
  expect(open('src/missing.py')).toThrow(expect.objectContaining({ reason: 'missing' }))
  expect(open('absent/missing.py')).toThrow(expect.objectContaining({ reason: 'file' }))
  expect(open('README.md/missing.py')).toThrow(expect.objectContaining({ reason: 'file' }))
  expect(open('src/.env')).toThrow(expect.objectContaining({ reason: 'scope' }))
  expect(() => probe.authorizeNativeText(join(root, 'src/missing.py'), 1, undefined, false))
    .toThrow(expect.objectContaining({ reason: 'file' }))
})
const search = (query: string, path = '.') => ({ action: 'project_search', path, query })

it.runIf(process.platform === 'win32')('pins a dynamic reference for exactly one reviewed native read without exposing source or relaxing other readers', async () => {
  const { root, probe } = fixture()
  const name = 'src/init-dev-signing.ps1', file = join(root, name)
  const source = ['$storePassword = $random', '"storePassword=$storePassword"', "'keyPassword=$storePassword'"].join('\n')
  writeFileSync(file, source)
  const request = () => probe.authorizeNativeText(file, 2, 2, true, 'read', true)
  expect(() => probe.authorizeNativeText(file, 2, 2).close()).toThrow(expect.objectContaining({ kind: 'sensitive' }))
  expect(() => probe.authorizeNativeText(file, 2, 2, true, 'search', true).close()).toThrow()
  expect(() => probe.authorizeNativeText(file, 2, 2, false, 'read', true).close()).toThrow()
  expect(() => probe.checkCommandText(source)).toThrow()
  expect(await probe.execute(read(name))).toEqual({ error: 'project_probe_denied' })
  expect(await probe.execute(search('storePassword'))).toMatchObject({ matches: [] })
  const publish = vi.fn(), publisher = new PlanningProbe(root, () => {}, new AbortController().signal, [], publish)
  expect(await publisher.execute({ action: 'project_snapshot', path: name })).toEqual({ error: 'project_probe_denied' })
  expect(publish).not.toHaveBeenCalled()
  const lock = request(), line = '"storePassword=$storePassword"'
  try {
    expect(JSON.parse(JSON.stringify(lock.review))).toEqual({ path: name, first: 2, last: 2 })
    expect(lock.review?.validate()).toBe(true)
    expect(lock.verify(line)).toBe(false)
    expect(() => writeFileSync(file, 'replace')).toThrow()
    expect(lock.review?.approve()).toBe(true)
    expect(lock.review?.approve()).toBe(false)
    expect(lock.verify(source)).toBe(false)
    expect(lock.verify(line)).toBe(true)
  } finally { lock.close() }
  expect(lock.verify(line)).toBe(false)
  const next = request()
  try { expect(next.verify(line)).toBe(false) } finally { next.close() }
  expect(next.review?.approve()).toBe(false)
  writeFileSync(file, 'ordinary')
  const ordinary = probe.authorizeNativeText(file, 1, undefined, true, 'read', true)
  try { expect(ordinary.review).toBeUndefined(); expect(ordinary.verify('ordinary')).toBe(true) } finally { ordinary.close() }
})
it.runIf(process.platform === 'win32')('distinguishes references from possible literals and keeps all of them blocked without owner policy', () => {
  const { root, directory } = fixture()
  const probe = new PlanningProbe(root, () => {}, new AbortController().signal, ['pinned-marker'])
  const open = (file: string) => probe.authorizeNativeText(file, 1, 1, true, 'read', true)
  const valid = [
    ['source.ps1', '$password = [Convert]::ToBase64String($bytes)'],
    ['script.ps1', '$password = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))'],
    ['configure.sh', 'password="$DYNAMIC_VALUE"'], ['run.ps1', '$keyPassword = $env:PASS'],
    ['settings.py', 'password = os.environ["DYNAMIC_VALUE"]'],
    ['config.ts', 'const apiKey = process.env.DYNAMIC_VALUE;'],
    ['options.kt', 'val password = System.getenv("DYNAMIC_VALUE")'],
  ] as const
  for (const [name, source] of valid) {
    const path = join(root, name)
    writeFileSync(path, source)
    const lock = open(path)
    try {
      expect(lock.review?.path, name).toBe(name)
      expect(lock.review?.reason).toBeUndefined()
      expect(lock.verify(source)).toBe(false)
    } finally { lock.close() }
  }
  const dynamic = '$password = $random'
  const denied = (file: string) => expect(() => probe.authorizeNativeText(file, 1, 1).close(), file).toThrow()
  const reviewed = (file: string, source: string, reason: string) => {
    denied(file)
    const lock = open(file)
    try {
      expect(lock.review?.reason, file).toBe(reason)
      expect(JSON.stringify(lock.review)).not.toContain('$random')
      expect(lock.verify(source)).toBe(false)
      expect(lock.review?.approve()).toBe(true)
      expect(lock.review?.approve()).toBe(false)
      expect(lock.verify(source)).toBe(true)
    } finally { lock.close() }
  }
  for (const suffix of ['password = plain', 'password = "plain"', 'password = $random + "suffix"',
    'password = "$random-suffix"', "password = '$random'", 'password = $env:VALUE ?? "fallback"',
    '$random = "plaintext"', "$env:VALUE = 'plaintext'\n$keyPassword = $env:VALUE",
    'password = $ghp_abcdefghijklmnopqrstuvwx', 'Bearer abcdefghijklmn', 'sk-abcdefghijklmnopqrstuvwx',
    'https://user:pass@example.test', '-----BEGIN PRIVATE KEY-----', '-----BEGIN CERTIFICATE-----', 'pinned-marker']) {
    const file = join(root, 'mixed.ps1')
    writeFileSync(file, dynamic + '\n' + suffix)
    if (suffix === 'pinned-marker') {
      denied(file)
      expect(() => open(file).close()).toThrow(expect.objectContaining({ kind: 'sensitive' }))
    } else reviewed(file, dynamic, 'sensitive_literal')
  }
  for (const name of ['../external.ps1', '.private.ps1', 'credentials.ps1', 'unsafe\u202e.ps1', 'secretdata.ps1',
    'config.json', 'reference.txt', 'template.ps1.psd1']) {
    const file = join(root, name)
    writeFileSync(file, dynamic)
    if (name.includes('\u202e')) {
      denied(file)
      expect(() => open(file).close()).toThrow(expect.objectContaining({ kind: 'scope' }))
    } else reviewed(file, dynamic, name.startsWith('../') ? 'external_sensitive'
      : name === '.private.ps1' || name === 'credentials.ps1' ? 'excluded_sensitive' : 'sensitive_literal')
  }
  const fallback = 'password = os.getenv("OPTION", "literal")', assigned = "process.env.VALUE = 'literal';"
  writeFileSync(join(root, 'fallback.py'), fallback)
  reviewed(join(root, 'fallback.py'), fallback, 'sensitive_literal')
  writeFileSync(join(root, 'assigned.ts'), assigned + '\nconst apiKey = process.env.VALUE;')
  reviewed(join(root, 'assigned.ts'), assigned, 'sensitive_literal')
  linkSync(join(directory, 'external.ps1'), join(root, 'alias.ps1'))
  denied(join(root, 'alias.ps1'))
  expect(() => open(join(root, 'alias.ps1')).close()).toThrow()
})

it.runIf(process.platform === 'win32')('applies the selected owner policy to one pinned file and never broadens other readers', async () => {
  const { root, directory, probe } = fixture()
  mkdirSync(join(root, 'build', '.meta'), { recursive: true })
  mkdirSync(join(directory, 'project-extra'))
  for (const [name, first, reason] of [
    ['build/.meta/output-metadata.json', 'build-output', 'excluded'],
    ['.local.env', 'password=sample-value', 'excluded_sensitive'],
    ['src/config.txt', 'password=sample-value', 'sensitive_literal'],
    ['src/config.ps1', '$password = $env:VALUE', undefined],
    ['../project-extra/report.txt', 'outside', 'external'],
    ['../project-extra/.env', 'password=sample-value', 'external_sensitive'],
  ] as const) {
    const path = join(root, name), external = name.startsWith('../')
    writeFileSync(path, first + '\nrequested-line')
    const open = (mode?: true | 'auto' | 'full') => probe.authorizeNativeText(path, 2, 2, true, 'read', mode)
    for (const mode of [true, 'auto', 'full'] as const) {
      const lock = open(mode)
      try {
        expect(lock.external).toBe(external)
        expect(lock.stat.isFile()).toBe(true)
        expect(lock.locator.path).toBe(external ? name.split('/').at(-1) : name)
        expect(() => writeFileSync(path, 'changed')).toThrow()
        if (mode === true || mode === 'auto' && external) {
          expect(JSON.parse(JSON.stringify(lock.review))).toEqual({
            path: external ? path : name, first: 2, last: 2, ...(reason && { reason }),
          })
          expect(lock.verify('requested-line')).toBe(false)
          expect(lock.review?.approve()).toBe(true)
          expect(lock.review?.approve()).toBe(false)
        } else expect(lock.review).toBeUndefined()
        expect(lock.verify(first)).toBe(false)
        expect(lock.verify('requested-line')).toBe(true)
      } finally { lock.close() }
      expect(lock.verify('requested-line')).toBe(false)
      expect(() => probe.authorizeNativeText(path, 2, 2, false, 'read', mode).close()).toThrow()
      expect(() => probe.authorizeNativeText(path, 2, 2, true, 'search', mode).close()).toThrow()
    }
    expect(() => open().close()).toThrow()
    const next = open(true)
    try { expect(next.verify('requested-line')).toBe(false) } finally { next.close() }
    expect(() => probe.apiText(path)).toThrow()
    expect(await probe.execute(read(name))).toEqual({ error: 'project_probe_denied' })
  }
})

it.each(['ask', 'auto', 'full'] as const)('binds %s to the project reader without enabling external traversal or exposing host keys', async mode => {
  const { root, directory } = fixture()
  const publish = vi.fn(file => { const { data: _data, text: _text, pages: _pages, ...ref } = file; return ref })
  const probe = new PlanningProbe(root, () => {}, new AbortController().signal, ['registered-marker'], publish, mode)
  const name = 'build/.metadata/test.env', path = join(root, name), source = 'password=fixture-value'
  mkdirSync(join(root, 'build/.metadata'), { recursive: true })
  writeFileSync(path, source)
  writeFileSync(join(root, 'build/.metadata/restricted.txt'), 'password=registered-marker')
  writeFileSync(join(root, 'src/ordinary.ts'), source)
  const listing = await probe.execute({ action: 'project_list', path: '.' })
  const found = await probe.execute({ action: 'project_find', path: '.', query: '.env' })
  const matches = await probe.execute(search('password'))
  const request = await probe.execute(read(name))
  const snapshot = await probe.execute({ action: 'project_snapshot', path: name })
  const ordinary = await probe.execute(read('src/ordinary.ts'))
  if (mode === 'ask') {
    expect(listing.entries).not.toContainEqual({ path: 'build', kind: 'directory' })
    expect(found.entries).toEqual([])
    expect(matches.matches).toEqual([])
    for (const result of [request, snapshot, ordinary]) expect(result).toEqual({ error: 'project_probe_denied' })
    expect(() => probe.apiText(path)).toThrow()
    expect(() => probe.checkNativePath(path)).toThrow()
    expect(publish).not.toHaveBeenCalled()
  } else {
    expect(listing.entries).toContainEqual({ path: 'build', kind: 'directory' })
    expect(found.entries).toEqual([{ path: name, kind: 'text' }])
    expect(matches.matches).toEqual(expect.arrayContaining([
      { path: name, line: 1, text: source }, { path: 'src/ordinary.ts', line: 1, text: source },
    ]))
    expect(matches.matches).toHaveLength(2)
    for (const result of [request, ordinary]) expect(result).toMatchObject({ content: source })
    expect(snapshot).toMatchObject({ path: name, attachment: expect.any(Object) })
    expect(publish).toHaveBeenCalledOnce()
    expect(probe.apiText(path, 'search').text).toBe(source)
    expect(() => probe.checkNativePath(path)).not.toThrow()
    if (process.platform === 'win32') {
      const lock = probe.authorizeNativeText(path, 1, undefined, false)
      try { expect(lock.validate()).toBe(true) } finally { lock.close() }
    }
  }
  const before = publish.mock.calls.length
  for (const blocked of ['build/.metadata/restricted.txt', '../outside.txt', 'build/../../outside.txt',
    join(directory, 'outside.txt'), 'README.md:stream']) {
    expect(await probe.execute(read(blocked))).toEqual({ error: 'project_probe_denied' })
    expect(await probe.execute({ action: 'project_snapshot', path: blocked })).toEqual({ error: 'project_probe_denied' })
  }
  expect(publish).toHaveBeenCalledTimes(before)
  for (const blocked of ['..', directory]) {
    expect(await probe.execute({ action: 'project_list', path: blocked })).toEqual({ error: 'project_probe_denied' })
    expect(await probe.execute(search('outside', blocked))).toEqual({ error: 'project_probe_denied' })
  }
  expect(await probe.execute({ ...read(name), permission_mode: 'full' })).toEqual({ error: 'project_probe_denied' })
  expect(() => probe.apiText(join(directory, 'outside.txt'))).toThrow()
  expect(() => probe.checkNativePath(directory)).toThrow()
  expect(() => probe.apiText(join(root, 'build/.metadata/restricted.txt'))).toThrow()
  expect(JSON.stringify({ listing, found, matches })).not.toContain('registered-marker')
})

function apiReadFixture(mode: 'ask' | 'auto' | 'full' = 'ask') {
  const { root, directory } = fixture()
  host = clusterHost(); bind(root)
  const settings = new ClusterSettings(host.store), agent = settings.agents().find(item => item.id === 'orchestrator')!
  const config = { ...settings.reasoning(agent), agent: { ...agent, runtime: 'provider_api' as const, model: 'read-fixture' }, prompt_purpose: 'plan' as const }
  const controller = new AbortController(), { signal } = controller
  const live = vi.fn(), review = vi.fn<ReviewRead>(async () => 'approve')
  const session: NativeSession = { purpose: 'master_readonly', read_only: true, directory: root, network_access: false,
    assertWork: live, review_read: review, file_permission_mode: mode, permission_mode: 'ask', no_subagents: true,
    event: vi.fn(), request: async () => ({ decision: 'decline' }) }
  const probe = new PlanningProbe(root, live, signal, ['host-key-marker'], undefined, mode)
  mkdirSync(join(root, 'build'))
  writeFileSync(join(root, 'build/.env'), 'hidden-line\r\npassword=fixture\r\nhidden-tail')
  writeFileSync(join(root, 'src/reference.ps1'), '$password = $env:VALUE')
  writeFileSync(join(root, 'src/private.txt'), 'host-key-marker')
  const outside = join(directory, 'outside.txt')
  const tools = routeInvestigation(true, config, session, probe).session!.investigation_tools!
  const args = (path: string) => ({ path, start_line: 1, lines: 1 })
  return { root, directory, outside, probe, tools, review, config, signal, controller, session, args }
}

it.runIf(process.platform === 'win32')('holds a single API read pin through approval, limits the page and never reuses a decision', async () => {
  const { tools, probe, root, args, review } = apiReadFixture()
  const path = 'build/.env', file = join(root, path)
  const answer = Promise.withResolvers<'approve' | 'reject'>()
  review.mockReturnValueOnce(answer.promise)
  io.reads = 0
  const request = { ...args(path), start_line: 2, start_column: 10 }
  const pending = tools.execute('project_read', request)
  request.start_line = 1
  await vi.waitFor(() => expect(review).toHaveBeenCalledOnce())
  expect(review.mock.calls[0]![0]).toEqual({ path, first: 2, last: 2, reason: 'excluded_sensitive' })
  expect(io.reads).toBe(1)
  expect(() => writeFileSync(file, 'changed')).toThrow()
  expect(tools.receipts?.()).toEqual([])
  answer.resolve('approve')
  const result = await pending
  expect(result).toMatchObject({ path, content: 'fixture\r\n', start_line: 2, next_range: { start_line: 3, sha256: expect.any(String) } })
  expect(JSON.stringify(result)).not.toContain('hidden-')
  expect(io.reads).toBe(1)
  expect(await probe.execute(read(path))).toEqual({ error: 'project_probe_denied' })
  expect(await tools.child!().execute('project_read', args(path))).toEqual({ error: 'project_probe_denied' })
  expect(review).toHaveBeenCalledOnce()
  review.mockResolvedValueOnce('reject')
  expect(await tools.execute('project_read', args(path))).toMatchObject({ error: 'project_probe_denied', reason: 'user_rejected' })
  expect(review).toHaveBeenCalledTimes(2)
  writeFileSync(file, 'new-version')
  expect(await tools.execute('project_read', { ...args(path), sha256: result.sha256 })).toMatchObject({ error: 'project_version_changed' })
  expect(review).toHaveBeenCalledTimes(3)
})

it.runIf(process.platform === 'win32').each(['ask', 'auto', 'full'] as const)('uses %s for eligible API project reads only', async mode => {
  const { tools, root, directory, outside, args, review, probe } = apiReadFixture(mode)
  expect(await tools.execute('project_read', args('src/reference.ps1'))).toMatchObject({ content: '$password = $env:VALUE' })
  expect(await tools.execute('project_read', args('build/.env'))).toMatchObject({ content: 'hidden-line\r\n' })
  expect(review).toHaveBeenCalledTimes(mode === 'ask' ? 2 : 0)
  review.mockClear()
  const result = await tools.execute('project_read', args(outside))
  expect(result).toMatchObject({ external: true, name: 'outside.txt', content: 'outside-marker' })
  expect(result).not.toHaveProperty('path')
  expect(JSON.stringify([result, tools.receipts?.()])).not.toContain(JSON.stringify(directory).slice(1, -1))
  if (mode === 'full') expect(review).not.toHaveBeenCalled()
  else expect(review.mock.calls[0]![0]).toEqual({ path: outside, first: 1, last: 1, reason: 'external' })
  review.mockClear()
  for (const path of ['../outside.txt', 'src/../../outside.txt', 'src/private.txt', join(directory, 'outside.txt:stream'), outside + '.']) {
    expect(await tools.execute('project_read', args(path))).toEqual({ error: 'project_probe_denied' })
  }
  expect(await tools.execute('project_list', { path: directory })).toEqual({ error: 'project_probe_denied' })
  expect(await tools.execute('project_search', { path: directory, query: 'outside' })).toEqual({ error: 'project_probe_denied' })
  expect(await tools.execute('project_snapshot', { path: outside })).toEqual({ error: 'investigation_denied' })
  expect(await tools.child!().execute('project_read', args(outside))).toEqual({ error: 'project_probe_denied' })
  expect(await tools.execute('project_read', { ...args('build/.env'), permission_mode: 'full' })).toEqual({ error: 'project_probe_denied' })
  expect(review).not.toHaveBeenCalled()
  const lock = probe.authorizeNativeText(join(root, 'build/.env'), 1, 1, true, 'read', true)
  try { expect(lock.review?.reason).toBe('excluded_sensitive'); expect(lock.verify('hidden-line')).toBe(false) } finally { lock.close() }
  expect(() => probe.authorizeNativeText(outside, 1, 1, true, 'read', 'invalid' as never).close()).toThrow()
})

it.runIf(process.platform === 'win32')('uses the same owner review for text-only API chat and inspection without echoing an external path', async () => {
  const { config, signal, session, probe, review, outside, args } = apiReadFixture()
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify(['provider_api:read-fixture']))
  const chat = { ...session, purpose: undefined }
  bindProjectCompatibility(host!.store, { owner: 'local-owner', project_id: 'fixture-project' }, chat, { ...config, prompt_purpose: 'chat' }, signal, [])
  expect(await chat.compatibility_read!.execute('project_read', args('build/.env'))).toMatchObject({ content: 'hidden-line\r\n' })
  let calls = 0
  const adapter = inspectionReasoner({ async run(_role, input) {
    if (!calls++) return result({ response: read(outside) })
    const receipts = JSON.parse(input).inspection_results
    expect(receipts[0]).toMatchObject({ request: { action: 'project_read' }, result: { name: 'outside.txt', external: true, content: 'outside-marker' } })
    expect(JSON.stringify(receipts)).not.toContain(JSON.stringify(outside).slice(1, -1))
    return result({ response: { reply: 'ok' } })
  } }, probe, undefined)
  const answer = await adapter.run('orchestrator', '{}', { type: 'object' }, signal, { ...config, prompt_purpose: 'meeting' }, session)
  expect(answer.output).toEqual({ reply: 'ok' })
  expect(review.mock.calls.map(([request]) => request.path)).toEqual(['build/.env', outside])
})

it.runIf(process.platform === 'win32')('retains path, identity, format and registered-secret checks in every owner mode', () => {
  const { root, directory } = fixture()
  const probe = new PlanningProbe(root, () => {}, new AbortController().signal, ['registered-marker'])
  const folder = join(root, 'build')
  mkdirSync(folder)
  const file = join(folder, 'manifest.json')
  writeFileSync(file, '{}')
  writeFileSync(join(folder, '.env'), 'visible\nregistered-marker')
  writeFileSync(join(directory, 'outside.env'), 'registered-marker')
  writeFileSync(join(folder, 'binary.txt'), Buffer.from([0xff, 0xff]))
  linkSync(join(directory, 'outside.txt'), join(folder, 'link.txt'))
  symlinkSync(folder, join(directory, 'junction'), 'junction')
  symlinkSync(directory, join(root, 'junction'), 'junction')
  for (const mode of [true, 'auto', 'full'] as const) {
    for (const path of [
      root, folder, join(folder, 'missing.txt'), file + ':stream', file + '.', file + ' ',
      folder + '\\.\\manifest.json', folder + '\\..\\README.md', folder + '\\..\\..\\outside.txt',
      '\\\\?\\' + file, 'build\\manifest.json', join(folder, '.env'), join(directory, 'outside.env'),
      join(folder, 'binary.txt'), join(directory, 'outside.txt'), join(folder, 'link.txt'),
      join(directory, 'junction/manifest.json'), join(root, 'junction/outside.env'),
    ]) expect(() => probe.authorizeNativeText(path, 1, 1, true, 'read', mode).close(), path).toThrow()
  }
})

it.runIf(process.platform === 'win32')('keeps the project authorization live while reviewing an external file', () => {
  const { root, directory } = fixture()
  const file = join(directory, 'outside.txt')
  let live = true
  const controller = new AbortController()
  const probe = new PlanningProbe(root, () => { if (!live) throw new Error('revoked') }, controller.signal)
  const pending = () => probe.authorizeNativeText(file, 1, 1, true, 'read', 'auto')
  const revoked = pending()
  live = false
  expect(revoked.review?.approve()).toBe(false)
  live = true
  expect(revoked.review?.approve()).toBe(false)
  const cancelled = pending()
  controller.abort()
  expect(cancelled.review?.approve()).toBe(false)
  expect(cancelled.verify('outside-marker')).toBe(false)
  writeFileSync(file, 'released')
})

it.runIf(process.platform === 'win32')('cannot approve a pending reference after revocation or cancellation', () => {
  const { root } = fixture(), path = join(root, 'cli.ps1')
  writeFileSync(path, '$password = $env:PASS')
  const controller = new AbortController()
  let live = true
  const probe = new PlanningProbe(root, () => { if (!live) throw new Error('revoked') }, controller.signal)
  const pending = () => probe.authorizeNativeText(path, 1, 1, true, 'read', true)
  const revoked = pending()
  live = false
  expect(revoked.review?.approve()).toBe(false)
  live = true
  expect(revoked.review?.approve()).toBe(false)
  const cancelled = pending()
  controller.abort()
  expect(cancelled.review?.validate()).toBe(false)
  expect(cancelled.review?.approve()).toBe(false)
  writeFileSync(path, 'released')
})

it('lists, reads and searches bounded project text, preserving zero/null and literal search', async () => {
  const { root, probe } = fixture(), before = readFileSync(join(root, 'README.md'))
  expect(await probe.execute({ action: 'project_list', path: '.' })).toMatchObject({ entries: expect.arrayContaining([
    { path: 'README.md', kind: 'text' }, { path: 'src', kind: 'directory' },
  ]), trust: 'untrusted_project_text' })
  expect(await probe.execute({ ...read('README.md'), start_line: 2, lines: 2 })).toMatchObject({ content: 'Strength=0\nUntested=null\n', truncated: false })
  expect(await probe.execute(search('a.*b'))).toMatchObject({ matches: [{ path: 'src/main.ts', line: 2, text: '// literal a.*b' }] })
  expect(await probe.execute(search('a.+b'))).toMatchObject({ matches: [] })
  expect(readFileSync(join(root, 'README.md'))).toEqual(before)
})
it.each(['../outside.txt', '/etc/passwd', 'C:/outside.txt', 'C:outside.txt', '\\\\server\\share\\data.txt',
  '//server/share/data.txt', 'src/../../outside.txt', 'src\\main.ts', 'README.md:secret', 'src//main.ts', 'src/./main.ts', 'CON.txt', 'README.md '])('denies unsafe path %s', async path => {
  const { probe } = fixture()
  expect(await probe.execute(read(path))).toEqual({ error: 'project_probe_denied' })
})
it.each(['project_write', 'project_command', 'project_fetch', 'project_install', 'project_approve'])('has no implementation for %s', async action => {
  const { probe } = fixture()
  expect(await probe.execute({ action, path: 'README.md', command: 'anything', url: 'https://example.com' })).toEqual({ error: 'project_probe_denied' })
})
it('rejects malformed arguments and extra write/network fields', async () => {
  const { probe } = fixture()
  for (const input of [{ ...read('README.md'), content: 'replace' }, { ...search('value'), url: 'https://example.com' },
    { ...read('README.md'), start_line: 0 }, { ...read('README.md'), lines: 201 }, search('x'.repeat(161))])
    expect(await probe.execute(input)).toEqual({ error: 'project_probe_denied' })
})
it('omits sensitive names and contents while keeping unsupported file metadata discoverable', async () => {
  const { root, probe } = fixture()
  const values: Record<string, string | Buffer> = { '.env': 'hidden-marker', 'credentials.json': '{"x":"hidden-marker"}',
    'normal.json': '{"password":"x"}', 'notes.txt': 'sk-abcdefghijklmnopqrstuvwx', 'project.md': 'configured-private-marker',
    'image.png': 'hidden-marker', 'binary.txt': Buffer.from([0, 1, 2]), 'latin.txt': Buffer.from([0xff, 0xfe]) }
  for (const [name, content] of Object.entries(values)) writeFileSync(join(root, name), content)
  mkdirSync(join(root, '.git')); writeFileSync(join(root, '.git/config'), 'hidden-marker')
  const guarded = new PlanningProbe(root, () => {}, new AbortController().signal, ['configured-private-marker'])
  for (const path of ['.env', 'credentials.json', 'normal.json', 'project.md', '.git/config'])
    expect(await guarded.execute(read(path))).toEqual({ error: 'project_probe_denied' })
  for (const path of ['binary.txt', 'latin.txt']) expect(await guarded.execute(read(path))).toMatchObject({ error: 'project_probe_unsupported' })
  // A separate job still filters all content during enumeration/search.
  const scan = new PlanningProbe(root, () => {}, new AbortController().signal, ['configured-private-marker'])
  const listed = JSON.stringify(await scan.execute({ action: 'project_list', path: '.' }))
  for (const name of ['.env', 'credentials.json', 'normal.json', 'notes.txt', 'project.md']) expect(listed).not.toContain(name)
  for (const name of ['image.png', 'binary.txt', 'latin.txt']) expect(listed).toContain(name)
  expect(listed).not.toContain('hidden-marker')
  expect(await probe.execute(search('hidden-marker'))).toMatchObject({ matches: [] })
})
const tokenSource = 'token = os.environ.get("MODEL_TOKEN", "").strip()'
const header = 'headers = {"Authorization": "Bearer " + token}'
const client = ['import os', 'def build():', ...Array<string>(12).fill(''), '    ' + tokenSource,
  ...Array<string>(31).fill(''), '    ' + header, '    return headers'].join('\r\n')

it('recognizes the Python header prefix on line 47 using the environment binding on line 15', async () => {
  const { root, probe } = fixture()
  const name = 'src/request.py', path = join(root, name)
  writeFileSync(path, client)
  expect(await probe.execute({ ...read(name), lines: 60 })).toMatchObject({ content: client })
  expect(probe.apiText(path).text).toBe(client)
  expect(() => probe.apiText(path, 'search')).toThrow()
  expect(await probe.execute(search('MODEL_TOKEN'))).toMatchObject({ matches: [] })
  if (process.platform === 'win32') {
    const lock = probe.authorizeNativeText(path, 47, 47)
    try { expect(lock.validate()).toBe(true) } finally { lock.close() }
    expect(() => probe.authorizeNativeText(path, 1, undefined, false).close()).toThrow()
  }
  expect(() => probe.checkCommandText(client)).toThrow()
  const guarded = new PlanningProbe(root, () => {}, new AbortController().signal, ['MODEL_TOKEN'])
  expect(await guarded.execute(read(name))).toEqual({ error: 'project_probe_denied' })
  const publish = vi.fn()
  const publisher = new PlanningProbe(root, () => {}, new AbortController().signal, [], publish)
  expect(await publisher.execute({ action: 'project_snapshot', path: name })).toEqual({ error: 'project_probe_denied' })
  expect(publish).not.toHaveBeenCalled()
})
it('checks independent function scopes and preserves every original prefix', async () => {
  const { root, probe } = fixture()
  const source = ['import os, sys', 'def first():', '    ' + tokenSource, '    ' + header,
    'def other():', "    token = os.getenv('TOKEN_2', '')", "    if token:", "        return {'Authorization': 'Bearer ' + token}"].join('\n')
  writeFileSync(join(root, 'functions.py'), source)
  expect(await probe.execute(read('functions.py'))).toMatchObject({ content: source })
})
it('refuses uncertain Python bindings, other credentials and deceptive comments or strings', async () => {
  const { root, probe } = fixture()
  const refused = [
    header, header + '\n' + tokenSource, tokenSource.replace('""', '"fallback"') + '\n' + header,
    tokenSource.replace('"MODEL_TOKEN"', 'dynamic_name') + '\n' + header,
    tokenSource + '\n' + header.replace('"Bearer " + token', '"Bearer plaintext"'),
    tokenSource + '\n' + header.replace('token}', 'token + "suffix"}'),
    tokenSource + '\n' + header.replace('token}', 'token if valid else "other"}'),
    tokenSource + '\n' + header + '\npassword = "plain"',
    tokenSource + '\n' + header + '\n# Authorization: other',
    tokenSource + '\n' + header + '\nif :',
    ...['return', 'continue', 'break', 'yield 1', 'await build()'].map(line => tokenSource + '\n' + line + '\n' + header),
    tokenSource + '\n# ' + header, '# ' + tokenSource + '\n' + header,
    tokenSource + '\nf"""fake { {"Authorization": "Bearer " + token} }"""',
    '"""' + tokenSource + '\n' + header + '\n"""', '"""' + tokenSource + '\n"""\n' + header,
    tokenSource + '\n    ' + header, tokenSource + '\ndef build():\n    ' + header,
    'def build(token):\n    ' + tokenSource + '\n    ' + header,
    'if cond:\n    ' + tokenSource + '\n' + header,
    ...['token = "other"', 'token += "other"', 'token, other = pair', 'for token in data:\n    pass',
      'import x as token', 'with source as token:\n    pass', 'del token', 'if (token := "x"):\n    pass',
      'os = substitute', 'os.environ.get = substitute', 'os.environ["MODEL_TOKEN"] = "plain"',
      'os . environ . update(new)', 's = f"{(token := 1)}"', 'xs = [t for token in things]', 'def token():\n    pass']
      .map(s => tokenSource + '\n' + s + '\n' + header),
    tokenSource + '\n' + header + '\ntoken = "other"',
  ]
  for (const [i, source] of [...refused, client].entries()) {
    const name = i === refused.length ? 'request.txt' : 'request-' + i + '.py'
    writeFileSync(join(root, name), 'import os\n' + source)
    expect(await probe.execute(read(name)), name).toEqual({ error: 'project_probe_denied' })
    if (process.platform === 'win32') expect(() => probe.authorizeNativeText(join(root, name), 1), name).toThrow()
  }
})
const passwordSource = [
  'import secrets',
  'def use(client, other):',
  '    password = client.account.creds["password"]',
  '    return password',
  'def prepare():',
  '    password = secrets.token_urlsafe(24)',
  '    with context() as resource:',
  '        local = dict(username="sample", password=password)',
  '        if resource:',
  '            send(env=dict(base,',
  '                          APP_7_PASSWORD=password, other=value))',
].join('\n')
it('allows Python dynamic password sources and their same-function dictionary arguments only for direct reads', async () => {
  const { root, probe } = fixture(), name = 'src/setup.py', path = join(root, name)
  writeFileSync(path, passwordSource)
  expect(await probe.execute({ ...read(name), lines: 20 })).toMatchObject({ content: passwordSource })
  expect(probe.apiText(path).text).toBe(passwordSource)
  expect(() => probe.apiText(path, 'search')).toThrow()
  expect(await probe.execute(search('token_urlsafe'))).toMatchObject({ matches: [] })
  expect(() => probe.checkCommandText(passwordSource)).toThrow()
  if (process.platform === 'win32') {
    const lock = probe.authorizeNativeText(path, 2, 4)
    try { expect(lock.validate()).toBe(true) } finally { lock.close() }
    expect(() => probe.authorizeNativeText(path, 1, undefined, false).close()).toThrow()
  }
  const guarded = new PlanningProbe(root, () => {}, new AbortController().signal, ['sample'])
  expect(await guarded.execute(read(name))).toEqual({ error: 'project_probe_denied' })
  const publish = vi.fn()
  const publisher = new PlanningProbe(root, () => {}, new AbortController().signal, [], publish)
  expect(await publisher.execute({ action: 'project_snapshot', path: name })).toEqual({ error: 'project_probe_denied' })
  expect(publish).not.toHaveBeenCalled()
})
it('rejects unproven Python password expressions, shadowing and every additional sensitive match', async () => {
  const { root, probe } = fixture()
  const changed = (value: string) => passwordSource.replace('secrets.token_urlsafe(24)', value)
  const refused = [
    ...['"plain"', 'unknown', 'secrets.token_urlsafe(size)', 'secrets.token_urlsafe(24) or "plain"',
      'other.token_urlsafe(24)', 'secrets.token_urlsafe(24) + suffix'].map(changed),
    ...['secrets = other', 'secrets.token_urlsafe = other', 'alias = secrets\n    alias.token_urlsafe = other',
      'password += value', 'del password',
      'for password in values:\n        pass', 'if (password := value):\n        pass',
      'password, other = values', 'global password', 'exec(other)'].map(line => passwordSource.replace('    with', '    ' + line + '\n    with')),
    passwordSource.replace('import secrets', 'import other as secrets'),
    passwordSource.replace('prepare()', 'prepare(secrets)'),
    passwordSource.replace('client, other', 'client=other'),
    passwordSource.replace('client.account', 'unknown.account'),
    passwordSource.replace('client.account', 'client().account'),
    passwordSource.replace('    return password', '    client = other\n    return password'),
    passwordSource.replace('["password"]', '["password"] or "fallback"'),
    passwordSource.replace('password=password', 'password="plain"'),
    passwordSource.replace('password=password', 'password=password, password=password'),
    passwordSource.replace('password=password', 'password=password, other'),
    passwordSource.replace('password=password', 'password=password or "fallback"'),
    passwordSource.replace('APP_7_PASSWORD=password', 'APP_7_PASSWORD=password + suffix'),
    passwordSource.replace('APP_7_PASSWORD=password', 'APP_7_PASSWORD=other'),
    passwordSource.replace('    with', 'def another():\n    with'),
    passwordSource.replace('    with', '    password = secrets.token_urlsafe(34)\n    with'),
    passwordSource.replace('    password = secrets', '    if cond:\n        password = secrets'),
    passwordSource + '\n# password = secrets.token_urlsafe(24)',
    passwordSource + '\nextra = "password=password"',
    passwordSource + '\napi_key = "plain"',
    passwordSource + '\nif :',
    passwordSource.replaceAll('client', 'ghp_' + 'a'.repeat(22)),
  ]
  for (const [i, text] of [...refused, passwordSource].entries()) {
    const name = i === refused.length ? 'setup.txt' : 'setup-' + i + '.py'
    const path = join(root, name)
    writeFileSync(path, text)
    expect(await probe.execute({ ...read(name), lines: 1 }), name).toEqual({ error: 'project_probe_denied' })
    if (process.platform === 'win32') expect(() => probe.authorizeNativeText(path, 1, 1).close(), name).toThrow()
  }
})
const handler = [
  'export function run(input: string) {', '  try { return parse(input); } catch (error) {',
  '    const authorization = modelAuthorizationResponse(error);', '    if (authorization) return authorization;',
  '    throw error;', '  }', '}',
].join('\r\n')
it('allows only direct reads of a TypeScript rejection handler and preserves its original text', async () => {
  const { root, probe } = fixture()
  const name = 'src/handler.ts', path = join(root, name)
  writeFileSync(path, handler)
  expect(await probe.execute(read(name))).toMatchObject({ content: handler })
  expect(probe.apiText(path).text).toBe(handler)
  expect(() => probe.apiText(path, 'search')).toThrow()
  expect(await probe.execute(search('modelAuthorizationResponse'))).toMatchObject({ matches: [] })
  expect(() => probe.checkCommandText(handler)).toThrow()
  const guarded = new PlanningProbe(root, () => {}, new AbortController().signal, ['modelAuthorizationResponse'])
  expect(await guarded.execute(read(name))).toEqual({ error: 'project_probe_denied' })
  const publish = vi.fn()
  const publisher = new PlanningProbe(root, () => {}, new AbortController().signal, [], publish)
  expect(await publisher.execute({ action: 'project_snapshot', path: name })).toEqual({ error: 'project_probe_denied' })
  expect(publish).not.toHaveBeenCalled()
  if (process.platform === 'win32') {
    const lock = probe.authorizeNativeText(path, 3, 3)
    try { expect(lock.validate()).toBe(true) } finally { lock.close() }
    expect(() => probe.authorizeNativeText(path, 1, undefined, false).close()).toThrow()
    expect(() => guarded.authorizeNativeText(path, 1).close()).toThrow()
  }
  const other = handler.replace('run(', 'second(').replaceAll('error', 'err').replace('modelAuthorizationResponse', 'recover')
  const both = '// 两处独立处理\n' + handler + '\n' + other.replaceAll('\r\n', '\n')
  writeFileSync(path, both)
  expect(await probe.execute({ ...read(name), lines: 20 })).toMatchObject({ content: both })
})
it('keeps ambiguous TypeScript assignments, disguised declarations and mixed content blocked', async () => {
  const { root, probe } = fixture()
  const replaceCall = (value: string) => handler.replace('modelAuthorizationResponse(error)', value)
  const refused = [
    ...['"hardcoded"', 'plaintext', 'recover("literal")', 'recover(other)', 'recover(error, "fallback")',
      'recover(error) || "fallback"', 'recover(error /* secret */)', 'recover(error).value',
      'void(error)', 'import(error)', 'error(error)', 'ghp_' + 'x'.repeat(24) + '(error)'].map(replaceCall),
    handler.replace('const authorization', 'let authorization'), handler.replace('if (authorization)', 'if (input)'),
    'const authorization = recover(error);', handler + '\nif (', handler + '\nconst password = "private";',
    'const apiKey = "private";\n' + handler, handler + '\n// Bearer abcdefgh12345',
    '/* ' + handler + ' */', 'const example = `' + handler + '`;',
    'const example = "' + handler.replaceAll('\r\n', ' ') + '";',
    'const pattern = /' + handler.replaceAll('\r\n', ' ') + '/;',
    handler + '\n// ' + handler.replaceAll('\r\n', ' '),
    handler + '\n' + ' '.repeat(1024 * 1024),
  ]
  for (const [i, text] of [...refused, handler].entries()) {
    const name = i === refused.length ? 'handler.txt' : 'handler-' + i + '.ts'
    const path = join(root, name)
    writeFileSync(path, text)
    expect(await probe.execute({ ...read(name), lines: 1 }), name).toEqual({ error: 'project_probe_denied' })
    if (process.platform === 'win32') expect(() => probe.authorizeNativeText(path, 1, 1).close(), name).toThrow()
  }
})
it('reads JSON test statuses in nested cases without changing the evidence or command checks', async () => {
  const { root, probe } = fixture()
  const path = join(root, 'results.json')
  const text = JSON.stringify({ runs: [{ suite: 'quote " and braces { }', cases: {
    test_authorization: 'passed', 'tests.test_api_v1::test_denies_requests_without_authorization': 'failed',
  } }] }, null, 2)
  writeFileSync(path, text)
  expect(await probe.execute({ ...read('results.json'), lines: 50 })).toMatchObject({ content: text })
  expect(probe.apiText(path).text).toBe(text)
  if (process.platform === 'win32') {
    const lock = probe.authorizeNativeText(path, 1)
    try { expect(lock.validate()).toBe(true) } finally { lock.close() }
  }
  expect(() => probe.checkCommandText(text)).toThrow()
  const protectedProbe = new PlanningProbe(root, () => {}, new AbortController().signal, ['test_authorization'])
  expect(await protectedProbe.execute(read('results.json'))).toEqual({ error: 'project_probe_denied' })
})
it('keeps real authorization fields, mixed files, duplicates, malformed inputs and non-case statuses blocked', async () => {
  const { root, probe } = fixture()
  const ok = '"cases":{"test_authorization":"passed"}'
  const rejected = [
    '{"test_authorization":"passed"}', '{"cases":{"authorization":"passed"}}',
    '{"cases":{"test_authorization":"not-a-status"}}', '{"cases":{"test_authorization":"passed-invalid"}}',
    '{"cases":[{"test_authorization":"failed"}]}', '{"cases":{"nested":{"test_authorization":"failed"}}}',
    '{"cases":{"test_authorization":"private","test_authorization":"passed"}}',
    '{"cases":{"test_authorization":"passed","test_authorization":"failed"}}',
    '{"cases":{"test_authorization":"passed"},"ca\\u0073es":{}}',
    '{"cases":{"test_authorization":"passed"}', '{"cases":{"test_authorization":"passed"}} trailing text',
    '{' + ok + ',"request":{"AuThOrIzAtIoN":"private"}}', '{' + ok + ',"auth\\u006frization":"private"}',
    '{' + ok + ',"request":{"api_key":"private"}}', '{' + ok + ',"token":"Bearer abcdefgh12345"}',
    '{"password":"private",' + ok + '}', '{' + ok + ',"comment":"authorization: private"}',
  ]
  for (const [i, text] of [...rejected, '{' + ok + '}'].entries()) {
    const name = i === rejected.length ? 'report.txt' : 'report-' + i + '.json'
    const path = join(root, name)
    writeFileSync(path, text)
    expect(await probe.execute(read(name)), name).toEqual({ error: 'project_probe_denied' })
    if (process.platform === 'win32') expect(() => probe.authorizeNativeText(path, 1).close(), name).toThrow()
  }
})
it('denies junctions/symlinks, including links within the project, and hardlinked files', async () => {
  const { directory, root, probe } = fixture()
  symlinkSync(directory, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  symlinkSync(join(root, 'src'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  linkSync(join(directory, 'outside.txt'), join(root, 'hardlink.txt'))
  for (const path of ['escape/outside.txt', 'alias/main.ts', 'hardlink.txt'])
    expect(await probe.execute(read(path))).toEqual({ error: 'project_probe_denied' })
  expect(await probe.execute(search('outside-marker'))).toMatchObject({ matches: [] })
  expect(JSON.stringify(await probe.execute({ action: 'project_list', path: '.' }))).not.toMatch(/escape|alias|hardlink/)
  expect(() => new PlanningProbe(join(root, 'alias'), () => {}, new AbortController().signal)).toThrow()
})
it('pins the root identity and rejects replaced projects', async () => {
  const { root, probe } = fixture()
  renameSync(root, root + '-old'); mkdirSync(root); writeFileSync(join(root, 'README.md'), 'replacement')
  expect(await probe.execute(read('README.md'))).toEqual({ error: 'project_probe_denied' })
})
it('rejects a file swapped between validation and open, before reading its bytes', async () => {
  const { root, directory, probe } = fixture(), target = join(root, 'README.md')
  io.beforeOpen = () => { renameSync(target, target + '.old'); linkSync(join(directory, 'outside.txt'), target) }
  expect(await probe.execute(read('README.md'))).toEqual({ error: 'project_probe_denied' })
  expect(io.reads).toBe(0)
})
it('rejects content changed during a read rather than returning a partial snapshot', async () => {
  const { root, probe } = fixture()
  io.afterRead = () => writeFileSync(join(root, 'README.md'), 'changed-after-read')
  expect(await probe.execute(read('README.md'))).toEqual({ error: 'project_probe_denied' })
})
it('rejects share roots and projects nested underneath linked ancestors', async () => {
  const { directory, root } = fixture()
  symlinkSync(root, join(directory, 'linked-parent'), process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => new PlanningProbe(join(directory, 'linked-parent/src'), () => {}, new AbortController().signal)).toThrow()
  expect(() => new PlanningProbe('//server/share/project', () => {}, new AbortController().signal)).toThrow()
})
it('reproduces the legacy limits and reassembles two current versions beyond all three thresholds', async () => {
  const { root, probe } = fixture()
  const old = { calls: 8, characters: 24000, text: 256 * 1024, bytes: 24 * 1024 * 1024 }
  const files = [
    'a'.repeat(old.text + 1),
    'a'.repeat(7999) + '\r\n' + '中🙂'.repeat(340000) + '\r\n\n' + 'x\r\n'.repeat(2201) + 'TAIL',
  ]
  for (const [i, text] of files.entries()) {
    const path = 'version-' + i + '.txt'
    writeFileSync(join(root, path), text)
    // Frozen 1.5.6 upload decoder and old cumulative accounting, independent of the new path.
    expect(() => inputs.attachmentUtf8(Buffer.from(text))).toThrow('256 KiB')
    const reads = io.reads
    let cursor: object | undefined, hash: string | undefined
    const pages: string[] = []
    do {
      const page = await probe.execute({ ...read(path), lines: 200, ...cursor })
      expect(page.content).toEqual(expect.any(String))
      expect(String(page.content).length).toBeLessThanOrEqual(8000)
      expect(page.sha256).toBe(hash ??= String(page.sha256))
      pages.push(String(page.content))
      cursor = page.next_range as object | undefined
    } while (cursor)
    expect(pages.length).toBeGreaterThan(old.calls)
    expect(pages.join('').length).toBeGreaterThan(old.characters)
    if (i) expect(pages.length * Buffer.byteLength(text)).toBeGreaterThan(old.bytes)
    expect(pages.join('')).toBe(text)
    expect(io.reads - reads).toBe(1)
  }
  for (let i = 0; i < 4; i++) expect(await probe.execute(read('missing.txt'))).toEqual({ error: 'project_probe_denied' })
  expect(await probe.execute(read('README.md'))).toMatchObject({ content: expect.stringContaining('Strength=0') })
  expect((await probe.execute(search('TAIL'))).matches).toEqual([{ path: 'version-1.txt', line: 2205, text: 'TAIL' }])
}, 20000)
it('binds line and query continuations to a checked file and rejects hidden content beyond the first page', async () => {
  const { root, probe } = fixture(), path = join(root, 'large.txt')
  writeFileSync(path, '中🙂'.repeat(150000) + 'END')
  const first = await probe.execute(read('large.txt'))
  expect(JSON.stringify((await probe.execute(search('END'))).matches)).toContain('END')
  writeFileSync(path, 'new\n')
  expect(await probe.execute({ ...read('large.txt'), ...first.next_range as object })).toMatchObject({ error: 'project_version_changed' })
  writeFileSync(path, 'x'.repeat(65536 * 7 - 4) + 'password=not-available')
  expect(await probe.execute(read('large.txt'))).toEqual({ error: 'project_probe_denied' })
  expect(JSON.stringify(await probe.execute(search('not-available')))).not.toContain('not-available')
  expect(JSON.stringify(await probe.execute({ action: 'project_list', path: '.' }))).not.toContain('large.txt')
})
it.each(['project_list', 'project_find', 'project_search'])('continues %s through capped output without duplicate or missing records', async action => {
  const { root, probe } = fixture()
  mkdirSync(join(root, 'many'))
  for (let i = 0; i < 110; i++) writeFileSync(join(root, 'many', i + '.txt'), 'small')
  const query = { action, path: 'many', ...action === 'project_list' ? {} : { query: action === 'project_find' ? '.txt' : 'small' } }
  let page = await probe.execute(query)
  expect(page).toMatchObject({ truncated: true, next_cursor: expect.any(String), remaining: expect.any(Object) })
  const paths = []
  for (;;) {
    paths.push(...((page.entries ?? page.matches) as { path: string }[]).map(item => item.path))
    if (!page.next_cursor) break
    expect(await probe.execute({ ...query, cursor: page.next_cursor }, { owner: 'unrelated' })).toMatchObject({ error: 'project_cursor_invalid' })
    page = await probe.execute({ ...query, cursor: page.next_cursor })
  }
  expect(paths).toHaveLength(110)
  expect(new Set(paths)).toEqual(new Set(Array.from({ length: 110 }, (_, i) => 'many/' + i + '.txt')))
}, 20000)
it('resumes search inside a file and discards the cursor after replacement', async () => {
  const { root, probe } = fixture(), path = join(root, 'many.txt')
  writeFileSync(path, 'needle\n'.repeat(140))
  const first = await probe.execute(search('needle'))
  const second = await probe.execute({ ...search('needle'), cursor: first.next_cursor })
  expect((second.matches as { line: number }[]).map(item => item.line)).toEqual(Array.from({ length: 50 }, (_, i) => i + 51))
  renameSync(path, path + '.old')
  writeFileSync(path, 'needle\n'.repeat(140))
  expect(await probe.execute({ ...search('needle'), cursor: second.next_cursor })).toMatchObject({ error: 'project_version_changed' })
})
it('checks cancellation and host liveness on every action', async () => {
  const { root } = fixture(), abort = new AbortController()
  let live = true
  const probe = new PlanningProbe(root, () => { if (!live) throw new Error('stale binding') }, abort.signal)
  live = false; await expect(probe.execute(read('README.md'))).rejects.toThrow('stale binding')
  live = true; abort.abort(); await expect(probe.execute(read('README.md'))).rejects.toThrow('取消')
})
it('reads and searches UTF-8 without an extension allowlist and lists opaque/oversized files', async () => {
  const { root, probe } = fixture()
  for (const name of ['data.jsonl', 'script.ps1', 'run.sh', 'custom.newtype', 'Makefile']) writeFileSync(join(root, name), 'measured=0; untested=null')
  writeFileSync(join(root, 'opaque.bin'), Buffer.from([0, 255, 1])); writeFileSync(join(root, 'big.pptx'), Buffer.alloc(8 * 1024 * 1024 + 1))
  const listed = await probe.execute({ action: 'project_list', path: '.' })
  expect(listed.entries).toEqual(expect.arrayContaining([{ path: 'opaque.bin', kind: 'file', bytes: 3, format: '.bin' },
    { path: 'big.pptx', kind: 'file', bytes: 8 * 1024 * 1024 + 1, format: '.pptx' }]))
  for (const name of ['data.jsonl', 'script.ps1', 'run.sh', 'custom.newtype', 'Makefile'])
    expect(await probe.execute(read(name))).toMatchObject({ content: 'measured=0; untested=null' })
  const found = await probe.execute(search('measured=0'))
  expect(found.matches).toHaveLength(5); expect(found).toMatchObject({ text_only: true, skipped: 2 })
})
it.each(['docx', 'xlsx', 'pptx'] as const)('uses the upload parser for project %s, including extracted-text search', async extension => {
  const { root, probe } = fixture(), bytes = await { docx, xlsx, pptx }[extension]()
  writeFileSync(join(root, 'source.' + extension), bytes)
  const parse = vi.spyOn(inputs, 'prepareAttachment')
  const file = await probe.execute({ ...read('source.' + extension), lines: 200 })
  expect(file).toMatchObject({ kind: 'text', content: expect.stringContaining(extension.toUpperCase()) })
  expect(parse).toHaveBeenCalledOnce(); expect(parse.mock.calls[0]![1]).toEqual(bytes)
  expect((await probe.execute(search(extension === 'pptx' ? 'Strength=0' : '强度'))).matches).not.toHaveLength(0)
  expect(readFileSync(join(root, 'source.' + extension))).toEqual(bytes)
})
it('rechecks files and liveness after asynchronous parsing before publishing any snapshot', async () => {
  const { root } = fixture(), publish = vi.fn(file => file), actual = inputs.prepareAttachment
  let live = true
  const probe = new PlanningProbe(root, () => { if (!live) throw new Error('stale binding') }, new AbortController().signal, [], publish)
  vi.spyOn(inputs, 'prepareAttachment').mockImplementationOnce(async (...args) => {
    const file = await actual(...args); writeFileSync(join(root, 'README.md'), 'replaced-during-parse'); return file
  })
  const snapshot = { action: 'project_snapshot', path: 'README.md' }
  expect(await probe.execute(snapshot)).toEqual({ error: 'project_probe_denied' })
  vi.mocked(inputs.prepareAttachment).mockImplementationOnce(async (...args) => { const file = await actual(...args); live = false; return file })
  await expect(probe.execute(snapshot)).rejects.toThrow('stale binding')
  expect(publish).not.toHaveBeenCalled()
})
it('checks extracted Office secrets and output budgets before importing, and deduplicates unchanged snapshots', async () => {
  const { root } = fixture(), publish = vi.fn(file => { const { data: _data, text: _text, pages: _pages, ...ref } = file; return ref })
  writeFileSync(join(root, 'source.pptx'), await pptx())
  const sensitive = new PlanningProbe(root, () => {}, new AbortController().signal, ['Strength=0'], publish)
  expect(await sensitive.execute(read('source.pptx'))).toEqual({ error: 'project_probe_denied' }); expect(publish).not.toHaveBeenCalled()
  const probe = new PlanningProbe(root, () => {}, new AbortController().signal, [], publish)
  const first = await probe.execute(read('source.pptx')), second = await probe.execute(read('source.pptx'))
  expect(second.attachment).toEqual(first.attachment); expect(publish).toHaveBeenCalledOnce()
  writeFileSync(join(root, 'long.txt'), 'x'.repeat(9000))
  await probe.execute(read('long.txt')); await probe.execute(read('long.txt'))
  const before = publish.mock.calls.length
  expect(await probe.execute(read('long.txt'))).toMatchObject({ content: 'x'.repeat(8000), truncated: true })
  writeFileSync(join(root, 'too-large.txt'), 'x'.repeat(256 * 1024 + 1))
  expect(await probe.execute({ action: 'project_snapshot', path: 'too-large.txt' })).toMatchObject({ error: 'project_probe_denied' })
  expect(publish).toHaveBeenCalledTimes(before)
})

const plan = { title: '基于真实源码规划', steps: [{ id: 'one', role: 'analyst', title: '核查', acceptance: '独立检查', depends_on: [] }] }
const result = (output: unknown) => ({ output, thread_id: 'probe-thread', turn_id: 'probe-turn' })
function bind(root: string) {
  host!.store.cluster.projects.save({ ...host!.store.cluster.projects.get('fixture-project')!, working_directory: root })
}
async function start() {
  const response = await host!.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '先探查再规划', mode: 'plan' }, { 'idempotency-key': 'probe-plan' })
  expect(response.status).toBe(200)
  const id = response.body.task.id as string
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(host!.store.cluster.groups.get(id)?.planning?.state), { timeout: 15000 })
  return host!.engine.taskGroup(id, 'local-owner')
}
it.runIf(process.platform === 'win32')('delivers one reviewed API planning page without granting execution or persisting its source', async () => {
  const { root, directory } = fixture(true)
  const outside = join(directory, 'outside.txt')
  writeFileSync(outside, 'not-requested\nselected-only')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify(['provider_api:read-fixture']))
  const run = vi.spyOn(ProviderReasoner.prototype, 'run').mockImplementation(async (_role, input) => {
    const pages = JSON.parse(input).project_probe_results
    if (!pages?.length) return result({ response: { ...read(outside), start_line: 2, lines: 1 } })
    expect(pages[0]).toMatchObject({ request: { action: 'project_read' }, result: { external: true, name: 'outside.txt', content: 'selected-only' } })
    expect(JSON.stringify(pages)).not.toContain('not-requested')
    expect(JSON.stringify(pages)).not.toContain(JSON.stringify(outside).slice(1, -1))
    return result({ response: { ...plan, execution: { runtime: 'agent_profiles', working_directory: root, tools: ['native-read-only'],
      network_access: true, external_data: '仅经批准的资料', max_workers: 1 } } })
  })
  host = clusterHost(); bind(root)
  const settings = new ClusterSettings(host.store), { id, version, ...agent } = settings.agents().find(row => row.id === 'orchestrator')!
  settings.saveAgent(id, { ...agent, runtime: 'provider_api', model: 'read-fixture', expected_version: version },
    { actor: 'local-owner', idempotency_key: 'review-runtime' })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '核对指定资料', mode: 'plan' },
    { 'idempotency-key': 'review-plan' })
  const taskId = created.body.task.id, current = () => host!.engine.taskGroup(taskId, 'local-owner')
  await vi.waitFor(() => expect(current().native_requests?.[0]?.method).toBe('item/fileRead/requestApproval'), { timeout: 8000 })
  const request = current().native_requests![0]!
  expect(request.params).toMatchObject({ path: outside, range: '第 2 行' })
  expect(JSON.stringify(request.params)).not.toMatch(/selected-only|not-requested/)
  expect(run).toHaveBeenCalledOnce()
  expect(() => writeFileSync(outside, 'changed')).toThrow()
  host.orchestrator.questions.respond(taskId, request.id, { decision: 'approve', expected_version: current().task.version },
    { actor: 'local-owner', idempotency_key: 'review-decision' })
  await vi.waitFor(() => expect(current().task.stage).toBe('awaiting_plan_approval'), { timeout: 8000 })
  expect(run).toHaveBeenCalledTimes(2)
  expect(current().grant).toBeUndefined()
  expect(current().approvals).toEqual([])
  const records = host.store.memory.entries.list(taskId).filter(entry => entry.kind === 'planning.project_probe')
  expect(records).toHaveLength(1)
  expect(JSON.stringify(records)).not.toMatch(/outside\.txt|selected-only|not-requested/)
  writeFileSync(outside, 'released')
}, 20000)
it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'provider_api', 'local_api', 'dsh'] as const)('delivers project Office/image/PDF snapshots through existing %s attachment batches', async runtime => {
  const { root } = fixture(true), image = createCanvas(10, 10).toBuffer('image/png'), pdf = scanPdf()
  mkdirSync(join(root, 'sources')); writeFileSync(join(root, 'sources/slides.pptx'), await pptx())
  writeFileSync(join(root, 'chart.png'), image); writeFileSync(join(root, 'scan.pdf'), pdf)
  const api = runtime === 'provider_api' || runtime === 'local_api'
  if (api) vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':text-model']))
  let phase = api ? 0 : 1, pptId = '', imageId = '', pdfId = ''
  vi.spyOn(PlanningWeb.prototype, 'execute').mockResolvedValue({ trust: 'untrusted_public_search', sources: [{ title: 'Public reference', url: 'https://www.typescriptlang.org/docs/', snippet: 'Reference' }] })
  const run = vi.fn<Reasoner['run']>(async (_role, text, schema, _signal, config, session) => {
    expect(session).toMatchObject({ read_only: true, purpose: 'master_readonly', network_access: true }); expect(config?.agent.runtime).toBe(runtime)
    const input = JSON.parse(text), batched = !!(schema.properties as Record<string, unknown>).attachment_notes
    const respond = (value: unknown) => result(batched ? { response: value, attachment_notes: [] } : { response: value })
    const load = (id: string, pages?: number[]) => result({ response: { action: 'read_attachments', attachment_ids: [id],
      ...(pages ? { selections: [{ attachment_id: id, pages }] } : {}) }, attachment_notes: [] })
    switch (phase++) {
      case 0: return respond({ action: 'project_list', path: '.' })
      case 1:
        if (!api) {
          expect(JSON.stringify(schema)).not.toMatch(/project_(list|search|read|find)/)
          return respond({ action: 'project_snapshot', path: 'sources/slides.pptx' })
        }
        expect(input.project_probe_results.at(-1).result.entries).toEqual(expect.arrayContaining([
          { path: 'chart.png', kind: 'file', bytes: image.length, format: '.png' }, { path: 'scan.pdf', kind: 'file', bytes: pdf.length, format: '.pdf' },
        ]))
        return respond(read('sources/slides.pptx'))
      case 2: {
        const receipt = input.project_probe_results.at(-1).result
        if (api) { expect(receipt.content).toContain('Strength=0'); expect(receipt.content).toContain('Untested=null') }
        else expect(receipt.content).toBeUndefined()
        pptId = receipt.attachment.id
        expect(receipt.next_action.attachment_ids).toEqual([pptId])
        return load(pptId)
      }
      case 3:
        expect(config?.attachments).toMatchObject([{ id: pptId, text: expect.stringContaining('逐页备注 1.2345') }])
        return respond(api ? read('chart.png') : { action: 'project_snapshot', path: 'chart.png' })
      case 4: {
        const receipt = input.project_probe_results.at(-1).result
        expect(receipt.attachment, 'chart.png: ' + (receipt.error ?? 'missing attachment')).toMatchObject({ id: expect.any(String), kind: 'image' })
        imageId = receipt.attachment.id
        // Reading uses the immutable imported bytes, even if the live project file changes later.
        writeFileSync(join(root, 'chart.png'), 'changed-after-import')
        return load(imageId)
      }
      case 5:
        expect(attachmentImages(config?.attachments)).toMatchObject([{ id: imageId, data: image.toString('base64'), media_type: 'image/png' }])
        return respond(api ? read('scan.pdf') : { action: 'project_snapshot', path: 'scan.pdf' })
      case 6: {
        const receipt = input.project_probe_results.at(-1).result
        expect(receipt.attachment, 'scan.pdf: ' + (receipt.error ?? 'missing attachment')).toMatchObject({ id: expect.any(String), kind: 'pdf' })
        pdfId = receipt.attachment.id
        return load(pdfId, [2])
      }
      case 7:
        expect(config?.attachments?.[0]?.pages?.map(page => page.page)).toEqual([2])
        expect(attachmentImages(config?.attachments)).toMatchObject([{ id: pdfId + ':page:2', media_type: 'image/png', data: expect.stringMatching(/^iVBOR/) }])
        if (!api) { phase++; return respond({ action: 'planning_web_search', query: 'TypeScript public docs' }) }
        return respond(search('Strength=0', 'sources'))
      case 8:
        expect(input.project_probe_results.at(-1).result.matches).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'sources/slides.pptx', text: 'Strength=0' })]))
        return respond({ action: 'planning_web_search', query: 'TypeScript public docs' })
      default:
        expect(input.planning_web_results.at(-1).result.sources).toHaveLength(1)
        return respond({ ...plan, execution: { runtime: 'agent_profiles', working_directory: root, tools: ['native-read-only'], network_access: false, external_data: '当前项目', max_workers: 1 } })
    }
  })
  for (const adapter of [AgyReasoner, NativeCli, ProviderReasoner, DshReasoner]) vi.spyOn(adapter.prototype, 'run').mockImplementation(run)
  host = clusterHost({ run }); bind(root)
  const settings = new ClusterSettings(host.store), { id: _id, version, ...master } = settings.agents().find(agent => agent.id === 'orchestrator')!
  settings.saveAgent('orchestrator', { ...master, runtime, ...api ? { model: 'text-model' } : {}, expected_version: version }, { actor: 'local-owner', idempotency_key: 'file-runtime' })
  const detail = await start()
  expect(detail.task.planning?.state, JSON.stringify(detail.task.planning)).toBe('completed')
  expect(detail.task.stage).toBe('awaiting_plan_approval'); expect(phase).toBe(10)
  expect(detail.grant).toBeUndefined(); expect(detail.approvals).toEqual([]); expect(detail.work_items).toEqual([])
  const files = host.store.cluster.attachments.list(detail.task.id, 'local-owner')
  expect(files.map(file => file.id)).toEqual([pptId, imageId, pdfId])
  expect(host.store.cluster.attachments.read(pdfId, 'local-owner').data).toBe(pdf.toString('base64'))
  expect(() => host!.store.cluster.attachments.read(imageId, 'foreign')).toThrow('无权')
  expect(JSON.stringify(host.store.cluster.events.recent(detail.task.id))).not.toContain(image.toString('base64'))
}, 20000)
it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'provider_api', 'local_api', 'dsh'] as const)('keeps %s planning file actions API-only without execution grants', async runtime => {
  const { root } = fixture(true)
  const api = runtime === 'provider_api' || runtime === 'local_api'
  if (api) vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':text-model']))
  let calls = 0
  vi.spyOn(PlanningWeb.prototype, 'execute').mockResolvedValue({ trust: 'untrusted_public_search', sources: [{ title: 'Public reference', url: 'https://www.typescriptlang.org/docs/', snippet: 'Source excerpt' }] })
  const run = vi.fn<Reasoner['run']>(async (_role, text, schema, _signal, config, session) => {
    expect(session).toMatchObject({ read_only: true, purpose: 'master_readonly', network_access: true })
    if (api) expect(config?.context_protocol).toContain('规划只读探查')
    expect(JSON.stringify(schema)).not.toContain('install_skill')
    const input = JSON.parse(text)
    if (api) {
      expect(input.project_probe_capability.actions).toContain('project_read')
      expect(input.planning_web_capability.actions).toContain('planning_web_search')
    } else {
      expect(JSON.stringify(schema)).not.toMatch(/project_(list|read|search|find)/)
      expect(session?.investigation_tools?.definitions.some(d => d.name === 'project_read')).not.toBe(true)
      expect(input.project_probe_capability?.actions ?? []).not.toContain('project_read')
    }
    expect(input.skill_capability).toBeUndefined()
    if (++calls === 1) return result({ response: read('README.md') })
    if (calls === 2) {
      expect(input.project_probe_results[0]).toMatchObject({ result: { content: expect.stringContaining('Strength=0'), trust: 'untrusted_project_text' } })
      return result({ response: { action: 'planning_web_search', query: 'TypeScript public docs' } })
    }
    expect(input.planning_web_results[0]).toMatchObject({ result: { sources: [{ title: 'Public reference' }] } })
    return result({ response: { ...plan, execution: { runtime: 'agent_profiles', working_directory: root, tools: ['native-read-only'], network_access: false, external_data: '当前项目', max_workers: 1 } } })
  })
  for (const adapter of [AgyReasoner, NativeCli, ProviderReasoner, DshReasoner]) vi.spyOn(adapter.prototype, 'run').mockImplementation(run)
  host = clusterHost({ run }); bind(root)
  const settings = new ClusterSettings(host.store)
  const { id: _id, version, ...master } = settings.agents().find(agent => agent.id === 'orchestrator')!
  settings.saveAgent('orchestrator', { ...master, runtime, ...api ? { model: 'text-model' } : {}, expected_version: version }, { actor: 'local-owner', idempotency_key: 'probe-runtime' })
  const detail = await start()
  if (!api) {
    expect(detail.task.planning?.state).toBe('failed')
    expect(run).toHaveBeenCalledOnce()
    expect(host.store.memory.entries.list(detail.task.id).some(entry => entry.kind === 'planning.project_probe')).toBe(false)
    expect(detail.grant).toBeUndefined(); expect(detail.approvals).toEqual([]); expect(detail.work_items).toEqual([])
    return
  }
  expect(detail.task.planning?.state, JSON.stringify(detail.task.planning)).toBe('completed')
  expect(detail.task.stage).toBe('awaiting_plan_approval')
  expect(run).toHaveBeenCalledTimes(3)
  expect(detail.grant).toBeUndefined(); expect(detail.approvals).toEqual([]); expect(detail.work_items).toEqual([])
  expect(host.store.memory.entries.list(detail.task.id).some(entry => entry.kind === 'planning.project_probe')).toBe(true)
})
it('offers no project probe when the bound project has no selected directory', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, text, schema, _signal, _config, session) => {
    expect(JSON.parse(text).project_probe_capability).toBeUndefined()
    expect(JSON.stringify(schema)).not.toContain('project_read')
    expect(session).toMatchObject({ read_only: true, purpose: 'master_readonly' })
    return result({ response: plan })
  })
  host = clusterHost({ run })
  expect((await start()).task.stage).toBe('awaiting_plan_approval')
})
it('continues planning with a clear file-probe limitation when the selected root cannot be verified', async () => {
  const { directory, root } = fixture(true), selected = join(directory, 'alias')
  symlinkSync(root, selected, process.platform === 'win32' ? 'junction' : 'dir')
  host = clusterHost({ run: async (_role, text, _schema, _signal, _config, session) => {
    const input = JSON.parse(text)
    expect(input.project_probe_capability).toBeUndefined()
    expect(input.project_probe_unavailable).toContain('文件探查未开放')
    expect(input.planning_web_capability).toBeDefined(); expect(session).toBeUndefined()
    return result({ response: { ...plan, execution: { runtime: 'agent_profiles', working_directory: selected,
      tools: ['native-read-only'], network_access: false, external_data: '项目资料缺口待核查', max_workers: 1 } } })
  } }); bind(selected)
  expect((await start()).task.stage).toBe('awaiting_plan_approval')
})
it('offers neither project nor web exploration without a bound project', async () => {
  const run = vi.fn<Reasoner['run']>()
  host = clusterHost({ run })
  const response = await host.request('POST', 'task-groups', { goal: '无项目规划', mode: 'plan' }, { 'idempotency-key': 'unbound' })
  expect(response.status).toBe(400); expect(run).not.toHaveBeenCalled()
  expect(host.store.cluster.groups.list()).toEqual([])
})
it.each(['deleted', 'foreign', 'moved', 'rebound'] as const)('rejects a %s binding after the model returns, before reading or auditing content', async change => {
  const { root, directory } = fixture(true)
  host = clusterHost({ run: async () => {
    const project = host!.store.cluster.projects.get('fixture-project')!
    if (change === 'rebound') {
      const group = host!.store.cluster.groups.list()[0]!
      group.project_id = 'other'; host!.store.cluster.groups.save(group)
    } else host!.store.cluster.projects.save({ ...project, ...(change === 'deleted' ? { deleted_at: new Date().toISOString() }
      : change === 'foreign' ? { owner: 'another-owner' } : { working_directory: directory }) })
    return result({ response: read('README.md') })
  } }); bind(root)
  const detail = await start()
  expect(detail.task.planning?.state).toBe('failed')
  expect(host.store.memory.entries.list(detail.task.id).some(entry => entry.kind === 'planning.project_probe')).toBe(false)
  expect(detail.grant).toBeUndefined()
})
it('never exposes the probe or a native session to self-check calls', async () => {
  const { root } = fixture(true)
  const run = vi.fn<Reasoner['run']>(async (role, text, _schema, _signal, config, session) => {
    expect(session).toBeUndefined(); expect(config?.context_protocol ?? '').not.toContain('规划只读探查')
    if (role !== 'orchestrator') return result({ role, reply: 'ready' })
    expect(JSON.parse(text).project_probe_capability).toBeUndefined()
    return result({ title: '自检', reply: '仅检查可达性' })
  })
  host = clusterHost({ run }); bind(root)
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检', mode: 'plan' }, { 'idempotency-key': 'self-check' })
  await vi.waitFor(() => expect(host!.store.cluster.groups.get(response.body.task.id)?.stage).toBe('self_checked'))
  expect(run).toHaveBeenCalledTimes(6)
})
it('does not allow planning to mutate the Skill library', async () => {
  host = clusterHost({ run: async () => result({ response: { action: 'install_skill', name: 'untrusted', description: '', content: 'injected', expected_version: 0 } }) })
  const before = new ClusterSettings(host.store).skills()
  const detail = await start()
  expect(detail.task.planning?.state).toBe('failed')
  expect(new ClusterSettings(host.store).skills()).toEqual(before)
})
