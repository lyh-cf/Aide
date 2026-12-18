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
  maxResults?: number
  topic?: 'general' | 'news'
  timeRange?: 'day' | 'week' | 'month' | 'year' | null
}

export class SearchError extends Error {}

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

  async function request(apiKey: string, query: string, options: SearchOptions) {
    let response: Response
    try {
      response = await customFetch(base + '/search', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          max_results: Math.min(Math.max(options.maxResults ?? 8, 1), 20),
          topic: options.topic ?? 'general',
          ...(options.timeRange ? { time_range: options.timeRange } : {}),
          search_depth: 'basic',
        }),
      })
    } catch {
      throw new SearchError('无法连接搜索服务，请检查服务所在主机的网络')
    }
    if (response.status === 401 || response.status === 403)
      throw new SearchError('搜索密钥无效')
    if (response.status === 429) throw new SearchError('搜索请求过于频繁，请稍后再试')
    if (response.status >= 432 && response.status <= 434)
      throw new SearchError('搜索额度已用尽')
    if (!response.ok) throw new SearchError(`搜索服务返回 HTTP ${response.status}`)
    const data = (await response.json().catch(() => null)) as {
      results?: unknown
    } | null
    if (!Array.isArray(data?.results)) throw new SearchError('搜索服务返回格式无效')
    return data.results
      .filter(
        (item): item is Record<string, unknown> =>
          !!item && typeof item.url === 'string' && /^https?:\/\//.test(item.url),
      )
      .map(
        (item): SearchHit => ({
          title: String(item.title ?? '').slice(0, 300),
          url: String(item.url),
          content: String(item.content ?? '').slice(0, 1500),
          published:
            typeof item.published_date === 'string' ? item.published_date : null,
        }),
      )
  }

  // 最近一次搜索的结果只记在进程内存里，设置页据此提示额度用尽、密钥失效
  let last: { at: number; ok: boolean; message: string | null } | null = null

  return {
    info: () => ({ provider: 'tavily' as const, configured: key() !== null, last }),
    remove() {
      rmSync(file, { force: true })
      last = null
    },
    async configure(input: typeof SearchConfig._output) {
      try {
        await request(input.key, 'Aide connectivity check', { maxResults: 1 })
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
      last = { at: Date.now(), ok: true, message: null }
      return 204 as const
    },
    async search(query: string, options: SearchOptions = {}) {
      const apiKey = key()
      if (!apiKey) throw new SearchError('尚未配置联网搜索')
      try {
        const hits = await request(apiKey, query.slice(0, 400), options)
        last = { at: Date.now(), ok: true, message: null }
        return hits
      } catch (error) {
        last = { at: Date.now(), ok: false, message: error instanceof Error ? error.message : '搜索失败' }
        throw error
      }
    },
  }
}
export type SearchService = ReturnType<typeof openSearch>
