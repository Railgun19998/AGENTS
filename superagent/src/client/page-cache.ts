/** Recent views belong to one mounted panel. Never persist messages or keep inactive polls running. */
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { usePoll, type Call, type PollSnapshot } from './api.ts'
import { usePanel } from './provider.tsx'

const maxPages = 24
type Page = Map<string, PollSnapshot<unknown>>
const panels = new WeakMap<Call, Map<string, Page>>()

/** Detach the old slots so a request finishing after deletion cannot put the page back. */
export function forgetPages(call: Call) {
  panels.get(call)?.clear()
}

export function lastMeeting(call: Call, project: string) {
  return panels.get(call)?.get('meeting-list:' + project)?.get('selection')?.data as string | undefined
}

export function usePageSlot<T>(key: string, field = 'data'): PollSnapshot<T> {
  const { call } = usePanel()
  return useMemo(() => {
    let pages = panels.get(call)
    if (!pages) panels.set(call, pages = new Map())
    const page = pages.get(key) ?? new Map<string, PollSnapshot<unknown>>()
    pages.delete(key)
    pages.set(key, page)
    if (pages.size > maxPages) pages.delete(pages.keys().next().value!)
    let slot = page.get(field)
    if (!slot) {
      slot = { discard() {
        for (const item of page.values()) item.data = undefined
        if (pages.get(key) === page) pages.delete(key)
      } }
      page.set(field, slot)
    }
    return slot as PollSnapshot<T>
  }, [call, key, field])
}

export function usePagePoll<T>(key: string, load: () => Promise<T>, deps: readonly unknown[],
  interval?: number | null | ((value?: T) => number)) {
  return usePoll(load, deps, interval, usePageSlot<T>(key))
}

/** Only committed view state is remembered. In-flight actions, failures and dialogs stay local. */
export function usePageState<T>(key: string, field: string, initial: T) {
  const slot = usePageSlot<T>(key, field)
  const [value, setValue] = useState(() => slot.data ?? initial)
  const source = useRef(slot)
  if (source.current !== slot) {
    source.current = slot
    setValue(() => slot.data ?? initial)
  }
  useLayoutEffect(() => { slot.data = value }, [slot, value])
  return [value, setValue] as const
}

/** Restore an explicit reading position, but let conversations following the tail keep following it. */
export function usePageScroll(key: string, scroll: RefObject<HTMLDivElement>, ready: boolean) {
  const slot = usePageSlot<number>(key, 'readingPosition')
  const follow = useRef(true)
  useLayoutEffect(() => {
    const element = scroll.current
    if (!ready || !element) return
    follow.current = slot.data === undefined
    if (slot.data !== undefined) element.scrollTop = slot.data
    return () => { slot.data = follow.current ? undefined : element.scrollTop }
  }, [slot, ready, scroll])
  return follow
}
