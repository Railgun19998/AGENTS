/** Visual components never run model HTML or SVG inside the application document. */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import katex from 'katex'
import type { VisualBlock } from '../cluster/visual-model.ts'
import type { FenceVisual } from '../cluster/visual-fences.ts'
import { renderDiagram } from './diagram.ts'

const Resources = createContext<VisualBlock[]>([])
export function VisualResources({ blocks = [], children }: { blocks?: VisualBlock[]; children: ReactNode }) {
  return <Resources.Provider value={blocks}>{children}</Resources.Provider>
}

/** Charts are data only. Downloads and interactive previews require a matching host receipt. */
export function InlineVisual({ block, scopeId, children }: { block: FenceVisual; scopeId: string; children: ReactNode }) {
  const resources = useContext(Resources)
  if (block.type === 'chart') return <div className="dt-visual"><Chart block={block} />
    <details><summary>查看图表源码</summary>{children}</details></div>
  const resource = resources.find(item => item.inline && (
    block.type === 'html' ? item.type === 'html' && item.code === block.code
      : item.type === 'file' && item.name === block.name && item.source === block.source))
  if (!resource || resource.error || !resource.artifact_id || !/^[a-f0-9-]{36}$/.test(resource.artifact_id))
    return <>{resource?.error && <p role="status" className="dt-visual-error">可视化内容不可用：{resource.error}</p>}{children}</>
  return <div className="dt-visual"><VisualBlockView block={{ ...block, artifact_id: resource.artifact_id }} scopeId={scopeId} /></div>
}

