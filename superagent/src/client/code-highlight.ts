/** Local syntax grammars; unsupported or oversized code remains unchanged plain text. */
import hljs from 'highlight.js/lib/common'
import powershell from 'highlight.js/lib/languages/powershell'

hljs.registerLanguage('powershell', powershell)

export function highlightCode(text: string, language: string): string | undefined {
  const name = language.trim().toLowerCase().replace(/^language-/, '')
  if (!name || text.length > 100_000 || !hljs.getLanguage(name)) return
  try { return hljs.highlight(text, { language: name, ignoreIllegals: true }).value }
  catch { return undefined }
}
