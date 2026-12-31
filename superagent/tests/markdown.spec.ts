import { expect, it } from 'vitest'
import { inlines, linkify, markdownBlocks } from '../src/client/markdown.ts'
import { visualFences } from '../src/cluster/visual-fences.ts'

it('reads headings, paragraphs and lists, a list ending at a blank line or at an item of the other kind', () => {
  expect(markdownBlocks('# Plan\nFirst line\n- a\n- b\n\n- c\n1. d\n\n')).toEqual([{ kind: 'heading', level: 1, text: 'Plan' },
    { kind: 'paragraph', text: 'First line' }, { kind: 'list', ordered: false, items: ['a', 'b'] }, { kind: 'list', ordered: false,
      items: ['c'] }, { kind: 'list', ordered: true, items: ['d'] }])
})

it('keeps fenced code literal, including Markdown and blank lines, and accepts an unfinished fence', () => {
  const text = 'const result = "<script>**literal**</script>"\n\n- still code'
  expect(markdownBlocks('```ts\r\n' + text + '\r\n```\r\nAfter')).toEqual([
    { kind: 'code', language: 'ts', text }, { kind: 'paragraph', text: 'After' },
  ])
  expect(markdownBlocks('~~~~text\n```\n# still code\n~~~~')).toEqual([{ kind: 'code', language: 'text', text: '```\n# still code' }])
  expect(markdownBlocks('```\nnot finished')).toEqual([{ kind: 'code', language: '', text: 'not finished' }])
})

it('reads aligned tables with escaped pipes and leaves ordinary pipe text alone', () => {
  expect(markdownBlocks('| Agent | State |\n| :--- | ---: |\n| **研究** | `ready` |\n| a\\|b |\n\nplain | text')).toEqual([
    { kind: 'table', headers: ['Agent', 'State'], align: ['left', 'right'], rows: [['**研究**', '`ready`'], ['a|b']] },
    { kind: 'paragraph', text: 'plain | text' },
  ])
})
it('shares explicit, closed visual fences between renderer and host without interpreting examples', () => {
  const chart = { type: 'chart', chart_type: 'line', title: '实测', labels: ['a', 'b'], series: [{ name: '强度', values: [0, null] }] }
  const text = ['前文', '````md', '```agents-html', '<title>示例</title>', '```', '````', '$$', '```chart', JSON.stringify(chart), '```', '$$',
    '~~~chart', JSON.stringify(chart), '~~~~', '  ```agents-html', '<title>预览</title>', '```',
    '```agents-file', '{"source":"report.csv","name":"导出"}', '```',
    '后文', '```agents-file', '{"source":"report.csv","name":"未完成"}'].join('\r\n')
  const prose: string[] = []
  const expected = [chart, { type: 'html', code: '<title>预览</title>', title: '预览' }, { type: 'file', source: 'report.csv', name: '导出' }]
  expect(visualFences(text, line => prose.push(line))).toEqual(expected)
  expect(prose).toEqual(['前文', '后文'])
  expect(markdownBlocks(text).flatMap(block => block.kind === 'code' && block.visual ? [block.visual] : [])).toEqual(expected)
})
it('rejects malformed or excessive chart data, arbitrary properties and forged file registrations', () => {
  const fence = (data: unknown, type = 'chart') => '```' + type + '\n' + JSON.stringify(data) + '\n```'
  const chart = { type: 'bar', labels: ['a'], values: [0] }
  for (const invalid of [
    { ...chart, values: [false] }, { ...chart, values: [0, null] }, { ...chart, labels: [], values: [] },
    { ...chart, labels: Array(201).fill('a'), values: Array(201).fill(0) }, { ...chart, parameters: {} },
    { ...chart, type: 'pie' }, { ...chart, type: 'chart', chart_type: 'line' },
    { chart_type: 'bar', labels: ['a'], series: Array(13).fill({ name: 'a', values: [1] }) },
  ]) expect(visualFences(fence(invalid))).toEqual([])
  expect(visualFences(fence({ source: 'out.txt', name: 'a', artifact_id: 'forged' }, 'agents-file'))).toEqual([])
  expect(visualFences(fence({ source: 'out.txt', name: 'a', type: 'file' }))).toEqual([])
  expect(visualFences(fence(chart, 'chart example'))).toEqual([])
  expect(visualFences(fence(chart).replace('[0]', '[1e400]'))).toEqual([])
  expect(visualFences(Array(25).fill(fence(chart)).join('\n'))).toHaveLength(24)
})

it('preserves paragraph line breaks, heading levels, quote structure and ordered list starts', () => {
  expect(markdownBlocks('### 状态 ###\n第一行\n第二行\n\n> **保留原值**\n> `Strength=0`\n\n---\n3. 检查\n4. 汇报')).toEqual([
    { kind: 'heading', level: 3, text: '状态' }, { kind: 'paragraph', text: '第一行\n第二行' },
    { kind: 'quote', text: '**保留原值**\n`Strength=0`' }, { kind: 'rule' },
    { kind: 'list', ordered: true, start: 3, items: ['检查', '汇报'] },
  ])
})

