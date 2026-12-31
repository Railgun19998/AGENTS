/** Render the exact pending request. Recommendations are advisory, never decisions. */
import { useEffect, useState } from 'react'
import { taskTitle, type NativeRequest, type TaskGroupDetail } from '../cluster/model.ts'
import { READ_APPROVAL_METHOD } from '../cluster/read-approval.ts'
import { Button, Icon, Modal, StateDot } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'

type Fields = Record<string, unknown>
const fields = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
const text = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && !!v.trim())
const show = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2)
type Row = [string, unknown]

/** Translate known scope fields without dropping future permission types. */
function permissionRows(value: unknown, label: string): Row[] {
  if (value == null) return []
  const { network, fileSystem, read, write, ...other } = fields(value)
  const { read: readPaths, write: writePaths, ...fileFields } = fields(fileSystem)
  const rows: Row[] = []
  for (const [name, paths] of [['可读路径', readPaths], ['可写路径', writePaths], ['可读路径', read], ['可写路径', write]] as Row[]) {
    if (paths != null) rows.push([name, Array.isArray(paths) && paths.every(path => typeof path === 'string') ? paths.join('\n') : paths])
  }
  if (fileSystem != null && (typeof fileSystem !== 'object' || Array.isArray(fileSystem) || Object.keys(fileFields).length))
    rows.push(['文件权限', fileSystem])
  if (Object.keys(other).length || !rows.length && network == null) rows.push([label, rows.length || network != null ? other : value])
  return rows
}

function FileRead({ params }: { params: Fields }) {
  return <div className="fc-operation">
    <div className="fc-operation-file">
      <Icon name="file" size={22} />
      <div><code dir="auto">{text(params.path)}</code><span>{text(params.range)}</span></div>
      <span className="fc-operation-tag">仅本次</span>
    </div>
    <div className="fc-operation-notice" data-tone="warning">
      <Icon name="alert" size={17} /><div>{text(params.reason)}</div>
    </div>
  </div>
}

function ReviewNote({ review }: { review: Fields }) {
  const reason = text(review.reason)
  if (review.decision !== 'ask' || !reason) return null
  const risk = review.risk === 'high' ? '高风险' : review.risk === 'medium' ? '中风险'
    : review.risk === 'low' ? '低风险' : '风险待确认'
  const title = review.recommendation === 'reject' ? '审查建议拒绝，由你决定' : '请你确认是否允许'
  return <div className="fc-operation-notice" data-tone={review.risk === 'high' ? 'danger' : 'warning'}>
    <Icon name="alert" size={17} />
    <div><div className="fc-operation-verdict"><strong>{risk}</strong><span>{title}</span></div>
      <div className="fc-operation-reason">{reason}</div></div>
  </div>
}

