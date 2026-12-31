/** Context-aware shared UI widgets: page/section headers, timestamps, Markdown rendering, and confirmation actions. */
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SetupProblem } from '../setup.ts'
import { Button, Icon, InfoTip, Modal, StateDot, type DotState, type IconName } from './controls.tsx'
import { inlines, isLocalFileLink, linkify, markdownBlocks, type Inline } from './markdown.ts'
import { Diagram, InlineVisual, MathText, VisualImage } from './visuals.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { settingsRoute, type SettingsGroup } from './route.ts'
import { errorText, fullTime, readableMarkers, setupText, when } from './text.ts'
import HIGHLIGHT_STYLES from './code-highlight.css?raw'
import type { highlightCode } from './code-highlight.ts'

const external = { target: '_blank', rel: 'noopener noreferrer' } as const

export function When({ at }: { at: string | undefined }) {
  const { t } = usePanel()
  return <time dateTime={at} title={fullTime(at, t('lang'))}>{when(at, t('lang'))}</time>
}
export function SetupMessage({ problem, lead }: { problem: Pick<SetupProblem, 'code' | 'values'>; lead?: boolean }) {
  const { t } = usePanel()
  const text = setupText(t, problem)
  return <>
    {lead ? t('setupProblem', { detail: text }) : text}
    {problem.values.output && <span className="dt-detail dt-mono dt-clamp">{problem.values.output}</span>}
  </>
}
export function Section({ title, count, children, action, hint, badge, icon }: {
  title: string; count?: number | string; children: ReactNode; action?: ReactNode; hint?: string; badge?: ReactNode; icon?: IconName
}) {
  return <section className="dt-section">
    <h2 className="dt-section-title">
      {icon && <span className="dt-section-icon"><Icon name={icon} size={14} /></span>}<span className="dt-section-name">{title}</span>
      {count !== undefined && <span className="dt-count">{count}</span>}{hint && <InfoTip text={hint} />}{badge}
      {action && <span style={{ marginLeft: 'auto' }}>{action}</span>}
    </h2>
    {children}
  </section>
}
export function Hint({ children }: { children: ReactNode }) { return <p className="dt-hint">{children}</p> }
export function LabelValue({ label, value }: { label: string; value: ReactNode }) {
  return <span className="dt-lv"><span className="dt-lv-label">{label}</span> <span className="dt-lv-value">{value}</span></span>
}
export function KeyValues({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="dt-kv">{rows.map(([key, value], index) => <div key={index}
    style={{ display: 'contents' }}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
}

function renderInlines(parts: Inline[], scopeId?: string, format = (text: string) => text, reference?: (text: string) => ReactNode): ReactNode {
  return parts.map((part, index) => {
    if (part.kind === 'bold' || part.kind === 'italic' || part.kind === 'strike') {
      const Tag = part.kind === 'bold' ? 'strong' : part.kind === 'italic' ? 'em' : 'del'
      return <Tag key={index}>{part.children ? renderInlines(part.children, scopeId, format, reference) : format(part.text)}</Tag>
    }
    if (part.kind === 'code') return <code key={index} className="dt-code">{part.text}</code>
    if (part.kind === 'reference') return <Fragment key={index}>{reference?.(part.text) ?? part.text}</Fragment>
    if (part.kind === 'link') return isLocalFileLink(part.url)
      ? scopeId ? <a key={index} className="dt-inline-link" href={`/orchestrator/api/file-links/preview?scope_id=${encodeURIComponent(scopeId)}&path=${encodeURIComponent(part.url)}`} title={part.url} {...external}>{format(part.text)}</a>
        : <span key={index} title={part.url}>{format(part.text)}</span>
      : <a key={index} className="dt-inline-link" href={part.url} title={part.url} {...external}>{format(part.text)}</a>
    if (part.kind === 'image') return <VisualImage key={index} source={part.url} alt={part.text} scopeId={scopeId} />
    if (part.kind === 'math') return <MathText key={index} code={part.text} />
    return <Fragment key={index}>{format(part.text)}</Fragment>
  })
}

// Use local targets instead of changing the application's hash route.
function jumpToNote(id: string) {
  const target = document.getElementById(id)
  target?.focus({ preventScroll: true })
  target?.scrollIntoView?.({ block: 'center' })
}
function CodeBlock({ text, language }: { text: string; language: string }) {
  const [highlight, setHighlight] = useState<typeof highlightCode>()
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  const feedback = useRef<{ revision: number; timer?: ReturnType<typeof setTimeout> }>({ revision: 0 })
  useEffect(() => {
    feedback.current.revision++; setCopyState('idle')
    return () => { feedback.current.revision++; clearTimeout(feedback.current.timer) }
  }, [text, language])
  useEffect(() => {
    if (!language) return
    let current = true
    void import('./code-highlight.ts').then(module => { if (current) setHighlight(() => module.highlightCode) }).catch(() => {})
    return () => { current = false }
  }, [language])
  const html = useMemo(() => highlight?.(text, language), [highlight, text, language])
  async function copyCode() {
    if (copyState === 'copying') return
    const revision = feedback.current.revision
    clearTimeout(feedback.current.timer); setCopyState('copying')
    let copied = false
    try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true } } catch { /* Embedded views can deny Clipboard API access; try their copy command. */ }
    if (!copied) {
      const focused = document.activeElement as HTMLElement | null, selection = document.getSelection()
      const ranges = Array.from({ length: selection?.rangeCount ?? 0 }, (_, index) => selection!.getRangeAt(index).cloneRange())
      const field = document.createElement('textarea'); field.value = text; field.readOnly = true
      field.style.cssText = 'position:fixed;left:-9999px;top:0'
      try { document.body.append(field); field.focus({ preventScroll: true }); field.select(); copied = document.execCommand('copy') }
      catch { /* Keep failures visible instead of reporting a successful copy. */ }
      finally { field.remove(); focused?.focus({ preventScroll: true }); selection?.removeAllRanges(); ranges.forEach(range => selection?.addRange(range)) }
    }
    if (revision !== feedback.current.revision) return
    setCopyState(copied ? 'copied' : 'failed')
    if (copied) feedback.current.timer = setTimeout(() => setCopyState('idle'), 2000)
  }
  return <><style>{HIGHLIGHT_STYLES}</style><div className="dt-code-block"><div className="dt-code-block-header"><span className="dt-code-language">{language || 'text'}</span>
    <Button className="dt-code-copy" aria-label={copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败，请重试' : '复制代码'} title={copyState === 'failed' ? '复制失败，请重试或手动选择代码' : copyState === 'copied' ? '已复制' : '复制代码'} aria-disabled={copyState === 'copying'} icon={<Icon name={copyState === 'copied' ? 'check' : 'copy'} size={14} />} onClick={() => { void copyCode() }}>
      <span aria-live="polite">{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '重试复制' : copyState === 'copying' ? '复制中…' : '复制'}</span>
    </Button></div><pre className="dt-md-code">{html !== undefined
    ? <code className="hljs" data-language={language} dangerouslySetInnerHTML={{ __html: html }} />
    : <code data-language={language || undefined}>{text}</code>}</pre></div></>
}
/** Renders Markdown safely; only the local highlighter generates markup inside fenced code. */
export function MarkdownLite({ text, className = '', scopeId, staticText, quoted }: {
  text: string; className?: string; scopeId?: string; staticText?: boolean; quoted?: boolean
}) {
  const { t } = usePanel()
  const blocks = useMemo(() => markdownBlocks(text, !staticText && !quoted), [text, staticText, quoted])
  const prefix = useId()
  const format = (value: string) => staticText ? value : readableMarkers(t, value)
  type Note = { text: string; index: number; number: number; refs: string[] }
  const notes = new Map<string, Note>(), cited: Note[] = []
  if (!staticText) blocks.forEach((block, index) => {
    if (block.kind === 'footnote' && block.text && !notes.has(block.label))
      notes.set(block.label, { text: block.text, index, number: 0, refs: [] })
  })
  function reference(token: string) {
    const note = notes.get(token.slice(2, -1).toLowerCase())
    if (!note) return token
    if (!note.number) note.number = cited.push(note)
    const target = prefix + '-note-' + note.number, id = target + '-ref-' + note.refs.length
    note.refs.push(id)
    return <sup><button type="button" className="dt-md-note" id={id} aria-controls={target} aria-label={`脚注 ${note.number}`}
      onClick={() => jumpToNote(target)}>[{note.number}]</button></sup>
  }
  const inline = (value: string) => renderInlines(inlines(value, staticText), scopeId, format, reference)
  const content = blocks.map((block, index) => {
    if (block.kind === 'footnote') return <p key={index}>{block.source}</p>
    if (staticText && block.kind === 'code') return <pre key={index} className="dt-md-code"><code>{block.text}</code></pre>
    if (block.kind === 'code' && block.visual) return <InlineVisual key={index} block={block.visual} scopeId={scopeId ?? ''}>
      <CodeBlock text={block.text} language={block.language} />
    </InlineVisual>
    if (block.kind === 'code' && block.language === 'mermaid') return <Diagram key={index} code={block.text} />
    if (block.kind === 'math' || block.kind === 'code' && ['math', 'latex'].includes(block.language)) return <MathText key={index} code={block.text} display />
    if (block.kind === 'code') return <CodeBlock key={index} text={block.text} language={block.language} />
    if (block.kind === 'rule') return <hr key={index} />
    if (block.kind === 'quote') return <blockquote key={index}><MarkdownLite text={block.text} scopeId={scopeId} staticText={staticText} quoted /></blockquote>
    if (block.kind === 'table') return <div key={index} className="dt-md-table" role="region" aria-label="表格" tabIndex={0}><table>
      <thead><tr>{block.headers.map((header, column) => <th key={column} scope="col" style={{ textAlign: block.align[column] }}>{inline(header)}</th>)}</tr></thead>
      <tbody>{block.rows.map((row, at) => <tr key={at}>{block.headers.map((_, column) => <td key={column} style={{ textAlign: block.align[column] }}>{inline(row[column] ?? '')}</td>)}</tr>)}</tbody>
    </table></div>
    if (block.kind === 'heading') {
      const Heading = ('h' + block.level) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return <Heading key={index} className="dt-md-heading">{inline(block.text)}</Heading>
    }
    if (block.kind === 'paragraph') return <p key={index}>{inline(block.text)}</p>
    const items = block.items.map((item, at) => {
      const task = !staticText && /^\[([ xX])\](?:\s+|$)(.*)$/.exec(item)
      if (!task) return <li key={at}>{inline(item)}</li>
      return <li key={at} className="dt-md-task"><input type="checkbox" checked={task[1] !== ' '} disabled
        aria-label={task[2] || '任务'} />{inline(task[2]!)}</li>
    })
    return block.ordered ? <ol key={index} start={block.start}>{items}</ol> : <ul key={index}>{items}</ul>
  })
  // Only move definitions actually referenced by this message. Keep orphans and duplicates visible.
  for (const note of cited) content[note.index] = <Fragment key={note.index} />
  return <div className={'dt-md ' + className}>{content}
    {!!cited.length && <ol className="dt-md-notes" aria-label="脚注">{cited.map(note => (
      <li key={note.number} id={prefix + '-note-' + note.number} tabIndex={-1}>
        {renderInlines(inlines(note.text), scopeId, format)}
        {note.refs.map((id, at) => <button key={id} className="dt-md-note" type="button" aria-controls={id}
          aria-label={`返回脚注 ${note.number} 的第 ${at + 1} 处引用`} onClick={() => jumpToNote(id)}>↩{note.refs.length > 1 && at + 1}</button>)}
      </li>
    ))}</ol>}
  </div>
}
function MoreToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = usePanel()
  return <button type="button" className="dt-textlink dt-more" aria-expanded={open} onClick={onToggle}>{open ? t('collapse')
    : t('expand')}</button>
}
export function ClampText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > 480 || text.split('\n').length > 8
  return <>
    <div className={long && !open ? 'dt-event-text dt-clamp-8' : 'dt-event-text'}>{renderInlines(linkify(text))}</div>
    {long && <MoreToggle open={open} onToggle={() => setOpen(!open)} />}
  </>
}

