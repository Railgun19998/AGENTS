/** Application update controls and restart reconnection state. */
import { useEffect, useRef, useState } from 'react'
import type { AppUpdateStatus, LastUpdateRecord } from '../cluster/app-update.ts'
import { usePoll } from './api.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { Button, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

const RESTART_KEY = 'agents:pending-update'
const restartTimeout = (mode?: LastUpdateRecord['mode']) => (mode === 'full' ? 10 : 5) * 60_000
interface PendingRestart {
  from: string
  target: string
  mode?: LastUpdateRecord['mode']
  previousAt?: string
  startedAt?: string
  runId?: string
  deadline: number
  timedOut?: boolean
}

function restoreRestart(): PendingRestart | undefined {
  try {
    const saved: PendingRestart | null = JSON.parse(sessionStorage.getItem(RESTART_KEY) ?? 'null')
    if (saved && typeof saved.from === 'string' && typeof saved.target === 'string'
      && Number.isFinite(saved.deadline) && saved.deadline <= Date.now() + restartTimeout(saved.mode)) return saved
  } catch { /* Storage can be disabled. The host record also allows recovery. */ }
}

function matchesRestart(record: LastUpdateRecord, restart: PendingRestart) {
  return record.from_version === restart.from && record.target_version === restart.target
    && (!restart.runId || record.run_id === restart.runId)
    && !!record.at && record.at !== restart.previousAt
    && (!restart.startedAt || Date.parse(record.at) >= Date.parse(restart.startedAt))
}

// The workbench remains mounted when the settings page is replaced.
export function useAppUpdate(settingsVisible: boolean) {
  const { call } = usePanel()
  const [restart, setRestart] = useState(restoreRestart)
  const [requestingInstall, setRequestingInstall] = useState(false)
  const unconfirmed = useRef<PendingRestart>()
  const [checkAttempt, setCheckAttempt] = useState<{ previousAt?: string; failed?: boolean }>()
  const waiting = restart?.timedOut ? undefined : restart
  const page = usePoll(async () => {
    const signal = AbortSignal.timeout(10_000)
    try { return await call('GET app-update', { signal }) }
    catch (error) {
      if (signal.aborted) throw new Error('读取更新状态超时，请检查服务是否正在运行。')
      throw error
    }
  }, [settingsVisible, !!waiting, requestingInstall], value => {
    if (waiting) return 1200
    if (requestingInstall || (value && value.phase !== 'idle' && !restart?.timedOut)) return 1000
    return settingsVisible ? 15000 : 60000
  })
  const action = useMutation(page.reload)
  const status = page.data
  const checking = status?.phase === 'checking' || (!!checkAttempt && !checkAttempt.failed)
  const check = page.error || status?.error || checking || restart
    || (checkAttempt && status?.check?.checked_at === checkAttempt.previousAt) ? undefined : status?.check
  const asset = status?.supported && check?.has_update
    ? check.mode === 'full' ? check.full : check.mode === 'patch' ? check.patch : undefined
    : undefined

  useEffect(() => {
    // A later successful background check supersedes a failed manual check.
    if (checkAttempt?.failed && check) {
      action.clearError()
      setCheckAttempt(undefined)
    }
  }, [check, checkAttempt])

  function track(next?: PendingRestart) {
    unconfirmed.current = undefined
    // Clear before reloading to prevent a completed restart from triggering another reload.
    try {
      if (next && !next.timedOut) sessionStorage.setItem(RESTART_KEY, JSON.stringify(next))
      else sessionStorage.removeItem(RESTART_KEY)
    } catch { /* Tracking in memory still works. */ }
    setRestart(next)
  }

  useEffect(() => {
    if (!restart || restart.timedOut) return
    const timer = setTimeout(() => track({ ...restart, timedOut: true }), Math.max(0, restart.deadline - Date.now()))
    return () => clearTimeout(timer)
  }, [restart])

  useEffect(() => {
    const record = status?.last_update
    if (page.error || !status || !record) return
    if (!restart) {
      // The old service might close the connection before its apply response arrives.
      // The next available poll can already be the terminal record.
      const attempt = unconfirmed.current
      if (attempt && attempt.deadline > Date.now() && matchesRestart(record, attempt)) {
        action.clearError()
        track({ ...attempt, runId: record.run_id })
        return
      }
      // A page opened during an update can recover directly from the host.
      if (!['applying', 'stopping', 'installing', 'verifying'].includes(record.state)
        || ![record.from_version, record.target_version].includes(status.current_version)) return
      const at = Date.parse(record.at)
      const deadline = Number.isFinite(at) ? Math.min(Date.now(), at) + restartTimeout(record.mode) : 0
      track({ from: record.from_version, target: record.target_version, mode: record.mode, startedAt: record.at,
        runId: record.run_id, deadline, timedOut: deadline <= Date.now() })
      return
    }
    // The candidate can answer requests during verification and still be rolled back.
    if (status.phase !== 'idle' || !matchesRestart(record, restart)) return
    if (record.state === 'succeeded' && status.current_version === restart.target) {
      track()
      globalThis.location.reload()
    } else if (record.state === 'rolled_back' || record.state === 'failed') {
      track()
    }
  }, [status, page.error, restart])

  async function runCheck() {
    unconfirmed.current = undefined
    if (restart?.timedOut) track()
    const previousAt = status?.check?.checked_at
    setCheckAttempt({ previousAt })
    if (await action.mutate('POST app-update/check', { body: {} })) setCheckAttempt(undefined)
    else {
      setCheckAttempt({ previousAt, failed: true })
      await page.reload()
    }
  }

  async function runApply() {
    if (!status || !check || !asset || (check.mode !== 'patch' && check.mode !== 'full')) return
    const mode = check.mode
    const attempt = { from: status.current_version, target: check.latest_version, mode, previousAt: status.last_update?.at }
    const body = { target_version: check.latest_version, ...(mode === 'full' ? { mode } : {}) }
    setRequestingInstall(true)
    const result = await action.mutate('POST app-update/apply', { body }, response => {
      track({ ...attempt, startedAt: response.last_update?.at, runId: response.last_update?.run_id,
        deadline: Date.now() + restartTimeout(mode) })
    })
    setRequestingInstall(false)
    if (!result) {
      unconfirmed.current = { ...attempt, deadline: Date.now() + restartTimeout(mode) }
      await page.reload()
    }
  }

  return { page, action, check, asset, checking, restart, waiting, runCheck, runApply }
}

