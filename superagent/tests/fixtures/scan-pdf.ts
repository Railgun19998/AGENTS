/** Synthetic image-only PDF: no PDF text operators or searchable text layer. */
import { createCanvas } from '@napi-rs/canvas'
export function scanPdf(labels = ['SCAN PAGE ONE 407', 'SCAN PAGE TWO 829']): Buffer {
  const objects: Buffer[] = [], add = (data: string | Buffer) => objects.push(typeof data === 'string' ? Buffer.from(data) : data)
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add(`<< /Type /Pages /Count ${labels.length} /Kids [${labels.map((_, index) => `${3 + index * 3} 0 R`).join(' ')}] >>`)
  for (const [index, label] of labels.entries()) {
    const canvas = createCanvas(800, 1000), ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 800, 1000); ctx.fillStyle = '#112244'; ctx.font = 'bold 36px Arial'
    ctx.fillText(label, 45, 150); ctx.fillStyle = index % 2 ? '#006633' : '#992233'; ctx.fillRect(45, 220, 350, 160)
    const jpeg = canvas.toBuffer('image/jpeg'), page = 3 + index * 3
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Resources << /XObject << /Im0 ${page + 2} 0 R >> >> /Contents ${page + 1} 0 R >>`)
    const content = 'q 400 0 0 500 0 0 cm /Im0 Do Q'
    add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
    add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 800 /Height 1000 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`), jpeg, Buffer.from('\nendstream')]))
  }
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')], offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(chunks.reduce((sum, chunk) => sum + chunk.length, 0)); chunks.push(Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n'))
  }
  const xref = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`))
  return Buffer.concat(chunks)
}
