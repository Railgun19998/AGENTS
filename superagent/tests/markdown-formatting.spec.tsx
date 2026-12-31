// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MessageContent } from '../src/client/message-content.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { MarkdownLite } from '../src/client/widgets.tsx'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })
const render = (view: ReactNode) => act(async () => {
  root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>{view}</PanelProvider>)
})
const reply = (text: string) => render(<MessageContent scopeId="chat" text={text} />)

it('formats emphasis and strikethrough in paragraphs, nested bold text and tables without altering identifiers', async () => {
  await reply(['*实测* 与 _预测_，**保留 *原始值* 记录**。sample_id_value', '',
    '| 参数 | 结果 |', '| --- | --- |', '| *强度* | ~~缺失~~ 0 |'].join('\n'))
  expect([...container.querySelectorAll('p em')].map(node => node.textContent)).toEqual(['实测', '预测', '原始值'])
  expect(container.querySelector('strong em')?.textContent).toBe('原始值')
  expect(container.querySelector('p')?.textContent).toContain('sample_id_value')
  expect(container.querySelector('td em')?.textContent).toBe('强度')
  expect(container.querySelector('td del')?.textContent).toBe('缺失')
})

it('shows task state in mixed lists without allowing the reader to change it', async () => {
  await reply('- [x] **提交**\n- [ ] *复核*\n- 备注\n- [X] 归档\n\n普通正文 [x] 保留')
  const boxes = [...container.querySelectorAll<HTMLInputElement>('li input[type=checkbox]')]
  expect(boxes.map(box => box.checked)).toEqual([true, false, true])
  expect(boxes.every(box => box.disabled)).toBe(true)
  await act(async () => boxes[1]!.click())
  expect(boxes[1]!.checked).toBe(false)
  expect(container.querySelector('li strong')?.textContent).toBe('提交')
  expect(container.querySelector('li em')?.textContent).toBe('复核')
  expect(container.querySelector('p')?.textContent).toBe('普通正文 [x] 保留')
})

it('keeps ordinary HTML, code and undefined footnotes literal, including definitions inside fences', async () => {
  const example = '[^sample]: *示例*\n- [x] ~~原样~~'
  await reply(['<em>源码</em> `*原样* ~~保留~~` [^sample]', '```', example, '```'].join('\n'))
  expect(container.querySelector('p')?.textContent).toBe('<em>源码</em> *原样* ~~保留~~ [^sample]')
  expect(container.querySelector('pre code')?.textContent).toBe(example)
  expect(container.querySelector('sup, em, del, input, iframe')).toBeNull()
})

it('keeps static plan review non-interactive and preserves reference text', async () => {
  await render(<MarkdownLite staticText text={'材料[^a]\n\n[^a]: [报告](https://example.com)'} />)
  expect(container.textContent).toContain('[^a]')
  expect(container.textContent).toContain('[报告](https://example.com)')
  expect(container.querySelector('button, a, iframe')).toBeNull()
})

it('updates unresolved references when a streamed definition arrives and leaves code literal', async () => {
  const opening = '依据[^1]，示例 `[^1]`'
  await reply(opening)
  expect(container.querySelector('sup')).toBeNull()
  expect(container.textContent).toContain('依据[^1]')
  await reply(opening + '\n\n[^1]: 实测为 0')
  expect(container.querySelectorAll('sup')).toHaveLength(1)
  expect(container.querySelector('code')?.textContent).toBe('[^1]')
  expect(container.textContent).toContain('实测为 0')
  await reply(opening)
  expect(container.querySelector('sup')).toBeNull()
  expect(container.textContent).not.toContain('实测为 0')
})

function destination(control: HTMLElement) {
  const id = control.getAttribute('aria-controls') ?? control.getAttribute('href')?.slice(1)
  const target = document.getElementById(decodeURIComponent(id ?? ''))
  expect(target).toBeTruthy()
  return target!
}

it('numbers footnotes in reference order and navigates both ways within each message without changing routes', async () => {
  const text = (name: string) => '数据[^b] 来源[^a] 复核[^b]\n\n[^a]: 文献\n[^b]: ' + name
  await render(<>{['甲批', '乙批'].map(name => <article key={name}><MessageContent scopeId="chat" text={text(name)} /></article>)}</>)
  const url = location.href
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  const scrolled: Element[] = []
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value(this: Element) { scrolled.push(this) } })
  const follow = async (control: HTMLElement) => {
    scrolled.length = 0
    const target = destination(control)
    await act(async () => { control.click(); await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(location.href).toBe(url)
    expect(scrolled.includes(target) || target.contains(document.activeElement)).toBe(true)
  }
  try {
    for (const [index, message] of [...container.querySelectorAll('article')].entries()) {
      const refs = [...message.querySelectorAll<HTMLElement>('sup button, sup a')]
      expect(refs.map(ref => ref.textContent?.match(/\d+/)?.[0])).toEqual(['1', '2', '1'])
      const note = destination(refs[0]!)
      expect(message.contains(note)).toBe(true)
      expect(note.textContent).toContain(index === 0 ? '甲批' : '乙批')
      expect(destination(refs[1]!).textContent).toContain('文献')
      expect(destination(refs[2]!)).toBe(note)
      await follow(refs[0]!)
      const back = note.querySelector<HTMLElement>('button, a')!
      expect(destination(back).contains(refs[0]!)).toBe(true)
      await follow(back)
    }
  } finally {
    if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    if (location.href !== url) history.replaceState(history.state, '', url)
  }
})
