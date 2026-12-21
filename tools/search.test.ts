import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { fetchPublicPage, openSearch } from '../apps/server/src/modules/search/index.js'

const config = { key: 'sample-search-key' }
const limit = 2 * 1024 * 1024
const item = { url: 'https://news.example/1', title: '第一篇', content: '合成摘要' }
const response = () => new Response(JSON.stringify({ results: [item] }))

async function isolated(fetcher: typeof fetch, run: (search: ReturnType<typeof openSearch>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'aide-search-test-'))
  try {
    const search = openSearch(home, fetcher)
    expect(await search.configure(config)).toBe(204)
    await run(search)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test('整包按响应字节计量，正好 2 MiB 的跨块中文可用，多一字节时立即停止并保留原配置', async () => {
  let next = response
  let usedOriginal = false
  await isolated(async (_, init) => {
    usedOriginal = new Headers(init?.headers).get('authorization') === `Bearer ${config.key}`
    return next()
  }, async (search) => {
    const json = Buffer.from(JSON.stringify({ results: [item] }))
    const split = json.indexOf('篇') + 1
    const body = Buffer.concat([json, Buffer.alloc(limit - json.length, 32)])
    next = () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(body.subarray(0, split))
        c.enqueue(body.subarray(split))
        c.close()
      },
    }))
    expect(await search.search('测试')).toEqual([{ ...item, published: null }])
    let pulls = 0
    let cancelled = false
    next = () => new Response(new ReadableStream({
      pull(c) {
        if (++pulls > 2) throw Error('越界后又读取了一块')
        c.enqueue(pulls === 1 ? body : Buffer.from(' '))
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }))
    await expect(search.search('超限')).rejects.toThrow('搜索响应超过 2 MiB')
    expect({ pulls, cancelled }).toEqual({ pulls: 2, cancelled: true })
    expect(search.info().last?.ok).toBe(false)
    next = () => new Response(Buffer.concat([body, Buffer.from(' ')]))
    expect(await search.configure({ key: 'another-sample-key' })).toBe(502)
    expect(usedOriginal).toBe(false)
    expect(search.info().configured).toBe(true)
    next = response
    expect((await search.search('重试'))[0]?.title).toBe(item.title)
    expect(usedOriginal).toBe(true)
    expect(search.info().last?.ok).toBe(true)
  })
})

test('搜索按可用结果计数，超长地址整条略过，发布日期有界', async () => {
  await isolated(async () => new Response(JSON.stringify({ results: [
    { ...item, url: 'https://news.example/' + 'x'.repeat(2000) },
    { ...item, published_date: 'x'.repeat(5000) },
    { ...item, url: 'https://news.example/2' },
  ] })), async (search) => {
    const hits = await search.search('新闻', { maxResults: 1 })
    expect(hits).toEqual([{ ...item, published: null }])
  })
})

test('不要让取消的搜索覆盖旧诊断，停用或替换配置后丢弃迟到结果', async () => {
  let release!: () => void
  let captured: AbortSignal | null | undefined
  await isolated(async (_, init) => {
    if (String(init?.body).includes('等待')) {
      captured = init?.signal
      await new Promise<void>((resolve) => { release = resolve })
    }
    return response()
  }, async (search) => {
    for (const action of ['cancel', 'replace', 'remove']) {
      const controller = new AbortController()
      const pending = search.search('等待', { signal: controller.signal })
      if (action === 'cancel') controller.abort()
      if (action === 'replace') expect(await search.configure({ key: 'replacement-key' })).toBe(204)
      if (action === 'remove') search.remove()
      const before = search.info()
      release()
      await expect(pending).rejects.toThrow()
      expect(captured?.aborted).toBe(true)
      expect(search.info()).toEqual(before)
    }
    expect(search.info()).toMatchObject({ configured: false, last: null })
  })
})

test('服务自身的超时更新诊断，之后主动停止不覆盖该错误', async () => {
  await isolated(async () => response(), async (search) => {
    const timeout = new AbortController()
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    try {
      const pending = search.search('超时')
      timeout.abort()
      await expect(pending).rejects.toThrow('搜索服务响应超时')
      const previous = search.info().last
      expect(previous?.ok).toBe(false)
      const stop = new AbortController()
      const cancelled = search.search('停止', { signal: stop.signal })
      stop.abort()
      await expect(cancelled).rejects.toThrow('本次搜索已取消')
      expect(search.info().last).toEqual(previous)
    } finally {
      clock.mockRestore()
    }
  })
})

test('已经停止的执行不启动新的搜索，停用期间未完成的验证也不能重新启用', async () => {
  let calls = 0
  await isolated(async () => { calls++; return response() }, async (search) => {
    const stop = new AbortController()
    stop.abort()
    await expect(search.search('已取消', { signal: stop.signal })).rejects.toThrow('已取消')
    expect(calls).toBe(1)
    const pending = search.configure({ key: 'another-sample-key' })
    search.remove()
    expect(await pending).toBe(502)
    expect(search.info()).toMatchObject({ configured: false, last: null })
  })
})

test('搜索失败时取消错误正文，保留额度和格式错误的区别', async () => {
  let next = response
  await isolated(async () => next(), async (search) => {
    let cancelled = false
    next = () => new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 432 })
    await expect(search.search('超额')).rejects.toThrow('搜索额度已用尽')
    expect(cancelled).toBe(true)
    next = () => new Response('{')
    await expect(search.search('异常')).rejects.toThrow('搜索服务返回格式无效')
    next = () => new Response('{"results":[{"url":"无来源"}]}')
    await expect(search.search('不可用')).rejects.toThrow('没有可用的来源链接')
    next = () => new Response('{"results":[]}')
    expect(await search.search('没有匹配')).toEqual([])
  })
})

test('fetchPublicPage 按响应头或 HTML meta 声明的 GBK 字符集解码中文，未知编码安全回退 UTF-8', async () => {
  // GBK bytes for "<html><head><meta charset=\"gbk\"></head><body>中文编码正常解码</body></html>"
  // "中文编码正常解码" in GBK: D6 D0 CE C4 B1 E0 C2 EB D5 FD B3 A3 BD E2 C2 EB
  const gbkChinese = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xe0, 0xc2, 0xeb, 0xd5, 0xfd, 0xb3, 0xa3, 0xbd, 0xe2, 0xc2, 0xeb])
  const gbkHtml = Buffer.concat([
    Buffer.from('<html><head><meta charset="gbk"></head><body>', 'ascii'),
    gbkChinese,
    Buffer.from('</body></html>', 'ascii'),
  ])
  const server = createServer((req, res) => {
    if (req.url === '/header-gbk') {
      res.writeHead(200, { 'content-type': 'text/html; charset=GBK' })
      res.end(gbkHtml)
      return
    }
    if (req.url === '/meta-gbk') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(gbkHtml)
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=invalid-unknown-charset' })
    res.end(Buffer.from('UTF-8 安全回退文本', 'utf8'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const origin = `http://127.0.0.1:${port}`
  try {
    const byHeader = await fetchPublicPage(`${origin}/header-gbk`, { fixtureOrigin: origin })
    expect(byHeader.body).toContain('中文编码正常解码')
    const byMeta = await fetchPublicPage(`${origin}/meta-gbk`, { fixtureOrigin: origin })
    expect(byMeta.body).toContain('中文编码正常解码')
    const fallback = await fetchPublicPage(`${origin}/fallback`, { fixtureOrigin: origin })
    expect(fallback.body).toBe('UTF-8 安全回退文本')
  } finally {
    server.close()
  }
})
