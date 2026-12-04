/** Portable visual replies shared by every runtime and both conversation paths. */
import { z } from 'zod'

const code = z.string().min(1).max(100000)
const source = z.string().min(1).max(12 * 1024 * 1024)
export const VisualBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('markdown'), text: code }).strict(),
  z.object({ type: z.literal('image'), source, alt: z.string().max(1000) }).strict(),
  z.object({ type: z.literal('file'), source, name: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('mermaid'), code }).strict(),
  z.object({ type: z.literal('math'), code, display: z.boolean() }).strict(),
  z.object({ type: z.literal('html'), code, title: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('chart'), chart_type: z.enum(['line', 'bar']), title: z.string().max(200),
    labels: z.array(z.string().max(200)).min(1).max(200),
    series: z.array(z.object({ name: z.string().max(200), values: z.array(z.number().finite().nullable()).min(1).max(200) }).strict()).min(1).max(12),
  }).strict(),
])
export const VisualBlocksSchema = z.array(VisualBlockSchema).max(24).optional()
export type VisualBlock = z.infer<typeof VisualBlockSchema> & { artifact_id?: string; error?: string; inline?: boolean }
export interface VisualArtifact {
  id: string; scope_id: string; owner: string; name: string; media_type: string; bytes: number; sha256: string; data: string
  file?: import('./file-storage.ts').FileMetadata
  /** Host-owned original working root; never accepted from a model block. */
  directory?: string
}
export const VISUAL_PROTOCOL = `可视化回复可在原有 reply 或 summary 之外返回 blocks 数组（最多 24 项），纯文字可省略。
块格式：markdown {text}；image {source,alt}；file {source,name}；mermaid {code}；math {code,display}；html {code,title}；chart {chart_type:"line"或"bar",title,labels,series:[{name,values}]}，各块均须填写 type。
复用已登记成果时，source 填 artifact:artifact_id；不要在输出块中复制宿主的 artifact_id、error 或 inline 字段。
chart 每个系列长度必须与 labels 相同，保留零值，用 null 表示缺失。html 可包含自包含 HTML/SVG 与内联脚本，隔离预览禁止网络、父页面访问、弹窗和表单，不依赖 CDN。
image 的 source 可用 HTTPS 图片地址、图片 data URI 或本次已获授权执行目录内的文件路径；file 使用已获授权目录内的实际成果路径或 data:MIME;base64,内容。正式工作项的容器文件在 delivery.files 使用批准项目挂载内的相对路径或容器绝对路径，宿主映射到同一项目文件；未映射位置不能猜测或读取。图片仍使用既有有界载荷。普通对话启用原生工具时可引用当前工作目录内已实际生成的成果；无工具会话使用内联内容或本对话已有 artifact:编号。不能虚构文件或跨任务引用资源。本地 file 使用路径登记；图片与内联资源仍受单个 8 MiB、本条合计 24 MiB 的载荷预算约束。文字仍需说明结果，blocks 只补充展示，不能改变授权。`
