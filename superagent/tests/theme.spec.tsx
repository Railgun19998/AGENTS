// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThemeControl, THEME_KEY } from '../src/client/theme.tsx'
import { readFileSync } from 'node:fs'
const STYLES = readFileSync('src/client/fluent.css', 'utf8')

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement, media: EventTarget & { matches: boolean }, query: ReturnType<typeof vi.fn>
beforeEach(() => {
  localStorage.clear(); media = Object.assign(new EventTarget(), { matches: false })
  query = vi.fn(() => media); vi.stubGlobal('matchMedia', query)
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); localStorage.clear(); delete document.documentElement.dataset.clusterTheme; document.documentElement.style.colorScheme = ''; vi.unstubAllGlobals() })
const current = () => document.documentElement.dataset.clusterTheme
async function render() { await act(async () => root.render(<ThemeControl />)) }
async function choose(value: string) { await act(async () => { const select = container.querySelector('select')!; select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) }) }
async function system(dark: boolean) { await act(async () => { media.matches = dark; media.dispatchEvent(new Event('change')) }) }

it('follows live system changes and honors a manual override in both directions', async () => {
  await render(); expect(current()).toBe('light'); await system(true); expect(current()).toBe('dark')
  await choose('light'); await system(true); expect(current()).toBe('light')
  await choose('dark'); await system(false); expect(current()).toBe('dark')
  await choose('system'); expect(current()).toBe('light'); await system(true); expect(current()).toBe('dark')
  expect(document.documentElement.style.colorScheme).toBe('dark')
})
it('restores the saved preference and synchronizes changes from another tab', async () => {
  localStorage.setItem(THEME_KEY, 'dark'); await render(); expect(current()).toBe('dark')
  await choose('light'); expect(localStorage.getItem(THEME_KEY)).toBe('light')
  localStorage.setItem(THEME_KEY, 'dark')
  await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: THEME_KEY })))
  expect(current()).toBe('dark')
})
it('falls back to system for corrupt storage and remains usable without storage access', async () => {
  localStorage.setItem(THEME_KEY, 'invalid'); await render(); expect(current()).toBe('light')
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  await choose('dark'); expect(current()).toBe('dark'); vi.restoreAllMocks()
})

it('switches chat, user bubbles and portaled original-dialog surfaces together with the theme', async () => {
  await act(async () => root.render(<><style>{STYLES}</style><ThemeControl /><div className="fc-workspace" /><div className="fc-dialog" /></>))
  const colors = () => [...container.querySelectorAll('.fc-workspace, .fc-dialog')].map(element => {
    const style = getComputedStyle(element)
    return ['--fc-chat-bg', '--fc-user-bg', '--fc-surface', '--fc-text', '--fc-link'].map(name => style.getPropertyValue(name).trim())
  })
  expect(colors()).toEqual(Array(2).fill(['#ffffff', '#e6f4ff', '#ffffff', '#1f2329', 'var(--fc-accent)']))
  await choose('dark')
  expect(colors()).toEqual(Array(2).fill(['#191d26', '#153152', '#191d26', '#e8edf5', '#65a9f5']))
  await choose('light'); expect(colors()[0]![0]).toBe('#ffffff')
})
