/** Public thought summaries only. Translations have no path to the task or message ledgers. */
import { randomUUID } from 'node:crypto'
import type { Store } from '../app/store.ts'
import { auxiliaryService } from './auxiliary.ts'
import type { ModelFamily } from './auxiliary-model.ts'
import type { ClusterSettings } from './configuration.ts'
import type { ProgressTranslation } from './progress-broadcast.ts'

interface Scope {
  owner: string
  project_id?: string
  scope: string
  kind: 'task' | 'consultation'
}
interface TranslationWork extends Scope {
  agent_id: string
  model?: string
  signal: AbortSignal
  valid(): boolean
}
type Saved = Scope & { text: string }
const pending = new WeakMap<Store, Map<string, Scope>>()
const key = (id: string) => 'progress-translation:' + id

export function modelFamily(model: string): ModelFamily {
  if (/(?:^|[^a-z0-9])gemini(?=[^a-z]|$)/i.test(model)) return 'gemini'
  if (/(?:^|[^a-z0-9])(?:codex|gpt)(?=[^a-z]|$)/i.test(model)) return 'codex'
  if (/(?:^|[^a-z0-9])claude(?=[^a-z]|$)/i.test(model)) return 'claude'
  if (/(?:^|[^a-z0-9])deepseek(?=[^a-z]|$)/i.test(model)) return 'deepseek'
  return 'other'
}

/** Keep fenced blocks local, including unfinished fences. Technical names within Chinese prose are not English sentences. */
function portions(text: string) {
  const rows: { code: boolean; text: string }[] = []
  let fence = ''
  for (const line of text.split(/(?<=\n)/)) {
    const mark = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1]
    const code = !!mark || !!fence || /^(?:    |\t)/.test(line)
    if (mark && !fence) fence = mark
    else if (mark && mark.startsWith(fence) && !line.trim().slice(mark.length)) fence = ''
    const last = rows.at(-1)
    if (last && last.code === code) last.text += line
    else rows.push({ code, text: line })
  }
  return rows.map(row => {
    const prose = row.text.replace(/`[^`\n]*`|\[REDACTED\]|(?:https?:\/\/|[A-Z]:[\\/]|\.\.?\/|\/)\S+|\b\w+\.\w+\b/gi, ' ')
    const english = /\p{Script=Han}/u.test(prose)
      ? /\b[A-Za-z]+(?:['’-]\w+)*\s+[A-Za-z]{2,}\b/.test(prose)
      : /[A-Za-z]{2,}/.test(prose)
    return { text: row.text, translate: !row.code && english }
  })
}

function accessible(store: Store, record: Scope, owner: string, writing = false) {
  if (owner !== record.owner) return false
  if (record.project_id) {
    const project = store.cluster.projects.get(record.project_id)
    if (!project || project.owner !== owner || project.deleted_at) return false
  }
  if (record.kind === 'task') {
    const task = store.cluster.groups.get(record.scope)
    return !!task && task.owner === owner && task.project_id === record.project_id && !task.deleted_at
      && (!writing || !['cancelling', 'cancelled'].includes(task.stage))
  }
  const chat = store.cluster.conversations?.get(record.scope)
  return !!chat && chat.owner === owner && chat.project_id === record.project_id && (!writing || !chat.task_id)
}

/** Resolve once per logical work item. An unconfigured ACP default may be identified before the first delta. */
export function progressTranslation(store: Store, settings: ClusterSettings, work: TranslationWork): ProgressTranslation | undefined {
  try {
    if (work.agent_id === 'orchestrator') return
    const service = auxiliaryService(store, settings), route = service.resolve('translation')
    if (!route || route.error || !Array.isArray(route.applicable_models)) return
    let model = work.model?.trim()
    const scope: Scope = { owner: work.owner, project_id: work.project_id, scope: work.scope, kind: work.kind }
    const cacheScope = JSON.stringify([work.owner, work.project_id ?? '', work.scope, work.agent_id])
    const valid = () => !work.signal.aborted && accessible(store, scope, work.owner, true) && work.valid()
    return {
      identify(observed) { model ||= observed.trim() },
      enabled: () => !!model && route.applicable_models.includes(modelFamily(model)),
      submit(text, recorded) {
        if (work.signal.aborted || !this.enabled()) return
        const parts = portions(text)
        const count = parts.filter(part => part.translate).length
        if (!count || count > 8) return
        const id = randomUUID()
        let running = pending.get(store)
        if (!running) pending.set(store, running = new Map())
        // Reserve the timeline slot synchronously. Start inference only after the host records the event.
        running.set(id, scope)
        void Promise.resolve().then(async () => {
          if (!recorded() || !valid()) return
          const translated = await Promise.all(parts.map(async part => {
            if (!part.translate) return part.text
            const input = part.text.trim()
            const output = await service.run(route, { input, scope: cacheScope, signal: work.signal, valid })
            return part.text.replace(input, () => output)
          }))
          if (valid()) store.set<Saved>(key(id), { ...scope, text: translated.join('').trim() })
        }).catch(() => { /* Missing result falls back to the original event. */ }).finally(() => running.delete(id))
        return id
      },
    }
  } catch { /* Invalid auxiliary settings never prevent work. */ }
}

/** Missing key means pending, null means unavailable. Reads never schedule inference, including after a crash. */
export function readTranslations(store: Store, owner: string, ids: string): Record<string, string | null> {
  const result: Record<string, string | null> = {}, running = pending.get(store)
  const checked = new Map<string, boolean>()
  for (const id of String(ids).split(',', 64)) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue
    const active = running?.get(id), record = active ?? store.get<Saved>(key(id))
    if (!record || record.owner !== owner) { result[id] = null; continue }
    const scope = JSON.stringify([record.kind, record.project_id, record.scope, !!active])
    if (!checked.has(scope)) checked.set(scope, accessible(store, record, owner, !!active))
    if (!checked.get(scope)) result[id] = null
    else if ('text' in record && typeof record.text === 'string') result[id] = record.text
  }
  return result
}
