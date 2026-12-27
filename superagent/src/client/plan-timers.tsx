import { useEffect, useState } from 'react'
import type { TaskGroupDetail } from '../cluster/model.ts'
import { Icon } from './controls.tsx'

const minute = 60_000

function elapsedText(ms: number, clock = false) {
  const minutes = Math.floor(ms / minute)
  if (ms > minute) return (minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' : '') + minutes % 60 + ' 分钟'
  const seconds = Math.floor(ms / 1000)
  return clock ? [0, minutes, seconds % 60].map(part => String(part).padStart(2, '0')).join(':') : seconds + ' 秒'
}

/** Only confirmed work counts. Pausing or losing the host must not start a local clock. */
export function ConversationTimer({ time }: { time: TaskGroupDetail['work_time'] }) {
  const known = time && Number.isFinite(time.elapsed_ms) && time.elapsed_ms >= 0 && (!time.partial || time.elapsed_ms > 0 || time.active)
  const value = known ? elapsedText(time.elapsed_ms, true) : '—'
  const hint = !known ? '工作用时记录不完整' : '工作用时仅累计有 Agent 工作的时段，并行只计一次。暂停、受阻和等待时不计时。'
    + (time.partial ? '部分历史记录不完整，仅显示可确认的用时。' : '')
  return <span className="fc-approval-pill fc-plan-timer" role="timer" aria-label={`工作用时 ${value}`} title={hint}>
    <Icon name="clock" size={14} />{value}
  </span>
}

/** A pending revision measures wall time. Wake only when the displayed value can change. */
export function RevisionElapsed({ started }: { started: string }) {
  const start = Date.parse(started)
  const [elapsed, setElapsed] = useState(() => Math.max(0, Date.now() - start))
  useEffect(() => {
    if (!Number.isFinite(start)) return
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      const ms = Math.max(0, Date.now() - start)
      setElapsed(ms)
      const unit = ms > minute ? minute : 1000
      timer = setTimeout(tick, ms === minute ? 1 : unit - ms % unit)
    }
    tick()
    return () => clearTimeout(timer)
  }, [start])
  return Number.isFinite(start) ? <>，已用时 {elapsedText(elapsed)}</> : null
}
