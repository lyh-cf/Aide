import { lookup as dnsLookup } from 'node:dns/promises'
import { once } from 'node:events'
import { chmodSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http'
import { BlockList, connect as netConnect, isIP, type Socket } from 'node:net'
import { basename, dirname } from 'node:path'
import type { Readable, Writable } from 'node:stream'

export type ProxyLookup = (hostname: string) => Promise<{ address: string; family: number }[]>

const blockedAddresses = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv4')
}
blockedAddresses.addAddress('255.255.255.255', 'ipv4')

for (const [network, prefix] of [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv6')
}
blockedAddresses.addAddress('::', 'ipv6')
blockedAddresses.addAddress('::1', 'ipv6')

const FORBIDDEN_HOSTNAMES = new Set([
  'localhost',
  'host.docker.internal',
  'gateway.docker.internal',
  'kubernetes.docker.internal',
  'metadata.google.internal',
  'metadata',
  'instance-data',
])

function unwrapIpv4Mapped(address: string): string | null {
  const lower = address.toLowerCase()
  if (!lower.startsWith('::ffff:')) return null
  const rest = lower.slice('::ffff:'.length)
  if (isIP(rest) === 4) return rest
  const hexParts = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest)
  if (!hexParts) return null
  const hi = Number.parseInt(hexParts[1]!, 16)
  const lo = Number.parseInt(hexParts[2]!, 16)
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

export function isPublicSandboxAddress(rawAddress: string): boolean {
  const trimmed = rawAddress.replace(/^\[|\]$/g, '').trim()
  const mappedV4 = unwrapIpv4Mapped(trimmed)
  if (mappedV4) {
    return !blockedAddresses.check(mappedV4, 'ipv4')
  }
  const family = isIP(trimmed)
  if (!family) return false
  return !blockedAddresses.check(trimmed, family === 4 ? 'ipv4' : 'ipv6')
}

export function isForbiddenSandboxHostname(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
  if (!host) return true
  if (FORBIDDEN_HOSTNAMES.has(host)) return true
  if (
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa')
  ) {
    return true
  }
  return false
}

const defaultLookup: ProxyLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true })

export async function resolvePublicProxyTarget(
  rawHost: string,
  port: number,
  lookup: ProxyLookup = defaultLookup,
): Promise<{ ip: string; family: 4 | 6; hostHeader: string; port: number }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('目标端口无效')
  }
  const bareHost = rawHost.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
  if (!bareHost || isForbiddenSandboxHostname(bareHost)) {
    throw Error(`禁止访问受限主机：${bareHost || '空主机'}`)
  }
  const ipFamily = isIP(bareHost)
  if (ipFamily) {
    if (!isPublicSandboxAddress(bareHost)) {
      throw Error(`禁止访问本机、私网或保留地址：${bareHost}`)
    }
    const formattedHost = ipFamily === 6 ? `[${bareHost}]` : bareHost
    return {
      ip: bareHost,
      family: ipFamily as 4 | 6,
      hostHeader: port === 80 || port === 443 ? formattedHost : `${formattedHost}:${port}`,
      port,
    }
  }
  const resolved = await lookup(bareHost)
  if (!resolved.length) {
    throw Error(`无法解析目标主机：${bareHost}`)
  }
  for (const entry of resolved) {
    if (!isPublicSandboxAddress(entry.address)) {
      throw Error(`目标主机 ${bareHost} 解析到受限地址：${entry.address}`)
    }
  }
  const primary = resolved[0]!
  const family = isIP(primary.address) === 6 ? 6 : 4
  return {
    ip: primary.address,
    family,
    hostHeader: port === 80 || port === 443 ? bareHost : `${bareHost}:${port}`,
    port,
  }
}

function parseConnectAuthority(rawUrl: string): { host: string; port: number } | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx < 0) return null
    const host = trimmed.slice(1, closeIdx)
    const rest = trimmed.slice(closeIdx + 1)
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx < 0) return { host: trimmed, port: 443 }
  const host = trimmed.slice(0, colonIdx)
  const port = Number(trimmed.slice(colonIdx + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function sanitizeForwardHeaders(headers: IncomingHttpHeaders, hostHeader: string): Record<string, string | string[]> {
  const clean: Record<string, string | string[]> = {}
  const connectionTokens = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  )
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower.startsWith('proxy-') || HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue
    }
    clean[key] = value
  }
  clean.host = hostHeader
  return clean
}

