/** Shared boundary for text and JSON-compatible values leaving a runtime. */
export interface RedactionOptions {
  /** Explicit credentials are redacted even when shorter than environment secrets. */
  secrets?: readonly (string | undefined)[]
  maxLength?: number
  maxArrayItems?: number
  maxDepth?: number
  /** Preserve CRLF and equivalent JSON spacing in guarded, paginated file replies. */
  preserveLayout?: boolean
  /** Additional private fields, such as reasoning in ordinary task logs. */
  omitKeys?: readonly string[]
}

const REDACTED = '[REDACTED]'
const SENSITIVE = /api.?key|password|passwd|secret|token|authorization|cookie|密码|密钥/i
const SENSITIVE_ENV = /key|password|passwd|secret|token|authorization|cookie|密码|密钥/i
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
const ENCRYPTED = /^encrypted_?content$/i

/** Redact before truncating so a limit can never expose the start of a credential. */
export function redactValue(value: unknown, options: RedactionOptions = {}): unknown {
  const secrets = [...new Set([
    ...(options.secrets ?? []).filter((item): item is string => !!item),
    ...Object.entries(process.env).filter(([key, item]) => SENSITIVE_ENV.test(key) && (item?.length ?? 0) >= 6)
      .map(([, item]) => item!),
  ])].sort((a, b) => b.length - a.length)
  const maxLength = Math.max(0, options.maxLength ?? 12000), maxItems = Math.max(0, options.maxArrayItems ?? 50)
  const maxDepth = Math.max(0, options.maxDepth ?? 32), omitted = new Set(options.omitKeys ?? [])
  const ancestors = new Set<object>()
  const maskPair = (_match: string, prefix: string, credential: string) => prefix + (credential.startsWith('"') ? '"[REDACTED]"' : credential.startsWith("'") ? "'[REDACTED]'" : REDACTED)
  const replaceKnown = (text: string) => {
    for (const secret of secrets) text = text.replaceAll(secret, REDACTED)
    return text
  }
  const clean = (text: string, preserve = options.preserveLayout): string => {
    // Match both the original and control-free form of a known value.
    text = replaceKnown(text)
    // Retaining CR at a page boundary must not allow it to split a credential.
    if (preserve && text.includes('\r')) {
      const plain = text.replace(CONTROLS, ''), checked = clean(plain, false)
      if (plain !== checked) return checked
    }
    text = text.replace(preserve ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g : CONTROLS, '')
    for (const secret of secrets) {
      const normalized = secret.replace(CONTROLS, '')
      if (normalized) text = text.replaceAll(normalized, REDACTED)
    }
    return text
      .replace(/-----BEGIN ((?:[A-Z0-9]+[ -])*(?:PRIVATE KEY|CERTIFICATE))-----[\s\S]*?(?:-----END \1-----|$)/gi, REDACTED)
      // Complete JSON is handled structurally below; also strip fields in diagnostic fragments.
      .replace(/["']?encrypted_?content["']?\s*[:=：]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\n]*)/gi, '')
      .replace(/\b(?:sk[-_]|github_pat_|gh[pousr]_)[A-Za-z0-9_-]+/g, REDACTED)
      .replace(/\bAKIA[A-Z0-9]{16,}\b/g, REDACTED)
      .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/]*@/gi, '$1[REDACTED]@')
      .replace(/((?:authorization|cookie)["']?\s*[=:：][ \t]*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\n]*)/gi, maskPair)
      .replace(/((?:api.?key|password|passwd|secret|(?:access.?|refresh.?)?token|authorization|cookie|密码|密钥)["']?\s*[=:：]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer\s+)?[^\s,;"'`]+)/gi,
        maskPair)
      .replace(/\bBearer\s+[^\s"'`]+/gi, 'Bearer [REDACTED]')
  }
  const visit = (item: unknown, depth: number): unknown => {
    if (typeof item === 'string') {
      // A literal credential may itself contain JSON punctuation spanning a parsed span.
      const text = replaceKnown(item)
      // Walk JSON spans (including message frames and nested JSON strings) before
      // text patterns, which would otherwise break escaped quotes and JSON syntax.
      let result = '', from = 0
      for (let start = 0; depth < maxDepth && start < text.length; start++) {
        if (text[start] !== '{' && text[start] !== '[') continue
        let end = start, level = 0, quoted = false, escaped = false
        for (; end < text.length; end++) {
          const char = text[end]
          if (quoted) {
            if (escaped) escaped = false
            else if (char === '\\') escaped = true
            else if (char === '"') quoted = false
          } else if (char === '"') quoted = true
          else if (char === '{' || char === '[') level++
          else if ((char === '}' || char === ']') && --level === 0) break
        }
        if (level) break
        let parsed: unknown
        try { parsed = JSON.parse(text.slice(start, end + 1)) }
        catch { start = end; continue }
        const prefix = text.slice(from, start)
        // An object assigned to a sensitive diagnostic field is private as a whole.
        if (/(?:encrypted_?content|api.?key|password|passwd|secret|token|authorization|cookie|密码|密钥)["']?\s*[=:：]\s*$/i.test(prefix))
          result += clean(prefix + REDACTED)
        else {
          const redacted = JSON.stringify(visit(parsed, depth + 1))
          const span = text.slice(start, end + 1)
          result += clean(prefix) + (options.preserveLayout && redacted === JSON.stringify(parsed) && clean(span) === span ? span : redacted)
        }
        from = end + 1; start = end
      }
      return (result + clean(text.slice(from))).slice(0, maxLength)
    }
    if (!item || typeof item !== 'object') return item
    if (depth >= maxDepth || ancestors.has(item)) return '[TRUNCATED]'.slice(0, maxLength)
    ancestors.add(item)
    const result = Array.isArray(item) ? item.slice(0, maxItems).map(entry => visit(entry, depth + 1))
      : Object.fromEntries(Object.entries(item).filter(([key]) => !ENCRYPTED.test(key.replace(CONTROLS, '')) && !omitted.has(key))
        .map(([key, entry]) => [clean(key).slice(0, maxLength), SENSITIVE.test(key.replace(CONTROLS, '')) ? REDACTED.slice(0, maxLength) : visit(entry, depth + 1)]))
    ancestors.delete(item)
    return result
  }
  return visit(value, 0)
}

export function redactText(text: string, options: RedactionOptions = {}): string {
  return redactValue(text, options) as string
}
