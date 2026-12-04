/** Range extraction runs only in a resource-limited, cancellable document worker. */
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { archiveLimit, formulaCaches, presentationText } from './office-input.ts'
export interface DocumentQuery {
  inspect?: boolean; start?: number; end?: number; section?: 'paragraphs' | 'tables'; sheet?: string;
  start_column?: number; end_column?: number; render?: boolean
}
const decode = (text: string) => text.replace(/&(?:amp|lt|gt|quot|apos);/g, value => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[value]!)
const xmlText = (text: string) => decode([...text.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>|<(?:\w+:)?(tab|br)\b[^>]*\/?\s*>/g)]
  .map(match => match[2] === 'tab' ? '\t' : match[2] === 'br' ? '\n' : match[1] ?? '').join(''))
export async function documentRange(path: string, query: DocumentQuery): Promise<Record<string, any>> {
  const extension = extname(path).toLowerCase(), start = query.start ?? 1, end = query.end ?? start
  if (start < 1 || end < start || end - start > 199) throw new Error('budget_exhausted: 范围必须为1至200个位置')
  const data = await readFile(path)
  if (data.length > 64 * 1024 * 1024) throw new Error('file_too_large: 当前文档 worker 原件预算为64MiB')
  if (extension === '.pdf') {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const loading = getDocument({ data: new Uint8Array(data), useSystemFonts: true, stopAtErrors: true })
    try {
      const pdf = await loading.promise
      if (query.inspect) return { format: 'pdf', page_count: pdf.numPages, capabilities: ['selected_page_text', 'selected_page_render'], read: false }
      if (end > pdf.numPages || end - start > (query.render ? 1 : 9)) throw new Error('budget_exhausted: PDF 每次最多10页文字或2页渲染，范围须在文档内')
      const pages: Record<string, any>[] = []
      let pixels = 0, imageBytes = 0
      for (let number = start; number <= end; number++) {
        const page = await pdf.getPage(number), content = await page.getTextContent()
        const result: Record<string, any> = { page: number, text: content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('') }
        if (query.render) {
          const original = page.getViewport({ scale: 1 }), viewport = page.getViewport({ scale: Math.min(1.5, 1800 / Math.max(original.width, original.height)) })
          pixels += Math.ceil(viewport.width) * Math.ceil(viewport.height)
          if (!(pixels > 0) || pixels > 6000000) throw new Error('budget_exhausted: 选定页渲染超出600万像素预算')
          const factory = pdf.canvasFactory as any, canvas = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height))
          try {
            await page.render({ canvasContext: canvas.context, canvas: canvas.canvas, viewport, background: 'rgb(255,255,255)' }).promise
            const image: Buffer = canvas.canvas.toBuffer('image/png'); imageBytes += image.length
            if (imageBytes > 2 * 1024 * 1024) throw new Error('budget_exhausted: 选定页渲染超出2MiB预算')
            result.image = { media_type: 'image/png', data: image.toString('base64') }
          } finally { factory.destroy(canvas) }
        }
        pages.push(result); page.cleanup()
      }
      if (pages.reduce((n, page) => n + page.text.length, 0) > 24000) throw new Error('budget_exhausted: 文字超过24000字符，请缩小页范围')
      return { format: 'pdf', page_count: pdf.numPages, pages, range: { start, end }, complete: true, notice: query.render ? '仅选定页已渲染；文字层无内容不代表空白页' : '仅文字层；未检查版式、图片或扫描内容' }
    } finally { await loading.destroy() }
  }
  if (!['.docx', '.xlsx', '.pptx'].includes(extension)) throw new Error('unsupported: 支持 PDF、DOCX、XLSX、PPTX')
  const xml = archiveLimit(data)
  if ([...xml.values()].some(value => /<!DOCTYPE|<!ENTITY/i.test(value))) throw new Error('parse_failed: 不支持 XML 实体声明')
  let result: Record<string, any>
  if (extension === '.docx') {
    const source = xml.get('word/document.xml'); if (!source) throw new Error('parse_failed: 缺少 DOCX 主文档')
    const tables = [...source.matchAll(/<(?:\w+:)?tbl\b[^>]*>[\s\S]*?<\/(?:\w+:)?tbl>/g)].map(match => match[0])
    const paragraphs = [...source.matchAll(/<(?:\w+:)?p\b[^>]*>[\s\S]*?<\/(?:\w+:)?p>/g)].map(match => match[0])
    if (query.inspect) return { format: 'docx', paragraphs: paragraphs.length, tables: tables.length, read: false }
    const parts = query.section === 'tables' ? tables : paragraphs
    if (end > parts.length) throw new Error('parse_failed: 请求范围超出文档位置')
    result = { format: 'docx', section: query.section ?? 'paragraphs', total: parts.length,
      items: parts.slice(start - 1, end).map((text, index) => ({ index: start + index, text: query.section === 'tables'
        ? [...text.matchAll(/<(?:\w+:)?tr\b[^>]*>([\s\S]*?)<\/(?:\w+:)?tr>/g)].map(row => [...row[1]!.matchAll(/<(?:\w+:)?tc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?tc>/g)].map(cell => xmlText(cell[1]!))) : xmlText(text) })),
      notice: '按正文XML位置提取；段落编号包含表格内段落。未渲染版式或内嵌图片' }
  } else if (extension === '.pptx') {
    const count = [...(xml.get('ppt/presentation.xml') ?? '').matchAll(/<(?:\w+:)?sldId\b/g)].length
    if (!count) throw new Error('parse_failed: 没有演示页')
    if (query.inspect) return { format: 'pptx', slide_count: count, read: false }
    if (end > count) throw new Error('parse_failed: 请求范围超出演示页')
    result = { format: 'pptx', slide_count: count, text: presentationText(xml, { start, end }), notice: '仅选定页文字、表格文字及备注；未检查版式、动画或图片' }
  } else {
    const { default: ExcelJS } = await import('exceljs'), workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(data as any)
    if (query.inspect) return { format: 'xlsx', sheets: workbook.worksheets.map(sheet => ({ name: sheet.name, rows: sheet.rowCount, columns: sheet.columnCount })), read: false }
    const sheet = query.sheet ? workbook.getWorksheet(query.sheet) : workbook.worksheets[0]
    if (!sheet) throw new Error('parse_failed: 工作表不存在')
    const first = query.start_column ?? 1, last = query.end_column ?? Math.min(first + 19, Math.max(first, sheet.columnCount))
    if (first < 1 || last < first || last - first > 99 || (end - start + 1) * (last - first + 1) > 2000) throw new Error('budget_exhausted: 每次最多2000单元格/100列')
    const caches = formulaCaches(xml).get(sheet.name), cells: Record<string, any>[] = []
    for (let row = start; row <= end; row++) for (let column = first; column <= last; column++) {
      const cell = sheet.getCell(row, column), value = cell.value
      const formula = typeof value === 'object' && value && ('formula' in value || 'sharedFormula' in value) ? value : undefined
      const cached = formula ? formula.result ?? caches?.get(cell.address) : undefined
      cells.push({ address: cell.address, value: formula ? undefined : value ?? null, number_format: cell.numFmt || 'General',
        ...formula ? { formula: 'formula' in formula ? formula.formula : undefined, shared_formula: 'sharedFormula' in formula ? formula.sharedFormula : undefined,
          cached_result: cached ?? null, cached_result_available: cached !== undefined } : {},
        ...cell.isMerged ? { merged_master: cell.master.address } : {} })
    }
    result = { format: 'xlsx', sheet: sheet.name, cells, notice: '空单元格为null，0保留；公式仅保留原公式和已有缓存，未重新计算' }
  }
  result.range = { start, end }; result.complete = true; result.next_start = end + 1
  if (JSON.stringify(result).length > 24000) throw new Error('budget_exhausted: 选定范围输出超过24000字符，请缩小范围')
  return result
}
