import { z } from 'zod'

export const ReadChatHistory = z.object({
  action: z.literal('read_chat_history'),
  index: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  query: z.string().min(1).max(128).optional(),
}).strict()

// All offsets refer to the same immutable, visible pre-turn snapshot. Never resolve a caller-supplied chat ID.
function boundary(text: string, end: number) {
  return end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end
}

export function chatWindow<T extends { role: string; text: string }>(rows: T[]) {
  let start = rows.length, size = 2
  while (start > 0) {
    size += JSON.stringify(rows[start - 1]).length + 1
    if (size > 10000) break
    start--
  }
  if (!start) return
  const excerpts = []
  for (const index of new Set([0, 1, ...Array.from({ length: 5 }, (_, i) => start - 5 + i)])) {
    if (index < 0 || index >= start) continue
    const { role, text } = rows[index]!
    excerpts.push({ index, role, length: text.length, excerpt: text.length <= 160 ? text
      : text.slice(0, boundary(text, 96)) + '…' + text.slice(boundary(text, text.length - 64)) })
  }
  return {
    recent: rows.slice(start),
    archive: { count: start, excerpts,
    },
    instruction(name: string = ReadChatHistory.shape.action.value) {
      return `更早的对话仅展示部分首尾摘录，不能据此推断缺失内容。需要原文时用 ${name} 按 index（0 到 count-1）及 offset（初始 0）分页读取该条 JSON。可选 query 从该条起按原文查找，命中后去掉 query 续读。与历史查询共用 8 次额度。`
    },
    read({ index, offset, query }: z.infer<typeof ReadChatHistory>) {
      if (index >= start) return { error: 'invalid_index' }
      if (query) {
        while (index < start && !rows[index]!.text.includes(query)) index++
        if (index === start) return { error: 'no_match' }
        offset = 0
      }
      const text = JSON.stringify(rows[index])
      if (offset >= text.length || boundary(text, offset) !== offset) return { error: 'invalid_offset' }
      const end = boundary(text, Math.min(offset + 4000, text.length))
      return { index, offset, content: text.slice(offset, end), next_offset: end < text.length ? end : null }
    },
  }
}
