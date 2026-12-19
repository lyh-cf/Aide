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

async function readResults(response: Response, maxResults: number) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) throw new SearchError('搜索密钥无效')
    if (response.status === 429) throw new SearchError('搜索请求过于频繁，请稍后再试')
    if (response.status >= 432 && response.status <= 434) throw new SearchError('搜索额度已用尽')
    throw new SearchError(`搜索服务返回 HTTP ${response.status}`)
  }
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let raw = ''
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel().catch(() => {})
      throw new SearchError('搜索响应超过 2 MiB，请减少结果条数或缩小检索范围')
    }
    raw += decoder.decode(value, { stream: true })
  }
  let data: unknown
  try {
    data = JSON.parse(raw + decoder.decode())
  } catch {
    throw new SearchError('搜索服务返回格式无效')
  }
  if (!data || typeof data !== 'object' || !('results' in data) || !Array.isArray(data.results))
    throw new SearchError('搜索服务返回格式无效')
  const hits: SearchHit[] = []
  for (const item of data.results) {
    if (typeof item?.url !== 'string' || !/^https?:\/\//.test(item.url) || item.url.length > 2000) continue
    hits.push({
      title: String(item.title ?? '').slice(0, 300),
      url: item.url,
      content: String(item.content ?? '').slice(0, 1500),
      published: typeof item.published_date === 'string' && item.published_date.length <= 64 ? item.published_date : null,
    })
    if (hits.length >= maxResults) break
  }
  if (data.results.length && !hits.length) throw new SearchError('搜索结果没有可用的来源链接')
  return hits
}

/** 联网搜索：Tavily 密钥以 0600 文件保存在数据目录，查询只发送检索词。 */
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

  async function request(apiKey: string, query: string, options: SearchOptions) {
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
      const hits = await readResults(response, maxResults)
      if (signal.aborted) throw signal.reason
      return hits
    } catch (error) {
      if (timeout.aborted) throw new SearchError('搜索服务响应超时，请稍后再试')
      if (signal.aborted) throw new SearchError('本次搜索已取消')
      if (error instanceof SearchError) throw error
      throw new SearchError('无法连接搜索服务，请检查服务所在主机的网络')
    }
  }

  // 最近一次搜索的结果只记在进程内存里，设置页据此提示额度用尽、密钥失效
  let last: { at: number; ok: boolean; message: string | null } | null = null

  return {
    info: () => ({ provider: 'tavily' as const, configured: key() !== null, last }),
    remove() {
      rmSync(file, { force: true })
      resetConfiguration()
      last = null
    },
    async configure(input: typeof SearchConfig._output) {
      const current = configuration.signal
      try {
        await request(input.key, 'Aide connectivity check', { maxResults: 1 })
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
      const apiKey = key()
      if (!apiKey) throw new SearchError('尚未配置联网搜索')
      const current = configuration.signal
      try {
        const hits = await request(apiKey, query.slice(0, 400), options)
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