export function artifactUrl(id: string, scopeId: string, action: 'preview' | 'download' = 'preview') {
  return `/orchestrator/api/artifacts/${encodeURIComponent(id)}/${action}?scope_id=${encodeURIComponent(scopeId)}`
}
function imageUrl(source: string, scopeId: string): string | undefined {
  if (/^artifact:[a-f0-9-]{36}$/.test(source)) return artifactUrl(source.slice(9), scopeId)
  if (/^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/.test(source)) return source
  try { const url = new URL(source); if (url.protocol === 'https:' && !url.username && !url.password) return url.href } catch { /* Show the failed resource explicitly. */ }
}
export function VisualImage({ source, alt, scopeId = '' }: { source: string; alt: string; scopeId?: string }) {
  const resource = useContext(Resources).find(block => block.type === 'image' && block.source === source)
  const url = imageUrl(resource?.artifact_id ? 'artifact:' + resource.artifact_id : source, scopeId), [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [source, scopeId])
  return !url || failed || resource?.error ? <span className="dt-visual-error" role="status">图片无法显示：{resource?.error || alt || '资源不可用'}</span>
    : <img className="dt-visual-image" src={url} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
}
export function MathText({ code, display = false }: { code: string; display?: boolean }) {
  try {
    const html = katex.renderToString(code, { displayMode: display, output: 'mathml', trust: false, throwOnError: true, maxExpand: 1000, maxSize: 20, strict: 'error' })
    return <span className={'dt-math' + (display ? ' is-display' : '')} dangerouslySetInnerHTML={{ __html: html }} />
  } catch { return <span className="dt-visual-error" role="status">公式无法排版：<code>{code}</code></span> }
}
const isolatedDocument = (code: string) => '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'"><style>body{margin:8px}svg{max-width:100%;height:auto}</style>' + code
export function Diagram({ code }: { code: string }) {
  const [result, setResult] = useState<{ svg?: string; error?: string }>({})
  useEffect(() => {
    let active = true
    setResult({})
    void renderDiagram(code).then(svg => { if (active) setResult({ svg }) }, () => { if (active) setResult({ error: '图表无法渲染，请检查 Mermaid 源码。' }) })
    return () => { active = false }
  }, [code])
  return <div className="dt-diagram">
    {result.svg ? <iframe title="Mermaid 图表" className="dt-visual-frame" sandbox="" style={{ aspectRatio: new DOMParser().parseFromString(result.svg, 'image/svg+xml').documentElement.getAttribute('viewBox')?.split(/\s+/).slice(2).join(' / ') || '3', height: 'auto', minHeight: 100, maxHeight: 640 }} srcDoc={isolatedDocument(result.svg)} />
      : <p role="status" className={result.error ? 'dt-visual-error' : undefined}>{result.error ?? '正在绘制图表…'}</p>}
    <details><summary>查看图表源码</summary><pre>{code}</pre></details>
  </div>
}
type ChartBlock = Extract<VisualBlock, { type: 'chart' }>
const colors = ['#2563eb', '#e56816', '#16a34a', '#9333ea', '#dc2626', '#0891b2']
function Chart({ block }: { block: ChartBlock }) {
  const [hidden, setHidden] = useState<number[]>([]), [point, setPoint] = useState<string>()
  const canvas = useRef<HTMLDivElement>(null), [width, setWidth] = useState(660)
  useEffect(() => {
    if (!canvas.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.max(250, Math.min(660, Math.floor(entry.contentRect.width))))
    })
    observer.observe(canvas.current)
    return () => observer.disconnect()
  }, [])
  const shown = block.series.map((series, index) => ({ ...series, index })).filter(series => !hidden.includes(series.index))
  const values = shown.flatMap(series => series.values.filter((value): value is number => value !== null))
  const min = Math.min(0, ...values), max = Math.max(0, ...values), range = max - min || 1
  const y = (value: number) => 222 - (value - min) / range * 192
  const step = (width - 80) / block.labels.length
  const x = (index: number) => 54 + (index + .5) * step
  const stride = Math.max(1, Math.ceil(36 / step), Math.ceil(block.labels.length / 8))
  const chars = Math.max(2, Math.min(12, Math.floor(step * stride / 14)))
  const describe = (series: string, at: number, value: number) => `${series} · ${block.labels[at]}：${value}`
  return <figure className="dt-chart"><figcaption>{block.title}</figcaption>
    <div className="dt-chart-legend">{block.series.map((series, index) => <button key={index} type="button" aria-pressed={!hidden.includes(index)}
      onClick={() => { setPoint(undefined); setHidden(hidden.includes(index) ? hidden.filter(item => item !== index) : [...hidden, index]) }}>
      <span style={{ background: colors[index % colors.length] }} />{series.name}</button>)}</div>
    <div className="dt-chart-canvas" ref={canvas}><svg viewBox={`0 0 ${width} 270`} role="img" aria-label={block.title || '数据图表'} onMouseLeave={() => setPoint(undefined)}>
      <line x1="50" x2={width - 22} y1={y(0)} y2={y(0)} stroke="currentColor" opacity=".4" />
      {(min === max ? [min] : [min, max]).map(value => <text key={value} x="46" y={y(value) + 4} textAnchor="end">{Number(value.toPrecision(4))}</text>)}
      {block.labels.map((label, index) => index % stride === 0 && <text key={index} x={x(index)} y="250" textAnchor="middle">{label.length > chars ? label.slice(0, chars - 1) + '…' : label}</text>)}
      {shown.map((series, slot) => <g key={series.index} fill={colors[series.index % colors.length]}>
        {block.chart_type === 'line' && <path fill="none" stroke={colors[series.index % colors.length]} strokeWidth="2" d={series.values.map((value, index) => value === null ? '' : `${index === 0 || series.values[index - 1] === null ? 'M' : 'L'}${x(index)},${y(value)}`).join(' ')} />}
        {series.values.map((value, at) => {
          if (value === null) return null
          const label = describe(series.name, at, value), bar = Math.min(32, step * .86 / shown.length)
          const interaction = { tabIndex: 0, 'aria-label': label, onFocus: () => setPoint(label), onBlur: () => setPoint(undefined), onMouseOver: () => setPoint(label) }
          return block.chart_type === 'bar' ? <rect key={at} x={x(at) + (slot - shown.length / 2) * bar} y={Math.min(y(0), y(value))} width={bar * .9} height={Math.max(1, Math.abs(y(value) - y(0)))} {...interaction}><title>{label}</title></rect>
            : <circle key={at} cx={x(at)} cy={y(value)} r="4" {...interaction}><title>{label}</title></circle>
        })}
      </g>)}
    </svg></div><output className="dt-chart-value" aria-live="polite">{point ?? '指向数据点查看数值；点击系列名称切换显示。'}</output>
    <details><summary>查看图表数据</summary><div className="dt-md-table"><table><thead><tr><th>标签</th>{block.series.map((series, at) => <th key={at}>{series.name}</th>)}</tr></thead>
      <tbody>{block.labels.map((label, at) => <tr key={at}><th>{label}</th>{block.series.map((series, index) => <td key={index}>{series.values[at] === null ? '缺失' : series.values[at]}</td>)}</tr>)}</tbody></table></div></details>
  </figure>
}
const LONG_IMAGE_CAPTION_CHARS = 80
export function VisualBlockView({ block, scopeId }: { block: Exclude<VisualBlock, { type: 'markdown' }>; scopeId: string }) {
  if (block.error) return <p role="status" className="dt-visual-error">可视化内容不可用：{block.error}</p>
  const resourceId = block.artifact_id ?? ('source' in block && block.source.startsWith('artifact:') ? block.source.slice(9) : undefined)
  if (block.type === 'image') {
    const caption = block.alt?.trim() ?? ''
    const longCaption = caption.length > LONG_IMAGE_CAPTION_CHARS || caption.includes('\n')
    return <figure><VisualImage source={resourceId ? 'artifact:' + resourceId : block.source} alt={block.alt} scopeId={scopeId} />
      {caption && !longCaption && <figcaption>{caption}</figcaption>}
      {resourceId && <a href={artifactUrl(resourceId, scopeId, 'download')}>下载图片</a>}
      {longCaption && <details className="dt-visual-caption-details"><summary>查看绘图提示词</summary><p className="dt-visual-caption-text">{caption}</p></details>}</figure>
  }
  if (block.type === 'mermaid') return <Diagram code={block.code} />
  if (block.type === 'math') return <MathText code={block.code} display={block.display} />
  if (block.type === 'chart') return <Chart block={block} />
  if (block.type === 'file') return resourceId && /^[a-f0-9-]{36}$/.test(resourceId)
    ? <a className="dt-visual-file" href={artifactUrl(resourceId, scopeId, 'download')}>下载 {block.name}</a> : <p role="status" className="dt-visual-error">成果文件尚未登记：{block.name}</p>
  return <figure><figcaption>{block.title}</figcaption><iframe className="dt-visual-frame" title={block.title} sandbox="allow-scripts"
    referrerPolicy="no-referrer" {...block.artifact_id ? { src: artifactUrl(block.artifact_id, scopeId) } : { sandbox: '', srcDoc: isolatedDocument(block.code) }} />
    <details><summary>查看可视化源码</summary><pre>{block.code}</pre></details></figure>
}
