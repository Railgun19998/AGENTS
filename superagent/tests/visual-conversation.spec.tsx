// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { TaskConversation } from '../src/client/agents.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { MessageContent } from '../src/client/message-content.tsx'
import { MarkdownLite } from '../src/client/widgets.tsx'
import { readFileSync } from 'node:fs'
import { renderDiagram } from '../src/client/diagram.ts'
import { prepareVisuals } from '../src/cluster/visuals.ts'
import type { VisualBlock } from '../src/cluster/visual-model.ts'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

vi.mock('../src/client/diagram.ts', () => ({ renderDiagram: vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"><text>A → B</text></svg>') }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const blocks: VisualBlock[] = [
  { type: 'chart', title: '真实数据', chart_type: 'line', labels: ['A', 'B', 'C'], series: [{ name: '实测', values: [0, null, -2] }] },
  { type: 'math', code: 'E=mc^2', display: true }, { type: 'mermaid', code: 'graph LR; A-->B' },
  { type: 'html', title: '计数器', code: '<button onclick="this.textContent=2">1</button><script>window.fixture=1</script>' },
  { type: 'image', source: 'https://example.com/chart.png', alt: '分析图' },
]
const wrap = (children: React.ReactNode) => <PanelProvider t={((key: string) => key) as T} loadState={false}>{children}</PanelProvider>
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
beforeEach(() => {
  vi.mocked(renderDiagram).mockResolvedValue('<svg><text>A → B</text></svg>')
  host = clusterHost({ run: async (_role, input) => ({ thread_id: 'visual', turn_id: 'turn', output: JSON.parse(input).mode === 'plan'
    ? { title: '图示计划', steps: [{ id: 'one', role: 'analyst', agent_id: 'analyst', title: '检查', acceptance: '保留原值', depends_on: [], references: [] }] }
    : { title: '图表讨论', reply: '**结果**保留 0 和 null。', blocks } }) })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.unstubAllGlobals() })
it.each(['chat', 'task'])('renders and reopens all visual blocks through the real %s HTTP/persistence path', async kind => {
  const result = await host.request('POST', kind === 'chat' ? 'conversations' : 'task-groups', kind === 'chat' ? { text: '画图' } : { goal: '画图' }, { 'idempotency-key': crypto.randomUUID() })
  const id = kind === 'chat' ? result.body.conversation.id : result.body.task.id
  await vi.waitFor(() => expect(kind === 'chat' ? host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state : host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  const view = () => kind === 'chat' ? <WorkspacePage conversationId={id} onSelect={() => {}} /> : <TaskConversation id={id} approvals={false} />
  await act(async () => root.render(wrap(view()))); await flush()
  expect(container.querySelector('math')).toBeTruthy(); expect(container.querySelector('.dt-chart')!.textContent).toContain('缺失')
  expect(container.querySelectorAll('.dt-chart circle')).toHaveLength(2)
  const html = container.querySelector<HTMLIFrameElement>('iframe[title="计数器"]')!
  expect(html.getAttribute('sandbox')).toBe('allow-scripts'); expect(html.src).toContain('scope_id=' + id)
  expect(container.querySelector('iframe[title="Mermaid 图表"]')?.getAttribute('sandbox')).toBe('')
  expect(container.querySelector('script')).toBeNull(); expect(container.querySelector('img')?.alt).toBe('分析图')
  const toggle = container.querySelector<HTMLButtonElement>('.dt-chart-legend button')!
  await act(async () => toggle.click()); expect(container.querySelectorAll('.dt-chart circle')).toHaveLength(0)
  await act(async () => toggle.click()); expect(container.querySelectorAll('.dt-chart circle')).toHaveLength(2)
  await act(async () => root.render(<div />)); await act(async () => root.render(wrap(view()))); await flush()
  expect(container.querySelector('.dt-chart')).toBeTruthy(); expect(container.querySelector('math')).toBeTruthy()
})
it('keeps worker masks and renders the saved visual reply in its original dialog', async () => {
  const result = await host.request('POST', 'task-groups', { goal: '任务' }, { 'idempotency-key': crypto.randomUUID() }), id = result.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  const prepared = prepareVisuals(host.store, { id, owner: 'local-owner' }, blocks)
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 1, type: 'collaboration.reply', data: {
    agent_name: '自定义分析员', ticket_id: 'work', assignment_id: 'attempt', text: '工作项图表原文', state: 'ready', blocks: prepared,
  } })
  await act(async () => root.render(wrap(<TaskConversation id={id} approvals={false} />))); await flush()
  const mask = container.querySelector<HTMLButtonElement>('.fc-message-mask')!
  expect(mask.textContent).not.toContain('工作项图表原文')
  await act(async () => mask.click()); await flush()
  expect(document.querySelector('.fc-message-preview .dt-chart')).toBeTruthy()
  expect(document.querySelector('.fc-message-preview math')).toBeTruthy()
  expect(document.querySelector('.fc-message-original')?.textContent).toBe('工作项图表原文')
  expect(document.querySelector('.fc-message-block-source')?.textContent).toContain('artifact_id')
  expect(document.querySelector('.fc-message-block-source')?.textContent).toContain('window.fixture=1')
})
it('keeps original chat resource scope when a conversation becomes a formal task', async () => {
  const created = await host.request('POST', 'conversations', { text: '先画图', project_id: 'fixture-project' }, { 'idempotency-key': crypto.randomUUID() }), id = created.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  const promoted = await host.request('POST', `conversations/${id}/plan`, { text: '按图示生成计划' }, { 'idempotency-key': crypto.randomUUID() }), taskId = promoted.body.conversation.task_id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(taskId)?.stage).toBe('awaiting_plan_approval'))
  await act(async () => root.render(wrap(<WorkspacePage conversationId={id} onSelect={() => {}} />))); await flush()
  const preview = container.querySelector<HTMLIFrameElement>('iframe[title="计数器"]')!
  expect(preview.getAttribute('src')).toContain('scope_id=' + id); expect(preview.getAttribute('src')).not.toContain(taskId)
})
it('resolves local Markdown image snapshots without adding a duplicate image block', async () => {
  const artifactId = '11111111-1111-4111-8111-111111111111'
  await act(async () => root.render(wrap(<MessageContent text="![图](result.png)" scopeId="scope" blocks={[
    { type: 'image', source: 'result.png', alt: '图', inline: true, artifact_id: artifactId },
  ]} />)))
  expect(container.querySelectorAll('img')).toHaveLength(1)
  expect(container.querySelector('img')?.src).toContain(`/artifacts/${artifactId}/preview?scope_id=scope`)
})
it('renders Markdown images, formulas and Mermaid while preserving ordinary HTML code fences', async () => {
  const text = ['![图](https://example.com/a.png)', '公式 $x^2$ 和 \\(y=0\\)', '', '$$', '\\frac{1}{2}', '$$', '', '```mermaid', 'graph LR;A-->B', '```', '', '```html', '<script>unsafe()</script>', '```'].join('\n')
  await act(async () => root.render(wrap(<MessageContent text={text} scopeId="scope" />))); await flush()
  expect(container.querySelectorAll('math')).toHaveLength(3)
  expect(container.querySelector('img')).toBeTruthy(); expect(container.querySelector('iframe[title="Mermaid 图表"]')).toBeTruthy()
  expect(container.querySelector('pre code')?.textContent).toBe('<script>unsafe()</script>'); expect(container.querySelector('script')).toBeNull()
})
it('renders single and multi-series charts in place from Markdown alone and keeps null distinct from zero', async () => {
  const text = [
    '第一批', '```chart', '{"type":"bar","labels":["A","B","C"],"values":[0,null,-2]}', '```',
    '第二批', '~~~chart', '{"chart_type":"line","title":"对照","labels":["A","B"],"series":[{"name":"甲","values":[0,null]},{"name":"乙","values":[null,4]}]}', '~~~',
  ].join('\r\n')
  await act(async () => root.render(wrap(<MessageContent text={text} scopeId="scope" />)))
  expect([...container.querySelectorAll('.dt-md > *')].map(el => el.tagName)).toEqual(['P', 'DIV', 'P', 'DIV'])
  expect(container.querySelectorAll('.dt-chart rect')).toHaveLength(2)
  expect(container.querySelectorAll('.dt-chart circle')).toHaveLength(2)
  expect([...container.querySelectorAll('.dt-chart tbody td')].map(el => el.textContent)).toEqual(['0', '缺失', '-2', '0', '缺失', '缺失', '4'])
  expect(container.querySelectorAll('.dt-chart-legend button')).toHaveLength(3)
  await act(async () => root.render(wrap(<MarkdownLite text={text} staticText />)))
  expect(container.querySelectorAll('.dt-chart')).toHaveLength(0)
  expect(container.querySelectorAll('pre code')).toHaveLength(2)
})
it('only embeds matched host-registered HTML and file fences in place, leaving unregistered or failed content visible', async () => {
  const code = '<title>示例</title><script>window.fixture=1</script>', id = '11111111-1111-4111-8111-111111111111'
  const text = ['开始', '```agents-html', code, '```', '结束', '```agents-file', '{"source":"out.txt","name":"结果"}', '```'].join('\n')
  const view = (entries?: VisualBlock[]) => wrap(<MessageContent text={text} scopeId="scope" blocks={entries} />)
  await act(async () => root.render(view()))
  expect(container.querySelector('iframe,script,a')).toBeNull()
  expect(container.querySelectorAll('pre code')).toHaveLength(2)
  await act(async () => root.render(view([
    { type: 'html', title: '示例', code: '<p>other</p>', inline: true, artifact_id: id },
    { type: 'file', name: '结果', source: 'out.txt', inline: true, error: '未获授权' },
  ])))
  expect(container.querySelector('iframe,script,a')).toBeNull()
  expect(container.querySelectorAll('pre code')).toHaveLength(2)
  expect(container.textContent).toContain('未获授权')
  await act(async () => root.render(view([
    { type: 'html', title: '示例', code, inline: true, artifact_id: id },
    { type: 'file', name: '结果', source: 'out.txt', inline: true, artifact_id: id },
  ])))
  expect(container.querySelectorAll('iframe')).toHaveLength(1)
  expect(container.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts')
  expect(container.querySelector('iframe')?.src).toContain('/' + id + '/preview?scope_id=scope')
  expect(container.querySelectorAll('a')).toHaveLength(1)
  expect(container.querySelector('a')?.href).toContain('/' + id + '/download?scope_id=scope')
  expect(container.querySelector('script')).toBeNull()
  expect([...container.querySelectorAll('.dt-md > *')].map(el => el.tagName)).toEqual(['P', 'DIV', 'P', 'DIV'])
})
it('shows unfinished, invalid, nested and non-special examples as copyable code', async () => {
  const data = '{"type":"bar","labels":["A"],"values":[0]}'
  const text = ['```chart', data.replace('[0]', '[]'), '```', '```json', data, '```',
    '````markdown', '```chart', data, '```', '````', '```chart', data].join('\n')
  await act(async () => root.render(wrap(<MessageContent text={text} scopeId="scope" />)))
  expect(container.querySelector('.dt-chart,iframe')).toBeNull()
  expect(container.querySelectorAll('.dt-code-copy')).toHaveLength(4)
})
it('persists a single text reply with charts and scoped attachments and reopens it without a display tool', async () => {
  const text = ['结果', '```chart', '{"type":"bar","labels":["甲","乙"],"values":[0,null]}', '```',
    '```agents-html', '<title>独立预览</title><b>结果</b>', '```',
    '```agents-file', '{"source":"data:text/plain;base64,MA==","name":"value.txt"}', '```'].join('\n')
  host.close()
  const names: string[][] = []
  host = clusterHost({ capabilities: { text: true, host_tools: true, steer: 'native', intermediate: 'native', attribution: 'native', streaming: false },
    async run(_role, _input, _schema, _signal, _config, session) {
      names.push(session?.host_tools?.definitions.map(item => item.name) ?? [])
      return { thread_id: 'markdown', turn_id: 'text', output: text }
    } })
  const result = await host.request('POST', 'conversations', { text: '画图并展示下载' }, { 'idempotency-key': crypto.randomUUID() })
  const id = result.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.reply).toBe(text))
  for (let i = 0; i < 2; i++) {
    await act(async () => root.render(wrap(<WorkspacePage conversationId={id} onSelect={() => {}} />))); await flush()
    expect(container.querySelectorAll('.dt-chart')).toHaveLength(1)
    expect(container.querySelectorAll('.dt-chart rect')).toHaveLength(1)
    expect(container.querySelectorAll('iframe[title="独立预览"]')).toHaveLength(1)
    expect(container.querySelector('iframe[title="独立预览"]')?.getAttribute('src')).toContain('scope_id=' + id)
    expect(container.querySelectorAll('a.dt-visual-file')).toHaveLength(1)
    expect(container.querySelector('a.dt-visual-file')?.getAttribute('href')).toContain('scope_id=' + id)
    await act(async () => root.render(<div />))
  }
  expect(names).toHaveLength(1)
  expect(names[0]).toContain('agents_request_team')
  expect(names[0]).not.toContain('agents_display')
})
it('keeps the same paragraph spacing in both the reply and its Markdown visual blocks', async () => {
  const styles = ['client', 'visuals', 'fluent'].map(name => readFileSync('src/client/' + name + '.css', 'utf8')).join('\n')
  await act(async () => root.render(wrap(<><style>{styles}</style><div className="fc-workspace">
    <MessageContent scopeId="scope" text={'结论\n\n说明'} blocks={[{ type: 'markdown', text: '依据\n\n未验证' }]} />
  </div></>)))
  const blocks = container.querySelectorAll('.dt-message-content.fc-message-body .dt-md')
  expect(blocks).toHaveLength(2)
  for (const block of blocks) {
    expect(getComputedStyle(block).fontSize).toBe('16px')
    expect(getComputedStyle(block.firstElementChild!).marginBottom).toBe('14px')
    expect(getComputedStyle(block.lastElementChild!).marginBottom).toBe('0px')
  }
})
it('shows failed resources and Mermaid errors without losing the accompanying reply', async () => {
  vi.mocked(renderDiagram).mockRejectedValue(new Error('invalid diagram'))
  await act(async () => root.render(wrap(<MessageContent scopeId="scope" text="说明仍保留" blocks={[
    { type: 'image', source: 'javascript:alert(1)', alt: '失败图片' }, { type: 'mermaid', code: 'invalid' }, { type: 'file', source: '../bad', name: 'file', error: '路径超出范围' },
  ]} />))); await flush()
  expect(container.textContent).toContain('说明仍保留'); expect(container.textContent).toContain('图片无法显示')
  expect(container.textContent).toContain('图表无法渲染'); expect(container.textContent).toContain('路径超出范围'); expect(container.querySelector('img,script')).toBeNull()
})
it('folds long image captions into collapsible details while keeping short captions visible', async () => {
  const shortAlt = '参考立绘重绘的 Q 版头像'
  const longPrompt = 'Draw a cute chibi anime avatar of the blonde girl from the second reference image, strictly adopting ONLY the art style, chibi proportions, minimalist bean-eye face, lighting, and dark charcoal gray background.'
  await act(async () => root.render(wrap(<MessageContent scopeId="scope" text="" blocks={[
    { type: 'image', source: 'https://example.com/short.png', alt: shortAlt },
    { type: 'image', source: 'https://example.com/long.png', alt: longPrompt },
  ]} />))); await flush()
  const figures = container.querySelectorAll('figure')
  expect(figures).toHaveLength(2)
  expect(figures[0]?.querySelector('figcaption')?.textContent).toBe(shortAlt)
  expect(figures[0]?.querySelector('details')).toBeNull()
  expect(figures[1]?.querySelector('figcaption')).toBeNull()
  const details = figures[1]?.querySelector('details')
  expect(details?.open).toBe(false)
  expect(details?.querySelector('summary')?.textContent).toBe('查看绘图提示词')
  expect(details?.querySelector('.dt-visual-caption-text')?.textContent).toBe(longPrompt)
})
