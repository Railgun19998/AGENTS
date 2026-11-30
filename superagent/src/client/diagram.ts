/** Mermaid is loaded only when a diagram is visible. */
export async function renderDiagram(code: string): Promise<string> {
  if (/%%\s*\{|^\s*---/.test(code)) throw new Error('图表不接受覆盖站点配置的指令，请使用普通 Mermaid 源码。')
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
    maxTextSize: 100000, maxEdges: 1000, flowchart: { htmlLabels: false } })
  const result = await mermaid.render('diagram-' + crypto.randomUUID(), code)
  return result.svg
}