type UpdateController = ReturnType<typeof useAppUpdate>
export function AppUpdateSettings() {
  return <AppUpdateSection update={useAppUpdate(true)} />
}

export function AppUpdateSection({ update }: { update: UpdateController }) {
  const { page, restart, waiting } = update
  return <section id="app-update-settings" aria-label="应用更新" className="fc-update-settings">
    <p>从 GitHub Releases 或自定义镜像下载更新，沿用工作台的网络代理。自动更新会在校验通过后停服、备份程序和数据库、安装并重启，保留本地数据和 <code>.env.local</code> 配置。</p>
    {page.error && !waiting && <Message error>{page.error.message}</Message>}
    {waiting && <Message>
      {waiting.mode === 'full' && page.data?.last_update?.state === 'applying'
        ? '正在校验并解压完整包…'
        : `正在停止旧服务、${waiting.mode === 'full' ? '安装完整包' : '应用补丁'}并重启至 ver${waiting.target}，验证成功后页面将自动刷新…`}
    </Message>}
    {restart?.timedOut && <Message error>等待 ver{restart.target} 更新验证超时。请确认服务已启动，再读取更新结果。
      <Button variant="outline" onClick={() => { void page.reload() }}>重新读取更新状态</Button>
    </Message>}
    {page.data
      ? <AppUpdateBody key={page.data.current_version} status={page.data} update={update} />
      : !page.error && !restart && <Message>正在读取版本信息…</Message>}
  </section>
}

