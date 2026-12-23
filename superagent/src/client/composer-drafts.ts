/** Unsent content is scoped to the current panel and composer. No text or File objects go to browser storage. */
import { useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import type { Call } from './api.ts'
import { usePanel } from './provider.tsx'

interface DraftStore { values: Map<string, unknown>; listeners: Map<string, Set<() => void>> }
const panels = new WeakMap<Call, DraftStore>()

function write(store: DraftStore, key: string, value: unknown) {
  if (value === undefined || Array.isArray(value) && !value.length) store.values.delete(key)
  else store.values.set(key, value)
  for (const listener of store.listeners.get(key) ?? []) listener()
}

export function useComposerDraft<T>(key: string | undefined, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const { call } = usePanel()
  const field = useMemo(() => {
    const name = key ?? ''
    const store: DraftStore = key && panels.get(call) || { values: new Map(), listeners: new Map() }
    if (key) panels.set(call, store)
    const read = () => store.values.has(name) ? store.values.get(name) as T : initial
    const subscribe = (listener: () => void) => {
      const listeners = store.listeners.get(name) ?? new Set()
      store.listeners.set(name, listeners)
      listeners.add(listener)
      return () => { listeners.delete(listener); if (!listeners.size) store.listeners.delete(name) }
    }
    const update: Dispatch<SetStateAction<T>> = next => {
      const value = typeof next === 'function' ? (next as (prior: T) => T)(read()) : next
      write(store, name, Object.is(value, initial) ? undefined : value)
    }
    return { read, update, subscribe }
  }, [call, key])
  return [useSyncExternalStore(field.subscribe, field.read, field.read), field.update]
}

export function forgetConversationDraft(call: Call, id: string) {
  const drafts = panels.get(call)?.values
  if (drafts) for (const key of drafts.keys()) if (key.startsWith('chat:' + id + ':')) drafts.delete(key)
}

export function forgetDraftAttachment(call: Call, id: string) {
  const store = panels.get(call)
  if (!store) return
  for (const [key, value] of store.values) {
    if (!key.endsWith(':files') || !Array.isArray(value) || !value.some(row => row.ref?.id === id)) continue
    write(store, key, value.filter(row => row.ref?.id !== id))
  }
}
