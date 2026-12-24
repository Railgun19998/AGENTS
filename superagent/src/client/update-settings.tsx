/** Application incremental hot-update controls and restart reconnection state. */
import { useEffect, useState } from 'react'
import type { AppUpdateStatus } from '../cluster/app-update.ts'
import { usePoll } from './api.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { Button, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

interface PendingRestart { from: string; target: string; previousAt?: string; startedAt?: string }

export function AppUpdateSettings() {
  const { call } = usePanel()
  const [restart, setRestart] = useState<PendingRestart>()
  const restartingTo = restart?.target
  const page = usePoll(() => call('GET app-update'), [], value => {
    if (restartingTo) return 1200
    return value && value.phase !== 'idle' ? 1000 : 15000
  })

  useEffect(() => {
    if (!restart || page.error) return
    const data = page.data
    const record = data?.last_update
    // The candidate can answer requests during verification and still be rolled back.
    if (data?.phase !== 'idle' || !record || record.from_version !== restart.from || record.target_version !== restart.target
      || !record.at || record.at === restart.previousAt || (restart.startedAt && !(Date.parse(record.at) >= Date.parse(restart.startedAt)))) return
    if (record.state === 'succeeded' && data.current_version === restart.target) {
      setRestart(undefined)
      globalThis.location.reload()
    } else if (record.state === 'rolled_back' || record.state === 'failed') {
      setRestart(undefined)
    }
  }, [page.data, page.error, restart])

  return <section id="app-update-settings" aria-label="应用更新" className="fc-card">
    <h3>应用更新</h3>
    <p>通过 GitHub Releases 或自定义镜像拉取增量应用补丁，校验完整性后自动停服替换并重启，完整保留本地对话数据与 <code>.env.local</code> 配置。网络请求自动沿用上方“网络代理”设置。</p>
    {page.error && !restartingTo && <Message error>{page.error.message}</Message>}
    {restartingTo && <Message>正在停止旧服务、应用补丁并重启至 ver{restartingTo}，服务恢复后页面将自动刷新…</Message>}
    {page.data
      ? <AppUpdateBody key={page.data.current_version} status={page.data} reload={page.reload} restartingTo={restartingTo}
        onRestarting={setRestart} />
      : !page.error && <Message>正在读取版本信息…</Message>}
  </section>
}

