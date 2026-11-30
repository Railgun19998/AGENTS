/** Network policy is scoped to this harness's requests and its owned children. */
import { Agent, EnvHttpProxyAgent } from 'undici'
import type { ProxySettings } from './configuration-model.ts'

export const DEFAULT_PROXY: ProxySettings = { mode: 'environment', url: '', no_proxy: 'localhost,127.0.0.1,::1' }
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
export function runtimeEnvironment(proxy: ProxySettings = DEFAULT_PROXY, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base }
  if (proxy.mode === 'environment') return env
  for (const key of PROXY_KEYS) delete env[key]
  if (proxy.mode === 'manual') {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[key] = proxy.url
    env.NO_PROXY = env.no_proxy = proxy.no_proxy
    env.NODE_USE_ENV_PROXY = '1'
  } else { env.NO_PROXY = env.no_proxy = '*'; env.NODE_USE_ENV_PROXY = '0' }
  return env
}
export function networkDispatcher(proxy: ProxySettings) {
  if (proxy.mode === 'direct') return new Agent()
  return proxy.mode === 'manual'
    ? new EnvHttpProxyAgent({ httpProxy: proxy.url, httpsProxy: proxy.url, noProxy: proxy.no_proxy })
    : new EnvHttpProxyAgent()
}