it('reads bold, inline code and links, and shows a bare address by its host and a short path', () => {
  const log = 'https://ci.example.com/runs/123456789012345678901234/log'
  expect(inlines(`**Done**: \`npm test\` in [the PR](https://github.com/acme/widgets/pull/42), log at ${log}`))
    .toEqual([{ kind: 'bold', text: 'Done' }, { kind: 'text', text: ': ' }, { kind: 'code', text: 'npm test' },
      { kind: 'text', text: ' in ' }, { kind: 'link', text: 'the PR', url: 'https://github.com/acme/widgets/pull/42' },
      { kind: 'text', text: ', log at ' },
      { kind: 'link', text: 'ci.example.com/runs/123456789012345678…', url: log }])
  expect(linkify('<b>**not bold**</b>')).toEqual([{ kind: 'text', text: '<b>**not bold**</b>' }])
})

it('pairs adjacent and nested markers without changing code, math, paths or arithmetic', () => {
  expect(inlines('**实测 *零*** 与 ~~_未测_~~')).toEqual([
    { kind: 'bold', text: '实测 零', children: [{ kind: 'text', text: '实测 ' }, { kind: 'italic', text: '零' }] },
    { kind: 'text', text: ' 与 ' },
    { kind: 'strike', text: '未测', children: [{ kind: 'italic', text: '未测' }] },
  ])
  expect(inlines('``*x* `y` ~~值~~`` $x_i*y_i$')).toEqual([
    { kind: 'code', text: '*x* `y` ~~值~~' }, { kind: 'text', text: ' ' }, { kind: 'math', text: 'x_i*y_i' },
  ])
  for (const value of ['sample_id_value', '3*4*5', '2 * 3 * 4', 'C:\\_data_\\a.csv', '~~等待结尾', '尚未**完成', '*未闭合'])
    expect(inlines(value)).toEqual([{ kind: 'text', text: value }])
  expect(inlines('\\*原文\\* \\_原文\\_ \\~\\~原文\\~\\~')).toEqual([{ kind: 'text', text: '*原文* _原文_ ~~原文~~' }])
  expect(inlines('**https://example.com/a_b_c**')).toEqual([
    { kind: 'bold', text: 'example.com/a_b_c', children: [{ kind: 'link', text: 'example.com/a_b_c', url: 'https://example.com/a_b_c' }] },
  ])
})

it('keeps indented continuation lines in the footnote, without consuming the next paragraph', () => {
  const source = '[^Source]: **数据**\n    第二行'
  expect(markdownBlocks('正文[^source]\n' + source + '\n后文')).toEqual([
    { kind: 'paragraph', text: '正文[^source]' },
    { kind: 'footnote', label: 'source', text: '**数据**\n第二行', source },
    { kind: 'paragraph', text: '后文' },
  ])
})

it('keeps unsafe link schemes as text, and leaves the punctuation after a bare address out of it', () => {
  for (const text of ['[x](javascript:alert(1))', '[x](data:text/html,<b>hi</b>)']) {
    expect(inlines(text).every(part => part.kind === 'text')).toBe(true)
    expect(inlines(text).map(part => part.text).join('')).toBe(text)
  }
  expect(linkify('See https://example.com/a. Then (https://example.com/b) and https://example.com/c?')).toEqual([
    { kind: 'text', text: 'See ' }, { kind: 'link', text: 'example.com/a', url: 'https://example.com/a' }, { kind: 'text', text: '. Then (' },
    { kind: 'link', text: 'example.com/b', url: 'https://example.com/b' }, { kind: 'text', text: ') and ' },
    { kind: 'link', text: 'example.com/c', url: 'https://example.com/c' }, { kind: 'text', text: '?' }])
})

it('reads local file links as a filename while preserving Chinese, spaces and parentheses in the destination', () => {
  const path = 'file:///C:/Users/test-user/Documents/示例项目/检查结果/01_research_audit.md'
  expect(inlines(`[01_research_audit.md](${path})`)).toEqual([{ kind: 'link', text: '01_research_audit.md', url: path }])
  for (const path of ['file:///C:/项目/报告 (终稿).md', 'C:/项目/报告 (终稿).md', 'C:\\项目\\报告 (终稿).md']) {
    expect(inlines(`[报告](<${path}>)`)).toEqual([{ kind: 'link', text: '报告', url: path }])
    expect(inlines(`[报告](${path})`)).toEqual([{ kind: 'link', text: '报告', url: path }])
  }
  expect(linkify(`结果 ${path}。`)).toEqual([{ kind: 'text', text: '结果 ' }, { kind: 'link', text: '01_research_audit.md', url: path }, { kind: 'text', text: '。' }])
  expect(inlines('`' + path + '`')).toEqual([{ kind: 'code', text: path }])
  expect(inlines('[远端](file://server/share/secret.txt)')).toEqual([{ kind: 'text', text: '[远端](file://server/share/secret.txt)' }])
})