function OperationSummary({ request: { method, params } }: { request: NativeRequest }) {
  const args = fields(params.arguments)
  const tool = text(params.tool, params.tool_name)
  const command = params.command ?? args.command ?? args.CommandLine ?? args.commandLine
  const changes = params.changes
  const paths = Array.isArray(changes) ? changes.map(c => fields(c).path).filter(Boolean) : Object.keys(fields(changes))
  const file = text(params.path, params.file_path, args.file_path, args.path, args.Path)
  const cwd = text(params.cwd, args.cwd, args.working_directory)
  const permissions = method === 'item/permissions/requestApproval'
  const edit = method === 'item/fileChange/requestApproval'
  const reason = text(params.reason, params.justification)
  const requestTitle = permissions ? '申请本轮权限' : edit ? '修改文件'
    : command != null ? '运行命令' : '调用工具'
  // Keep unrecognised shapes inspectable without requiring the user to decode the entire RPC.
  const rows: Row[] = [
    ['工作目录', cwd], ['目标文件', file], ['变更文件', paths.length ? paths.join('\n') : undefined],
    ['授权目录', params.grantRoot], ['共享 Git 目录', params.common_directory],
    ...permissionRows(params.permissions, '申请权限'), ...permissionRows(params.additionalPermissions, '附加权限'),
    ['请求位置', !file && !paths.length ? params.locations : undefined],
  ]
  if (!command && !file && !paths.length && !permissions && params.arguments != null) rows.push(['工具参数', params.arguments])
  const visible = rows.filter(([, value]) => value != null && value !== '' && !(Array.isArray(value) && !value.length))
  const extra = params.escalation === true || params.additionalPermissions != null || permissions
  return <div className="fc-operation">
    <div className="fc-operation-subject">
      <div className="fc-operation-heading">
        <strong>{requestTitle}</strong>
        {tool && <code dir="auto">{tool}</code>}
        {extra && <span className="fc-operation-tag">额外权限</span>}
      </div>
      {command != null && <code className="fc-operation-command" dir="ltr">{show(command)}</code>}
      {visible.length > 0 && <dl>{visible.map(([label, value], i) =>
        <div key={label + i}><dt>{label}</dt><dd><code dir="auto">{show(value)}</code></dd></div>)}</dl>}
      {reason && <div className="fc-operation-reason"><span>申请理由</span>{reason}</div>}
      {command == null && !visible.length && !reason && <p>请展开原始参数核对本次请求。</p>}
      {permissions && <p>允许后，所列权限在当前轮次内有效。</p>}
    </div>
    <ReviewNote review={fields(params.review)} />
    <details className="fc-operation-details">
      <summary>查看原始参数</summary>
      <code>{method}</code>
      <pre>{JSON.stringify(params, null, 2)}</pre>
    </details>
  </div>
}

/** Task detail keeps the inline controls. The group chat uses one dialog and one action row. */
export function OperationCard({ request, detail, changed, onBusyChange, dialog, blocked }: {
  request: NativeRequest; detail: TaskGroupDetail; changed: () => Promise<unknown>
  onBusyChange?: (busy: boolean) => void; dialog?: { title: string; close: () => void }; blocked?: string
}) {
  const action = useMutation(changed)
  const [answer, setAnswer] = useState<'approve' | 'reject'>()
  useEffect(() => { onBusyChange?.(action.busy) }, [action.busy, onBusyChange])
  const disabled = action.busy || !!blocked
  const respond = (decision: 'approve' | 'reject') => {
    if (disabled) return
    setAnswer(decision)
    void action.mutate('POST task-groups/:id/native-requests/:request/respond', {
      id: detail.task.id, request: request.id, body: { expected_version: detail.task.version, decision } })
  }
  const read = request.method === READ_APPROVAL_METHOD
  const allow = read ? '允许本次读取' : request.method === 'item/permissions/requestApproval' ? '授予本轮权限' : '允许本次操作'
  const content = <>
    {blocked && <Message error>{blocked}</Message>}
    {read ? <FileRead params={request.params} /> : <OperationSummary request={request} />}
    {action.error && <Message error>{action.error}</Message>}
  </>
  const actions = <>
    <Button variant="outline" className="fc-operation-reject" disabled={disabled}
      aria-busy={action.busy && answer === 'reject'} icon={action.busy && answer === 'reject' ? <StateDot state="ongoing" /> : undefined}
      onClick={() => respond('reject')}>拒绝</Button>
    {dialog && <Button variant="outline" disabled={action.busy} onClick={dialog.close}>稍后处理</Button>}
    <Button variant="primary" disabled={disabled} aria-busy={action.busy && answer === 'approve'}
      icon={action.busy && answer === 'approve' ? <StateDot state="ongoing" /> : undefined}
      onClick={() => respond('approve')}>{allow}</Button>
  </>
  if (!dialog) return <section className="fc-card"><h3>{read ? '文件读取需要确认' : '操作权限确认'}</h3>
    {content}<div className="fc-actions">{actions}</div></section>
  return <Modal open className="fc-dialog fc-decision-dialog" title={dialog.title} titleIcon={<Icon name="shield" size={20} />}
    closeLabel="稍后处理" closeDisabled={action.busy} onClose={dialog.close} footer={actions}>
    <p className="fc-decision-context">{taskTitle(detail.task)} · 任务版本 {detail.task.version}</p>
    {content}
  </Modal>
}