export function ConfirmButton({ label, title, message, onConfirm, variant = 'ghost', icon }: {
  label: string; title: string; message: string; onConfirm: () => Promise<unknown>; variant?: 'ghost' | 'outline'; icon?: IconName
}) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const confirm = useAction(onConfirm)
  return <>
    <Button variant={variant} size="sm" icon={icon && <Icon name={icon} size={14} />} onClick={() => setOpen(true)}>{label}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={title} closeLabel={t('close')} description={message}
      footer={<>
        <Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={confirm.busy}
          onClick={() => { void confirm.run().then(done => { if (done) setOpen(false) }) }}>{t('confirm')}</Button>
      </>} />
  </>
}
export function SessionButton({ sessionId, label,
  variant = 'ghost' }: { sessionId: string; label?: string; variant?: 'ghost' | 'outline' }) {
  const { t, openSession, notify } = usePanel()
  return <Button variant={variant} size="sm" icon={<Icon name="session" size={14} />}
    onClick={() => { openSession(sessionId).catch(error => notify(errorText(error))) }}>{label ?? t('openSession')}</Button>
}
export function ExternalLink({ href, children, icon = 'external' }: { href: string; children: ReactNode; icon?: IconName }) {
  return <a className="dt-inline-link dt-icon-link" href={href} {...external}><Icon name={icon} size={13} />{children}</a>
}
export function ActionLink({ href, children, icon = 'external' }: { href: string; children: ReactNode; icon?: IconName }) {
  return <a className="dt-btn dt-btn-outline dt-btn-sm" href={href} {...external}><span className="dt-btn-icon"><Icon name={icon}
    size={14} /></span>{children}</a>
}
export function StageMark({ state, icon, label }: { state: DotState; icon: IconName; label: string }) {
  return <span className="dt-stage" data-state={state}>{state === 'ongoing' ? <StateDot state="ongoing" /> : <Icon name={icon}
    size={14} />}{label}</span>
}
export function LoadState({ error, loading }: { error?: Error | undefined; loading: boolean }) {
  const { t } = usePanel()
  if (error) return <p className="dt-error" role="alert">{error.message}</p>
  return loading ? <Hint>{t('loading')}</Hint> : null
}
export function LoadMore({ onMore }: { onMore: () => void }) {
  const { t } = usePanel()
  return <Button variant="outline" size="sm" icon={<Icon name="chevron-down" size={14} />} onClick={onMore}>{t('loadMore')}</Button>
}

