/** Convert completed host receipts into locators. Never forward command lines, logs, or model reasoning. */
import { digest } from './engine.ts'
import type { Meeting, MeetingReceipt } from './meetings.ts'
import { redactText } from './redaction.ts'

export interface MeetingEvidence {
  id: string
  author: Meeting['speaker']
  kind: MeetingReceipt['kind']
  source: string
  summary: string
  at: string
}

export function evidenceCollector(author: Meeting['speaker'], secrets: string[]) {
  const collected = new Map<string, MeetingEvidence>()
  function add(kind: MeetingEvidence['kind'], locator: string, description: string, result: unknown) {
    const source = redactText(locator, { secrets, maxLength: 200 })
    const summary = redactText(description.replace(/\s+/g, ' '), { secrets, maxLength: 240 })
    const id = digest([kind, source, summary, result]).slice(7, 27)
    if (source && summary && !collected.has(id)) collected.set(id, { id, author, kind, source, summary, at: new Date().toISOString() })
  }
  function inspect(action: string, value: unknown) {
    if (!value || typeof value !== 'object' || 'error' in value) return
    const data = value as Record<string, unknown>
    if (data.trust === 'untrusted_project_text') {
      if (action === 'read_file' && typeof data.path === 'string' && Number.isSafeInteger(data.start_line))
        add('probe', data.path + '#' + data.start_line, data.partial
          ? '原生读取只返回部分显示字节 [' + data.display_start_byte + ', ' + data.display_end_byte_exclusive + ')，不能据此确认整段已读'
          : '原生读取已返回，可按行复核', data)
      if (action === 'project_read' && typeof data.content === 'string' && data.content.length > 0 && typeof data.path === 'string')
        add('probe', data.path + '#' + data.start_line, '已读取片段' + (data.truncated ? '（截断）' : '') + '，可按行复核', data.content)
      if (action === 'project_search' && Array.isArray(data.matches)) {
        for (const item of data.matches.slice(0, 5)) add('probe', item.path + '#' + item.line, '检索命中，请按行核对', item.text)
      }
      if (['project_list', 'project_find'].includes(action) && Array.isArray(data.entries))
        add('probe', String(data.path || '.'), (action === 'project_list' ? '已列出 ' : '文件名匹配 ') + data.entries.length + ' 项' + (data.truncated ? '（截断）' : ''), data.entries)
    } else if (data.trust === 'untrusted_public_search' && Array.isArray(data.sources)) {
      for (const item of data.sources.slice(0, 4)) {
        try {
          const url = new URL(item.url)
          if (['https:', 'http:'].includes(url.protocol)) add('web', url.origin + url.pathname, '检索结果，未验证正文 · ' + item.title, item.title)
        } catch { /* No valid public locator. */ }
      }
    } else if (action === 'read_history' && Array.isArray(data.entries)) {
      for (const entry of data.entries) add('history', entry.task_group_id + '#' + entry.seq, '已读取授权历史 · ' + entry.kind, entry.hash)
    }
  }
  return { add, inspect, merge(previous: MeetingEvidence[] = []) {
    return [...new Map([...previous, ...collected.values()].map(entry => [entry.id, entry])).values()].slice(-24)
  } }
}
