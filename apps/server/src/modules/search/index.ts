export { fetchPublicPage } from './fetch-page.js'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { SearchConfig } from '@aide/contracts'

export type SearchHit = {
  title: string
  url: string
  content: string
  published: string | null
}

export type SearchOptions = {
  signal?: AbortSignal
  maxResults?: number
  topic?: 'general' | 'news'
  timeRange?: 'day' | 'week' | 'month' | 'year' | null
}

export class SearchError extends Error {}

const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024

class UpstreamSearchError extends SearchError {}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&#(\d{1,7});/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
}

function stripHtml(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

export function unwrapSearchTargetUrl(rawHref: string): string | null {
  const decoded = decodeHtmlEntities(rawHref).trim()
  if (!decoded) return null
  const normalized = decoded.startsWith('//')
    ? `https:${decoded}`
    : decoded.startsWith('/l/?') || decoded.startsWith('/html/?')
      ? `https://duckduckgo.com${decoded}`
      : decoded
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) {
    if (parsed.searchParams.has('ad_domain') || parsed.searchParams.has('ad_provider')) {
      return null
    }
    const uddg = parsed.searchParams.get('uddg')
    if (!uddg) return null
    try {
      parsed = new URL(uddg)
    } catch {
      return null
    }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const finalUrl = parsed.toString()
  if (finalUrl.length > 2000) return null
  return finalUrl
}

export function assertSourceResponse(result: object) {
  const status = 'status' in result ? result.status : null
  if (('isError' in result && result.isError) || ('ok' in result && result.ok === false) ||
      ('success' in result && result.success === false) || ('error' in result && result.error) ||
      status === 'failed' || status === 'error' || Number(status) >= 400 && Number(status) < 600)
    throw new SearchError('外部来源读取失败')
}

function parseJsonResults(data: unknown, maxResults: number): SearchHit[] {
  if (!data || typeof data !== 'object' || !('results' in data) || !Array.isArray(data.results)) {
    throw new SearchError('搜索服务返回格式无效')
  }
  assertSourceResponse(data)
  const hits: SearchHit[] = []
  for (const item of data.results) {
    if (typeof item?.url !== 'string' || !/^https?:\/\//.test(item.url) || item.url.length > 2000) {
      continue
    }
    hits.push({
      title: String(item.title ?? '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''),
      url: item.url,
      content: String(item.content ?? '').slice(0, 1500).replace(/[\uD800-\uDBFF]$/, ''),
      published:
        typeof item.published_date === 'string' && item.published_date.length <= 64
          ? item.published_date
          : null,
    })
    if (hits.length >= maxResults) break
  }
  if (data.results.length && !hits.length) {
    throw new SearchError('搜索结果没有可用的来源链接')
  }
  return hits
}

export function parseKeylessSearchHtml(rawBody: string, maxResults: number): SearchHit[] {
  const trimmed = rawBody.trim()
  if (trimmed.startsWith('{')) {
    let data: unknown
    try {
      data = JSON.parse(trimmed)
    } catch {
      throw new SearchError('公开搜索返回格式无效')
    }
    return parseJsonResults(data, maxResults)
  }

  const hits: SearchHit[] = []
  const seen = new Set<string>()
  const pushHit = (titleHtml: string, rawHref: string, snippetHtml: string, published: string | null = null) => {
    if (hits.length >= maxResults) return
    const url = unwrapSearchTargetUrl(rawHref)
    if (!url || seen.has(url)) return
    const title = stripHtml(titleHtml).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')
    if (!title) return
    seen.add(url)
    hits.push({
      title,
      url,
      content: stripHtml(snippetHtml).slice(0, 1500).replace(/[\uD800-\uDBFF]$/, ''),
      published,
    })
  }

  const ddgBlocks = rawBody.split(/<div\b[^>]*class="[^"]*\bresult\b(?![^"]*\bresult--ad\b)[^"]*"[^>]*>/i)
  for (let i = 1; i < ddgBlocks.length && hits.length < maxResults; i++) {
    const block = ddgBlocks[i]!
    if (/class="[^"]*\bresult--ad\b/i.test(block.slice(0, 240))) continue
    const anchorMatch =
      /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ??
      /<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (!anchorMatch) continue
    const snippetMatch =
      /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(
        block,
      )
    const dateMatch = /<span\b[^>]*class="[^"]*\bresult__timestamp\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(
      block,
    )
    const published = dateMatch ? stripHtml(dateMatch[1]!).slice(0, 64) || null : null
    pushHit(anchorMatch[2]!, anchorMatch[1]!, snippetMatch?.[1] ?? '', published)
  }
  if (hits.length > 0) return hits

  const liteLinkRegex =
    /<a\b[^>]*class=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>|<a\b[^>]*href=['"]([^'"]+)['"][^>]*class=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*>([\s\S]*?)<\/a>/gi
  let liteMatch: RegExpExecArray | null
  while ((liteMatch = liteLinkRegex.exec(rawBody)) !== null && hits.length < maxResults) {
    const href = liteMatch[1] ?? liteMatch[3] ?? ''
    const titleHtml = liteMatch[2] ?? liteMatch[4] ?? ''
    const tail = rawBody.slice(liteMatch.index + liteMatch[0].length, liteMatch.index + liteMatch[0].length + 2400)
    const snippetMatch = /<td\b[^>]*class=['"][^'"]*\bresult-snippet\b[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i.exec(
      tail,
    )
    pushHit(titleHtml, href, snippetMatch?.[1] ?? '')
  }
  if (hits.length > 0) return hits

  const genericCardRegex =
    /<(?:article|li|div)\b[^>]*class=['"][^'"]*\b(?:search-result|organic-result|web-result)\b[^'"]*['"][^>]*>([\s\S]*?)<\/(?:article|li|div)>/gi
  let cardMatch: RegExpExecArray | null
  while ((cardMatch = genericCardRegex.exec(rawBody)) !== null && hits.length < maxResults) {
    const card = cardMatch[1]!
    const link = /<a\b[^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/i.exec(card)
    if (!link) continue
    const snippet = /<(?:p|div|span)\b[^>]*>([\s\S]*?)<\/(?:p|div|span)>/i.exec(
      card.slice(link.index + link[0].length),
    )
    pushHit(link[2]!, link[1]!, snippet?.[1] ?? '')
  }
  if (!hits.length && !/(?:class|id)=["'][^"']*\bno-results\b|>\s*No results (?:found|for)\b/i.test(rawBody))
    throw new SearchError('公开搜索未返回可核实的结果页')
  return hits
}

async function readBoundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let raw = ''
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_SEARCH_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new SearchError('搜索响应超过 2 MiB，请减少结果条数或缩小检索范围')
    }
    raw += decoder.decode(value, { stream: true })
  }
  return raw + decoder.decode()
}

async function readTavilyResults(response: Response, maxResults: number) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) throw new UpstreamSearchError('搜索密钥无效')
    if (response.status === 429) throw new UpstreamSearchError('搜索请求过于频繁，请稍后再试')
    if (response.status >= 432 && response.status <= 434) throw new UpstreamSearchError('搜索额度已用尽')
    throw new UpstreamSearchError(`搜索服务返回 HTTP ${response.status}`)
  }
  const text = await readBoundedText(response)
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new SearchError('搜索服务返回格式无效')
  }
  return parseJsonResults(data, maxResults)
}

