/** Reuse native history within one task/work item. The current invocation still owns its permissions. */
import type { Store } from '../app/store.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { digest } from './engine.ts'
import { isApiRuntime } from './model.ts'

interface ResultHistory { input_id: string; history_results?: string[]; skill_results?: string[]; project_probe_results?: string[]; planning_web_results?: string[] }

export function persistentReasoner(store: Store, scope: string, reasoner: Reasoner): Reasoner {
  return { supportsSteering: reasoner.supportsSteering, capabilities: reasoner.capabilities, async run(role, input, schema, signal, configuration, session, observe) {
    if (!configuration || isApiRuntime(configuration.agent.runtime))
      return reasoner.run(role, input, schema, signal, configuration, session, observe)
    const binding = digest({ role, runtime: configuration.agent.runtime, path: configuration.runtime.path, agent: configuration.agent.id,
      model: configuration.agent.model || configuration.runtime.model, directory: session?.directory, environment: session?.environment,
      read_only: session?.read_only, network_access: session?.network_access, no_subagents: session?.no_subagents,
      purpose: session?.purpose, read_paths: session?.read_paths, text: !session })
    const key = 'cluster-runtime-session:' + scope + ':' + binding
    let saved = store.get<{ thread_id: string; through_seq: number; completed?: boolean; attachment_policy?: number;
      attachment_history?: boolean; input_turn?: string; input_batch?: string; attachment_requests?: string[]; result_history?: ResultHistory }>(key)
    const context = configuration.attachment_context
    // A new logical input must not keep billing archived images, PDF pages or document bodies.
    // Rotate only here, after the previous call has ended; live steering keeps its original turn.
    const retired = !!(context && saved && (saved.attachment_history && (saved.input_turn !== context.turn || !!context.batch && saved.input_batch !== context.batch)
      || context.archived && saved.attachment_policy !== 1))
    if (retired) saved = undefined
    const resumedThread = session ? context ? saved?.thread_id ?? (retired ? undefined : session.resumed_thread) : session.resumed_thread ?? saved?.thread_id : saved?.thread_id
    let thread = resumedThread, attachmentHistory = !!saved?.attachment_history
    const requests = new Set(saved?.input_turn === context?.turn ? saved?.attachment_requests ?? [] : [])
    const attachments = context && requests.has(context.request) ? [] : configuration.attachments
    attachmentHistory ||= !!attachments?.length
    const state = () => ({ through_seq: saved?.through_seq ?? 0, completed: saved?.completed && saved.thread_id === thread,
      result_history: saved?.thread_id === thread ? saved?.result_history : undefined,
      attachment_policy: 1, attachment_history: attachmentHistory, input_turn: context?.turn, input_batch: context?.batch, attachment_requests: [...requests] })
    const remember = (thread_id: string) => {
      thread = thread_id
      if (!signal.aborted) store.set(key, { thread_id, ...state() })
    }
    // A resumed runtime already owns its transcript. Send only newly persisted task context.
    if (saved?.completed && !session?.resumed_thread) {
      try {
        const value = JSON.parse(input)
        for (const name of ['memory', 'memory_context']) if (value[name]?.recent) {
          value[name].recent = value[name].recent.filter((entry: { seq: number }) => entry.seq > saved.through_seq)
          value[name].summaries = []; value[name].continued_session = true
        }
        if (value.conversation) value.conversation = []
        input = JSON.stringify(value)
      } catch { /* Non-JSON probes and correction prompts keep their original text. */ }
    }
    // The caller retains the full ledger; only a successfully delivered prefix belongs to this native transcript.
    let resultHistory: ResultHistory | undefined
    if (configuration.input_id) {
      try {
        const value = JSON.parse(input)
        const previous = saved?.completed && saved.thread_id === resumedThread && saved.result_history?.input_id === configuration.input_id
          ? saved.result_history : undefined
        resultHistory = { input_id: configuration.input_id }
        for (const name of ['history_results', 'skill_results', 'project_probe_results', 'planning_web_results'] as const) if (Array.isArray(value[name])) {
          const hashes = value[name].map((entry: unknown) => digest(entry))
          resultHistory[name] = hashes
          let offset = 0
          while (offset < hashes.length && hashes[offset] === previous?.[name]?.[offset]) offset++
          value[name] = value[name].slice(offset)
        }
        input = JSON.stringify(value)
      } catch { /* Non-JSON input has no structured result ledger. */ }
    }
    const taskId = scope.split(':')[0]!
    const through = store.memory.entries.last(taskId)
    const native = session ? { ...session, resumed_thread: resumedThread,
      event(type: string, data: Record<string, unknown>) {
        session.event(type, data)
        if (type === 'session.started' && typeof data.thread_id === 'string') remember(data.thread_id)
      } } : undefined
    const base = { ...configuration, attachments }
    const config = session ? base : { ...base,
      text_session: { id: saved?.thread_id, key: digest([scope, binding]).slice(7), started: remember } }
    const result = await reasoner.run(role, input, schema, signal, config, native, turn => observe?.(turn && {
      ...turn, steer: async (text, files) => {
        if (files?.length) { attachmentHistory = true; if (thread) remember(thread) }
        return files?.length ? turn.steer(text, files) : turn.steer(text)
      },
    }))
    if (context) requests.add(context.request)
    if (!signal.aborted) store.set(key, { thread_id: result.thread_id, ...state(), through_seq: through, completed: true, result_history: resultHistory })
    return result
  } }
}
