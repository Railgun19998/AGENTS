/** Lightweight parser for the Markdown subset used in reports and questions, plus plain-text URL linkification; never interprets raw HTML. */
import { MAX_FENCE_VISUALS, readMarkdownFence, type MarkdownFence } from '../cluster/visual-fences.ts'

type Style = 'bold' | 'italic' | 'strike'
export type Inline = { kind: 'text' | 'code' | 'math' | 'reference'; text: string }
  | { kind: Style; text: string; children?: Inline[] }
  | { kind: 'link' | 'image'; text: string; url: string }
export type Block = { kind: 'heading'; level: number; text: string } | { kind: 'paragraph'; text: string } | { kind: 'quote'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[]; start?: number }
  | { kind: 'footnote'; label: string; text: string; source: string }
  | MarkdownFence | { kind: 'rule' }
  | { kind: 'table'; headers: string[]; align: ('left' | 'center' | 'right')[]; rows: string[][] }

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'file:') return decodeURIComponent(parsed.pathname.split('/').filter(Boolean).at(-1) ?? url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) { void error /* Not a URL after all; show it as written. */; return url }
}
/** Stop before sentence punctuation. The same URL rule applies to plain events and to Markdown. */
const bareAddress = /(?:https?:\/\/|file:\/\/\/)[^\s)，。]*[^\s)，。.,;:!?'"]/
const addressParts = new RegExp('(' + bareAddress.source + ')', 'i')
export function linkify(text: string): Inline[] {
  return text.split(addressParts).map((part, index): Inline => index % 2
    ? { kind: 'link', text: shortUrl(part), url: part } : { kind: 'text', text: part }).filter(part => part.text)
}
export function isLocalFileLink(url: string): boolean {
  return /^file:\/\/(?:\/|localhost\/)/i.test(url) || /^[a-z]:[\\/]/i.test(url)
}
// Match code, links, images and math before looking for emphasis inside prose.
// Keep literal text on each styled node for the collapsed plan preview.
const inlinePattern = [
  /\\[*_~`\[]/, /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/, // escapes and code spans
  /!\[[^\]]*\]\([^\s)]+\)/, /\[[^\]]+\]\((?:<[^<>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/,
  /\\\([^\n]+?\\\)/, /(?<![\\$])\$(?![\s$])[^$\n]*?[^\s$\n]\$(?!\d)/,
  /\[\^[^\s[\]]+\]/, bareAddress, /(?:\b[a-z]:[\\/]|\\\\)[^\s)，。]+/,
  /\*+|_+|~{2,}/,
].map(pattern => pattern.source).join('|')
const styles: Record<string, Style> = { '*': 'italic', '_': 'italic', '**': 'bold', '__': 'bold', '~~': 'strike' }
export function inlines(text: string, staticText = false): Inline[] {
  let parts: Inline[] = [], at = 0
  const open: { marker: string; parent: Inline[] }[] = []
  const literal = (value: string) => {
    if (!value) return
    const last = parts.at(-1)
    if (last?.kind === 'text') last.text += value
    else parts.push({ kind: 'text', text: value })
  }
  const tokens = new RegExp(inlinePattern, 'gi')
  for (let match; (match = tokens.exec(text));) {
    const start = match.index
    let token = match[0]
    literal(text.slice(at, start))
    // A closing emphasis marker belongs to the surrounding prose, not to the URL or path.
    if (open.length && /^(?:https?:\/\/|file:\/\/\/|[a-z]:[\\/]|\\\\)/i.test(token)) {
      for (const { marker } of open) {
        if (!token.endsWith(marker)) break
        token = token.slice(0, -marker.length)
      }
      tokens.lastIndex = start + token.length
    }
    at = tokens.lastIndex
    if (match[1]) { parts.push({ kind: 'code', text: match[2]! }); continue }
    if (/^\\[*_~`\[]/.test(token)) { literal(token.slice(1)); continue }
    if (/^[*_~]/.test(token)) {
      const before = text[start - 1] ?? '', after = text[at] ?? ''
      if (token === '*' && /\d/.test(before) && /\d/.test(after)) { literal(token); continue }
      const underscore = token[0] === '_'
      const closes = /\S/.test(before) && !(underscore && /[\p{L}\p{N}]/u.test(after))
      const opens = /\S/.test(after) && !(underscore && /[\p{L}\p{N}]/u.test(before))
      let rest = token
      while (closes && open.length && rest.startsWith(open.at(-1)!.marker)) {
        const { marker, parent } = open.pop()!
        const children = parts
        parts = parent
        const plain = children.length === 1 && children[0]!.kind === 'text'
        parts.push({ kind: styles[marker]!, text: children.map(item => item.text).join(''), ...!plain && { children } })
        rest = rest.slice(marker.length)
      }
      if (!rest) continue
      const markers = rest === '***' || rest === '___' ? [rest[0]!, rest.slice(1)] : [rest]
      if (!opens || markers.some(marker => !styles[marker] || open.some(frame => frame.marker === marker))) literal(rest)
      else for (const marker of markers) { open.push({ marker, parent: parts }); parts = [] }
      continue
    }
    if (staticText) { literal(token); continue }
    const image = /^!\[([^\]]*)\]\(([^\s)]+)\)$/.exec(token)
    const link = /^\[([^\]]+)\]\((.+)\)$/.exec(token)
    const url = link?.[2]?.replace(/^<(.+)>$/, '$1')
    if (image) parts.push({ kind: 'image', text: image[1]!, url: image[2]! })
    else if (link && url && (/^https?:\/\/\S+$/i.test(url) || isLocalFileLink(url))) parts.push({ kind: 'link', text: link[1]!, url })
    else if (token.startsWith('\\(')) parts.push({ kind: 'math', text: token.slice(2, -2) })
    else if (token.startsWith('$')) parts.push({ kind: 'math', text: token.slice(1, -1) })
    else if (!link && token.startsWith('[^')) parts.push({ kind: 'reference', text: token })
    else if (/^(?:https?:\/\/|file:\/\/\/)/i.test(token)) parts.push({ kind: 'link', text: shortUrl(token), url: token })
    else literal(token)
  }
  literal(text.slice(at))
  // A partial streaming reply may not have its closing marker yet.
  while (open.length) {
    const { marker, parent } = open.pop()!, children = parts
    parts = parent
    literal(marker)
    for (const item of children) {
      if (item.kind === 'text') literal(item.text)
      else parts.push(item)
    }
  }
  return parts
}
function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'))
}
export function markdownBlocks(text: string, allowVisual = true): Block[] {
  const blocks: Block[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let visuals = 0
  let list: Extract<Block, { kind: 'list' }> | undefined
  let paragraph: Extract<Block, { kind: 'paragraph' }> | undefined
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!
    if (!line.trim()) { list = undefined; paragraph = undefined; continue }
    const fence = readMarkdownFence(lines, at, allowVisual && visuals < MAX_FENCE_VISUALS)
    if (fence) {
      if (fence.block.kind === 'code' && fence.block.visual) visuals++
      blocks.push(fence.block)
      at = fence.end
      list = undefined; paragraph = undefined; continue
    }
    const definition = /^ {0,3}\[\^([^\s[\]]+)\]:[ \t]*(.*)$/.exec(line)
    if (definition) {
      const start = at, body = [definition[2]!]
      while (at + 1 < lines.length && /^(?: {4}|\t)/.test(lines[at + 1]!)) body.push(lines[++at]!.replace(/^(?: {4}|\t)/, ''))
      blocks.push({ kind: 'footnote', label: definition[1]!.toLowerCase(), text: body.join('\n').trim(), source: lines.slice(start, at + 1).join('\n') })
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
