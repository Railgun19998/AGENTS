/** Complete content extraction with zero/null/formula provenance and untrusted archive boundaries. */
import { afterEach, expect, it } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { docx, xlsx, pptx } from './fixtures/office.ts'
import JSZip from 'jszip'
import { officeText } from '../src/cluster/office-input.ts'

let host: ReturnType<typeof clusterHost> | undefined
afterEach(() => { host?.close(); host = undefined })
it('extracts DOCX paragraphs, entities and table values while preserving the original file', async () => {
  host = clusterHost(); const bytes = await docx()
  const ref = await host.store.cluster.attachments.save({ name: '数据说明.docx', data: bytes.toString('base64') }, 'local-owner', 'word-input')
  const file = host.store.cluster.attachments.read(ref.id, 'local-owner')
  expect(file.media_type).toContain('wordprocessingml.document')
  expect(file.text).toContain('保留原始数据 & 单位'); expect(file.text).toContain('强度 MPa'); expect(file.text).toContain('0')
  expect(file.data).toBe(bytes.toString('base64'))
  expect(() => host!.store.cluster.attachments.read(ref.id, 'foreign')).toThrow('无权')
})
it('preserves XLSX zeros, missing cells, precision and separate formula cache availability', async () => {
  const text = await officeText(await xlsx(), '.xlsx')
  expect(text).toContain('A2\t0'); expect(text).not.toMatch(/B2\t/)
  expect(text).toContain('C2\t1.2345\t格式：0.0000')
  expect(text).toContain('"cached_result":0,"cached_result_available":true')
  expect(text).toContain('"cached_result":null,"cached_result_available":false')
  expect(text).toContain('其他条件'); expect(text).toContain('不同条件保留')
})
it('rejects invalid, excessive and misleading ZIP entry sizes without returning partial Office text', async () => {
  await expect(officeText(Buffer.from('not a document'), '.docx')).rejects.toThrow('无法完整解析')
  const original = await docx(), excessive = Buffer.from(original)
  const central = excessive.indexOf(Buffer.from('504b0102', 'hex'))
  excessive.writeUInt32LE(40 * 1024 * 1024, central + 24)
  await expect(officeText(excessive, '.docx')).rejects.toThrow('无法完整解析')
  const misleading = Buffer.from(original); misleading.writeUInt32LE(1, central + 24)
  await expect(officeText(misleading, '.docx')).rejects.toThrow('无法完整解析')
})
it('uploads PPTX through the shared parser with real page order, hidden pages, notes and original bytes', async () => {
  host = clusterHost(); const bytes = await pptx()
  const ref = await host.store.cluster.attachments.save({ name: '介绍.PPTX', data: bytes.toString('base64') }, 'local-owner', 'slides-input')
  const file = host.store.cluster.attachments.read(ref.id, 'local-owner'), text = file.text!
  expect(ref.media_type).toContain('presentationml.presentation')
  expect(text.indexOf('Strength=0')).toBeLessThan(text.indexOf('Untested=null'))
  expect(text).toContain('[第 2 页]〔隐藏〕'); expect(text).toContain('Untested=null & 单位 MPa')
  expect(text).toContain('逐页备注 1.2345'); expect(text).not.toContain('不属于当前演示的旧页')
  expect(text).toContain('图片、图表图像、动画和版式未渲染')
  expect(file.data).toBe(bytes.toString('base64'))
})
it.each(['external', 'missing', 'entity', 'too-many', 'too-large'] as const)('rejects %s PPTX content without partial extraction', async kind => {
  const zip = await JSZip.loadAsync(await pptx())
  if (kind === 'external') zip.file('ppt/_rels/presentation.xml.rels', '<Relationships><Relationship Id="second" Type="https://schema/slide" Target="https://private.host/file.xml" TargetMode="External"/></Relationships>')
  if (kind === 'missing') zip.remove('ppt/slides/slide2.xml')
  if (kind === 'entity') zip.file('ppt/slides/slide2.xml', '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///private">]><p:sld><a:p><a:t>&x;</a:t></a:p></p:sld>')
  if (kind === 'too-many') zip.file('ppt/presentation.xml', '<p:presentation>' + '<p:sldId r:id="second"/>'.repeat(201) + '</p:presentation>')
  if (kind === 'too-large') zip.file('ppt/slides/slide2.xml', '<p:sld><a:p><a:t>' + 'x'.repeat(256 * 1024) + '</a:t></a:p></p:sld>')
  await expect(officeText(await zip.generateAsync({ type: 'nodebuffer' }), '.pptx')).rejects.toThrow('无法完整解析')
})
