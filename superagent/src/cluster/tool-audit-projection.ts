/** Deterministic native-only tool views; every excerpt points at an unchanged, authorized stored fragment. */
import type { MemoryEntry } from './memory-model.ts'
export const TOOL_AUDIT_ENTRY_LIMIT = 3200
export const TOOL_AUDIT_LIMIT = 18000
type View = MemoryEntry & { representation?: 'raw' | 'tool_summary' | 'tool_index'; representation_version?: number }
function project(entry: MemoryEntry): View {
  const raw = entry.content, ranges: [number, number][] = [[0, Math.min(512, raw.length)], [Math.max(0, raw.length - 256), raw.length]]
  const important = /error|failed|cancelled|exit[_a-z]*|\bnull\b|\b0\b|\d+\.\d+\s*[a-z%]+/gi
  for (let count = 0, match; count < 8 && (match = important.exec(raw)); count++) ranges.push([Math.max(0, match.index - 48), Math.min(raw.length, match.index + 144)])
  const merged: [number, number][] = []
  for (const range of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]); else merged.push([...range])
  }
  const facts: { path: string; value: unknown }[] = []
  let omittedFacts = 0
  const inspect = (value: unknown, path: string, depth: number) => {
    if (depth > 8 || !value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (/^(call_?id|tool|name|target|path|status|state|exit_?code|error|errors|code)$/i.test(key) || item === 0 || item === null) {
        if (facts.length < 12 && (item === null || ['string', 'number', 'boolean'].includes(typeof item)))
          facts.push({ path: path + '/' + key, value: typeof item === 'string' ? item.slice(0, 160) : item,
            ...typeof item === 'string' && item.length > 160 ? { omitted_length: item.length - 160 } : {} })
        else omittedFacts++
      }
      if (item && typeof item === 'object') inspect(item, path + '/' + key, depth + 1)
    }
  }
  try { inspect(JSON.parse(raw), '', 0) } catch { /* A stored chunk can be a partial protocol envelope; never infer missing status. */ }
  const original_read = { action: 'read_history', task_id: entry.task_group_id, source_ids: [entry.seq], offset: 0, limit: 6000 }
  for (const chars of [1100, 700, 300, 0]) {
    let remaining = chars
    const fragments = merged.flatMap(([start, end]) => {
      const text = raw.slice(start, Math.min(end, start + remaining)); remaining -= text.length
      return text ? [{ start, end: start + text.length, text }] : []
    })
    const projected_length = fragments.reduce((sum, part) => sum + part.text.length, 0)
    const view: View = { ...entry, representation: chars ? 'tool_summary' : 'tool_index', representation_version: 1,
      content: JSON.stringify({ version: 1, facts, omitted_facts: omittedFacts, fragments, saved_length: raw.length, projected_length,
        omitted_length: raw.length - projected_length, original_total_length: null, storage_completeness: 'saved_fragment_only', original_read }) }
    if (JSON.stringify(view).length <= TOOL_AUDIT_ENTRY_LIMIT) return view
  }
  throw new Error('工具审计定位信息超过单条预算；未截断原文或伪造送达。')
}
export function projectToolAudit(entries: View[], taskId: string, eligible: (entry: MemoryEntry) => boolean, seen: (entry: View) => boolean, budget = TOOL_AUDIT_LIMIT) {
  const selected: View[] = [], tools: View[] = []
  let omitted = 0, next: number | undefined
  for (const entry of entries) {
    if (!['planning.native_tool', 'discussion.native_tool'].includes(entry.kind) || !eligible(entry)) { selected.push(entry); continue }
    const view = project(entry)
    if (seen(view)) continue
    // Reserve room for the bounded index/continuation object itself, including escaped source IDs.
    if (JSON.stringify([...tools, view]).length > budget - 1200) { omitted++; next ??= entry.seq; continue }
    selected.push(view); tools.push(view)
  }
  const audit = { version: 1, entry_limit: TOOL_AUDIT_ENTRY_LIMIT, limit: budget, omitted_records: omitted,
    ...(next ? { next_page: { action: 'inspect_history', task_id: taskId, after_seq: next - 1 } } : {}) }
  const length = JSON.stringify({ entries: tools, audit }).length
  if (length > budget) throw new Error('工具审计区超过预算。')
  return { entries: selected, audit, length }
}
