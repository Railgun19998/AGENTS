/** Avatar edits save independently, without modifying runtime configuration or profile versions. */
import { useRef, useState } from 'react'
import { MAX_AVATAR_BYTES } from '../cluster/avatar-model.ts'
import { AgentAvatar, useAgentAvatars } from './agent-avatar.tsx'
import { Button } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'

const read = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onerror = () => reject(new Error('无法读取图片，请重新选择。'))
  reader.onload = () => { const url = String(reader.result); resolve(url.slice(url.indexOf(',') + 1)) }
  reader.readAsDataURL(file)
})
export function AgentAvatarEditor({ id, name }: { id?: string; name: string }) {
  const { items, reload } = useAgentAvatars(), action = useMutation(reload)
  const input = useRef<HTMLInputElement>(null), locked = useRef(false)
  const [reading, setReading] = useState(false), [notice, setNotice] = useState(''), [error, setError] = useState('')
  const busy = reading || action.busy
  async function upload(file: File) {
    if (!id || locked.current) return
    setError(''); setNotice('')
    if (!file.size || file.size > MAX_AVATAR_BYTES) { setError('头像不能为空或超过 4 MiB。'); return }
    if (!/\.(png|jpe?g|webp)$/i.test(file.name)) { setError('请选择 PNG、JPEG 或 WebP 图片。'); return }
    locked.current = true; setReading(true)
    try {
      const data = await read(file)
      const result = await action.mutate('PUT agent-profiles/:id/avatar', { id, body: { name: file.name, data, expected_revision: items[id]?.revision ?? null } })
      if (result !== undefined) setNotice('头像已保存。')
    } catch (failure) { setError(failure instanceof Error ? failure.message : '头像上传失败。') }
    finally { locked.current = false; setReading(false) }
  }
  return <div className="fc-avatar-editor" role="group" aria-label="Agent 头像">
    <AgentAvatar agentId={id} name={name} size="preview" />
    <div><strong>头像</strong><p className="fc-field-note">{id ? '上传后立即保存，自动居中裁成圆角正方形。支持 PNG、JPEG、WebP，最大 4 MiB。' : '创建 Agent 后可上传头像，默认使用名称首字。'}</p>
      <input ref={input} type="file" hidden accept=".png,.jpg,.jpeg,.webp" aria-label="选择头像图片" disabled={!id || busy}
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void upload(file) }} />
      <div className="fc-actions"><Button variant="outline" disabled={!id || busy} onClick={() => input.current?.click()}>{busy ? '正在保存…' : '上传图片'}</Button>
        <Button variant="outline" disabled={!id || busy || !items[id]} onClick={() => {
          if (!id) return
          setError(''); setNotice('')
          void action.mutate('DELETE agent-profiles/:id/avatar', { id, body: { expected_revision: items[id]?.revision ?? null } }).then(result => {
            if (result !== undefined) setNotice('已恢复默认头像。')
          })
        }}>恢复默认</Button></div>
      {notice && <Message>{notice}</Message>}{(error || action.error) && <Message error>{error || action.error}</Message>}
    </div>
  </div>
}