function AppUpdateBody({ status, update }: { status: AppUpdateStatus; update: UpdateController }) {
  const [mirrorUrl, setMirrorUrl] = useState(status.config.mirror_url)
  useEffect(() => { setMirrorUrl(status.config.mirror_url) }, [status.config.mirror_url, status.config.version])
  const [notice, setNotice] = useState('')
  const { action, check, asset, restart, waiting } = update
  const full = status.check?.mode === 'full'
  const manual = check?.mode === 'full_required' || check?.mode === 'full' ? check.full : undefined
  const verifying = waiting && status.last_update?.state === 'verifying' && matchesRestart(status.last_update, waiting)
  const busy = action.busy || status.phase !== 'idle' || !!waiting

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
      <Button variant="outline" disabled={busy} onClick={() => { setNotice(''); void update.runCheck() }}>{update.checking ? '正在检查…' : '检查更新'}</Button>
      {check && asset && (
        <Button variant="primary" disabled={busy} onClick={() => { setNotice(''); void update.runApply() }}>
          {status.phase === 'downloading'
            ? `正在下载${full ? '完整包' : '补丁'}${percent !== null ? ` (${percent}%)` : ''}…`
            : status.phase === 'applying'
              ? '正在准备更新…'
              : `${full ? '下载完整包并升级至' : '下载并热更新至'} ${check.latest_tag}（${formatBytes(asset.size)}）`}
        </Button>
      )}
    </div>

    {status.phase === 'downloading' && status.progress && (
      <Message>
        正在下载{full ? '完整包' : '增量补丁'}：{formatBytes(status.progress.downloaded)}
        {status.progress.total ? ` / ${formatBytes(status.progress.total)}（${percent}%）` : ''}
      </Message>
    )}

    {verifying && <Message>正在验证新版本，验证完成后将显示更新结果。</Message>}
    {check && !check.has_update && (
      <Message>当前已是最新版本（线上最新：{check.latest_tag}）。</Message>
    )}

    {check?.has_update && (
      <div className="fc-form">
        <Message>
          发现新版本 <strong>{check.latest_tag}</strong>
          {check.mode === 'patch' && check.patch ? ` · 支持增量热更新（${formatBytes(check.patch.size)}）`
            : full && asset ? ' · 完整包将同时更新应用、Node.js 和依赖。' : ' · 需要手动下载完整预编译包'}
          {check.notes ? <><br /><span>更新说明：{check.notes}</span></> : null}
          {check.reason ? <><br /><span>{check.reason}</span></> : null}
          <br />
          <a href={manual?.url || check.release_url} target="_blank" rel="noreferrer">
            {manual?.url ? `手动下载完整包（${manual.file}）` : '查看 GitHub 发布页'}
          </a>
        </Message>
      </div>
    )}

    {!restart && status.last_update?.state === 'succeeded' && status.last_update.target_version === status.current_version && (
      <Message>{status.last_update.mode === 'full' ? '已使用完整包升级至' : '已成功热更新至'} ver{status.current_version}。</Message>
    )}
    {!restart && status.last_update && ['rolled_back', 'failed'].includes(status.last_update.state) && (
      <Message error>
        {status.last_update.state === 'rolled_back'
          ? `上次更新失败，已自动回滚${status.last_update.from_version ? `至 ver${status.last_update.from_version}` : ''}。`
          : '最近一次更新未完成：'}
        {status.last_update.error ?? '请核对当前版本与服务状态。'}
        {status.last_update.backup_dir && <div>备份目录：{status.last_update.backup_dir}</div>}
      </Message>
    )}
    {notice && <Message>{notice}</Message>}
    {(action.error || status.error) && <Message error>{action.error || status.error}</Message>}

    <details>
      <summary>更新源与镜像设置</summary>
      <form className="fc-form" data-unsaved={mirrorUrl !== status.config.mirror_url || undefined}
        onSubmit={event => { void saveMirror(event) }}>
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
          将 <code>update-manifest.json</code> 和清单列出的补丁、完整包放在同一静态目录。留空则直接从 GitHub Releases 拉取。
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
