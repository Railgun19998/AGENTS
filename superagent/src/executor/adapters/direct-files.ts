/** A command grant can cover existing directories only. Keep the original
 * authorization for versioned file tools, never infer a file's parent. */
import { lstatSync } from 'node:fs'
import { z } from 'zod'
import { projectFileScope } from '../../cluster/file-handoff.ts'
import { isWithin, normalizeFilePath } from '../../cluster/file-storage.ts'
import { fileVersion, readRange } from './file-read-tools.ts'
import type { HostTools, NativeSession } from './native-session.ts'
import { ToolResources } from './resource-tools.ts'

const file = z.object({ file_path: z.string().min(1).max(2048) }).strict()
const text = z.string().max(500000)
const tools = [
  { name: 'agents_read_text', description: '读取项目内 UTF-8 文件并记录版本。相对路径，按返回的 next_byte_offset 续读。',
    schema: file.extend({ byte_offset: z.number().int().nonnegative().optional() }) },
  { name: 'agents_write_text', description: '创建授权文件或替换全文。替换已有文件前先调用 agents_read_text。',
    schema: file.extend({ content: text }) },
  { name: 'agents_edit_text', description: '先用 agents_read_text 读取版本，再精确替换授权文件内的文本。',
    schema: file.extend({ old_string: text.min(1), new_string: text, replace_all: z.boolean().optional() }) },
]
const definitions = tools.map(({ name, description, schema }) => ({ name, description, parameters: z.toJSONSchema(schema) }))
const bindings = new WeakMap<NativeSession, HostTools>()
export function directFileTools(session: NativeSession) {
  return !!session.host_tools && bindings.get(session) === session.host_tools
}
export const directFileInstructions = '原生工具只读。请用 agents_read_text 读取项目相对路径，再用 agents_edit_text 或 agents_write_text 修改获准文件。写入在原项目立即生效。'
export const mixedFileInstructions = '原生命令只能写入本轮已批准的目录和专用临时目录。单独批准的文件和待创建路径请用 agents_read_text、agents_edit_text、agents_write_text，按项目根目录解析相对路径。'

export function bindDirectFiles(session: NativeSession, signal: AbortSignal, agent: 'Codex' | 'AGY'): NativeSession {
  if (!session.direct_workspace || session.read_only || session.peer_answer) return session
  const { resourcePaths: paths, resource, directory, assertWork, host_tools: prior, permission_mode, network_access } = session
  if (session.isolated_workspace || !resource || !assertWork || session.resourceBoundary !== 'workspace' ||
      session.environment?.kind === 'docker' || session.purpose || session.investigation_tools || !paths?.length ||
      session.formal_worker && prior) throw new Error(agent + ' 项目原目录或可写范围授权无效，未启动。')
  const grants = paths.map(path => projectFileScope(directory, path))
  const directories = paths.filter((_, i) => lstatSync(grants[i]!, { throwIfNoEntry: false })?.isDirectory())
  if (directories.length === paths.length && (agent === 'Codex' || paths.length === 1) &&
      !(agent === 'Codex' && session.resumed_thread && session.continue_direct_files)) return session
  const resources = new ToolResources(directory)
  const active = () => {
    signal.throwIfAborted()
    assertWork()
    if (session.resource !== resource || session.directory !== directory || session.assertWork !== assertWork ||
        !session.direct_workspace || session.read_only || session.resourceBoundary !== 'workspace' ||
        session.permission_mode !== permission_mode || session.network_access !== network_access ||
        session.peer_answer || session.purpose || session.resourcePaths?.length !== grants.length ||
        session.resourcePaths.some((path, i) => projectFileScope(directory, path) !== grants[i]))
      throw new Error('本次文件操作授权已失效。')
  }
  const host: HostTools = {
    identity: JSON.stringify(['direct-files', grants, prior?.identity]),
    definitions: [...prior?.definitions ?? [], ...definitions],
    async execute(name, input, id, thread) {
      active()
      const tool = tools.find(t => t.name === name)
      if (!tool && prior) return prior.execute(name, input, id, thread)
      const parsed = tool?.schema.safeParse(input)
      if (!parsed?.success) return { error: 'invalid_file_request' }
      const args = parsed.data
      const kind = 'content' in args ? 'write' : 'old_string' in args ? 'edit' : 'read'
      try {
        const path = normalizeFilePath(args.file_path)
        const target = projectFileScope(directory, path)
        if (kind !== 'read' && !grants.some(root => isWithin(root, target))) return { error: 'resource_scope' }
        const decision = await session.request(kind === 'read' ? 'item/commandExecution/requestApproval' : 'item/fileChange/requestApproval',
          { tool: kind, kind: kind === 'read' ? 'read' : 'edit', arguments: { ...args }, cwd: directory, harnessTool: true }, signal) as { decision?: string } | undefined
        active()
        if (decision?.decision !== 'accept') return { error: 'permission_denied' }
        if (projectFileScope(directory, path) !== target) return { error: 'project_version_changed' }
        // Formal Codex calls already emit paired native items. The dispatcher's
        // tool.approval carries the file hint without inventing a second call ID.
        if (agent !== 'Codex' || !session.formal_worker)
          session.event('tool.call', { tool: kind, arguments: { file_path: path } })
        if (kind === 'read') {
          const { PlanningProbe } = await import('../../cluster/planning-probe.ts')
          const probe = new PlanningProbe(directory, active, signal, [], undefined, session.file_permission_mode ?? permission_mode)
          const result = await resources.read(session, path, async () => {
            const version = fileVersion(probe.apiText(target).stat)
            const value = await readRange(target, { version, byte_offset: 'byte_offset' in args ? args.byte_offset : 0 }, signal)
            if (fileVersion(probe.apiText(target).stat) !== version) throw new Error('project_version_changed')
            return { isError: false, value }
          })
          active()
          return { path, ...result.value }
        }
        const result = await resources.mutate(session, id, kind, { ...args, file_path: path }, active)
        active()
        return { path, bytes: result.bytes, replacements: result.replacements }
      } catch (error) {
        active()
        const code = error instanceof Error && /^project_version_(?:changed|required)/.exec(error.message)?.[0]
        return { error: code || 'file_operation_failed' }
      }
    },
  }
  const writable = agent === 'Codex' && directories.length > 0
  const transport: NativeSession = { ...session, host_tools: host, assertWork: active, read_only: !writable,
    ...(writable && { resourcePaths: directories }),
    permission_mode: !writable && session.permission_mode === 'full' ? 'ask' : session.permission_mode }
  bindings.set(transport, host)
  return transport
}
