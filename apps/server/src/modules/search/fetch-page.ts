import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

type HostLookup = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>

const MAX_REDIRECTS = 5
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
] as const)
  blockedAddresses.addSubnet(network, prefix, 'ipv4')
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
] as const)
  blockedAddresses.addSubnet(network, prefix, 'ipv6')

function isFixture(url: URL, origin?: string) {
  return url.hostname === '127.0.0.1' && url.origin === origin
}

function sourceHostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
}

function isPublicAddress(address: string) {
  const family = isIP(address)
  if (!family) return false
  return !blockedAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

function publicSourceUrl(raw: string, fixtureOrigin?: string) {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('来源地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('来源必须是公开 HTTP(S) 地址')
  if (url.username || url.password)
    throw new Error('公开来源地址不能包含登录凭据')
  const hostname = sourceHostname(url)
  if (!hostname) throw new Error('来源地址缺少主机名')
  if (!isFixture(url, fixtureOrigin)) {
    if (hostname === 'localhost' || hostname.endsWith('.localhost'))
      throw new Error('来源不能指向本机、内网或保留地址')
    if (isIP(hostname) && !isPublicAddress(hostname))
      throw new Error('来源不能指向本机、内网或保留地址')
  }
  return url
}

async function assertPublicHost(
  url: URL,
  lookup: HostLookup,
  fixtureOrigin?: string,
) {
  if (isFixture(url, fixtureOrigin)) return
  const hostname = sourceHostname(url)
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname))
      throw new Error('来源不能指向本机、内网或保留地址')
    return
  }
  const addresses = await lookup(hostname)
  if (
    !addresses.length ||
    addresses.some((entry) => !isPublicAddress(entry.address))
  )
    throw new Error('来源主机解析到本机、内网或保留地址')
}

type PageDependencies = { lookup?: HostLookup; signal?: AbortSignal; fixtureOrigin?: string; onNavigation?: (url: string) => void }

async function guardedFetch(raw: string, accept: string, { lookup = defaultLookup, signal, fixtureOrigin, onNavigation }: PageDependencies) {
  let current = publicSourceUrl(raw, fixtureOrigin)
  for (let redirects = 0; ; redirects++) {
    if (signal?.aborted) throw signal.reason
    onNavigation?.(current.href)
    await assertPublicHost(current, lookup, fixtureOrigin)
    if (signal?.aborted) throw signal.reason
    const response = await fetch(current, {
      headers: { accept, 'user-agent': 'Aide-Personal-Agent/1.0' },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    })
    if (response.status < 300 || response.status >= 400)
      return { response, url: current.toString() }
    const location = response.headers.get('location')
    if (response.body) await response.body.cancel().catch(() => {})
    if (!location) throw new Error('来源重定向缺少目标地址')
    if (redirects >= MAX_REDIRECTS) throw new Error('来源重定向次数过多')
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new Error('来源重定向地址无效')
    }
    current = publicSourceUrl(next.toString(), fixtureOrigin)
  }
}

const defaultLookup: HostLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true })

export async function fetchPublicPage(
  raw: string,
  dependencies: PageDependencies = {},
) {
  const { response, url } = await guardedFetch(
    raw,
    'text/html, text/plain, application/json;q=0.9, */*;q=0.5',
    dependencies,
  )
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`网页返回 HTTP ${response.status}`)
  }
  const type = response.headers.get('content-type') ?? ''
  if (!/text\/|json|xml/i.test(type)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('不是可读取的文本网页')
  }
  const isHtml = /html/i.test(type)
  const { body, truncated } = await readPrefix(response, 2 * 1024 * 1024, type, isHtml)
  return { url, html: isHtml, body, truncated }
}

function extractHeaderCharset(contentType: string): string | null {
  const match = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(contentType)
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim() || null
}

function sniffHtmlMetaCharset(headBytes: Uint8Array): string | null {
  const asciiHead = Buffer.from(headBytes.subarray(0, 2048)).toString('latin1')
  const direct = /<meta\b[^>]{0,240}?\bcharset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(asciiHead)
  return direct?.[1]?.trim() || null
}

function createSafeTextDecoder(charset: string | null): TextDecoder {
  if (charset) {
    try {
      return new TextDecoder(charset)
    } catch {
      // Unsupported or malformed charset label falls back to UTF-8.
    }
  }
  return new TextDecoder('utf-8')
}

async function readPrefix(response: Response, maxBytes: number, contentType: string, isHtml: boolean) {
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let remaining = maxBytes
  let truncated = false
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    const slice = value.subarray(0, remaining)
    if (slice.byteLength > 0) {
      chunks.push(slice)
      totalBytes += slice.byteLength
    }
    if (value.byteLength > remaining) {
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    remaining -= value.byteLength
  }
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  const charset = extractHeaderCharset(contentType) ?? (isHtml ? sniffHtmlMetaCharset(merged) : null)
  const decoder = createSafeTextDecoder(charset)
  return { body: decoder.decode(merged, { stream: truncated }), truncated }
}