export function StatusHead({ hint, settings }: { hint: string; settings?: SettingsGroup }) {
  const { t, navigate } = usePanel()
  return <div className="dt-status-head">
    <h2 className="dt-status-title">{t('statusTitle')}<InfoTip text={hint} /></h2>
    {settings && <Button variant="ghost" size="sm" icon={<Icon name="settings" />}
      onClick={() => navigate(settingsRoute(settings))}>{t('tab.settings')}</Button>}
  </div>
}
export function PageHead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  const { back, backLabel } = usePanel()
  return <div className="dt-page-head">
    <Button variant="ghost" size="sm" icon={<Icon name="chevron-left" />} onClick={back}>{backLabel}</Button>
    <div className="dt-page-title"><h2>{title}</h2>{children && <span className="dt-actions">{children}</span>}</div>
  </div>
}
/** Trigger a host setup re-check and restart, prompting for confirmation when running Assignments would be interrupted. */
export function CheckSetupButton() {
  const { t, call, notify, restart } = usePanel()
  const { running } = usePanelData()
  const check = async () => { await call('POST setup/check'); notify(t('setupChecking')); restart() }
  const action = useAction(check)
  if (running > 0) {
    const message = t('setupCheckInterrupts', { count: running })
    return <ConfirmButton variant="outline" icon="refresh" label={t('setupCheck')} title={t('setupCheck')} message={message}
      onConfirm={check} />
  }
  const icon = <Icon name="refresh" size={14} />
  return <Button variant="outline" size="sm" icon={icon} disabled={action.busy}
    onClick={() => { void action.run() }}>{t('setupCheck')}</Button>
}
