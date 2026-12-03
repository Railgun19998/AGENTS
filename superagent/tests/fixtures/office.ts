/** Minimal standards-based Office inputs with real ZIP/XML, shared by upload and QQ tests. */
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
export async function docx(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>保留原始数据 &amp; 单位</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>强度 MPa</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
export async function xlsx(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('实测数据')
  sheet.getCell('A1').value = '强度 MPa'; sheet.getCell('A2').value = 0; sheet.getCell('B2').value = null
  sheet.getCell('C2').value = 1.2345; sheet.getCell('C2').numFmt = '0.0000'
  sheet.getCell('D2').value = { formula: 'A2*2', result: 0 }
  sheet.getCell('E2').value = { formula: 'A2+1' }
  workbook.addWorksheet('其他条件').getCell('A1').value = '不同条件保留'
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
export async function pptx(): Promise<Buffer> {
  const zip = new JSZip(), rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>')
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="office" Type="${rel}officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
  zip.file('ppt/presentation.xml', '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst></p:presentation>')
  zip.file('ppt/_rels/presentation.xml.rels', `<Relationships><Relationship Id="first" Type="${rel}slide" Target="slides/slide1.xml"/><Relationship Id="second" Type="${rel}slide" Target="slides/slide2.xml"/></Relationships>`)
  const slide = (text: string, hidden = false) => `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"${hidden ? ' show="0"' : ''}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  zip.file('ppt/slides/slide1.xml', slide('Untested=null &amp; 单位 MPa', true))
  zip.file('ppt/slides/slide2.xml', slide('Strength=0'))
  zip.file('ppt/slides/orphan.xml', slide('不属于当前演示的旧页'))
  zip.file('ppt/slides/_rels/slide2.xml.rels', `<Relationships><Relationship Id="notes" Type="${rel}notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`)
  zip.file('ppt/notesSlides/notesSlide1.xml', '<p:notes><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>逐页备注 1.2345</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>')
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
