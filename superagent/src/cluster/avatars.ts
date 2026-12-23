/** Small, owner-managed thumbnails in the existing SQLite KV store, separate from execution settings. */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { z } from 'zod'
import { family } from '../kv.ts'
import type { Store } from '../app/store.ts'
import { FileResponse } from '../app/file-response.ts'
import type { ClusterSettings } from './configuration.ts'
import { ClusterError, type CommandIdentity } from './model.ts'
import { digest } from './engine.ts'
import { AVATAR_WIDTH, AVATAR_HEIGHT, AVATAR_RADIUS, MAX_AVATAR_BYTES, type AvatarCatalog, type AvatarRef } from './avatar-model.ts'

export const avatarKey = family<AvatarRef & { data: string }, [string]>('agent-avatar:')
const receipts = family<{ hash: string; result: AvatarRef | null }, [string, string]>('agent-avatar-command:', (...parts) => JSON.stringify(parts))
const version = z.object({ expected_revision: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict()
const upload = version.extend({ name: z.string().trim().min(1).max(200),
  data: z.string().min(1).max(Math.ceil(MAX_AVATAR_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/) })

/** Manages stored portraits for agent profiles. */
export class AgentAvatars {
  constructor(private readonly store: Store, private readonly settings: Pick<ClusterSettings, 'agents'>) {}
  private agent(id: string) {
    if (!this.settings.agents().some(agent => agent.id === id)) throw new ClusterError(404, 'agent_not_found', '该 Agent 已被删除。')
  }
  list(): AvatarCatalog {
    return Object.fromEntries(this.settings.agents().flatMap(agent => {
      const avatar = this.store.get(avatarKey(agent.id))
      return avatar ? [[agent.id, { revision: avatar.revision }]] : []
    }))
  }
  preview(id: string): FileResponse {
    this.agent(id)
    const avatar = this.store.get(avatarKey(id))
    if (!avatar) throw new ClusterError(404, 'avatar_missing', '此 Agent 使用默认头像。')
    return new FileResponse(Buffer.from(avatar.data, 'base64'), { 'content-type': 'image/png', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" })
  }
  private previous(identity: CommandIdentity, hash: string) {
    const receipt = this.store.get(receipts(identity.actor, identity.idempotency_key))
    if (receipt && receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此请求编号已用于其他头像操作。')
    return receipt
  }
  private change(id: string, expected: string | null, identity: CommandIdentity, hash: string, data?: Buffer): AvatarRef | null {
    return this.store.atomic(() => {
      const previous = this.previous(identity, hash)
      if (previous) return previous.result
      this.agent(id)
      if ((this.store.get(avatarKey(id))?.revision ?? null) !== expected) throw new ClusterError(409, 'avatar_changed', '头像已被修改，请刷新后重试。')
      const result = data ? { revision: createHash('sha256').update(data).digest('hex') } : null
      if (result && data) this.store.set(avatarKey(id), { ...result, data: data.toString('base64') })
      else this.store.delete(avatarKey(id))
      this.store.set(receipts(identity.actor, identity.idempotency_key), { hash, result })
      return result
    })
  }
  async save(id: string, input: unknown, identity: CommandIdentity): Promise<AvatarRef | null> {
    const body = upload.parse(input), hash = digest({ operation: 'avatar-upload', id, input })
    const previous = this.previous(identity, hash)
    if (previous) return previous.result
    this.agent(id)
    const data = Buffer.from(body.data, 'base64'), extension = extname(body.name).toLowerCase()
    if (!data.length || data.length > MAX_AVATAR_BYTES || data.toString('base64') !== body.data)
      throw new ClusterError(400, 'avatar_size', '头像不能为空或超过 4 MiB，且需要有效的图片编码。')
    const valid = extension === '.png' ? data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : ['.jpg', '.jpeg'].includes(extension) ? data[0] === 255 && data[1] === 216 && data[2] === 255
      : extension === '.webp' && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP'
    if (!valid) throw new ClusterError(400, 'avatar_type', '请上传有效的 PNG、JPEG 或 WebP 图片。')
    let thumbnail: Buffer
    try {
      const { createCanvas, loadImage } = await import('@napi-rs/canvas'), image = await loadImage(data)
      if (!image.width || !image.height || image.width * image.height > 16_000_000) throw new Error('dimensions')
      const canvas = createCanvas(AVATAR_WIDTH, AVATAR_HEIGHT), context = canvas.getContext('2d')
      const scale = Math.max(AVATAR_WIDTH / image.width, AVATAR_HEIGHT / image.height)
      context.beginPath(); context.roundRect(0, 0, AVATAR_WIDTH, AVATAR_HEIGHT, AVATAR_RADIUS); context.clip()
      context.drawImage(image, (AVATAR_WIDTH - image.width * scale) / 2, (AVATAR_HEIGHT - image.height * scale) / 2, image.width * scale, image.height * scale)
      thumbnail = canvas.toBuffer('image/png')
    } catch { throw new ClusterError(400, 'avatar_image', '图片无法解码或超过 1600 万像素，请缩小图片后重新上传。') }
    return this.change(id, body.expected_revision, identity, hash, thumbnail)
  }
  remove(id: string, input: unknown, identity: CommandIdentity): AvatarRef | null {
    const body = version.parse(input)
    return this.change(id, body.expected_revision, identity, digest({ operation: 'avatar-reset', id, input }))
  }
}
