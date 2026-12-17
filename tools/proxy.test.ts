import { afterEach, expect, test, vi } from 'vitest'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { useEnvProxy } from '../apps/server/src/proxy.js'
import { fetchPublicPage } from '../apps/server/src/modules/observations/index.js'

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
