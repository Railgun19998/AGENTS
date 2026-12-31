/** Approval policy for one tool request. Roots come from the active host grant,
 * never from the request's cwd or a model-supplied scope description. */
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonical, isWithin } from './file-storage.ts'
import type { PermissionMode } from './workflow-permissions.ts'

/** The only owner policy. Runtime eligibility and resource leases are checked before this step.
 * An operation that cannot be granted automatically must wait for its owner. */
export function approvalDecision(mode: PermissionMode | undefined, scope: 'project' | 'external' | 'unknown' | 'network'): 'approve' | 'ask' {
  return scope === 'network' || mode === 'full' || mode === 'auto' && scope === 'project' ? 'approve' : 'ask'
}

type Fields = Record<string, unknown>
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v)
const known = (v: Fields, names: string[]) => Object.keys(v).every(key => v[key] == null || names.includes(key))
const fileKeys = ['file', 'path', 'Path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'source', 'destination',
  'target', 'source_path', 'destination_path', 'new_path', 'old_path', 'blocked_path', 'output_path', 'notebook_path',
  'move_path', 'movePath', 'newPath', 'oldPath', 'DirectoryPath', 'SearchPath', 'AbsolutePaths', 'paths', 'files']
const workDirs = ['cwd', 'Cwd', 'workdir', 'working_directory']
const commands = ['command', 'commandLine', 'CommandLine']
const networkTools = /^(?:websearch|webfetch|searchweb|readurlcontent|readurl|fetchurl)$/i
const metadata = ['tool', 'tool_name', 'arguments', 'kind', 'reason', 'justification', 'harnessTool', 'guarded_read', 'locations',
  'native_request_id', 'threadId', 'turnId', 'itemId', 'approvalId', 'availableDecisions', 'networkApprovalContext', 'commandActions']
const acceptsOnce = (params: Fields) => params.availableDecisions == null ||
  Array.isArray(params.availableDecisions) && params.availableDecisions.includes('accept')

