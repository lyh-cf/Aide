import { afterEach, expect, test, vi } from 'vitest'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { useEnvProxy } from '../apps/server/src/proxy.js'
import { fetchPublicPage } from '../apps/server/src/modules/search/index.js'

const original = getGlobalDispatcher()
afterEach(() => {
  setGlobalDispatcher(original)
  vi.unstubAllEnvs()
})

test('设置了 HTTP_PROXY 时，读取网页经由代理；没有设置时不启用', async () => {
  const target = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>经由代理</title></head><body><p>正文</p></body></html>')
  })
  target.listen(0, '127.0.0.1')
  await once(target, 'listening')
  const targetPort = (target.address() as { port: number }).port
  // 假代理：记下 CONNECT 的目标，再把连接转到本地目标服务
  const seen: string[] = []
  const proxy = createServer()
  proxy.on('connect', (req, client, head) => {
    seen.push(req.url ?? '')
    const upstream = connect(targetPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const address = proxy.address()
  if (!address || typeof address === 'string') throw Error()
  try {
    vi.stubEnv('HTTP_PROXY', '')
    vi.stubEnv('http_proxy', '')
    vi.stubEnv('HTTPS_PROXY', '')
    vi.stubEnv('https_proxy', '')
    expect(useEnvProxy()).toBe(false)

    vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${address.port}`)
    vi.stubEnv('http_proxy', `http://127.0.0.1:${address.port}`)
    vi.stubEnv('NO_PROXY', '')
    vi.stubEnv('no_proxy', '')
    expect(useEnvProxy()).toBe(true)
    const page = await fetchPublicPage(`http://news.example.test:${targetPort}/ai`, {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(page.body).toContain('经由代理')
    expect(seen).toEqual([`news.example.test:${targetPort}`])
  } finally {
    setGlobalDispatcher(original)
    proxy.close()
    target.closeAllConnections()
    target.close()
  }
})

test('域名同时解析到公网和内网时拒绝读取，取消请求不继续解析', async () => {
  const url = 'https://news.example.test/article'
  const lookup = vi.fn(async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '192.168.0.7', family: 4 },
  ])
  await expect(fetchPublicPage(url, { lookup })).rejects.toThrow('解析到本机、内网或保留地址')
  const reason = new Error('取消读取')
  await expect(fetchPublicPage(url, { lookup, signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  expect(lookup).toHaveBeenCalledTimes(1)
})

test('重定向逐跳验证地址，正文最多读取 2 MiB 且不保留截断的多字节字符', async () => {
  const limit = 2 * 1024 * 1024
  const source = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:1/private' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('a'.repeat(limit - 1) + '后续')
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  try {
    const address = source.address()
    if (!address || typeof address === 'string') throw Error()
    const fixtureOrigin = `http://127.0.0.1:${address.port}`
    await expect(fetchPublicPage(fixtureOrigin + '/redirect', { fixtureOrigin })).rejects.toThrow('不能指向本机')
    const page = await fetchPublicPage(fixtureOrigin, { fixtureOrigin })
    expect(page.truncated).toBe(true)
    expect(page.body.length).toBe(limit - 1)
    expect(page.body.endsWith('a')).toBe(true)
  } finally {
    source.closeAllConnections()
    source.close()
  }
})
