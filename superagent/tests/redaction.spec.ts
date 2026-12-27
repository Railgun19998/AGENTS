import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { redactText, redactValue } from '../src/cluster/redaction.ts'
import { planningError } from '../src/cluster/planning-error.ts'

afterEach(() => vi.unstubAllEnvs())

it('replaces known credentials literally, longest first, including short and escaped values', () => {
  const secrets = ['shared-prefix', 'shared-prefix-longer', 'a"b\\c\ncredential', 'tiny', 'prefix{"field":"opaque"}suffix']
  const text = secrets.join(' | ')
  expect(redactText(text, { secrets })).toBe(secrets.map(() => '[REDACTED]').join(' | '))
  expect(JSON.parse(redactText(JSON.stringify({ text }), { secrets }))).toEqual({ text: secrets.map(() => '[REDACTED]').join(' | ') })
  expect(redactValue({ 'shared-prefix-longer': 'safe' }, { secrets })).toEqual({ '[REDACTED]': 'safe' })
})

it.each(['CUSTOM_KEY', 'ACCESS_TOKEN', 'PRIVATE_SECRET', 'PASSWORD', 'PASSWD', 'AUTHORIZATION', 'COOKIE', '密码', '密钥'])(
  'redacts sensitive environment variable %s at the six-character boundary', name => {
    vi.stubEnv(`REDACTION_SPEC_${name}`, 'q6y7z8')
    expect(redactText('value q6y7z8 value')).toBe('value [REDACTED] value')
    vi.stubEnv(`REDACTION_SPEC_${name}`, 'q6y7z')
    expect(redactText('value q6y7z value')).toBe('value q6y7z value')
  })

it('keeps non-sensitive environment values and does not cache stale credentials', () => {
  vi.stubEnv('REDACTION_SPEC_ORDINARY', 'public-value-six')
  vi.stubEnv('REDACTION_SPEC_KEY', 'old-credential-value')
  expect(redactText('public-value-six old-credential-value')).toBe('public-value-six [REDACTED]')
  vi.stubEnv('REDACTION_SPEC_KEY', 'new-credential-value')
  expect(redactText('new-credential-value')).toBe('[REDACTED]')
})

it.each(['sk-', 'sk_', 'ghp_', 'github_pat_', 'gho_', 'ghu_', 'ghs_', 'ghr_'])(
  'redacts the %s token family', prefix => {
    expect(redactText(`before ${prefix}Abc123_fixture-secret-789 after`)).toBe('before [REDACTED] after')
  })

it('redacts AWS access key IDs and short prefixed tokens', () => {
  expect(redactText('AKIAIOSFODNN7EXAMPLE sk-test ghp_short')).toBe('[REDACTED] [REDACTED] [REDACTED]')
})

it.each(['Bearer opaque-value', 'bearer\topaque-value', 'BEARER opaque-value,tail;more'])(
  'redacts bearer credentials: %s', text => {
    expect(redactText(text)).toBe('Bearer [REDACTED]')
  })

it.each(['api_key', 'api-key', 'apiKey', 'password', 'passwd', 'secret', 'token', 'access_token', 'refresh_token', 'authorization', 'cookie', '密码', '密钥'])(
  'redacts %s in text and structured objects', key => {
    for (const separator of ['=', ':', '：']) {
      expect(redactText(`${key}${separator}opaque-value`)).toBe(`${key}${separator}[REDACTED]`)
      expect(redactText(`${key}${separator}"opaque value; with spaces"`)).toBe(`${key}${separator}"[REDACTED]"`)
      expect(redactText(`'${key}'${separator}'opaque value; with spaces'`)).toBe(`'${key}'${separator}'[REDACTED]'`)
    }
    expect(redactValue({ nested: [{ [key]: { nested: 'opaque-value' } }] })).toEqual({ nested: [{ [key]: '[REDACTED]' }] })
    expect(JSON.parse(redactText(JSON.stringify({ [key]: 'opaque value' })))).toEqual({ [key]: '[REDACTED]' })
  })

