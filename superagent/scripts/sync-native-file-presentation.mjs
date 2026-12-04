/** User-authorized direct text replacement in the existing local PPTX, preserving all other ZIP entries. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'
const source = resolve('../AGENTS项目介绍.pptx'), directory = resolve('.cache/native-file-m23-presentation')
mkdirSync(directory, { recursive: true })
const backup = join(directory, 'original.pptx'), candidate = join(directory, 'updated.pptx')
if (!existsSync(backup)) cpSync(source, backup)
else assert.ok(readFileSync(source).equals(readFileSync(backup)), 'Original changed since backup; inspect before rebuilding')
const zip = await JSZip.loadAsync(readFileSync(backup)), changes = []
const replacements = [
  ['不可变成果审计', '文件版本与验收审计'],
  ['冻结字节快照 + 独立验收 + 程序实测文件差异卡', '路径与摘要登记 + 变化失效 + 文件差异卡'],
  ['引入不可变成果快照（SHA-256）与独立 Verifier 验收闭环：严禁同成员自验，全部通过后宿主核对摘要自动完成，并由程序自动生成文件差异卡片。', '登记文件路径、版本与 SHA-256，按批准计划安排独立验收，宿主核对摘要后自动完成。文件变化使当前验收失效，历史记录保留。'],
  ['第三，缺乏独立质量把关。模型常会口头宣称“已经完成”，但实际文件可能漏改或未检验。AGENTS 引入了不可变成果快照和独立 Verifier 验证闭环，并且由程序直接观察文件变化生成差异卡片。', '第三，模型报告需要实际文件证据。AGENTS 登记原路径、版本与摘要，按批准计划安排独立 Verifier。文件变化使当前验收失效，程序观察实际变化并生成差异卡片。'],
  ['工作项、依赖图和不可变成果引用协作', '工作项、依赖图和登记文件版本引用协作'],
  ['制作者登记文件即冻结不可变字节与 SHA-256', '制作者登记原路径、版本与 SHA-256，变化使当前验收失效'],
  ['第四步 verifying，工作项结束并不等于任务完成！制作者产出的文件会被 TaskDelivery 冻结为不可变字节快照并计算 SHA-256，必须由独立 Verifier 按标准核验——系统从代码层禁止制作者自验，也不允许 Verifier 修改被验收文件；', '第四步 verifying，TaskDelivery 登记原路径、版本与 SHA-256。按批准计划安排的独立 Verifier 核对确定版本，不得修改被验收文件。内容变化使当前验收失效，历史元数据与检查记录保留，不保存旧字节副本。'],
  ['AGY 隔离护栏：规划与无工具推理前预检隔离 Agent 拒绝钩子；v1.60 恢复会话先过滤历史回放事件，再对本轮施加严苛无工具约束', 'AGY 护栏：规划与讨论使用 plan 模式和只读工具钩子，可读取与公开检索；诊断及报告纠正保持无业务工具'],
  ['原字节与 SHA-256 存入 cluster_attachment（单文件 ≤8 MiB、单任务 ≤8 个 / 24 MiB、图片页图累计 ≤32 张）', '原件流式落盘，登记路径和 SHA-256，无固定 8 MiB 原件门槛；单次模型载荷另受预算约束'],
  ['扫描 PDF 启动独立 pdf-worker.ts（PDF.js）完整渲染逐页页图（≤20 页、最长边 2400px、60s 超时保护）', 'PDF 按选定页读取文字或渲染；API / 本地模型提供 PDF 与 Office 范围工具，预算耗尽明确提示'],
  ['v1.58 已补齐普通聊天、正式计划、任务群聊与活动引导全链路原图传输（Codex/AGY/Claude/API）', '最多 3 张本轮小图直传，其余原件按路径按需读取，后续文字不重发；能力按运行时核验'],
  ['左上角是多模态与扫描 PDF 管道。面对无文字层的扫描 PDF，我们没有只传文件名应付，而是启动独立 pdf-worker.ts 进程用 PDF.js 逐页渲染成最长边 2400px 的清晰图像，直接喂给视觉模型；v1.58 已将其覆盖到普通聊天、正式计划和任务群聊全场景。', '左上角是原件与多模态管道。原件先流式落盘，再交给所选运行时按路径处理。最多3张本轮小图直传，后续文字不重发。API与本地模型可按选定PDF页提取文字或渲染，DOCX、XLSX和PPTX按范围提取，未读取的图像不能声称已经识别。'],
]
const counts = new Map(replacements.map(([text]) => [text, 0]))
for (const [name, file] of Object.entries(zip.files)) {
  if (file.dir || !/^ppt\/(slides|notesSlides)\/.*\.xml$/.test(name)) continue
  const original = await file.async('string')
  let updated = original.replace(/<a:t>([\s\S]*?)<\/a:t>/g, (whole, text) => {
    let next = text
    for (const [before, after] of replacements) if (next.includes(before)) { next = next.replaceAll(before, after); counts.set(before, counts.get(before) + 1) }
    return next === text ? whole : '<a:t>' + next + '</a:t>'
  })
  // Speaker notes carry the current behavior even when their old explanation spans runs.
  if (/^ppt\/notesSlides\/notesSlide(?:2|9|11)\.xml$/.test(name)) {
    const note = 'M2+M3 更新（2026-12-04）：规划与讨论默认只读查看项目，可检索公开资料，修改与执行仍需确认。原件流式落盘并按路径交给所选运行时，最多3张本轮小图直传，后续文字不重发。API/本地模型支持大文本与PDF/Office范围工具。文件变化使当前验收失效，历史元数据保留，不承诺恢复被覆盖字节。真实账号与环境验收边界见开发文档1.92。'
    let appended = 0
    updated = updated.replace(/<p:sp>[\s\S]*?<\/p:sp>/g, shape => {
      if (!/<p:ph\b[^>]*\btype="body"/.test(shape)) return shape
      appended++
      return shape.replace('</p:txBody>', `<a:p><a:r><a:t>${note}</a:t></a:r></a:p></p:txBody>`)
    })
    assert.equal(appended, 1, 'Expected one notes body')
  }
  if (updated !== original) { zip.file(name, updated); changes.push(name) }
}
for (const [text, count] of counts) assert.ok(count > 0, 'Expected source phrase missing: ' + text)
writeFileSync(candidate, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
const check = await JSZip.loadAsync(readFileSync(candidate)), original = await JSZip.loadAsync(readFileSync(backup))
const hash = data => createHash('sha256').update(data).digest('hex')
assert.deepEqual(Object.keys(check.files), Object.keys(original.files))
for (const [name, file] of Object.entries(original.files)) if (!file.dir && !changes.includes(name))
  assert.equal(hash(await check.file(name).async('nodebuffer')), hash(await file.async('nodebuffer')), 'Untouched part changed: ' + name)
writeFileSync(join(directory, 'result.json'), JSON.stringify({ at: new Date().toISOString(), source, backup, candidate, changed_parts: changes,
  source_sha256: hash(readFileSync(backup)), candidate_sha256: hash(readFileSync(candidate)), replacements: [...counts] }, null, 2))
console.log(JSON.stringify({ candidate, changed_parts: changes }))