/** A composite command or an output path always needs its own scope decision. */
export function networkOnly(method: string, params: Fields): boolean {
  if (method === 'item/permissions/requestApproval') {
    const p = params.permissions
    return known(params, ['permissions', 'threadId', 'turnId', 'itemId', 'reason', 'native_request_id']) &&
      object(p) && known(p, ['network']) && (p.network === true ||
      object(p.network) && known(p.network, ['enabled']) && p.network.enabled === true) && !params.additionalPermissions
  }
  if (method !== 'item/commandExecution/requestApproval' || !acceptsOnce(params) ||
      !known(params, [...metadata, 'cwd'])) return false
  if (params.locations != null && (!Array.isArray(params.locations) || params.locations.length) ||
      params.commandActions != null && (!Array.isArray(params.commandActions) || params.commandActions.length)) return false
  const args = params.arguments ?? {}
  if (!object(args)) return false
  const context = params.networkApprovalContext
  if (object(context) && !Object.keys(args).length && !params.tool && !params.tool_name)
    return known(context, ['host', 'protocol', 'port']) && typeof context.host === 'string' && !!context.host.trim()
  const tools = [params.tool, params.tool_name].filter(tool => tool != null)
  return !!tools.length && tools.every(tool => typeof tool === 'string' && networkTools.test(tool.replace(/[-_ ]/g, ''))) &&
    [args.url, args.Url, args.URL].every(url => url == null || typeof url === 'string' && /^https?:\/\//i.test(url)) &&
    known(args, ['url', 'Url', 'URL', 'query', 'Query', 'prompt', 'allowed_domains', 'blocked_domains', 'toolSummary',
      'domain', 'num_results', 'max_results', 'domains', 'title'])
}

// Check the nearest existing parent for a new output as well as each existing component.
function inside(root: string, cwd: string, raw: unknown, directory = false): string | undefined {
  // A command running below the project can address a sibling via ../.
  // Walk leading parents only, never normalize away a link-bearing component.
  if (typeof raw === 'string' && /^\.\.(?:[\\/]|$)/.test(raw)) {
    const parent = resolve(cwd, '..')
    const rest = raw.slice(3) || '.'
    if (!isWithin(root, parent) || isAbsolute(rest) || process.platform !== 'win32' && raw.includes('\\')) return
    return inside(root, parent, rest, directory)
  }
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() !== raw ||
      /[\x00-\x1f\x7f<>|?*"$%\x60\u202a-\u202e\u2066-\u2069]|^(?:~|[\\/]{2}|[a-z]:(?![\\/]))/i.test(raw) ||
      raw.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
      raw.split(/[\\/]/).some(part => part !== '.' && (/[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))) return
  if (process.platform !== 'win32' && /\\|^[A-Za-z]:/.test(raw)) return
  const path = resolve(cwd, raw)
  if (!isWithin(root, path)) return
  let current = root
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = resolve(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return directory ? undefined : path
    if (stat.isSymbolicLink() || canonical(realpathSync.native(current)) !== canonical(current)) return
    if (!stat.isDirectory() && (directory || current !== path || !stat.isFile() || stat.nlink !== 1)) return
  }
  return path
}

/** Interpret only literal operands of simple file commands. A working directory
 * alone says nothing about the files opened by a program, script or pipeline. */
function commandFiles(command: unknown): string[] | undefined {
  if (typeof command !== 'string' || command.length > 32768 ||
      /[\x00-\x1f\x7f\u2018-\u201f\u2028-\u202e|;&<>(){}$\x60%!*?#]/u.test(command)) return
  const line = command.trim(), words: string[] = []
  const token = / *(?:'([^']+)'|"([^"]+)"|([^ "'\s]+))(?= |$)/uy
  while (token.lastIndex < line.length) {
    const item = token.exec(line)
    if (!item) return
    words.push(item[1] ?? item[2] ?? item[3]!)
  }
  const op = words.shift()?.toLowerCase()
  if (!op) return
  if (/^(?:get-location|pwd)$/.test(op) && !words.length) return []
  if (/^(?:write-output|echo)$/.test(op) && words.every(v => /^[\p{L}\p{N}_ .-]+$/u.test(v))) return []
  const paths: string[] = []
  if (/^(?:cat|ls|cp|mv|mkdir|touch|rm)$/.test(op)) {
    for (const word of words) {
      if (/^-(?:[afrip]+|-)$/.test(word)) continue
      if (word.startsWith('-') || word.includes('\\')) return
      paths.push(word)
    }
    return paths.length || op === 'ls' ? paths : undefined
  }
  if (!/^(?:get-content|get-item|get-childitem|get-filehash|test-path|set-content|add-content|remove-item|new-item|copy-item|move-item|rename-item|invoke-webrequest|invoke-restmethod)$/.test(op)) return
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (word.includes(',') || /[[\]]/.test(word)) return
    if (/^-(?:force|name|raw|file|directory|append|usebasicparsing|nonewline)$/i.test(word)) continue
    if (/^-(?:encoding|totalcount|tail|algorithm|itemtype|value|uri)$/i.test(word)) {
      const arg = words[++i]
      if (!arg || arg.startsWith('-') || word.toLowerCase() === '-itemtype' && !/^(file|directory)$/i.test(arg) ||
          word.toLowerCase() === '-uri' && !/^https?:\/\//i.test(arg)) return
      continue
    }
    if (/^-(?:path|literalpath|destination|newname|outfile|infile)$/i.test(word)) {
      const arg = words[++i]
      if (!arg || arg.startsWith('-') || /[,[\]]/.test(arg)) return
      paths.push(arg)
    } else if (word.startsWith('-')) return
    else if (!(/^invoke-/.test(op) && /^https?:\/\//i.test(word))) paths.push(word)
  }
  return paths.length || op === 'get-childitem' || /^invoke-/.test(op) ? paths : undefined
}

export function projectOperation(root: string | undefined, method: string, params: Fields): boolean {
  if (method === 'item/permissions/requestApproval') {
    const p = params.permissions
    if (!object(p) || !known(p, ['network', 'fileSystem']) || !object(p.fileSystem) ||
        !known(p.fileSystem, ['read', 'write']) || !known(params, ['threadId', 'turnId', 'itemId', 'native_request_id',
          'reason', 'permissions', 'escalation', 'tool', 'harnessTool', 'guarded_roots', 'kind']) ||
        p.network != null && !networkOnly(method, { permissions: { network: p.network } })) return false
    // Turn grants have no independent cwd. Never resolve relative roots on a model's behalf.
    const paths: string[] = []
    for (const list of [p.fileSystem.read, p.fileSystem.write]) {
      if (list == null) continue
      if (!Array.isArray(list) || !list.every(v => typeof v === 'string' && isAbsolute(v))) return false
      paths.push(...list)
    }
    return !!paths.length && projectOperation(root, 'item/fileChange/requestApproval', { paths })
  }
  const codex = params.harnessTool === true && typeof params.native_request_id === 'string' &&
    (method === 'item/fileChange/requestApproval' && params.tool === 'codex_file_change' ||
     method === 'item/commandExecution/requestApproval' && params.tool === 'codex_command')
  if (!root || !isAbsolute(root) || params.escalation && !codex || !acceptsOnce(params) ||
      !known(params, [...metadata, ...fileKeys, ...commands, ...workDirs, 'changes', 'escalation']) ||
      !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) return false
  try {
    const base = realpathSync.native(root)
    if (canonical(root) !== canonical(base) || !lstatSync(base).isDirectory()) return false
    const args = params.arguments ?? {}
    if (!object(args)) return false
    const tool = String(params.tool ?? params.tool_name ?? '').toLowerCase()
    const shellWorkdir = method === 'item/commandExecution/requestApproval' && params.harnessTool === true &&
      (tool === 'pwsh' || tool === 'bash') && typeof args.workdir === 'string'
    let directory: string | undefined
    for (const group of [params, args]) for (const key of workDirs) {
      if (group[key] == null) continue
      const dir = inside(base, base, group[key], true)
      // Harness cwd is the root. The shell resolves operands in its workdir.
      if (shellWorkdir && group === params && key === 'cwd' && dir && canonical(dir) === canonical(base)) continue
      if (!dir || directory && canonical(dir) !== canonical(directory)) return false
      directory = dir
    }
    const cwd = directory ?? base
    const paths: unknown[] = []
    for (const group of [params, args]) for (const key of fileKeys) {
      const target = group[key]
      if (Array.isArray(target)) paths.push(...target)
      else if (target != null) paths.push(target)
    }
    if (params.locations != null) {
      if (!Array.isArray(params.locations)) return false
      for (const item of params.locations) paths.push(object(item) && known(item, ['path', 'line']) ? item.path : undefined)
    }
    if (params.commandActions != null) {
      if (!Array.isArray(params.commandActions)) return false
      for (const action of params.commandActions) {
        if (!object(action) || !known(action, ['type', 'command', 'path', 'name', 'query'])) return false
        if (action.path != null) paths.push(action.path)
      }
    }
    if (params.changes != null) {
      const changes = params.changes
      if (!Array.isArray(changes) && !object(changes)) return false
      for (const [key, change] of Object.entries(changes)) {
        if (!object(change) || !known(change, ['path', 'type', 'kind', 'diff', 'content', 'move_path', 'movePath'])) return false
        if (!Array.isArray(changes)) paths.push(key)
        if (Array.isArray(changes) || change.path != null) paths.push(change.path)
        if (object(change.kind) && !known(change.kind, ['type', 'move_path', 'movePath'])) return false
        for (const item of [change, change.kind]) if (object(item)) {
          if (item.move_path != null) paths.push(item.move_path)
          if (item.movePath != null) paths.push(item.movePath)
        }
      }
    }
    if (params.guarded_read === true && params.harnessTool === true && (tool === 'grep' || tool === 'glob')) {
      if (!paths.length) paths.push(cwd)
      if (tool === 'glob' && (typeof args.pattern !== 'string' || /(?:^|[\\/])\.\.(?:[\\/]|$)|^[~/\\]|:/.test(args.pattern))) return false
    }
    const lines = [params, args].flatMap(row => commands.map(k => row[k]).filter(v => v != null))
    if (lines.length) {
      if (lines.length !== 1) return false
      const files = commandFiles(lines[0])
      if (!files) return false
      paths.push(...files)
    } else if (!paths.length || !(method === 'item/fileChange/requestApproval' && (!tool || codex) ||
        /^(read|read_file|edit|edit_file|write|write_file|write_to_file|replace_file_content|multiedit|notebookedit|delete_file|move_file|copy_file|grep|glob|list_dir|view_file)$/.test(tool))) return false
    if (!known(args, [...fileKeys, ...workDirs, ...commands, 'content', 'old_string', 'new_string', 'replace_all', 'edits',
      'StartLine', 'EndLine', 'ByteOffset', 'offset', 'limit', 'pages', 'pattern', 'query', 'toolSummary', 'TargetContent',
      'output_mode', 'type', 'head_limit', 'context', 'multiline', '-i', '-n', '-A', '-B', '-C',
      'ReplacementContent', 'CodeContent', 'Overwrite', 'IsArtifact', 'Description', 'AllowMultiple', 'WaitMsBeforeAsync',
      'SafeToAutoRun', 'timeout', 'timeout_ms', 'timeoutMs', 'description', 'run_in_background', 'justification'])) return false
    return paths.every(path => !!inside(base, cwd, path))
  } catch { return false }
}

/** Only native operations reach this point. Questions, workflow approvals and
 * unavailable tools cannot be converted to approvals by the selected mode. */
export function scopeReview(root: string | undefined, method: string, params: Fields, mode: PermissionMode = 'auto', online = true) {
  const network = online && networkOnly(method, params)
  const scope = network ? 'network' : mode === 'auto' && projectOperation(root, method, params) ? 'project' : 'unknown'
  const decision = approvalDecision(mode, scope)
  return { decision, scope, risk: scope === 'project' ? 'low' : 'unknown',
    reason: network ? '联网默认允许。' : mode === 'full' ? '已按完全访问权限批准。'
      : scope === 'project' ? '当前项目范围内的操作，已按目录规则批准。'
      : mode === 'auto' ? '涉及项目外文件、额外权限或无法确认全部文件位置，请你决定。' : '请你决定是否允许本次操作。' }
}

export function nativeApproval(method: string, params: Fields, approved: boolean) {
  return method === 'item/permissions/requestApproval'
    ? { permissions: approved ? params.permissions ?? {} : {}, scope: 'turn' }
    : { decision: approved ? 'accept' : 'decline' }
}
