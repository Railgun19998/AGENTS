import { useEffect, useRef, useState } from 'react'
import { messageAttachmentIds as attachmentIds, type AttachmentRef } from '../cluster/attachment-model.ts'
import { Modal } from './controls.tsx'

export { attachmentIds }
export type ImageFile = Pick<AttachmentRef, 'id' | 'name'>
export const imageName = (name: string) => /\.(?:png|jpe?g|gif|webp)$/i.test(name)

// Resolve by upload ID, never by the clipboard's (often identical) file names.
export function imageIndex(files: ImageFile[] = []) {
  return new Map(files.filter(file => imageName(file.name)).map(({ id, name }) => [id, { id, name }]))
}
export function messageImages(message: Parameters<typeof attachmentIds>[0], index: ReadonlyMap<string, ImageFile>) {
  if (!index.size) return
  const images = attachmentIds(message).flatMap(id => index.get(id) ?? [])
  return images.length ? images : undefined
}

export function DraftThumbnail({ file, saved }: { file: File; saved?: ImageFile }) {
  const [url, setUrl] = useState<string>()
  const image = imageName(file.name)
  useEffect(() => {
    if (!image || !file.size || !URL.createObjectURL) return
    const source = URL.createObjectURL(file)
    setUrl(source)
    return () => URL.revokeObjectURL(source)
  }, [file, image])
  if (!image || !file.size) return null
  return url ? <AttachmentThumbnail name={file.name} local={url} />
    : saved ? <AttachmentThumbnail name={file.name} id={saved.id} /> : null
}

// stableRead allows four simultaneous streams. Leave one free for opening an original.
const waiting = new Set<() => void>()
let reading = 0
function nextThumbnail() {
  if (reading < 3) waiting.values().next().value?.()
}
function ThumbnailImage({ src, name, fail }: { src: string; name: string; fail: () => void }) {
  const placeholder = useRef<HTMLSpanElement>(null), release = useRef<() => void>()
  const [ready, setReady] = useState(src.startsWith('blob:') || typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!placeholder.current) return
    let observing = true
    const start = () => {
      waiting.delete(start)
      reading++
      release.current = () => { release.current = undefined; reading--; nextThumbnail() }
      setReady(true)
    }
    const observer = new IntersectionObserver(entries => {
      if (!observing || !entries.some(entry => entry.isIntersecting)) return
      observing = false
      observer.disconnect()
      waiting.add(start)
      nextThumbnail()
    }, { rootMargin: '240px' })
    observer.observe(placeholder.current)
    return () => { observing = false; observer.disconnect(); waiting.delete(start); release.current?.() }
  }, [])
  return ready ? <img src={src} alt={name} decoding="async" onLoad={() => release.current?.()} onError={fail} />
    : <span ref={placeholder}>加载中…</span>
}

type ThumbnailProps = { name: string; position?: string } & ({ id: string; local?: never } | { local: string; id?: never })
export function AttachmentThumbnail({ name, id, local, position }: ThumbnailProps) {
  const [open, setOpen] = useState(false), [zoom, setZoom] = useState(false), [failed, setFailed] = useState(false)
  const src = local ?? `/orchestrator/api/attachments/${encodeURIComponent(id)}/preview`
  const label = position ? `${name}（${position}）` : name
  const close = () => { setOpen(false); setZoom(false) }
  return <>
    <button type="button" className="fc-attachment-thumb" title={label}
      aria-label={(failed ? '重试预览 ' : '查看大图 ') + label} aria-haspopup="dialog"
      onClick={() => failed ? setFailed(false) : setOpen(true)}>
      {failed ? <span>{name}<br />重试预览</span>
        : <ThumbnailImage key={src} src={src} name={name} fail={() => setFailed(true)} />}
    </button>
    {open && <Modal open onClose={close} title={label} closeLabel="关闭图片预览" className="fc-dialog fc-image-dialog">
      <button type="button" className="fc-image-view" aria-label={zoom ? '适应窗口' : '查看原始大小'} aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        <img src={src} alt={name} onError={() => { close(); setFailed(true) }} />
      </button>
    </Modal>}
  </>
}

export function AttachmentImages({ images }: { images?: ImageFile[] }) {
  if (!images?.length) return null
  return <div className="fc-attachment-images">{images.map((image, index) =>
    <AttachmentThumbnail key={image.id} id={image.id} name={image.name}
      position={images.length > 1 ? `${index + 1}/${images.length}` : undefined} />)}</div>
}