function AppUpdateBody({ status, reload, restartingTo, onRestarting }: {
  status: AppUpdateStatus
  reload: () => Promise<unknown>
  restartingTo?: string
  onRestarting: (restart: PendingRestart) => void
}) {
  const [mirrorUrl, setMirrorUrl] = useState(status.config.mirror_url)
  useEffect(() => { setMirrorUrl(status.config.mirror_url) }, [status.config.mirror_url, status.config.version])
  const [notice, setNotice] = useState('')
  const action = useMutation(reload)
  const check = status.check
  const verifying = status.last_update?.state === 'verifying' && status.current_version === status.last_update.target_version
  const busy = action.busy || status.phase !== 'idle' || !!restartingTo || verifying

  async function runCheck() {
    setNotice('')
    await action.mutate('POST app-update/check', { body: {} })
  }

  async function runApply() {
    if (!check?.patch) return
    setNotice('')
    await action.mutate('POST app-update/apply', { body: { target_version: check.latest_version } }, result => {
      onRestarting({ from: status.current_version, target: check.latest_version,
        previousAt: status.last_update?.at, startedAt: result.last_update?.at })
    })
  }

  async function saveMirror(event: React.FormEvent) {
    event.preventDefault()
    setNotice('')
    const result = await action.mutate('PUT app-update/config', { body: { mirror_url: mirrorUrl, expected_version: status.config.version } })
    if (result) setNotice('更新源配置已保存。请重新检查更新。')
  }

  const percent = status.progress?.total
    ? Math.min(100, Math.round((status.progress.downloaded / status.progress.total) * 100))
    : null

  return <>
    <p role="status">
      当前版本：<strong>ver{status.current_version}</strong>
      {' · '}更新源：{status.config.mirror_url || `GitHub (${status.repo})`}
      {check?.checked_at ? ` · 上次检查：${new Date(check.checked_at).toLocaleString('zh-CN', { hour12: false })}` : ''}
    </p>
    {!status.supported && status.unsupported_reason && <Message>{status.unsupported_reason}</Message>}
    <div className="fc-actions">
      <Button variant="outline" disabled={busy} onClick={() => { void runCheck() }}>{status.phase === 'checking' || action.busy ? '正在检查…' : '检查更新'}</Button>
      {check?.has_update && check.mode === 'patch' && check.patch && status.supported && (
        <Button variant="primary" disabled={busy} onClick={() => { void runApply() }}>
          {status.phase === 'downloading'
            ? `正在下载补丁${percent !== null ? ` (${percent}%)` : ''}…`
            : status.phase === 'applying' || restartingTo
              ? '正在重启更新…'
              : `下载并热更新至 ${check.latest_tag}（${formatBytes(check.patch.size)}）`}
        </Button>
      )}
    </div>

    {status.phase === 'downloading' && status.progress && (
      <Message>
        正在下载增量补丁：{formatBytes(status.progress.downloaded)}
        {status.progress.total ? ` / ${formatBytes(status.progress.total)}（${percent}%）` : ''}
      </Message>
    )}

    {verifying && <Message>正在验证新版本，验证完成后将显示更新结果。</Message>}
    {!restartingTo && !verifying && check && !check.has_update && (
      <Message>当前已是最新版本（线上最新：{check.latest_tag}）。</Message>
    )}

    {check?.has_update && (
      <div className="fc-form">
        <Message>
          发现新版本 <strong>{check.latest_tag}</strong>
          {check.mode === 'patch' && check.patch ? ` · 支持增量热更新（${formatBytes(check.patch.size)}）` : ' · 需要下载完整预编译包'}
          {check.notes ? <><br /><span>更新说明：{check.notes}</span></> : null}
          {check.reason ? <><br /><span>{check.reason}</span></> : null}
          <br />
          <a href={check.mode === 'full_required' && check.full?.url ? check.full.url : check.release_url} target="_blank" rel="noreferrer">
            {check.mode === 'full_required' && check.full ? `下载完整包（${check.full.file}）` : '查看 GitHub 发布页'}
          </a>
        </Message>
      </div>
    )}

    {!restartingTo && status.last_update?.state === 'succeeded' && status.last_update.target_version === status.current_version && (
      <Message>已成功热更新至 ver{status.current_version}。</Message>
    )}
    {!restartingTo && status.last_update && ['rolled_back', 'failed'].includes(status.last_update.state) && (
      <Message error>
        {status.last_update.state === 'rolled_back' ? `更新失败，已自动回滚至 ver${status.current_version}：` : '最近一次更新未完成：'}
        {status.last_update.error ?? '请核对当前版本与服务状态。'}
        {status.last_update.backup_dir && <div>备份目录：{status.last_update.backup_dir}</div>}
      </Message>
    )}
    {notice && <Message>{notice}</Message>}
    {(action.error || status.error) && <Message error>{action.error || status.error}</Message>}

    <details>
      <summary>更新源与镜像设置</summary>
      <form className="fc-form" onSubmit={event => { void saveMirror(event) }}>
        <label>
          自定义镜像目录地址（可选）
          <Input
            type="url"
            maxLength={512}
            value={mirrorUrl}
            disabled={busy}
            onChange={event => { setMirrorUrl(event.target.value); setNotice('') }}
            placeholder="留空默认使用 GitHub Releases；如 https://mirror.example/agents"
          />
        </label>
        <p className="fc-field-note">
          将 <code>update-manifest.json</code> 与对应补丁 <code>.zip</code> 放在同一静态目录即可作为国内镜像源。留空则直接从 GitHub Releases 拉取。
        </p>
        <div className="fc-actions">
          <Button variant="outline" type="submit" disabled={busy}>保存更新源</Button>
          {status.config.mirror_url && (
            <Button variant="outline" disabled={busy} onClick={() => {
              setMirrorUrl('')
              setNotice('')
              void action.mutate('PUT app-update/config', { body: { mirror_url: '', expected_version: status.config.version } })
                .then(result => { if (result) setNotice('已恢复默认 GitHub Releases 更新源。请重新检查更新。') })
            }}>恢复默认 GitHub</Button>
          )}
        </div>
      </form>
    </details>
  </>
}
