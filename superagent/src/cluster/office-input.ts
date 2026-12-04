/** Bounded, read-only Office extraction. Originals remain downloadable; formulas are never executed. */
import { ClusterError } from './model.ts'
import { MAX_TEXT_BYTES } from './attachment-model.ts'
import { inflateRawSync } from 'node:zlib'
import { posix } from 'node:path'

export function archiveLimit(data: Buffer): Map<string, string> {
  const xml = new Map<string, string>()
  let end = -1
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65557); offset--) {
    if (data.readUInt32LE(offset) === 0x06054b50) { end = offset; break }
  }
  if (end < 0 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) throw new Error('invalid Office archive')
  const count = data.readUInt16LE(end + 10), start = data.readUInt32LE(end + 16)
  if (count > 4096 || start >= end) throw new Error('Office archive too large')
  let offset = start, bytes = 0
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50 || data.readUInt16LE(offset + 8) & 1) throw new Error('invalid/encrypted Office archive')
    const size = data.readUInt32LE(offset + 24)
    bytes += size
    if (size === 0xffffffff || bytes > 32 * 1024 * 1024) throw new Error('Office expansion exceeds 32 MiB')
    const local = data.readUInt32LE(offset + 42), compressed = data.readUInt32LE(offset + 20), method = data.readUInt16LE(offset + 10)
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new Error('invalid Office entry')
    const begin = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28)
    if (begin + compressed > data.length) throw new Error('invalid Office entry length')
    const raw = data.subarray(begin, begin + compressed)
    const expanded = method === 8 ? inflateRawSync(raw, { maxOutputLength: Math.max(1, size) }) : method === 0 ? raw : undefined
    if (!expanded || expanded.length !== size) throw new Error('Office entry size mismatch')
    const name = data.subarray(offset + 46, offset + 46 + data.readUInt16LE(offset + 28)).toString('utf8')
    if (/\.(?:xml|rels)$/.test(name)) xml.set(name, expanded.toString('utf8'))
    offset += 46 + data.readUInt16LE(offset + 28) + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32)
  }
  return xml
}
const decode = (value: string) => value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, entity: string) => {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? whole
  const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
  return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
})
const attrs = (source: string) => Object.fromEntries([...source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(match => [match[1]!, decode(match[2] ?? match[3] ?? '')]))
/** Slide order comes from presentation relationships, never ZIP order or slide filenames. */
export function presentationText(xml: Map<string, string>, range?: { start: number; end: number }): string {
  const part = (name: string) => {
    const value = xml.get(name)
    if (value === undefined || /<!DOCTYPE|<!ENTITY/i.test(value)) throw new Error('invalid presentation part')
    return value
  }
  const relations = (source: string) => new Map([...source.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>/g)].map(match => {
    const item = attrs(match[1]!); return [item.Id, item] as const
  }))
  const target = (base: string, relation: Record<string, string> | undefined, type: string) => {
    if (!relation?.Target || relation.TargetMode === 'External' || !relation.Type?.endsWith('/' + type)
      || /[\\:#?\x00-\x1f]/.test(relation.Target)) throw new Error('invalid presentation relationship')
    const name = posix.normalize(relation.Target.startsWith('/') ? relation.Target.slice(1) : posix.join(posix.dirname(base), relation.Target))
    if (!name.startsWith('ppt/') || !name.endsWith('.xml')) throw new Error('external presentation part')
    return name
  }
  const paragraphs = (source: string) => [...source.matchAll(/<(?:\w+:)?p\b[^>]*>([\s\S]*?)<\/(?:\w+:)?p>/g)].map(match => {
    const runs = match[1]!.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>|<(?:\w+:)?(br|tab)\b[^>]*\/?>/g)
    return [...runs].map(run => run[2] === 'br' ? '\n' : run[2] === 'tab' ? '\t' : decode(run[1] ?? '')).join('')
  }).join('\n')
  const presentation = part('ppt/presentation.xml'), links = relations(part('ppt/_rels/presentation.xml.rels'))
  const slides = [...presentation.matchAll(/<(?:\w+:)?sldId\b([^>]*)\/?>/g)]
  if (!slides.length || !range && slides.length > 200) throw new Error('presentation slide limit')
  const lines = ['PPTX 文字提取：按实际页序记录幻灯片文字、表格文字及备注；图片、图表图像、动画和版式未渲染，不能据此声称已目测检查。']
  for (const [index, slide] of slides.entries()) {
    if (range && (index + 1 < range.start || index + 1 > range.end)) continue
    const attributes = attrs(slide[1]!), id = Object.entries(attributes).find(([key]) => key.endsWith(':id'))?.[1]
    const name = target('ppt/presentation.xml', links.get(id), 'slide'), source = part(name)
    lines.push(`\n[第 ${index + 1} 页]${/<(?:\w+:)?sld\b[^>]*\bshow\s*=\s*["'](?:0|false)["']/.test(source) ? '〔隐藏〕' : ''}`, paragraphs(source) || '〔无可提取文字，不能推断图片内容〕')
    const related = xml.get(posix.join(posix.dirname(name), '_rels', posix.basename(name) + '.rels'))
    if (related) for (const relation of relations(related).values()) if (relation.Type?.endsWith('/notesSlide')) {
      const notes = paragraphs(part(target(name, relation, 'notesSlide')))
      if (notes) lines.push('〔备注〕', notes)
    }
    if (Buffer.byteLength(lines.join('\n')) > MAX_TEXT_BYTES) throw new Error('extracted text too large')
  }
  return lines.join('\n')
}
/** Recover falsy formula caches from the original XML; never compute a formula. */
export function formulaCaches(xml: Map<string, string>): Map<string, Map<string, unknown>> {
  const relationships = new Map([...String(xml.get('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<(?:\w+:)?Relationship\b([^>]+)\/?\s*>/g)].map(match => {
    const value = attrs(match[1]!); return [value.Id, value.Target] as const
  }))
  const result = new Map<string, Map<string, unknown>>()
  for (const match of String(xml.get('xl/workbook.xml') ?? '').matchAll(/<(?:\w+:)?sheet\b([^>]+)\/?\s*>/g)) {
    const sheet = attrs(match[1]!), target = relationships.get(sheet['r:id'])
    if (!sheet.name || !target) continue
    const source = xml.get(target.startsWith('/') ? target.slice(1) : posix.normalize('xl/' + target)) ?? ''
    const cells = new Map<string, unknown>()
    for (const cell of source.matchAll(/<(?:\w+:)?c\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?c>/g)) {
      if (!/<(?:\w+:)?f\b/.test(cell[2]!)) continue
      const value = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cell[2]!)
      const info = attrs(cell[1]!), raw = value && decode(value[1]!)
      if (!value || !info.r || raw === undefined || raw === null) continue
      const parsed = info.t === 'b' ? raw === '1' : info.t === 'str' ? raw : info.t === 'e' ? { error: raw }
        : (!info.t || info.t === 'n') && raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : undefined
      if (parsed !== undefined) cells.set(info.r, parsed)
    }
    result.set(sheet.name, cells)
  }
  return result
}
export async function officeText(data: Buffer, extension: '.docx' | '.xlsx' | '.pptx'): Promise<string> {
  try {
    const xml = archiveLimit(data)
    let text: string
    if (extension === '.pptx') text = presentationText(xml)
    else if (extension === '.docx') {
      const mammoth = await import('mammoth')
      const result = await mammoth.convertToHtml({ buffer: data }, { externalFileAccess: false,
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })) })
      text = 'DOCX 文字/表格提取；表格单元格以制表符分隔，版式和内嵌图片未转换。\n' + decode(result.value
        .replace(/<img\b[^>]*>/gi, '〔文档内嵌图片未转换〕').replace(/<br\s*\/?>/gi, '\n')
        .replace(/<table\b[^>]*>/gi, '\n〔表格〕\n').replace(/<\/table>/gi, '\n〔表格结束〕\n')
        .replace(/<(t[dh])\b[^>]*>([\s\S]*?)<\/\1>/gi, (_whole, _tag: string, cell: string) => cell.replace(/<\/p>/gi, ' ') + '\t')
        .replace(/<\/t[dh]>/gi, '\t').replace(/<\/(?:p|tr|h[1-6]|li)>/gi, '\n').replace(/<[^>]+>/g, ''))
    } else {
      const { default: ExcelJS } = await import('exceljs'), workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(data as any)
      const caches = formulaCaches(xml)
      const lines = ['XLSX 内容提取：按工作表和单元格地址记录原值；未列出的空单元格仍为空，0 保留。公式仅记录已有缓存结果，不重新计算。']
      let cells = 0, bytes = 0
      for (const sheet of workbook.worksheets) {
        lines.push(`\n工作表：${sheet.name}${sheet.state !== 'visible' ? '〔隐藏〕' : ''}`)
        if (sheet.model.merges?.length) lines.push('合并范围：' + sheet.model.merges.join('、'))
        sheet.eachRow(row => row.eachCell(cell => {
          if (cell.value === null || cell.value === undefined || cell.isMerged && cell.master.address !== cell.address) return
          if (++cells > 100000) throw new Error('too many cells')
          const value = cell.value
          const cached = typeof value === 'object' && !(value instanceof Date) && ('formula' in value || 'sharedFormula' in value)
            ? value.result ?? caches.get(sheet.name)?.get(cell.address) : undefined
          const content = value instanceof Date ? { date: value.toISOString() }
            : typeof value === 'object' && 'formula' in value ? { formula: value.formula, cached_result: cached === undefined ? null : cached, cached_result_available: cached !== undefined }
            : typeof value === 'object' && 'sharedFormula' in value ? { shared_formula: value.sharedFormula, cached_result: cached === undefined ? null : cached, cached_result_available: cached !== undefined }
            : typeof value === 'object' && 'richText' in value ? value.richText.map(item => item.text).join('') : value
          const line = `${cell.address}\t${JSON.stringify(content)}${cell.numFmt && cell.numFmt !== 'General' ? '\t格式：' + cell.numFmt : ''}`
          bytes += Buffer.byteLength(line)
          if (bytes > MAX_TEXT_BYTES) throw new Error('extracted text too large')
          lines.push(line)
        }))
      }
      text = lines.join('\n')
    }
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('extracted text too large')
    return text
  } catch { throw new ClusterError(400, 'attachment_office', 'Office 附件无法完整解析：需要有效且未加密的 DOCX/XLSX/PPTX，PPTX 最多 200 页，解压内容不超过 32 MiB、提取文字不超过 256 KiB；请拆分或导出 PDF/CSV 后重试。') }
}
