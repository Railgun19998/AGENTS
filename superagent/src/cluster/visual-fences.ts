/** The host and renderer must agree on which code is a complete, top-level display.
 * A fence only describes content. Resource registration and authorization stay on the host. */
import { VisualBlockSchema, type VisualBlock } from './visual-model.ts'

export type FenceVisual = Extract<VisualBlock, { type: 'chart' | 'html' | 'file' }>
export type MarkdownFence = { kind: 'math'; text: string } | { kind: 'code'; language: string; text: string; visual?: FenceVisual }
export const MAX_FENCE_VISUALS = 24

function visual(info: string, text: string): FenceVisual | undefined {
  if (!['chart', 'agents-html', 'agents-file'].includes(info) || !text.trim()) return
  if (text.length > (info === 'agents-file' ? 12 * 1024 * 1024 + 2048 : 100000)) return
  let value
  if (info === 'agents-html') {
    const title = /<title\s*>([^<]{1,200})<\/title\s*>/i.exec(text)?.[1]?.trim() || 'HTML 预览'
    value = { type: 'html', title, code: text }
  } else {
    let data
    try { data = JSON.parse(text) } catch { return }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    if (info === 'agents-file') {
      if ('type' in data) return
      value = { type: 'file', ...data }
    } else if (data.type === 'line' || data.type === 'bar') {
      const { type, labels, values, title = '', name = '数值', ...others } = data
      if (Object.keys(others).length) return
      value = { type: 'chart', chart_type: type, title, labels, series: [{ name, values }] }
    } else {
      if ('type' in data && data.type !== 'chart') return
      value = { type: 'chart', title: '', ...data }
    }
  }
  const parsed = VisualBlockSchema.safeParse(value)
  if (!parsed.success) return
  const block = parsed.data
  if (block.type === 'chart' && block.series.every(series => series.values.length === block.labels.length)) return block
  if (block.type === 'file' || block.type === 'html') return block
}

/** Return the last consumed line. An open or malformed fence remains ordinary code. */
export function readMarkdownFence(lines: string[], at: number, allowVisual: boolean): { end: number; block: MarkdownFence } | undefined {
  const line = lines[at]!
  const math = /^\s*(\$\$|\\\[)(.*)$/.exec(line)
  if (math) {
    const end = math[1] === '$$' ? '$$' : '\\]', content = [math[2]!]
    while (!content.at(-1)!.trimEnd().endsWith(end) && at + 1 < lines.length) content.push(lines[++at]!)
    const text = content.join('\n').trim()
    return { end: at, block: { kind: 'math', text: text.endsWith(end) ? text.slice(0, -end.length).trim() : text } }
  }
  const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!open) return
  const marker = open[1]!, info = open[2]!.trim()
  let end = at + 1
  for (; end < lines.length; end++) {
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[end]!)?.[1]
    if (close && close[0] === marker[0] && close.length >= marker.length) break
  }
  const block: MarkdownFence = { kind: 'code', text: lines.slice(at + 1, end).join('\n'), language: info.split(/\s+/)[0]! }
  if (allowVisual && end < lines.length) {
    const item = visual(info, block.text)
    if (item) block.visual = item
  }
  return { end, block }
}

export function visualFences(text: string, onProseLine?: (line: string) => void): FenceVisual[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n'), result: FenceVisual[] = []
  for (let at = 0; at < lines.length; at++) {
    const fence = readMarkdownFence(lines, at, result.length < MAX_FENCE_VISUALS)
    if (!fence) {
      const line = lines[at]!
      if (!/^(?: {4}| {0,3}[>\t])/.test(line)) onProseLine?.(line)
    } else {
      if (fence.block.kind === 'code' && fence.block.visual) result.push(fence.block.visual)
      at = fence.end
    }
  }
  return result
}
