/** User-clicked local links read only within the conversation's project or frozen execution directory. */
import { fileURLToPath } from 'node:url'
import type { Store } from '../app/store.ts'
import type { Conversation } from './conversations.ts'
import { ClusterError } from './model.ts'
import { artifactFile, localFile } from './visuals.ts'
import { observedFileDirectory } from './file-changes.ts'
import { workingFile } from './file-storage.ts'
import { FileResponse, StreamFileResponse, fileHeaders } from '../app/file-response.ts'

export function linkedFile(store: Store, scopeId: string, owner: string, source: string, reply?: string): FileResponse
export function linkedFile(store: Store, scopeId: string, owner: string, source: string, reply: string | undefined, streaming: true): StreamFileResponse
export function linkedFile(store: Store, scopeId: string, owner: string, source: string, reply?: string, streaming = false): FileResponse | StreamFileResponse {
  const chat = store.get<Conversation>('master-chat:' + scopeId)
  const task = store.cluster.groups.get(scopeId) ?? (chat?.task_id || chat?.history_task_id
    ? store.cluster.groups.get((chat.task_id ?? chat.history_task_id)!) : undefined)
  if ((!task && !chat) || task && task.owner !== owner || chat && chat.owner !== owner)
    throw new ClusterError(404, 'file_link_missing', '文件链接不属于当前对话。')
  const projectId = task?.project_id ?? chat?.project_id
  const project = projectId ? store.cluster.projects.get(projectId) : undefined
  const envelope = task?.envelope_id ? store.cluster.envelopes.get(task.envelope_id) : undefined
  if (project && (project.owner !== owner || project.deleted_at) || envelope?.environment?.kind === 'docker' || !envelope && project?.environment?.kind === 'docker')
    throw new ClusterError(403, 'file_link_scope', '当前对话不能读取此本机文件。')
  const directory = reply === undefined ? envelope?.working_directory ?? project?.working_directory ?? observedFileDirectory(store, scopeId, owner)
    : observedFileDirectory(store, scopeId, owner, reply, source)
  if (!directory) throw new ClusterError(403, 'file_link_scope', '当前对话没有可读取的项目目录。')
  try {
    let path = source
    if (/^file:/i.test(source)) {
      const url = new URL(source)
      if (url.hostname && url.hostname !== 'localhost' || url.search || url.hash) throw new Error('只支持本机文件路径。')
      path = fileURLToPath(url)
    }
    if (!path || /[\x00-\x1f\x7f]/.test(path)) throw new Error('文件路径无效。')
    if (streaming) {
      const file = workingFile(directory, path), stream = file.stream, headers = fileHeaders(file.name, file.media_type, 0, true)
      delete headers['content-length']; headers['x-agents-file-version'] = 'working-unverified'
      if (/^text\//.test(file.media_type)) headers['content-type'] = file.media_type + '; charset=utf-8'
      return new StreamFileResponse(stream, headers, () => { stream.destroy() })
    }
    const file = localFile({ id: scopeId, owner, directory }, path)
    const mediaType = /\.(?:md|markdown|py|ts|tsx|js|jsx|ps1|sh|ya?ml|log)$/i.test(file.name) ? 'text/plain' : file.mediaType
    const response = artifactFile({ id: '', scope_id: scopeId, owner, name: file.name, media_type: mediaType,
      bytes: file.data.length, sha256: '', data: file.data.toString('base64') }, true)
    if (/^(?:text\/|application\/(?:pdf|json)$)/.test(mediaType)) {
      response.headers['content-disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`
      if (mediaType !== 'application/pdf') response.headers['content-type'] = mediaType + '; charset=utf-8'
    }
    return response
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    throw new ClusterError(missing ? 404 : 403, 'file_link_unavailable', missing ? '链接指向的文件不存在或已移动。' : '文件无法读取，路径必须位于当前项目目录内，且不能包含凭据或内部配置。')
  }
}
