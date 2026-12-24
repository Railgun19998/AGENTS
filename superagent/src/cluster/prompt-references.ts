/** Factor only exact duplicates inside a single host-built packet. No changes to stored originals. */
import type { MemoryEntry } from './memory-model.ts'

export function projectRepeatedContext(packet: Record<string, any>, inputId?: string): boolean {
  let changed = false
  const work = new Map<string, { report?: string; blocks?: unknown }>()
  if (Array.isArray(packet.work_items)) for (const row of packet.work_items) {
    if (typeof row?.id === 'string') work.set(row.id, row)
  }
  if (packet.worker_authorization?.valid && packet.work_item?.id && Array.isArray(packet.plan_projection?.steps)) {
    const steps = packet.plan_projection.steps
    const index = steps.findIndex((step: unknown) => JSON.stringify(step) === JSON.stringify(packet.work_item))
    if (index >= 0) {
      steps[index] = { id: packet.work_item.id, step_from: 'work_item' }
      changed = true
    }
  }
  for (const memory of [packet.memory, packet.memory_context]) {
    if (!memory || typeof memory !== 'object') continue
    if (typeof packet.goal === 'string' && packet.goal === memory.goal) {
      delete memory.goal
      memory.goal_from = 'goal'
      changed = true
    }
    if (!Array.isArray(memory.recent)) continue
    const groups = new Map<string, MemoryEntry[]>()
    for (const entry of memory.recent as MemoryEntry[]) {
      if (typeof entry.key !== 'string' || !/:\d+$/.test(entry.key) || typeof entry.content !== 'string') continue
      if (!['user.goal', 'conversation.user', 'worker.report', 'file.handoff'].includes(entry.kind)) continue
      const key = entry.key.replace(/:\d+$/, '')
      const list = groups.get(key) ?? []
      list.push(entry)
      groups.set(key, list)
    }
    for (const [key, entries] of groups) {
      const first = entries[0]!
      let text = ''
      if (!entries.every(entry => {
        if (entry.key !== key + ':' + text.length || entry.kind !== first.kind || entry.scope !== first.scope ||
            entry.assignment_id !== first.assignment_id || entry.ticket_id !== first.ticket_id) return false
        text += entry.content
        return true
      })) continue
      let ref: Record<string, unknown> | undefined
      if (first.kind === 'user.goal' && text === packet.goal) ref = { content_from: 'goal' }
      if (first.kind === 'conversation.user' && inputId && key === 'conversation-user:' + inputId && text === packet.message)
        ref = { content_from: 'message' }
      if (first.kind === 'file.handoff' && packet.worker_authorization?.assignment_id === first.assignment_id &&
          packet.file_handoff && text === JSON.stringify({ inputs: packet.file_handoff, write_paths: packet.file_writes }))
        ref = { content_from: ['file_handoff', 'file_writes'] }
      if (first.kind === 'worker.report' && first.ticket_id && work.has(first.ticket_id)) {
        const item = work.get(first.ticket_id)!
        let report
        try { report = JSON.parse(text) } catch { continue } // A partial original cannot be replaced.
        if (typeof report?.summary !== 'string' || report.summary !== item.report ||
            JSON.stringify(report.blocks) !== JSON.stringify(item.blocks)) continue
        const { summary, blocks, ...metadata } = report
        ref = { report_from: { ...metadata, work_item_id: first.ticket_id } }
      }
      if (!ref) continue
      for (const entry of entries) {
        Object.assign(entry, entry === first ? ref : { part_of_seq: first.seq }, { content: '' })
      }
      changed = true
    }
  }
  return changed
}
