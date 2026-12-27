/** Display-only formatting for the work plan viewer. The approval snapshot stays intact. */
import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Icon } from './controls.tsx'
import { inlines, markdownBlocks } from './markdown.ts'
import { MarkdownLite } from './widgets.tsx'

/** Clamp only prose. The full text stays in the snapshot, including line breaks. */
export function PlanText({ text, label }: { text: string; label: string }) {
  const id = useId(), ref = useRef<HTMLParagraphElement>(null)
  const [more, setMore] = useState(false), [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || expanded) return
    const measure = () => setMore(node.scrollHeight > node.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])
  return <div className="fc-plan-text">
    <p id={id} ref={ref} className={expanded ? '' : 'is-clamped'}>{text}</p>
    {(more || expanded) && <button type="button" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开'}{label}</button>}
  </div>
}

export interface PlanSection {
  title: string
  count?: number
  content: ReactNode
}

/** A second click restores the compact view. Keep each original entry as one list item. */
export function PlanSections({ sections }: { sections: PlanSection[] }) {
  const prefix = useId()
  const [active, setActive] = useState<string>()
  return <>
    <div className="fc-outline-controls" role="group" aria-label="计划详情">
      {sections.map(({ title, count }, i) => <button type="button" key={title} id={prefix + '-button-' + i}
        aria-expanded={active === title} aria-controls={prefix + '-panel-' + i} onClick={() => setActive(active === title ? undefined : title)}>
        {title}{count !== undefined && <span>{count}</span>}<Icon name={active === title ? 'chevron-up' : 'chevron-down'} size={14} />
      </button>)}
    </div>
    {sections.map(({ title, content }, i) => <div className="fc-outline-panel" key={title} role="region"
      id={prefix + '-panel-' + i} aria-labelledby={prefix + '-button-' + i} hidden={active !== title}>{content}</div>)}
  </>
}

/** Shared presentation only. Approval snapshots must never resolve live work or members. */
export function StepHeading({ index, phase, title, children }: {
  index: number; phase?: string; title: string; children: ReactNode
}) {
  return <>
    <span className="fc-drawer-plan-index"><i aria-hidden="true" />#{index}</span>
    <span className="fc-step-title">{phase && <small>{phase}</small>}<strong>{title}</strong></span>
    {children}
  </>
}

export function StepMeta({ assignee, role, dependencies, children }: {
  assignee?: string; role: string; dependencies: string[]; children?: ReactNode
}) {
  return <p className="fc-plan-modal-step-meta fc-step-meta">
    <span>{assignee && <><strong>{assignee}</strong> · </>}{role}</span>
    <span>{dependencies.length ? '依赖 ' + dependencies.join('、') : '无前置依赖'}</span>
    {children}
  </p>
}

export interface StepFileProps {
  inputFiles?: { path: string; from_step: string }[]
  outputFiles?: string[]
  writePaths?: string[]
}

const sentences = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'sentence' }) : undefined

function acceptanceLayout(text: string) {
  const blocks = markdownBlocks(text)
  const markdown = blocks.some(block => block.kind !== 'paragraph' || inlines(block.text).some(part => part.kind !== 'text'))
  // Only split prose. Markdown lists, tables, inline literals and fenced code keep their own boundaries.
  const lines = markdown || !sentences ? text.split(/\r?\n/) : Array.from(sentences.segment(text), part => part.segment.trim()).filter(Boolean)
  const long = lines.length > 4 || text.length > 180
  let preview = ''
  if (long) {
    const first = blocks.find(block => block.kind !== 'rule' && block.kind !== 'heading') ?? blocks.find(block => block.kind !== 'rule')
    if (markdown && first) {
      const value = first.kind === 'list' ? first.items[0]! : first.kind === 'table' ? first.headers.join(' · ') : first.text
      preview = inlines(value.split('\n')[0]!, true).map(part => part.text).join('')
    } else {
      preview = lines[0] ?? ''
      if (lines[1] && preview.length + lines[1].length <= 120) preview += '\n' + lines[1]
    }
    const chars = Array.from(preview)
    if (chars.length > 120) preview = chars.slice(0, 120).join('') + '…'
  }
  return { markdown, lines, long, preview }
}

export function StepAcceptance({ text }: { text: string }) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const [source, setSource] = useState(false)
  const { markdown, lines, long, preview } = useMemo(() => acceptanceLayout(text), [text])
  const collapsed = long && !expanded
  return <section className="fc-step-acceptance" aria-label="验收标准">
    <div className="fc-step-acceptance-head">
      <strong>验收标准</strong>
      {(markdown || lines.length > 1) && <button type="button" aria-controls={id} aria-pressed={source}
        onClick={() => { setExpanded(true); setSource(!source) }}>{source ? '返回排版' : '查看原文'}</button>}
    </div>
    <div id={id}>
      {collapsed ? <p className="fc-preserve fc-step-preview">{preview}</p>
        : source ? <p className="fc-preserve">{text}</p>
        : markdown ? <MarkdownLite text={text} staticText />
        : lines.length > 1 ? <ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
        : <p className="fc-preserve">{text}</p>}
    </div>
    {long && <button type="button" className="fc-step-expand" aria-expanded={expanded} aria-controls={id}
      onClick={() => { setExpanded(!expanded); setSource(false) }}>
      {expanded ? '收起验收标准' : '展开完整验收标准'}<Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={13} />
    </button>}
  </section>
}

export function StepFiles({ inputFiles = [], outputFiles = [], writePaths = [] }: StepFileProps) {
  // A directory and an output below it are separate entries. Never infer permissions from a path prefix.
  const inputs = new Map<string, Set<string>>()
  for (const file of inputFiles) {
    const sources = inputs.get(file.path) ?? new Set<string>()
    sources.add(file.from_step)
    inputs.set(file.path, sources)
  }
  const outputs = new Set(outputFiles), writes = new Set(writePaths)
  const paths = [...new Set([...inputs.keys(), ...outputs, ...writes])]
  if (!paths.length) return null
  const counts = [
    inputs.size && '输入 ' + inputs.size,
    outputs.size && '输出 ' + outputs.size,
    writes.has('.') ? '写入范围为整个项目' : writes.size ? '写入 ' + writes.size : '无项目写入',
  ].filter(Boolean)
  return <details className="fc-step-files">
    <summary><Icon name="folder" /><span>文件与写入范围</span><small>{counts.join(' · ')}</small></summary>
    <ul>{paths.map(path => <li key={path}>
      <code>{path.split(/(?<=[/\\])/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)}</code>
      <div>
        {inputs.has(path) && <span>输入文件 · 来自 {[...inputs.get(path)!].join('、')}</span>}
        {outputs.has(path) && <span className="is-output">预期输出</span>}
        {writes.has(path) && <span className="is-write">写入范围{path === '.' && ' · 整个项目目录'}</span>}
      </div>
    </li>)}</ul>
  </details>
}
