import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'

/** 环境里设置了 HTTP(S)_PROXY 时，让服务发出的所有请求按代理与 NO_PROXY 走；返回是否启用。 */
export function useEnvProxy() {
  const env = process.env
  if (!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)) return false
  setGlobalDispatcher(new EnvHttpProxyAgent())
  return true
}