export type SandboxEgressMode = 'none' | 'allowlist' | 'public'

export type SandboxEgressPolicy = {
  mode: SandboxEgressMode
  allowedHosts?: readonly string[]
}

export function isAllowedEgressHost(rawHost: string, allowedHosts?: readonly string[]): boolean {
  if (!allowedHosts?.length) return false
  const host = rawHost.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
  if (!host) return false
  return allowedHosts.some((raw) => {
    const allowed = raw.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
    return Boolean(allowed) && (host === allowed || host.endsWith('.' + allowed))
  })
}

function checkEgressPolicy(rawHost: string, policy: SandboxEgressPolicy): string | null {
  if (policy.mode === 'none') {
    return 'Blocked by Aide sandbox egress policy: network disabled for this run'
  }
  if (policy.mode === 'allowlist' && !isAllowedEgressHost(rawHost, policy.allowedHosts)) {
    return `Blocked by Aide sandbox egress allowlist: host ${rawHost} is not permitted`
  }
  return null
}

export type SandboxProxyOptions = {
  lookup?: ProxyLookup
  connect?: (target: { ip: string; port: number; family: 4 | 6 }) => Socket
  transportEndpoint?: (target: { ip: string; port: number; family: 4 | 6 }) => { host: string; port: number }
  unixSocketPath?: string
  egressPolicy?: SandboxEgressPolicy
}

function createFirewallHttpServer(
  lookup: ProxyLookup,
  sockets: Set<Socket>,
  options: SandboxProxyOptions,
  getPolicy: () => SandboxEgressPolicy,
): Server {
  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? ''
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Blocked by Aide sandbox SSRF firewall: proxy requires absolute HTTP URL')
      return
    }
    if (parsed.protocol !== 'http:') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Blocked by Aide sandbox SSRF firewall: unsupported scheme')
      return
    }
    if (parsed.username || parsed.password) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Blocked by Aide sandbox SSRF firewall: URL credentials forbidden')
      return
    }
    const egressBlocked = checkEgressPolicy(parsed.hostname, getPolicy())
    if (egressBlocked) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(egressBlocked)
      return
    }
    const targetPort = parsed.port ? Number(parsed.port) : 80
    let target: Awaited<ReturnType<typeof resolvePublicProxyTarget>>
    try {
      target = await resolvePublicProxyTarget(parsed.hostname, targetPort, lookup)
    } catch (error) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`Blocked by Aide sandbox SSRF firewall: ${error instanceof Error ? error.message : 'forbidden'}`)
      return
    }
    const endpoint = options.transportEndpoint
      ? options.transportEndpoint({ ip: target.ip, port: target.port, family: target.family })
      : { host: target.ip, port: target.port }
    const upstream = httpRequest(
      {
        host: endpoint.host,
        port: endpoint.port,
        method: req.method,
        path: `${parsed.pathname || '/'}${parsed.search}`,
        headers: sanitizeForwardHeaders(req.headers, target.hostHeader),
        setHost: false,
        timeout: 15000,
      },
      (upstreamRes) => {
        const responseHeaders = sanitizeForwardHeaders(upstreamRes.headers, target.hostHeader)
        delete responseHeaders.host
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('timeout', () => upstream.destroy(Error('Upstream timeout')))
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      }
      res.end('Upstream connection failed')
    })
    req.on('error', () => upstream.destroy())
    req.pipe(upstream)
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  server.on('connect', async (req, clientSocket: Socket, head) => {
    clientSocket.on('error', () => clientSocket.destroy())
    const authority = parseConnectAuthority(req.url ?? '')
    if (!authority) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const egressBlocked = checkEgressPolicy(authority.host, getPolicy())
    if (egressBlocked) {
      const msg = `${egressBlocked}\n`
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(msg)}\r\nConnection: close\r\n\r\n${msg}`,
      )
      return
    }
    let target: Awaited<ReturnType<typeof resolvePublicProxyTarget>>
    try {
      target = await resolvePublicProxyTarget(authority.host, authority.port, lookup)
    } catch (error) {
      const msg = `Blocked by Aide sandbox SSRF firewall: ${error instanceof Error ? error.message : 'forbidden'}\n`
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(msg)}\r\nConnection: close\r\n\r\n${msg}`,
      )
      return
    }
    const endpoint = options.transportEndpoint
      ? options.transportEndpoint({ ip: target.ip, port: target.port, family: target.family })
      : { host: target.ip, port: target.port }
    const upstream = options.connect
      ? options.connect({ ip: endpoint.host, port: endpoint.port, family: target.family })
      : netConnect({ host: endpoint.host, port: endpoint.port })
    sockets.add(upstream)
    upstream.once('close', () => sockets.delete(upstream))
    upstream.setTimeout(30000, () => upstream.destroy())
    clientSocket.setTimeout(30000, () => clientSocket.destroy())
    upstream.once('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      }
    })
    upstream.once('connect', () => {
      if (clientSocket.destroyed) {
        upstream.destroy()
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    clientSocket.once('close', () => upstream.destroy())
    upstream.once('close', () => clientSocket.destroy())
  })

  return server
}

