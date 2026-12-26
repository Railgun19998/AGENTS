import type { RuntimeModel, ServiceTier } from '../cluster/configuration-model.ts'
import { Icon, Select, type IconName } from './controls.tsx'

export const codexSpeedLabel = (tier?: ServiceTier) => tier === 'priority' ? '快速' : tier === 'default' ? '标准' : '跟随 Codex 默认'

function speedOption(value: ServiceTier, icon: IconName, note?: string, disabled = false) {
  const name = codexSpeedLabel(value)
  return { value, disabled, label: note ? `${name} · ${note}` : name,
    content: <span className="fc-speed-option"><Icon name={icon} /><span>{name}{note && <small>{note}</small>}</span></span> }
}

export function CodexSpeed({ model, defaultTier, value = '', onChange, disabled, compact = false }: {
  model?: RuntimeModel; defaultTier?: string; value?: ServiceTier; onChange: (value: ServiceTier) => void; disabled?: boolean; compact?: boolean
}) {
  const inherited = defaultTier || model?.default_service_tier
  const fast = model?.fast_mode
  const inheritedFast = (inherited === 'priority' || inherited === 'fast') && fast === true
  const inheritedName = inheritedFast ? '快速' : inherited === 'default' ? '标准' : ''
  const active = value ? value === 'priority' && fast : inheritedFast
  const unconfirmed = value === 'priority' && !fast
  const note = fast ? '可能消耗更多额度' : fast === false ? '当前接入不支持快速模式'
    : compact ? '请在 Agents 设置中点「重试模型目录」' : '请点「重试模型目录」确认支持情况'
  const label = compact ? '当前 Agent 速度' : 'Codex 速度'
  const current = codexSpeedLabel(value) + (!value && inheritedName ? ' · ' + inheritedName : '')
  const display = compact && !value ? inheritedName || '默认' : current
  return <label className={compact ? 'fc-effort-control is-compact' : undefined}>
    {!compact && label}<Select variant={compact ? 'compact' : 'default'} ariaLabel={label} value={value}
      className={active ? 'fc-codex-speed is-fast' : 'fc-codex-speed'} menuClassName="fc-speed-menu"
      displayValue={<><Icon name={unconfirmed ? 'alert' : 'thunderbolt'} size={compact ? 14 : 16} /><span>{display}</span></>}
      title={`${label} · ${current}。${fast ? '快速模式可能消耗更多额度' : note}。`} disabled={disabled}
      options={[
        speedOption('', 'settings', inheritedName ? '当前默认 · ' + inheritedName : undefined),
        speedOption('default', 'clock'),
        speedOption('priority', 'thunderbolt', note, !fast),
      ]}
      onChange={next => {
        if (next === '' || next === 'default' || next === 'priority' && fast) onChange(next)
      }} />
  </label>
}