function buildKeylessSearchUrl(baseUrl: string, query: string, timeRange?: SearchOptions['timeRange']): string {
  const parsed = new URL(baseUrl)
  parsed.searchParams.set('q', query)
  const dfMap: Record<NonNullable<SearchOptions['timeRange']>, string> = {
    day: 'd',
    week: 'w',
    month: 'm',
    year: 'y',
  }
  if (timeRange && dfMap[timeRange]) {
    parsed.searchParams.set('df', dfMap[timeRange])
  }
  return parsed.toString()
}

export function openSearch(home: string, customFetch: typeof fetch = fetch) {
  const base = process.env.AIDE_SEARCH_BASE ?? 'https://api.tavily.com'
  const file = join(home, 'search.secret')

  function key() {
    if (!existsSync(file)) return null
    try {
      const parsed = SearchConfig.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? parsed.data.key : null
    } catch {
      return null
    }
  }

  let configuration = new AbortController()
  function resetConfiguration() {
    configuration.abort()
    configuration = new AbortController()
  }

  async function requestTavily(apiKey: string, query: string, options: SearchOptions) {
    if (options.signal?.aborted) throw new SearchError('本次搜索已取消')
    const maxResults = Math.min(Math.max(options.maxResults ?? 8, 1), 20)
    const timeout = AbortSignal.timeout(20000)
    const signal = AbortSignal.any([configuration.signal, timeout, ...(options.signal ? [options.signal] : [])])
    try {
      const response = await customFetch(base + '/search', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          max_results: maxResults,
          topic: options.topic ?? 'general',
          ...(options.timeRange ? { time_range: options.timeRange } : {}),
          search_depth: 'basic',
        }),
      })
      if (signal.aborted) {
        await response.body?.cancel().catch(() => {})
        throw signal.reason
      }
      const hits = await readTavilyResults(response, maxResults)
      if (signal.aborted) throw signal.reason
      return hits
    } catch (error) {
      if (timeout.aborted) throw new SearchError('搜索服务响应超时，请稍后再试')
      if (signal.aborted) throw new SearchError('本次搜索已取消')
      if (error instanceof SearchError) throw error
      throw new UpstreamSearchError('无法连接搜索服务，请检查服务所在主机的网络')
    }
  }

  async function requestKeyless(query: string, options: SearchOptions) {
    if (options.signal?.aborted) throw new SearchError('本次搜索已取消')
    const maxResults = Math.min(Math.max(options.maxResults ?? 8, 1), 20)
    const keylessBase = process.env.AIDE_KEYLESS_SEARCH_URL ?? 'https://html.duckduckgo.com/html/'
    const targetUrl = buildKeylessSearchUrl(keylessBase, query, options.timeRange)
    const timeout = AbortSignal.timeout(20000)
    const signal = AbortSignal.any([configuration.signal, timeout, ...(options.signal ? [options.signal] : [])])
    try {
      const response = await customFetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        signal,
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      })
      if (signal.aborted) {
        await response.body?.cancel().catch(() => {})
        throw signal.reason
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 429) throw new SearchError('公开搜索请求过于频繁，请稍后再试')
        throw new SearchError(`公开搜索服务返回 HTTP ${response.status}`)
      }
      const body = await readBoundedText(response)
      if (signal.aborted) throw signal.reason
      return parseKeylessSearchHtml(body, maxResults)
    } catch (error) {
      if (timeout.aborted) throw new SearchError('搜索服务响应超时，请稍后再试')
      if (signal.aborted) throw new SearchError('本次搜索已取消')
      if (error instanceof SearchError) throw error
      throw new SearchError('无法连接公开搜索服务，请检查服务所在主机的网络')
    }
  }

  let last: { at: number; ok: boolean; message: string | null } | null = null

  return {
    info: () => {
      const configured = key() !== null
      const mode = configured ? ('tavily' as const) : ('keyless' as const)
      return {
        provider: mode,
        mode,
        configured,
        keylessReady: true,
        last,
      }
    },
    remove() {
      rmSync(file, { force: true })
      resetConfiguration()
      last = null
    },
    async configure(input: typeof SearchConfig._output) {
      const current = configuration.signal
      try {
        await requestTavily(input.key, 'Aide connectivity check', { maxResults: 1 })
        if (current.aborted) return 502 as const
      } catch (error) {
        return error instanceof SearchError && error.message === '搜索密钥无效'
          ? (403 as const)
          : (502 as const)
      }
      const tmp = file + '.' + randomUUID()
      writeFileSync(tmp, JSON.stringify({ key: input.key }), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      renameSync(tmp, file)
      resetConfiguration()
      last = { at: Date.now(), ok: true, message: null }
      return 204 as const
    },
    async search(query: string, options: SearchOptions = {}) {
      const trimmedQuery = query.slice(0, 400)
      const apiKey = key()
      const current = configuration.signal
      if (apiKey) {
        try {
          const hits = await requestTavily(apiKey, trimmedQuery, options)
          if (current.aborted || options.signal?.aborted) throw new SearchError('本次搜索已取消')
          last = { at: Date.now(), ok: true, message: null }
          return hits
        } catch (tavilyError) {
          if (current.aborted || options.signal?.aborted) throw tavilyError
          last = {
            at: Date.now(),
            ok: false,
            message: tavilyError instanceof Error ? tavilyError.message : '搜索失败',
          }
          if (tavilyError instanceof UpstreamSearchError) {
            try {
              const fallbackHits = await requestKeyless(trimmedQuery, options)
              if (current.aborted || options.signal?.aborted) throw new SearchError('本次搜索已取消')
              return fallbackHits
            } catch (fallbackError) {
              if (current.aborted || options.signal?.aborted) throw fallbackError
            }
          }
          throw tavilyError
        }
      }
      try {
        const hits = await requestKeyless(trimmedQuery, options)
        if (current.aborted || options.signal?.aborted) throw new SearchError('本次搜索已取消')
        last = { at: Date.now(), ok: true, message: null }
        return hits
      } catch (error) {
        if (current.aborted || options.signal?.aborted) throw error
        last = { at: Date.now(), ok: false, message: error instanceof Error ? error.message : '搜索失败' }
        throw error
      }
    },
  }
}
export type SearchService = ReturnType<typeof openSearch>
