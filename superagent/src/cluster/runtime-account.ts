/** Public login identity only: credentials, tokens and raw CLI diagnostics never enter the response. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { codexMetadata } from '../executor/adapters/codex-models.ts'
import { runtimeEnvironment } from './network.ts'
import { runtimeEntry } from './runtime-entry.ts'
import { agyMetadataCommand, agyAccountBanner, AgyMetadataError } from './agy-metadata.ts'
import type { RuntimeId } from './model.ts'
import type { ProxySettings } from './configuration-model.ts'

export interface RuntimeAccount {
  status: 'available' | 'logged_out' | 'unavailable' | 'unsupported' | 'not_installed'
  email?: string; plan?: string; auth_method?: string; detail: string; checked_at: string
  refresh_error?: { detail: string; checked_at: string }
}
const execute = promisify(execFile)
const email = (value: unknown) => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : undefined
const label = (value: unknown) => typeof value === 'string' && /^[\w .:/-]{1,80}$/.test(value) ? value : undefined
export function codexAccount(value: any): Omit<RuntimeAccount, 'checked_at'> {
  const account = value?.account
  if (!account) return { status: 'logged_out', detail: '当前 CLI 未登录账号。' }
  return { status: 'available', email: email(account.email), plan: label(account.planType), auth_method: label(account.type),
    detail: account.type === 'apiKey' ? '当前使用 API Key 计费，CLI 不提供账号邮箱。' : account.type === 'amazonBedrock' ? '当前通过 Amazon Bedrock 接入。' : '当前 CLI 登录账号。' }
}
export function claudeAccount(value: any): Omit<RuntimeAccount, 'checked_at'> {
  if (value?.loggedIn === false) return { status: 'logged_out', detail: '当前 CLI 未登录账号。' }
  if (value?.loggedIn !== true) throw new Error('invalid auth status')
  return { status: 'available', email: email(value.email), plan: label(value.subscriptionType), auth_method: label(value.authMethod),
    detail: email(value.email) ? '当前 CLI 登录账号。' : 'CLI 已认证，但未提供账号邮箱；不会根据其他登录记录猜测账号。' }
}
export async function runtimeAccount(id: RuntimeId, path: string, proxy: ProxySettings): Promise<RuntimeAccount> {
  const checked_at = new Date().toISOString()
  const entry = runtimeEntry(id, path)
  if (!entry.available) return { status: 'not_installed', detail: '未发现可用的 CLI 入口。', checked_at }
  try {
    if (id === 'codex_app_server') return { ...codexAccount(await codexMetadata(entry.path, proxy, rpc => rpc('account/read', { refreshToken: false }))), checked_at }
    if (id === 'claude_cli') {
      let stdout: string
      try { ({ stdout } = await execute(entry.path, ['auth', 'status', '--json'], { windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024, env: runtimeEnvironment(proxy), encoding: 'utf8' })) }
      catch (error) {
        // The documented logged-out response is JSON with exit code 1.
        if ((error as any)?.code !== 1 || typeof (error as any)?.stdout !== 'string') throw error
        stdout = (error as any).stdout
      }
      return { ...claudeAccount(JSON.parse(stdout)), checked_at }
    }
    if (id === 'antigravity_cli') {
      // A headless native query verifies cached authentication before any terminal is started.
      await agyMetadataCommand(entry.path, 'usage', proxy)
      let account: { email?: string; plan?: string } = {}
      try { account = await agyAccountBanner(entry.path, proxy) } catch { /* Quota authentication is still known; identity remains unavailable. */ }
      return { status: 'available', email: email(account.email), plan: label(account.plan),
        detail: account.email ? '当前已保存入口的 Antigravity CLI 登录账号；套餐来自 CLI 启动信息。'
          : 'CLI 已认证，但未能读取账号启动信息；请刷新重试。', checked_at }
    }
    return { status: 'unsupported', detail: '该运行时尚未接入账号查询。', checked_at }
  } catch (error) {
    if (error instanceof AgyMetadataError) return { status: error.status, detail: error.message, checked_at }
    return { status: 'unavailable', detail: '账号读取失败，请检查已保存的 CLI 入口与登录状态后刷新。', checked_at }
  }
}
