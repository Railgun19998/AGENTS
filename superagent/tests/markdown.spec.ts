import { expect, it } from 'vitest'
import { inlines, linkify, markdownBlocks } from '../src/client/markdown.ts'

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
  const path = 'file:///C:/Users/test-user/Documents/示例项目/_agent_health_check_20261130/01_research_audit.md'
  expect(inlines(`[01_research_audit.md](${path})`)).toEqual([{ kind: 'link', text: '01_research_audit.md', url: path }])
  for (const path of ['file:///C:/项目/报告 (终稿).md', 'C:/项目/报告 (终稿).md', 'C:\\项目\\报告 (终稿).md']) {
    expect(inlines(`[报告](<${path}>)`)).toEqual([{ kind: 'link', text: '报告', url: path }])
    expect(inlines(`[报告](${path})`)).toEqual([{ kind: 'link', text: '报告', url: path }])
  }
  expect(linkify(`结果 ${path}。`)).toEqual([{ kind: 'text', text: '结果 ' }, { kind: 'link', text: '01_research_audit.md', url: path }, { kind: 'text', text: '。' }])
  expect(inlines('`' + path + '`')).toEqual([{ kind: 'code', text: path }])
  expect(inlines('[远端](file://server/share/secret.txt)')).toEqual([{ kind: 'text', text: '[远端](file://server/share/secret.txt)' }])
})
