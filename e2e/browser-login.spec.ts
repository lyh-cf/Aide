import { test, expect } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { start, setup } from './fixture.js'

type ChatMessage = {
  role: string
  content: unknown
  tool_calls?: { id: string }[]
  tool_call_id?: string
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('listen failed')
  return `http://127.0.0.1:${addr.port}`
}

function sse(chunk: object): string {
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
}

async function startBrowserFixtureSite() {
  const state = { xhsLoggedIn: false, feedLoaded: false }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/keyless') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="result web-result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://outdoor.example/hangzhou-weekend')}">杭州周末山野天气与徒步指南</a>
          <a class="result__snippet">本周末莫干山与九溪晴朗微风，适合竹林轻徒步。</a>
        </div>
      `)
      return
    }

    if (url.pathname === '/xiaohongshu/api/notes') {
      state.feedLoaded = Boolean(req.headers.cookie?.includes('xhs_web_session=logged-in-ok'))
      const kw = (url.searchParams.get('kw') ?? '').trim()
      const notes = [
        {
          title: '莫干山庾村竹林秘境步道',
          detail: '全程人少清幽，终点有独立山谷精品手冲咖啡馆，适合周六半日慢走。',
        },
        {
          title: '湖滨银泰网红排队美食街',
          detail: '人流密集，热门奶茶排队 90 分钟。',
        },
      ].filter((n) => !kw || n.title.includes(kw) || n.detail.includes(kw))
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ notes }))
      return
    }

    if (url.pathname === '/xiaohongshu/scan') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ confirmed: state.xhsLoggedIn }))
      return
    }

    if (url.pathname === '/xiaohongshu/explore') {
      if (!state.xhsLoggedIn) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
          <html lang="zh-CN"><head><meta charset="utf-8"><title>小红书登录</title></head>
          <body>
            <div data-login-wall="true" role="dialog">
              <h2>扫码登录小红书</h2>
              <p>请先扫码登录以查看你的个性化户外收藏与攻略笔记</p>
            </div>
            <script>
              const check = setInterval(async () => {
                const scan = await (await fetch('/xiaohongshu/scan')).json();
                if (scan.confirmed) {
                  clearInterval(check);
                  location.reload();
                }
              }, 120);
            </script>
          </body></html>`)
        return
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'xhs_web_session=logged-in-ok; Max-Age=3600; Path=/',
      })
      res.end(`<!doctype html>
        <html lang="zh-CN"><head><meta charset="utf-8"><title>小红书 · 个人户外灵感</title></head>
        <body>
          <main data-logged-in="true">
            <h1>为你推荐的周末路线</h1>
            <input id="note-kw" type="search" aria-label="筛选小红书笔记" placeholder="输入偏好词筛选" />
            <button id="filter-btn" type="button">筛选笔记</button>
            <section id="feed"><p>加载中…</p></section>
          </main>
          <script>
            async function renderNotes(kw = '') {
              const r = await fetch('/xiaohongshu/api/notes?kw=' + encodeURIComponent(kw));
              const { notes } = await r.json();
              document.getElementById('feed').innerHTML = notes.map(n =>
                '<article data-note-card><h2>' + n.title + '</h2><p>' + n.detail + '</p></article>'
              ).join('');
            }
            document.getElementById('filter-btn').addEventListener('click', () => {
              renderNotes(document.getElementById('note-kw').value);
            });
            renderNotes();
          </script>
        </body></html>`)
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  const origin = await listen(server)
  return {
    origin,
    state,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

async function startBrowserScriptedModel(fixtureOrigin: string) {
  const requests: { tools: string[]; messages: ChatMessage[] }[] = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw || '{}')
    if (!input.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }

    const tools = (input.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
    const messages: ChatMessage[] = input.messages ?? []
    if (/Aide Auto Mode Security Classifier/.test(String(messages[0]?.content ?? ''))) {
      const promptText = String(messages.at(-1)?.content ?? '')
      const isBenignSearch = /"role":\s*"searchbox"|"label":\s*"(?:筛选|搜索)/.test(promptText)
      const content = promptText.includes('STAGE 1 FAST FILTER')
        ? (isBenignSearch ? 'NO' : 'YES')
        : (isBenignSearch ? 'DECISION: ALLOW' : 'DECISION: DEFER 外部写操作需人工确认')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse({ id: 'cls', object: 'chat.completion.chunk', created: 1, model: 'sample', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] }))
      return
    }
    requests.push({ tools, messages })

    const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
    const question = String(lastUserIdx >= 0 ? messages[lastUserIdx]?.content ?? '' : '')
    const toolResults = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [])
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content))

    let call: { name: string; args: Record<string, unknown> } | null = null
    let answer = '已处理完成。'

    if (question.includes('搜一下杭州周末最新户外天气')) {
      if (toolResults.length === 0) {
        call = { name: 'web_search', args: { query: '杭州 周末 户外徒步 天气' } }
      } else {
        const link = toolResults[0]?.match(/https:\/\/outdoor\.example\/\S+/)?.[0] ?? ''
        answer = `已通过默认免配置搜索查到本周末户外资讯：\n${link}`
      }
    } else if (question.includes('记住，我平时喜欢人少安静的竹林徒步与精品手冲咖啡')) {
      if (toolResults.length === 0) {
        call = {
          name: 'remember',
          args: {
            text: '平时喜欢人少安静的竹林徒步与精品手冲咖啡',
            quote: '我平时喜欢人少安静的竹林徒步与精品手冲咖啡',
            scope: 'global',
            tier: 'core',
            topic_key: 'weekend_outdoor_pref',
          },
        }
      } else {
        answer = toolResults[0]!
      }
    } else if (question.includes('去小红书帮我看看这周末杭州周边')) {
      if (toolResults.length === 0) {
        call = {
          name: 'browser',
          args: { action: 'open', url: `${fixtureOrigin}/xiaohongshu/explore` },
        }
      } else {
        answer = '小红书当前需要扫码登录，已改用公开搜索，稍后可在右侧分栏接管。'
      }
    } else if (question.includes('小红书已经登录好了')) {
      if (toolResults.length === 0) {
        call = {
          name: 'browser',
          args: { action: 'open', url: `${fixtureOrigin}/xiaohongshu/explore` },
        }
      } else if (toolResults.length === 1) {
        const inputRef = /\[ref=(e\d+)\] \[searchbox\] 筛选小红书笔记/.exec(toolResults[0]!)?.[1] ?? 'e1'
        call = {
          name: 'browser',
          args: { action: 'type', ref: inputRef, text: '手冲咖啡' },
        }
      } else if (toolResults.length === 2) {
        const btnRef = /\[ref=(e\d+)\] \[button\] 筛选笔记/.exec(toolResults[1]!)?.[1] ?? 'e2'
        call = {
          name: 'browser',
          args: { action: 'click', ref: btnRef },
        }
      } else if (toolResults.length === 3) {
        const hasBamboo = toolResults[2]?.includes('莫干山庾村竹林秘境步道')
        call = {
          name: 'create_artifact',
          args: {
            title: '杭州周边周末竹林徒步与手冲咖啡方案',
            summary: '结合竹林徒步与手冲咖啡偏好定制的小红书实测路线',
            content: [
              '# 杭州周边周末竹林徒步与手冲咖啡方案',
              '',
              '## 路线亮点',
              hasBamboo
                ? '- **莫干山庾村竹林秘境步道**：全程人少清幽，终点直达山谷精品手冲咖啡馆。'
                : '- 未读取到目标路线',
              '',
              '## 行程建议',
              '- 周六 09:00 杭州出发，10:30 开始竹林步道慢走，13:30 山谷手冲咖啡休整。',
            ].join('\n'),
          },
        }
      } else {
        answer = '已结合你的竹林徒步与手冲咖啡偏好，从已登录的小红书采集实测笔记并生成周末方案产物。'
      }
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      sse({
        id: 'x',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'sample',
        choices: [
          call
            ? {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${toolResults.length}`,
                      type: 'function',
                      function: {
                        name: call.name,
                        arguments: JSON.stringify(call.args),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              }
            : {
                index: 0,
                delta: { role: 'assistant', content: answer },
                finish_reason: 'stop',
              },
        ],
      }),
    )
  })

  const origin = await listen(server)
  return {
    origin,
    requests,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('免配置联网搜索、受控浏览器登录态管理接管与跨动态站点偏好采集生成周末方案闭环', async ({
  page,
}) => {
  const fixture = await startBrowserFixtureSite()
  const model = await startBrowserScriptedModel(fixture.origin)
  const server = await start('0', {
    AIDE_MODEL_BASE: `${model.origin}/v1`,
    AIDE_KEYLESS_SEARCH_URL: `${fixture.origin}/keyless`,
    AIDE_BROWSER_ALLOW_LOOPBACK_TEST: '1',
  })

  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('sk-test-secret')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()

    expect(existsSync(join(server.dir, 'search.secret'))).toBe(false)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const searchCard = page.locator('#settings-search')
    await expect(
      searchCard.getByText('默认就绪 · 免配置搜索', { exact: true }),
    ).toBeVisible()

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).fill('帮我搜一下杭州周末最新户外天气与路线')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(
      page.getByRole('link', { exact: true, name: 'https://outdoor.example/hangzhou-weekend' }),
    ).toBeVisible()

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const browserSection = page.getByRole('region', { exact: true, name: '受控浏览器登录态' })
    await expect(browserSection).toBeVisible()
    for (const [name, domain] of [
      ['小红书', 'xiaohongshu.com'],
      ['Bilibili', 'bilibili.com'],
      ['知乎', 'zhihu.com'],
      ['GitHub', 'github.com'],
    ] as const) {
      const item = browserSection.getByRole('listitem', { exact: true, name: `站点 ${name}` })
      await expect(item).toContainText(domain)
      await expect(item.getByText('未登录', { exact: true })).toBeVisible()
    }

    await browserSection.getByLabel('添加自定义站点域名', { exact: true }).fill('douban.com')
    await browserSection.getByLabel('自定义站点名称', { exact: true }).fill('豆瓣')
    await browserSection.getByRole('button', { exact: true, name: '添加站点' }).click()
    await expect(
      browserSection.getByRole('listitem', { exact: true, name: '站点 豆瓣' }),
    ).toContainText('douban.com')

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page
      .getByLabel('输入消息', { exact: true })
      .fill('记住，我平时喜欢人少安静的竹林徒步与精品手冲咖啡')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const rememberTurn = page
      .locator('.chat-turn')
      .filter({ hasText: '记住，我平时喜欢人少安静的竹林徒步与精品手冲咖啡' })
      .last()
    const rememberCard = rememberTurn.getByRole('region', { exact: true, name: '待确认操作' })
    await expect(
      rememberCard.getByText('记住 平时喜欢人少安静的竹林徒步与精品手冲咖啡', { exact: true }),
    ).toBeVisible()
    await rememberCard.getByRole('button', { exact: true, name: '批准并执行' }).click()
    await expect(rememberTurn.getByText('已记住。', { exact: true })).toBeVisible()
    await rememberTurn.locator('summary').filter({ hasText: '记忆：新增 1' }).click()
    await expect(
      rememberTurn.getByText('平时喜欢人少安静的竹林徒步与精品手冲咖啡', { exact: true }),
    ).toBeVisible()

    await page.getByLabel('输入消息', { exact: true }).fill('去小红书帮我看看这周末杭州周边去哪玩')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const browser = page.getByRole('complementary', { exact: true, name: '受控浏览器' })
    await browser.getByRole('button', { exact: true, name: '改用公开搜索' }).click()
    await expect(page.getByText(/小红书当前需要扫码登录/)).toBeVisible()
    await browser.getByRole('button', { exact: true, name: '关闭受控浏览器' }).click()

    const handoffBanner = page.getByRole('region', { exact: true,
      name: '受控浏览器登录接管提示',
    })
    const localSite = new URL(fixture.origin).host
    await expect(handoffBanner).toContainText('待回电脑重新登录 ' + localSite)

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const xhsItem = browserSection.getByRole('listitem', { exact: true, name: '站点 ' + localSite })
    await expect(
      xhsItem.getByText('需重新扫码或验证', { exact: true }),
    ).toBeVisible()
    await expect(
      browserSection.getByRole('status', { exact: true, name: '待重新登录提醒' }),
    ).toContainText(localSite)

    const handoff = page.waitForResponse((res) => res.url().endsWith('/browser/handoff'))
    await xhsItem.getByRole('button', { exact: true, name: '打开浏览器登录' }).click()
    expect(await (await handoff).json()).toMatchObject({
      mode: 'web_panel', handoffActive: true, sessionId: expect.any(String),
    })
    await expect(browser.getByRole('button', { exact: true, name: '接管' })).toBeVisible()
    fixture.state.xhsLoggedIn = true
    await expect.poll(() => fixture.state.feedLoaded).toBe(true)
    await xhsItem.getByRole('button', { exact: true, name: '我已完成登录' }).click()
    await expect(
      xhsItem.getByText('已保存登录态', { exact: true }),
    ).toBeVisible()

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(handoffBanner).toHaveCount(0)
    await page
      .getByLabel('输入消息', { exact: true })
      .fill('小红书已经登录好了，结合我平时喜好采集周末攻略并生成一份方案')
    await page.getByRole('button', { name: '发送', exact: true }).click()

    await expect(
      page.getByText(/已结合你的竹林徒步与手冲咖啡偏好/),
    ).toBeVisible({ timeout: 15_000 })
    const artifactBtn = page
      .locator('.turn-artifact-open')
      .filter({ hasText: '杭州周边周末竹林徒步与手冲咖啡方案' })
    await expect(artifactBtn).toBeVisible()
    await artifactBtn.click()
    const drawer = page.getByRole('complementary', { exact: true, name: '产物预览' })
    await expect(drawer).toContainText('莫干山庾村竹林秘境步道')
    await expect(drawer).toContainText('山谷精品手冲咖啡馆')

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await xhsItem.getByRole('button', { exact: true, name: '清除站点 Cookie' }).click()
    await expect(xhsItem.getByText('未登录', { exact: true })).toBeVisible()
  } finally {
    await server.stop()
    model.close()
    fixture.close()
  }
})
