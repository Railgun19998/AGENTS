/** Reuse native history within one task/work item. The current invocation still owns its permissions. */
import type { Store } from '../app/store.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { digest } from './engine.ts'
import { isApiRuntime } from './model.ts'

export function persistentReasoner(store: Store, scope: string, reasoner: Reasoner): Reasoner {
  return { supportsSteering: reasoner.supportsSteering, async run(role, input, schema, signal, configuration, session, observe) {
    if (!configuration || isApiRuntime(configuration.agent.runtime))
      return reasoner.run(role, input, schema, signal, configuration, session, observe)
    const binding = digest({ role, runtime: configuration.agent.runtime, path: configuration.runtime.path, agent: configuration.agent.id,
      model: configuration.agent.model || configuration.runtime.model, directory: session?.directory, environment: session?.environment,
      read_only: session?.read_only, network_access: session?.network_access, no_subagents: session?.no_subagents, text: !session })
    const key = 'cluster-runtime-session:' + scope + ':' + binding
    const saved = store.get<{ thread_id: string; through_seq: number; completed?: boolean }>(key)
    const remember = (thread_id: string) => {
      if (!signal.aborted) store.set(key, { thread_id, through_seq: saved?.through_seq ?? 0, completed: saved?.completed })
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
    const taskId = scope.split(':')[0]!
    const through = store.memory.entries.last(taskId)
    const native = session ? { ...session, resumed_thread: session.resumed_thread ?? saved?.thread_id,
      event(type: string, data: Record<string, unknown>) {
        session.event(type, data)
        if (type === 'session.started' && typeof data.thread_id === 'string') remember(data.thread_id)
      } } : undefined
    const config = session ? configuration : { ...configuration,
      text_session: { id: saved?.thread_id, key: digest([scope, binding]).slice(7), started: remember } }
    const result = await reasoner.run(role, input, schema, signal, config, native, observe)
    if (!signal.aborted) store.set(key, { thread_id: result.thread_id, through_seq: through, completed: true })
    return result
  } }
}
