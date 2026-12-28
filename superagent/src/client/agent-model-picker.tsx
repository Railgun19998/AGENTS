/** The command composer edits the current Agent's model using its native CLI catalog. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { usePanel } from './provider.tsx'
import { usePageState } from './page-cache.ts'
import type { AgentModels } from '../cluster/configuration-model.ts'
import { useMutation } from './cluster-actions.tsx'
import { Select } from './controls.tsx'
import { AgentReasoningEffort } from './cluster-profiles.tsx'
import { CodexSpeed } from './codex-speed.tsx'

export function AgentModelPicker({ disabled, onBusyChange }: { disabled: boolean; onBusyChange: (busy: boolean) => void }) {
  const { call } = usePanel()
  const [data, setData] = usePageState<AgentModels | undefined>('profiles', 'masterModels', undefined)
  const [error, setError] = useState<Error>(), [loading, setLoading] = useState(false)
  const mounted = useRef(true), pending = useRef(false)
  const reload = useCallback(async () => {
    if (pending.current) return
    pending.current = true
    setLoading(true)
    try {
      const result = await call('GET agent-profiles/:id/models', { id: 'orchestrator' })
      if (!mounted.current) return
      setData(previous => result.status === 'unavailable' && previous?.runtime === result.runtime ? { ...result, models: previous.models } : result)
      setError(result.status === 'unavailable' ? new Error(result.detail) : undefined)
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure : new Error(String(failure)))
    } finally {
      pending.current = false
      if (mounted.current) setLoading(false)
    }
  }, [call])
  useEffect(() => { mounted.current = true; void reload(); return () => { mounted.current = false } }, [reload])
  const action = useMutation(() => reload())
  useEffect(() => { onBusyChange(action.busy); return () => onBusyChange(false) }, [action.busy, onBusyChange])
  const label = (id: string) => data?.models.find(model => model.id === id)?.label || id
  const displayModel = !data && !error ? '加载中…' : label(data?.current_model ?? data?.default_model ?? '') || '选择模型'
  const unavailable = !data || !!error || data.status !== 'available' || !data.models.length
  const currentModel = data?.models.find(model => model.id === data.current_model)
  const notice = action.error || error?.message || (data?.status !== 'available' && data?.detail)
  const options = [
    { value: '', label: !data && !error ? '加载中…' : label(data?.default_model ?? '') || '默认模型' },
    ...(data?.configured_model && !data.models.some(model => model.id === data.configured_model)
      ? [{ value: data.configured_model, label: `${label(data.current_model)} · 当前配置`, disabled: true }] : []),
    ...(data?.models.map(model => ({ value: model.id, label: model.label })) ?? []),
  ]
  return <><div className="fc-model-picker">
    <label className="fc-model-control" title={displayModel}>
      <Select variant="compact" ariaLabel="当前 Agent 模型" value={data?.configured_model ?? ''}
        displayValue={displayModel}
        disabled={disabled || action.busy || unavailable || loading && !data}
        options={options}
        onChange={model => {
          if (data) void action.mutate('PUT agent-profiles/:id/model', { id: data.agent_id, body: { expected_version: data.version, model } })
        }} />
    </label>
    <AgentReasoningEffort compact label="当前 Agent 思考强度" model={currentModel} defaultEffort={data?.default_reasoning_effort}
      value={data?.configured_reasoning_effort ?? ''} disabled={disabled || action.busy || unavailable} onChange={value => {
        if (data) void action.mutate('PUT agent-profiles/:id/model', { id: data.agent_id,
          body: { expected_version: data.version, model: data.configured_model, reasoning_effort: value } })
      }} />
    {data?.runtime === 'codex_app_server' && <CodexSpeed compact model={unavailable ? undefined : currentModel}
      defaultTier={data.default_service_tier} value={data.configured_service_tier} disabled={disabled || action.busy}
      onChange={value => void action.mutate('PUT agent-profiles/:id/model', { id: data.agent_id,
        body: { expected_version: data.version, model: data.configured_model, service_tier: value } })} />}
  </div>{notice && <small role="status" className="fc-model-status">{notice}</small>}</>
}
