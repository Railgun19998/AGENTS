/** Lightweight parser for the Markdown subset used in reports and questions, plus plain-text URL linkification; never interprets raw HTML. */

export type Inline = { kind: 'text' | 'bold' | 'code' | 'math'; text: string } | { kind: 'link' | 'image'; text: string; url: string }
export type Block = { kind: 'heading'; level: number; text: string } | { kind: 'paragraph'; text: string } | { kind: 'quote'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[]; start?: number }
  | { kind: 'code'; text: string; language: string } | { kind: 'rule' } | { kind: 'math'; text: string }
  | { kind: 'table'; headers: string[]; align: ('left' | 'center' | 'right')[]; rows: string[][] }

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'file:') return decodeURIComponent(parsed.pathname.split('/').filter(Boolean).at(-1) ?? url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) { void error /* Not a URL after all; show it as written. */; return url }
}
/** Splits plain text into text and bare-URL link nodes, excluding trailing sentence punctuation from URLs. */
export function linkify(text: string): Inline[] {
  return text.split(/((?:https?:\/\/|file:\/\/\/)[^\s)，。]*[^\s)，。.,;:!?'"])/i).filter(Boolean).map((part): Inline => /^(?:https?:\/\/|file:\/\/\/)/i.test(part)
    ? { kind: 'link', text: shortUrl(part), url: part } : { kind: 'text', text: part })
}
export function isLocalFileLink(url: string): boolean {
  return /^file:\/\/(?:\/|localhost\/)/i.test(url) || /^[a-z]:[\\/]/i.test(url)
}
export function inlines(text: string, staticText = false): Inline[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`|!\[[^\]]*\]\([^\s)]+\)|\[[^\]]+\]\((?:<[^<>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)|\\\([^\n]+?\\\)|(?<![\\$])\$(?![\s$])[^$\n]*?[^\s$\n]\$(?!\d))/).flatMap((part): Inline[] => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return [{ kind: 'bold', text: part.slice(2, -2) }]
    if (/^`[^`]+`$/.test(part)) return [{ kind: 'code', text: part.slice(1, -1) }]
    // Preserve image syntax, links and bare URLs verbatim in read-only plan text.
    if (staticText) return [{ kind: 'text', text: part }]
    const image = /^!\[([^\]]*)\]\(([^\s)]+)\)$/.exec(part)
    if (image) return [{ kind: 'image', text: image[1]!, url: image[2]! }]
    if (part.startsWith('\\(') && part.endsWith('\\)')) return [{ kind: 'math', text: part.slice(2, -2) }]
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2) return [{ kind: 'math', text: part.slice(1, -1) }]
    const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part)
    const url = link?.[2]?.replace(/^<(.+)>$/, '$1')
    return link && url && (/^https?:\/\/\S+$/i.test(url) || isLocalFileLink(url))
      ? [{ kind: 'link', text: link[1]!, url }] : linkify(part)
  })
}
function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'))
}
export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let list: Extract<Block, { kind: 'list' }> | undefined
  let paragraph: Extract<Block, { kind: 'paragraph' }> | undefined
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!
    if (!line.trim()) { list = undefined; paragraph = undefined; continue }
    const math = /^\s*(\$\$|\\\[)(.*)$/.exec(line)
    if (math) {
      const end = math[1] === '$$' ? '$$' : '\\]', content = [math[2]!]
      while (!content.at(-1)!.trimEnd().endsWith(end) && at + 1 < lines.length) content.push(lines[++at]!)
      const text = content.join('\n').trim()
      blocks.push({ kind: 'math', text: text.endsWith(end) ? text.slice(0, -end.length).trim() : text })
      list = undefined; paragraph = undefined; continue
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      const content: string[] = [], marker = fence[1]!
      const end = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$')
      while (++at < lines.length && !end.test(lines[at]!)) content.push(lines[at]!)
      blocks.push({ kind: 'code', text: content.join('\n'), language: fence[2]!.trim().split(/\s+/)[0]! })
      list = undefined; paragraph = undefined; continue
    }
    const headers = cells(line), separator = cells(lines[at + 1] ?? '')
    if (line.includes('|') && headers.length === separator.length && separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const rows: string[][] = []
      at++
      while (at + 1 < lines.length && lines[at + 1]!.trim() && lines[at + 1]!.includes('|')) rows.push(cells(lines[++at]!))
      blocks.push({ kind: 'table', headers, rows, align: separator.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left') })
      list = undefined; paragraph = undefined; continue
    }
    if (/^ {0,3}>/.test(line)) {
      const quoted = [line.replace(/^ {0,3}> ?/, '')]
      while (at + 1 < lines.length && /^ {0,3}>/.test(lines[at + 1]!)) quoted.push(lines[++at]!.replace(/^ {0,3}> ?/, ''))
      blocks.push({ kind: 'quote', text: quoted.join('\n') })
      list = undefined; paragraph = undefined; continue
    }
    if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      blocks.push({ kind: 'rule' }); list = undefined; paragraph = undefined; continue
    }
    const item = /^\s*[-*+]\s+(.*)$/.exec(line) ?? /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (item) {
      const ordered = !/^\s*[-*+]/.test(line)
      if (!list || list.ordered !== ordered) {
        list = { kind: 'list', ordered, items: [] }
        const start = ordered ? Number(/^\s*(\d+)/.exec(line)![1]) : 1
        if (start !== 1) list.start = start
        blocks.push(list)
      }
      list.items.push(item[1]!)
      paragraph = undefined
      continue
    }
    list = undefined
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line)
    if (heading) { blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.replace(/\s+#+\s*$/, '') }); paragraph = undefined }
    else if (paragraph) paragraph.text += '\n' + line
    else blocks.push(paragraph = { kind: 'paragraph', text: line })
  }
  return blocks
}