it('redacts quoted escapes, authorization headers and complete cookie values', () => {
  expect(redactText('password="a\\"b c"; passwd=plain; authorization: Bearer opaque-value\ncookie="a=one; b=two"'))
    .toBe('password="[REDACTED]"; passwd=[REDACTED]; authorization: [REDACTED]\ncookie="[REDACTED]"')
})

it('redacts the complete value of unquoted cookie and non-Bearer authorization headers', () => {
  expect(redactText('Cookie: session=one; other=two\nAuthorization: Basic opaque-encoded-credential'))
    .toBe('Cookie: [REDACTED]\nAuthorization: [REDACTED]')
})

it.each(['https://user:password@example.test/path', 'http://user:p%40ss@example.test/path', 'postgres://user:password@example.test/path'])(
  'redacts URL user information: %s', url => {
    expect(redactText(url)).toBe(url.replace(/\/\/.*@/, '//[REDACTED]@'))
  })

it.each(['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'CERTIFICATE', 'TRUSTED CERTIFICATE'])(
  'redacts complete and incomplete PEM %s blocks', label => {
    const block = `-----BEGIN ${label}-----\nprivate-pem-body\n-----END ${label}-----`
    expect(redactText(`before\n${block}\nafter`)).toBe('before\n[REDACTED]\nafter')
    expect(redactText(`before\n-----BEGIN ${label}-----\nprivate-pem-body`)).toBe('before\n[REDACTED]')
  })

it('always drops encryptedContent recursively without mutating the input', () => {
  const input = { encryptedContent: 'opaque-top', nested: [{ encryptedContent: { text: 'opaque-nested' }, text: 'safe' }],
    reasoning: { encryptedContent: 'opaque-reasoning', text: 'summary' }, ENCRYPTEDCONTENT: 'opaque-case', encrypted_content: 'opaque-snake' }
  const before = JSON.stringify(input)
  expect(redactValue(input)).toEqual({ nested: [{ text: 'safe' }], reasoning: { text: 'summary' } })
  expect(redactValue(input, { omitKeys: ['reasoning'] })).toEqual({ nested: [{ text: 'safe' }] })
  expect(JSON.stringify(input)).toBe(before)
})

it('strips encrypted fields in serialized JSON, nested JSON strings and diagnostic fragments', () => {
  const encoded = JSON.stringify({ encryptedContent: 'opaque-top', nested: JSON.stringify({ encryptedContent: 'opaque-inner', text: 'safe' }) })
  expect(JSON.parse(redactText(encoded))).toEqual({ nested: '{"text":"safe"}' })
  expect(redactText('error: "encryptedContent": "opaque\\"content", text=safe')).toBe('error: , text=safe')
  expect(redactText('encryptedContent={"nested": "opaque content"}\nnext line')).toBe('\nnext line')
  expect(redactValue({ ['encr\u0000yptedContent']: 'opaque', ['pass\u0000word']: 'opaque', text: 'a\u0000b\u0008c\u000bd\u001be\u007ff\u0085g\n\t' }))
    .toEqual({ password: '[REDACTED]', text: 'abcdefg\n\t' })
})

it('keeps embedded message JSON valid while stripping encrypted fields and escaped credentials', () => {
  const payload = { action: 'emit_user_message', text: '密码："two words"', encryptedContent: 'opaque-private-block', tail: 'safe' }
  const text = '<agents-message>' + JSON.stringify(payload) + '</agents-message>'
  const result = redactText(text)
  expect(result).not.toMatch(/two words|opaque-private-block|encryptedContent/)
  expect(JSON.parse(result.slice('<agents-message>'.length, -'</agents-message>'.length))).toEqual({ action: 'emit_user_message', text: '密码："[REDACTED]"', tail: 'safe' })
})

it('bounds strings and arrays at every level and preserves zero, false and null', () => {
  const input = { rows: ['abcdefgh', { text: 'abcdefgh', rows: [0, false, null, 'extra'] }, 'extra'] }
  expect(redactValue(input, { maxLength: 6, maxArrayItems: 2 })).toEqual({ rows: ['abcdef', { text: 'abcdef', rows: [0, false] }] })
  expect(redactValue([0, false, null])).toEqual([0, false, null])
  expect(redactText('a'.repeat(13000))).toHaveLength(12000)
  expect(redactValue(Array.from({ length: 60 }, (_, i) => i))).toHaveLength(50)
  expect(redactText('abc', { maxLength: 0 })).toBe('')
  expect(redactValue([1], { maxArrayItems: 0 })).toEqual([])
  expect(redactValue({ password: 'opaque' }, { maxLength: 3 })).toEqual({ pas: '[RE' })
})

it('redacts before truncation, including keys, PEM blocks and URL credentials crossing the limit', () => {
  for (const text of ['start sk-abc123456789012345', 'start Bearer opaque-long-credential', 'start -----BEGIN PRIVATE KEY-----\nopaque-long-credential',
    'start https://user:opaque-long-credential@example.test']) {
    expect(redactText(text, { maxLength: 16 })).not.toMatch(/abc123|opaque|PRIVATE/)
  }
  expect(redactText('start known-long-credential', { secrets: ['known-long-credential'], maxLength: 12 })).toBe('start [REDAC')
  expect(redactText('{"encryptedContent":"opaque-long-credential","text":"safe"}', { maxLength: 15 })).not.toContain('opaque')
})

it('bounds recursive and cyclic objects while preserving repeated non-cyclic references', () => {
  const cycle: Record<string, unknown> = { text: 'safe' }; cycle.self = cycle
  expect(redactValue(cycle)).toEqual({ text: 'safe', self: '[TRUNCATED]' })
  const shared = { text: 'safe' }
  expect(redactValue([shared, shared])).toEqual([{ text: 'safe' }, { text: 'safe' }])
  expect(redactValue({ nested: { text: 'safe' } }, { maxDepth: 1 })).toEqual({ nested: '[TRUNCATED]' })
})

it('preserves the planning diagnostic limits and applies the shared rules to causes', () => {
  vi.stubEnv('REDACTION_SPEC_KEY', 'environment-credential')
  const error = Object.assign(new Error('failure ' + 'x'.repeat(1800)), { cause: Object.assign(new Error('密码："two words" environment-credential'), { code: 'E_CUSTOM' }) })
  const result = planningError(error, 'runtime', 'provider_api')
  expect(result.diagnostic.message).toHaveLength(1600)
  expect(result.diagnostic.causes).toEqual([{ name: 'Error', code: 'E_CUSTOM', message: '密码："[REDACTED]" [REDACTED]' }])
  expect(result.reason).not.toContain('environment-credential')
})

it('keeps the initial validation hint private and bounded even when correction fails at runtime', () => {
  const rejected = new z.ZodError([{ code: 'unrecognized_keys', keys: ['private-field'], path: ['steps', 0],
    message: 'private-field' }])
  Object.defineProperty(rejected, 'message', { get: () => { throw new Error('must not read aggregate') } })
  const first = planningError(rejected, 'output').diagnostic
  const runtime = planningError(new Error('AGY 调用失败', { cause: rejected }), 'runtime', undefined, [], first)
  expect(runtime.diagnostic.initial_failure).toContain('steps.0 存在 1 个未定义字段')
  expect(runtime.diagnostic.causes[0]?.name).toBe('ZodError')
  expect(JSON.stringify(runtime)).not.toContain('private-field')
  const firstBusiness = planningError(new Error('known-secret ' + 'x'.repeat(500)), 'save').diagnostic
  const short = new z.ZodError([0, 1].map(index => ({ code: 'custom', path: ['steps', index, 'write_paths'], message: 'known-secret' })))
  const grouped = planningError(short, 'output', undefined, ['known-secret'], firstBusiness)
  expect(grouped.reason).toContain('写入范围声明错误 2 项')
  expect(grouped.diagnostic.initial_failure).toHaveLength(320)
  expect(JSON.stringify(grouped)).not.toContain('known-secret')
})