export async function startSandboxProxy(options: SandboxProxyOptions = {}) {
  const lookup = options.lookup ?? defaultLookup
  const sockets = new Set<Socket>()
  const unixListeners = new Map<string, Server>()
  let currentPolicy: SandboxEgressPolicy = options.egressPolicy ?? { mode: 'public' }
  const getPolicy = () => currentPolicy
  const setPolicy = (next: SandboxEgressPolicy) => {
    currentPolicy = next
  }

  const server = createFirewallHttpServer(lookup, sockets, options, getPolicy)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw Error('无法启动沙盒出网代理')
  }

  async function bindUnixSocket(socketPath: string): Promise<string> {
    const existing = unixListeners.get(socketPath)
    if (existing) return socketPath
    rmSync(socketPath, { force: true })
    const unixServer = createFirewallHttpServer(lookup, sockets, options, getPolicy)
    if (Buffer.byteLength(socketPath, 'utf8') >= 96) {
      const prevCwd = process.cwd()
      process.chdir(dirname(socketPath))
      try {
        unixServer.listen(basename(socketPath))
      } finally {
        process.chdir(prevCwd)
      }
    } else {
      unixServer.listen(socketPath)
    }
    try {
      await once(unixServer, 'listening')
      unixServer.unref()
      chmodSync(socketPath, 0o666)
      unixListeners.set(socketPath, unixServer)
      return socketPath
    } catch (error) {
      unixServer.close()
      rmSync(socketPath, { force: true })
      throw error
    }
  }

  async function unbindUnixSocket(socketPath: string): Promise<void> {
    const unixServer = unixListeners.get(socketPath)
    unixListeners.delete(socketPath)
    if (unixServer) {
      await new Promise<void>((resolve) => unixServer.close(() => resolve()))
    }
    try {
      rmSync(socketPath, { force: true })
    } catch {}
  }

  if (options.unixSocketPath) {
    try {
      await bindUnixSocket(options.unixSocketPath)
    } catch (error) {
      server.close()
      throw error
    }
  }

  return {
    port: address.port,
    hostUrl: `http://127.0.0.1:${address.port}`,
    unixSocketPath: options.unixSocketPath ?? null,
    getPolicy,
    setPolicy,
    bindUnixSocket,
    unbindUnixSocket,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      const paths = [...unixListeners.keys()]
      await Promise.all(paths.map((p) => unbindUnixSocket(p)))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export type SandboxProxy = Awaited<ReturnType<typeof startSandboxProxy>>

export type StdioProxyBridgeHandle = {
  readyPort: Promise<number>
  close: () => void
}

export function attachStdioProxyBridge(
  toContainerStdin: Writable,
  fromContainerStdout: Readable,
  proxyPort: number,
  readyTimeoutMs = 8000,
): StdioProxyBridgeHandle {
  const conns = new Map<number, Socket>()
  let closed = false
  let recvBuf: Buffer = Buffer.alloc(0)

  let resolveReady!: (port: number) => void
  let rejectReady!: (err: Error) => void
  let readySettled = false
  const readyPort = new Promise<number>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const readyTimer = setTimeout(() => {
    if (!readySettled) {
      readySettled = true
      close()
      rejectReady(Error('沙盒容器内代理桥接初始化超时'))
    }
  }, readyTimeoutMs)
  readyTimer.unref?.()

  function sendFrame(type: number, cid: number, payload?: Buffer) {
    if (closed || !toContainerStdin.writable) return
    const len = payload?.length ?? 0
    const hdr = Buffer.allocUnsafe(9)
    hdr.writeUInt8(type, 0)
    hdr.writeUInt32BE(cid >>> 0, 1)
    hdr.writeUInt32BE(len >>> 0, 5)
    try {
      toContainerStdin.write(hdr)
      if (payload && len > 0) {
        toContainerStdin.write(payload)
      }
    } catch {}
  }

  function handleFrame(type: number, cid: number, payload: Buffer) {
    if (type === 0) {
      if (!readySettled) {
        const port = Number(payload.toString('ascii').trim())
        clearTimeout(readyTimer)
        readySettled = true
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          resolveReady(port)
        } else {
          close()
          rejectReady(Error('沙盒容器内代理桥接返回了无效端口'))
        }
      }
      return
    }
    if (type === 1) {
      const existing = conns.get(cid)
      if (existing) existing.destroy()
      const sock = netConnect({ host: '127.0.0.1', port: proxyPort })
      conns.set(cid, sock)
      sock.on('data', (chunk: Buffer) => {
        for (let offset = 0; offset < chunk.length; offset += 32768) {
          sendFrame(2, cid, chunk.subarray(offset, offset + 32768))
        }
      })
      sock.on('end', () => {
        sendFrame(3, cid)
      })
      sock.on('error', () => {
        if (conns.delete(cid)) {
          sendFrame(4, cid)
        }
        sock.destroy()
      })
      sock.on('close', () => {
        if (conns.delete(cid)) {
          sendFrame(4, cid)
        }
      })
      return
    }
    const sock = conns.get(cid)
    if (!sock) return
    if (type === 2) {
      if (!sock.destroyed) sock.write(payload)
    } else if (type === 3) {
      if (!sock.destroyed) sock.end()
    } else if (type === 4) {
      conns.delete(cid)
      sock.destroy()
    }
  }

  const onData = (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    recvBuf = recvBuf.length === 0 ? buf : Buffer.concat([recvBuf, buf])
    while (recvBuf.length >= 9) {
      const type = recvBuf.readUInt8(0)
      const cid = recvBuf.readUInt32BE(1)
      const len = recvBuf.readUInt32BE(5)
      if (len > 1024 * 1024) {
        close()
        return
      }
      if (recvBuf.length < 9 + len) break
      const payload = recvBuf.subarray(9, 9 + len)
      recvBuf = recvBuf.subarray(9 + len)
      handleFrame(type, cid, payload)
    }
  }

  const onEndOrError = () => {
    if (!readySettled) {
      clearTimeout(readyTimer)
      readySettled = true
      rejectReady(Error('沙盒容器内代理桥接进程提前退出'))
    }
    close()
  }

  fromContainerStdout.on('data', onData)
  fromContainerStdout.once('end', onEndOrError)
  fromContainerStdout.once('error', onEndOrError)
  toContainerStdin.on('error', () => {})

  function close() {
    if (closed) return
    closed = true
    clearTimeout(readyTimer)
    fromContainerStdout.off('data', onData)
    fromContainerStdout.off('end', onEndOrError)
    fromContainerStdout.off('error', onEndOrError)
    for (const sock of conns.values()) {
      sock.destroy()
    }
    conns.clear()
    try {
      toContainerStdin.end()
    } catch {}
  }

  return { readyPort, close }
}
