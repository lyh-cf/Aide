import { test, expect, type Page } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

type Message = { role: string; content: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return 'http://127.0.0.1:' + addr.port
}

function sse(chunk: object) {
  return 'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n'
}

/** 可控模型：先按题意调用工具，拿到工具结果后据此作答。 */
async function scriptedModel() {
  const requests: { tools: string[]; messages: Message[] }[] = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const tools = (input.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
    const messages: Message[] = input.messages
    requests.push({ tools, messages })
    const question = String(
      [...messages].reverse().find((m) => m.role === 'user')?.content ?? '',
    )
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    let call: { name: string; args: object } | null = null
    let answer = '普通答复'
    if (question === '核对两批长搜索') {
      if (results.length < 2) call = { name: 'web_search', args: { query: `长结果${results.length}`, max_results: 20 } }
      else answer = '两批搜索已完成'
    } else if (question.includes('Java') && tools.includes('web_search')) {
      if (!results.length)
        call = { name: 'web_search', args: { query: 'Java 开发工程师 服务端 招聘', max_results: 10 } }
      else answer = '找到这些在招岗位：\n' + (results[0]!.match(/https:\/\/jobs\.example\/\S+/g) ?? []).join('\n')
    } else if (question.includes('Java')) {
      answer = '尚未配置联网搜索'
    } else if (question.includes('每天早上') && tools.includes('create_delegation')) {
      if (!results.length)
        call = {
          name: 'create_delegation',
          args: {
            title: 'AI 圈早报',
            instruction:
              '搜索过去一天 AI 圈的重要新闻，重点关注 @poteto 的公开动态，附原始链接。\n选题要求：\n- 不选融资类新闻\n- 优先开源模型进展\n- 每条 2–4 句说明\n输出格式：标题注明日期，按重要性排序编号。',
            schedule: 'daily',
            time_of_day: '09:00',
          },
        }
      else answer = '好的。' + results[0]
    } else if (question.includes('反复核对委托') && tools.includes('list_delegations')) {
      if (results.length < 4) call = { name: 'list_delegations', args: {} }
      else answer = '核对完了，目前没有委托。'
    } else if (question.includes('我是做后端的') && tools.includes('suggest_memory')) {
      if (!results.length) call = { name: 'suggest_memory', args: { text: '用户是后端工程师，主要写 Go', quote: '我是做后端的，平时主要写 Go' } }
      else answer = '推荐《Go 语言设计与实现》。'
    } else if (question.includes('我是左撇子') && tools.includes('suggest_memory')) {
      if (!results.length) call = { name: 'suggest_memory', args: { text: '用户是左撇子', quote: '我是左撇子' } }
      else answer = '推荐对称鼠标。'
    } else if (question.includes('刚才那个帮我记一下') && tools.includes('remember')) {
      if (!results.length) call = { name: 'remember', args: { text: '用户是左撇子', quote: '帮我记一下', scope: 'global' } }
      else answer = results[0]!
    } else if (question.includes('我对花生过敏') && tools.includes('remember')) {
      if (!results.length) call = { name: 'remember', args: { text: '对花生过敏', quote: '我对花生过敏', scope: 'global' } }
      else answer = results[0]!
    } else if (question.includes('现在执行委托「夜间整理」')) {
      answer = '后台交付：已整理完三条要点。'
    } else if (question.includes('睡前') && tools.includes('create_delegation')) {
      if (!results.length)
        call = {
          name: 'create_delegation',
          args: { title: '夜间整理', instruction: '整理今天讨论过的三条要点', schedule: 'now' },
        }
      else answer = results[0]!
    } else if (question.includes('不要再推送')) {
      if (!results.length) call = { name: 'list_delegations', args: {} }
      else if (results.length === 1) {
        const id = /- AI 圈早报｜后台委托｜.*｜id=([0-9a-f-]{36})/.exec(results[0]!)?.[1]
        call = { name: 'control_delegation', args: { id, action: 'cancel' } }
      } else answer = results[1]!
    } else if (question.includes('读一下') && tools.includes('fetch_page')) {
      const url = /https?:\/\/\S+/.exec(question)![0]
      if (!results.length) call = { name: 'fetch_page', args: { url } }
      else answer = '网页结果：' + results[0]!.split('\n').slice(1, 7).join(' ')
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      sse({
        id: 'x',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [
          call
            ? {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    { index: 0, id: 'call_' + results.length, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } },
                  ],
                },
                finish_reason: 'tool_calls',
              }
            : { index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' },
        ],
      }),
    )
  })
  const origin = await listen(server)
  return { origin, requests, close: () => (server.closeAllConnections(), server.close()) }
}

/** 搜索服务替身：校验密钥，返回固定岗位结果。 */
async function fakeTavily() {
  const queries: string[] = []
  const keylessQueries: string[] = []
  const control = { status: 200, slow: false, started: false, closed: false, oversized: false }
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/keyless')) {
      const parsed = new URL(req.url, 'http://127.0.0.1')
      keylessQueries.push(parsed.searchParams.get('q') ?? '')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(
        `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://jobs.example/keyless-java')}">Java 服务端工程师（免配置搜索）</a><a class="result__snippet">杭州 · 免配置默认搜索结果</a></div>`,
      )
      return
    }
    let raw = ''
    for await (const part of req) raw += part
    res.setHeader('content-type', 'application/json')
    if (control.status !== 200) {
      res.statusCode = control.status
      res.end('{}')
      return
    }
    if (req.headers.authorization !== 'Bearer tvly-test-key') {
      res.statusCode = 401
      res.end('{}')
      return
    }
    const query = JSON.parse(raw).query
    queries.push(query)
    if (query.startsWith('长结果')) {
      const results = Array.from({ length: 20 }, (_, i) => ({
        title: `${query}公告${i}`, url: `https://news.example/${i}/` + 'a'.repeat(1350), content: `依据${i} ` + '合成'.repeat(720),
      }))
      res.end(JSON.stringify({ results }))
      return
    }
    if (control.slow) {
      res.on('close', () => { control.closed = true })
      res.write('{"results":[')
      control.started = true
      return
    }
    if (control.oversized) {
      res.end(JSON.stringify({ results: [], padding: 'x'.repeat(2 * 1024 * 1024) }))
      return
    }
    res.end(
      JSON.stringify({
        results: [
          { title: 'Java 开发工程师 - 示例公司', url: 'https://jobs.example/java-1', content: '上海 · Spring Boot', published_date: '2026-12-16' },
          { title: '服务端开发工程师 - 示例公司', url: 'https://jobs.example/backend-2', content: '杭州 · 高并发', published_date: null },
        ],
      }),
    )
  })
  const origin = await listen(server)
  return { origin, queries, keylessQueries, control, close: () => (server.closeAllConnections(), server.close()) }
}

async function boot(page: Page, env: NodeJS.ProcessEnv = {}) {
  const model = await scriptedModel()
  const tavily = await fakeTavily()
  const server = await start('0', {
    AIDE_MODEL_BASE: model.origin + '/v1',
    AIDE_SEARCH_BASE: tavily.origin,
    AIDE_KEYLESS_SEARCH_URL: tavily.origin + '/keyless',
    ...env,
  })
  await setup(page, server.address)
  await page.getByLabel('模型名称').fill('sample')
  await page.getByLabel('API 密钥').fill('test-secret')
  await page.getByText('验证并保存').click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  // 默认免打扰为 22:00 至 07:00，关掉它，让通知立即可见，结果不随运行时刻变化
  const off = await page.request.put(server.address + '/api/private/notifications/preferences', {
    headers: { origin: server.address },
    data: { timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 },
  })
  expect(off.status()).toBe(204)
  return {
    model,
    tavily,
    server,
    async ask(question: string) {
      await page.getByRole('button', { name: '主对话', exact: true }).click()
      await page.getByLabel('输入消息').fill(question)
      await page.getByRole('button', { name: '发送', exact: true }).click()
    },
    async close() {
      await server.stop()
      model.close()
      tavily.close()
    },
  }
}

test('停止慢搜索释放连接并保留上一次状态，超限响应在工具和设置里明确报错', async ({ page }) => {
  const app = await boot(page)
  try {
    const card = page.locator('#settings-search')
    await card.getByLabel('Tavily 搜索密钥').fill('tvly-test-key')
    await card.getByRole('button', { name: '保存搜索密钥' }).click()
    await expect(card.getByText('已启用 · Tavily')).toBeVisible()
    const info = async () => (await page.request.get(app.server.address + '/api/private/search')).json()
    const before = await info()
    expect(before.last.ok).toBe(true)
    const control = app.tavily.control
    control.slow = true
    await app.ask('查一下 Java 新闻')
    await expect.poll(() => control.started).toBe(true)
    expect(control.closed).toBe(false)
    await page.getByRole('button', { name: '停止回答' }).click()
    await expect.poll(() => control.closed, { timeout: 2500 }).toBe(true)
    await expect(page.getByText('已停止，以下为停止前写出的部分')).toBeVisible()
    expect(await info()).toEqual(before)
    control.slow = false
    control.oversized = true
    await app.ask('再查一次 Java 新闻')
    await expect(page.getByRole('article').last().getByRole('button', { name: '复制回答' })).toBeVisible()
    const tool = app.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')
    expect(tool?.content).toContain('搜索响应超过 2 MiB')
    expect(tool?.content).not.toContain('没有找到结果')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(card).toContainText('搜索响应超过 2 MiB')
    await expect(card.getByText('最近一次搜索失败', { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('两次长搜索的工具正文和占位合计不超限，保留调用配对与最新来源', async ({ page }) => {
  const app = await boot(page)
  try {
    const card = page.locator('#settings-search')
    await card.getByLabel('Tavily 搜索密钥').fill('tvly-test-key')
    await card.getByRole('button', { name: '保存搜索密钥' }).click()
    await expect(card.getByText('已启用 · Tavily')).toBeVisible()
    await app.ask('核对两批长搜索')
    await expect(page.getByText('两批搜索已完成')).toBeVisible()
    expect(app.model.requests).toHaveLength(3)
    const messages = app.model.requests[2]!.messages
    const results = messages.filter((m) => m.role === 'tool')
    expect(results.map((m) => m.tool_call_id)).toEqual(['call_0', 'call_1'])
    expect(messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? [])).toEqual(['call_0', 'call_1'])
    expect(results.reduce((sum, m) => sum + String(m.content).length, 0)).toBeLessThanOrEqual(48000)
    expect(results[0]!.content).toContain('已移出上下文')
    expect(app.tavily.queries.filter((query) => query.startsWith('长结果'))).toEqual(['长结果0', '长结果1'])
    for (let i = 0; i < 20; i++) {
      expect(results[1]!.content).toContain(`长结果1公告${i}\n`)
      expect(results[1]!.content).toContain(`https://news.example/${i}/` + 'a'.repeat(1350))
      expect(results[1]!.content).toContain(`依据${i} `)
    }
  } finally {
    await app.close()
  }
})

test('配置联网搜索后，「去给我搜索 10 条 Java 岗位」会调用搜索并返回真实链接', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('我要找Java开发工程师，或者是说服务端开发工程师，去给我搜索10条')
    await expect(page.getByRole('link', { name: 'https://jobs.example/keyless-java' })).toBeVisible()
    expect(app.tavily.queries).toEqual([])
    expect(app.tavily.keylessQueries).toContain('Java 开发工程师 服务端 招聘')

    await page.getByRole('button', { name: '设置', exact: true }).click()
    const card = page.locator('#settings-search')
    await expect(card.getByText('默认就绪 · 免配置搜索', { exact: true })).toBeVisible()
    await expect(card).toContainText('默认已启用内置免配置公开网页搜索')
    await expect(card.getByRole('link', { name: /app\.tavily\.com/ })).toHaveAttribute('href', 'https://app.tavily.com')
    await card.getByLabel('Tavily 搜索密钥').fill('tvly-wrong-key')
    await card.getByRole('button', { name: '保存搜索密钥' }).click()
    await expect(card.getByRole('alert')).toHaveText('密钥无效，请检查后重试')
    await card.getByLabel('Tavily 搜索密钥').fill('tvly-test-key')
    await card.getByRole('button', { name: '保存搜索密钥' }).click()
    await expect(card.getByRole('status')).toBeInViewport()
    await expect(card.getByText('已启用 · Tavily')).toBeVisible()

    await app.ask('我要找Java开发工程师，或者是说服务端开发工程师，去给我搜索10条')
    await expect(page.getByText('✓ 联网搜索：Java 开发工程师 服务端 招聘').nth(1)).toBeVisible()
    await expect(page.getByRole('link', { name: 'https://jobs.example/java-1' })).toBeVisible()
    expect(app.tavily.queries).toContain('Java 开发工程师 服务端 招聘')
    const last = app.model.requests.at(-1)!
    expect(last.tools).toEqual([
      'web_search',
      'fetch_page',
      'browser',
      'list_materials',
      'read_material',
      'file_read',
      'inspect_media',
      'sandbox_exec',
      'create_artifact',
      'update_artifact',
      'list_delegations',
      'control_delegation',
      'update_delegation',
      'session_search',
      'search_history',
      'suggest_memory',
      'remember',
      'forget_memory',
      'create_delegation',
    ])
    expect(JSON.stringify(last.messages)).toContain('不要说自己无法联网')
    expect(app.server.logs()).not.toContain('tvly-test-key')

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(card).toContainText(/最近一次搜索：\d{1,2}月\d{1,2}日 \d{2}:\d{2} 成功/)
    app.tavily.control.status = 432
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await app.ask('我要找Java开发工程师，或者是说服务端开发工程师，去给我搜索10条')
    await expect(page.getByText(/联网搜索：Java 开发工程师/).nth(2)).toBeVisible()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(card.getByText('最近一次搜索失败', { exact: true })).toBeVisible()
    await expect(card).toContainText('搜索额度已用尽')

    await card.getByRole('button', { name: '停用联网搜索' }).click()
    await card.getByRole('button', { name: '再点一次确认停用' }).click()
    await expect(card.getByText('默认就绪 · 免配置搜索', { exact: true })).toBeVisible()
    expect(existsSync(join(app.server.dir, 'search.secret'))).toBe(false)
  } finally {
    await app.close()
  }
})

test('「每天早上推送 AI 圈新事」直接建立每天执行的后台委托，可在对话中取消', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('那你能每天早上向我推送ai圈的新事吗，重点关注@poteto')
    await expect(page.getByText('✓ 建立委托：AI 圈早报')).toBeVisible()
    await expect(page.getByText(/已建立并生效：AI 圈早报，下次执行时间/)).toBeVisible()
    const system = JSON.stringify(app.model.requests[0]!.messages[0])
    expect(system).toContain('不要说自己无法在后台工作或定时推送')

    const list = (await (
      await page.request.get(app.server.address + '/api/private/delegations')
    ).json()) as { id: string; state: string; terms: { goal: string }; schedule: { purpose: string; timeOfDay: string; status: string } | null }[]
    const task = list.find((d) => d.terms.goal === 'AI 圈早报')!
    expect(task).toMatchObject({ state: 'Active', schedule: { purpose: 'agent', kind: 'calendar', timeOfDay: '09:00', status: 'active' } })

    const card = page.locator('#delegation-' + task.id)
    await expect(card.getByText('后台委托', { exact: true })).toBeVisible()
    await expect(card.getByText('研究资料', { exact: true })).toHaveCount(0)
    await expect(card.getByText('持续观察来源')).toHaveCount(0)
    await expect(card.getByText(/上限 \$/)).toHaveCount(0)
    await expect(card.getByText(/执行时可读取「资料与记忆」中允许外部模型处理的资料/)).toBeVisible()
    await expect(card.getByLabel('下一次执行')).toContainText('状态：生效中')
    await expect(card.getByLabel('下一次执行')).toContainText(/下次执行：\d{4}\/\d{2}\/\d{2} 09:00 ·/)
    await expect(card.getByLabel('执行规律')).toHaveText('每天 09:00')
    const instruction = card.getByLabel('每次要做的事')
    await expect(instruction).toContainText('搜索过去一天 AI 圈的重要新闻')
    const clipped = () => instruction.evaluate((el) => el.scrollHeight > el.clientHeight + 1)
    expect(await clipped()).toBe(true)
    await card.getByRole('button', { name: '展开全部' }).click()
    expect(await clipped()).toBe(false)
    expect(await instruction.innerText()).toContain('选题要求：\n- 不选融资类新闻\n- 优先开源模型进展')
    await card.getByRole('button', { name: '收起' }).click()
    expect(await clipped()).toBe(true)
    await expect(card.getByRole('button', { name: '查看最近一次结果' })).toHaveCount(0)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByLabel('输入消息')).toBeVisible()
    await expect(page.getByRole('region', { name: '委托进展简报' })).toHaveCount(0)
    await expect(page.getByText('已就绪可验收')).toHaveCount(0)
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    await card.getByRole('button', { name: '暂停', exact: true }).click()
    await expect(card.getByText('已暂停', { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.locator('#delegation-' + task.id).getByText('已暂停', { exact: true })).toBeVisible()
    const paused = (await (
      await page.request.get(app.server.address + '/api/private/delegations')
    ).json()) as typeof list
    expect(paused.find((d) => d.id === task.id)).toMatchObject({ state: 'Paused', schedule: { status: 'paused' } })
    await page.locator('#delegation-' + task.id).getByRole('button', { name: '恢复', exact: true }).click()
    await expect(page.locator('#delegation-' + task.id).getByText('约定已生效', { exact: true })).toBeVisible()

    // 在卡片上修改：只改名称、每次要做的事与完成标准，保存后立即生效
    const card2 = page.locator('#delegation-' + task.id)
    await card2.getByRole('button', { name: '修改', exact: true }).click()
    const form = card2.locator('.revision-form')
    await expect(form.getByLabel('名称')).toHaveValue('AI 圈早报')
    await expect(form.getByLabel('每次要做的事')).toHaveValue(/选题要求：\n- 不选融资类新闻/)
    await expect(form.getByLabel('项目与版本')).toHaveCount(0)
    await expect(form.getByLabel('费用上限（美元）')).toHaveCount(0)
    await form.getByLabel('每次要做的事').fill('搜索过去一天 AI 圈的重要新闻。\n- 只看开源模型')
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect(card2.getByText('已保存，下次执行按新的要求')).toBeVisible()
    await expect(card2.getByLabel('每次要做的事')).toHaveText('搜索过去一天 AI 圈的重要新闻。\n- 只看开源模型')
    await expect(card2.getByRole('region', { name: '待应用修订' })).toHaveCount(0)
    await expect(card2.getByText('约定 v2')).toBeVisible()

    await app.ask('以后不要再推送 AI 圈早报了')
    await expect(page.getByText('✓ 查看我的委托')).toBeVisible()
    await expect(page.getByText('✓ 取消委托')).toBeVisible()
    await expect(page.getByText('已取消「AI 圈早报」。')).toBeVisible()
    const after = (await (
      await page.request.get(app.server.address + '/api/private/delegations')
    ).json()) as typeof list
    expect(after.find((d) => d.id === task.id)).toMatchObject({ state: 'Cancelled', schedule: { status: 'cancelled' } })
  } finally {
    await app.close()
  }
})

async function pageServer() {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(
      '<html><head><title>Java 后端工程师 &amp; 示例</title><script><!-- window.secret=1</script></head>' +
        '<body><h1>岗位职责</h1><p>负责 Spring Boot 服务&nbsp;设计</p><ul><li>五年经验</li></ul></body></html>',
    )
  })
  const origin = await listen(server)
  return { origin, close: () => (server.closeAllConnections(), server.close()) }
}

test('对话中记住的事在设置里显示来源对话，点一下回到那次对话', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('记住，我对花生过敏')
    await expect(page.getByText('已记住（长期）：对花生过敏')).toBeVisible()
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const card = page.getByRole('region', { name: '记忆 对花生过敏' })
    await expect(card).toContainText('长期 · 生效中')
    await card.getByRole('button', { name: /^来自 .+ 的对话$/ }).click()
    const turn = page.locator('article:focus, [id]:focus')
    await expect(turn).toContainText('记住，我对花生过敏')
  } finally {
    await app.close()
  }
})

test('顺带提到的长期事实在回答下方建议记住：点「记住」写入个人记忆，点「不用」不写入', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('我是做后端的，平时主要写 Go。推荐一本书')
    const box = page.getByRole('complementary', { name: '建议记住' })
    await expect(box).toContainText('用户是后端工程师，主要写 Go')
    await box.getByRole('button', { name: '记住' }).click()
    await expect(box).toContainText('已记住：用户是后端工程师，主要写 Go')
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await expect(page.getByRole('region', { name: '记忆 用户是后端工程师，主要写 Go' })).toContainText('长期 · 生效中')

    await app.ask('我是做后端的，平时主要写 Go。再推荐一本')
    const second = page.getByRole('complementary', { name: '建议记住' }).filter({ hasText: '要把这条记为长期记忆吗' })
    await second.getByRole('button', { name: '不用' }).click()
    await expect(second).toHaveCount(0)
    const memories = (await (await page.request.get(app.server.address + '/api/private/memories/all')).json()) as unknown[]
    expect(memories).toHaveLength(1)

    await app.ask('我是做后端的，平时主要写 Go。第三本呢')
    const third = page.getByRole('complementary', { name: '建议记住' }).filter({ hasText: '要把这条记为长期记忆吗' })
    await third.getByRole('button', { name: '改一下' }).click()
    await third.getByLabel('要记住的内容').fill('用户是 Go 后端工程师')
    await third.getByRole('button', { name: '记住' }).click()
    await expect(page.getByText('已记住：用户是 Go 后端工程师。')).toBeVisible()
    const after = (await (await page.request.get(app.server.address + '/api/private/memories/all')).json()) as { text: string; quote: string }[]
    expect(after.find((m) => m.text === '用户是 Go 后端工程师')?.quote).toBe('我是做后端的，平时主要写 Go')
  } finally {
    await app.close()
  }
})

test('回答下方的建议还没处理时，在对话里说“记一下”：那张卡片不刷新页面就变成已记住，只写入一条记忆', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('我是左撇子，买什么鼠标合适')
    const box = page.getByRole('complementary', { name: '建议记住' })
    await expect(box).toContainText('要把这条记为长期记忆吗')
    await app.ask('对，刚才那个帮我记一下')
    await expect(page.getByText('这是回答下方那条建议，已标为记住', { exact: false })).toBeVisible()
    await expect(box).toContainText('已记住：用户是左撇子')
    await expect(box.getByRole('button', { name: '记住' })).toHaveCount(0)
    const memories = (await (await page.request.get(app.server.address + '/api/private/memories/all')).json()) as { text: string; quote: string }[]
    expect(memories).toEqual([expect.objectContaining({ text: '用户是左撇子', quote: '我是左撇子' })])
  } finally {
    await app.close()
  }
})

test('一轮用了很多次工具时，答完后收成一行摘要，点开才显示每一项；三次以内照常列出', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('帮我反复核对委托')
    await expect(page.getByText('核对完了，目前没有委托。')).toBeVisible()
    const group = page.getByRole('group', { name: '工具调用摘要' })
    await expect(group.locator('summary')).toHaveText('用了 4 次工具：查看我的委托 4 次')
    const chips = group.getByRole('list', { name: '工具调用' })
    await expect(chips).toBeHidden()
    await group.locator('summary').click()
    await expect(chips.getByRole('listitem')).toHaveCount(4)

    await app.ask('每天早上推送 AI 新闻')
    await expect(page.getByText('✓ 建立委托：AI 圈早报')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('免打扰期间送达的结果：抽屉写明通知何时送达，可以现在就看，标题保持原样', async ({ page }) => {
  const app = await boot(page)
  try {
    const now = new Date(Date.now() + 8 * 3600000)
    const hhmm = (h: number) => String((h + 24) % 24).padStart(2, '0') + ':' + String(now.getUTCMinutes()).padStart(2, '0')
    const end = hhmm(now.getUTCHours() + 2)
    const set = await page.request.put(app.server.address + '/api/private/notifications/preferences', {
      headers: { origin: app.server.address },
      data: { timezone: 'Asia/Shanghai', dndStart: hhmm(now.getUTCHours() - 1), dndEnd: end, digestMinutes: 0 },
    })
    expect(set.status()).toBe(204)
    await app.ask('睡前把今天讨论的要点交给你整理，明早我来看')
    await expect(page.getByText('后台交付：已整理完三条要点。')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('.notif-badge')).toHaveText('1 待送达', { timeout: 5000 })
    await page.getByText('站内通知', { exact: true }).click()
    const drawer = page.locator('.notifications-drawer')
    await expect(drawer).toContainText(new RegExp(`免打扰中，1 条通知将在 (明天 )?${end} 送达`))
    await expect(drawer).not.toContainText('暂无站内通知')
    const close = await drawer.getByRole('button', { name: '收起' }).boundingBox()
    expect(close!.height).toBeLessThan(40)
    await drawer.getByRole('button', { name: '现在就看' }).click()
    const notice = page.getByRole('region', { name: '站内通知项' }).filter({ hasText: '夜间整理 已完成' })
    await expect(notice).toBeVisible()
    await expect(notice.getByRole('button', { name: '查看结果' })).toBeVisible()
    await expect(drawer).not.toContainText('待发送通知摘要')
  } finally {
    await app.close()
  }
})

test('网页只读到前一部分时，模型能区分已取得的正文和未读取的后文', async ({ page }) => {
  const site = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end('<head><title>样本标题</title></head><p>首段证据</p><script>' + 'x'.repeat(2 * 1024 * 1024) + '</script><p>末尾证据</p>')
  })
  const origin = await listen(site)
  const app = await boot(page, { AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1' })
  try {
    await app.ask('读一下 ' + origin + '/article')
    const answer = page.getByText(/网页结果：/)
    await expect(answer).toContainText('只读取了前 2 MiB')
    await expect(answer).toContainText('首段证据')
    const tool = String(app.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')?.content)
    expect(tool).toContain('不可信资料')
    expect(tool).not.toContain('末尾证据')
    expect(tool).not.toContain('xxxx')
    expect(tool).not.toContain('offset=')
  } finally {
    await app.close()
    site.closeAllConnections()
    site.close()
  }
})

test('点击停止回答会关闭正在读取的网页连接', async ({ page }) => {
  let started = false
  let closed = false
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.on('close', () => { closed = true })
    res.write('正文还没结束')
    started = true
  })
  const origin = await listen(site)
  const app = await boot(page, { AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1' })
  try {
    await app.ask('读一下 ' + origin + '/slow')
    await expect.poll(() => started).toBe(true)
    expect(closed).toBe(false)
    await page.getByRole('button', { name: '停止回答' }).click()
    await expect.poll(() => closed, { timeout: 2500 }).toBe(true)
    await expect(page.getByText('已停止，以下为停止前写出的部分')).toBeVisible()
    expect(app.model.requests).toHaveLength(1)
  } finally {
    site.closeAllConnections()
    site.close()
    await app.close()
  }
})

test('对话中读取用户给的网页正文：去掉脚本只保留正文；指向本机的地址被拒绝', async ({ page }) => {
  const site = await pageServer()
  const allowed = await boot(page, { AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1' })
  try {
    await allowed.ask('帮我读一下 ' + site.origin + '/job/1')
    await expect(page.getByText(/✓ 读取网页/)).toBeVisible()
    const answer = page.getByText(/网页结果：/)
    await expect(answer).toContainText('标题：Java 后端工程师 & 示例')
    await expect(answer).toContainText('岗位职责 负责 Spring Boot 服务 设计')
    await expect(answer).not.toContainText('window.secret')
  } finally {
    await allowed.close()
  }
  const guarded = await boot(page)
  try {
    await guarded.ask('帮我读一下 ' + site.origin + '/job/1')
    await expect(page.getByText(/⚠️ 读取网页/)).toBeVisible()
    const toolResult = guarded.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')
    expect(String(toolResult?.content)).toContain('来源不能指向本机、内网或保留地址')
  } finally {
    await guarded.close()
    site.close()
  }
})

test('「睡前交给你」立即在后台执行，结果自动出现在对话里，委托显示已完成', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('睡前把今天讨论的要点交给你整理，明早我来看')
    await expect(page.getByText('✓ 建立委托：夜间整理')).toBeVisible()
    await expect(page.getByText(/已建立并开始在后台执行：夜间整理/)).toBeVisible()
    await expect(page.getByText('委托「夜间整理」 · 后台执行')).toBeVisible({ timeout: 10000 })
    await expect(page.getByText('后台交付：已整理完三条要点。')).toBeVisible()
    await expect
      .poll(async () => {
        const list = (await (await page.request.get(app.server.address + '/api/private/delegations')).json()) as {
          terms: { goal: string }
          state: string
          runState: string | null
        }[]
        const item = list.find((d) => d.terms.goal === '夜间整理')
        return item && `${item.state}:${item.runState}`
      })
      .toBe('Completed:succeeded')
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    await expect(page.getByText('已完成').first()).toBeVisible()
    await expect(page.getByLabel('执行用量').first()).toContainText('已执行 1 次')
    await page.getByRole('button', { name: '查看最近一次结果' }).first().click()
    const delivered = page.getByRole('article').filter({ hasText: '后台交付：已整理完三条要点。' })
    await expect(delivered).toBeFocused()
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()

    const badge = page.locator('.notif-badge')
    await expect(badge).toHaveText('1', { timeout: 5000 })
    await page.getByText('站内通知', { exact: true }).click()
    const notice = page.getByRole('region', { name: '站内通知项' }).filter({ hasText: '夜间整理 已完成' })
    await expect(notice).toBeVisible()
    await expect(notice.getByText('新', { exact: true })).toBeVisible()
    await expect(badge).toHaveText('1')
    await notice.getByRole('button', { name: '查看结果' }).click()
    await expect(page.getByLabel('输入消息')).toBeVisible()
    const result = page.getByRole('article').filter({ hasText: '后台交付：已整理完三条要点。' })
    await expect(result).toBeFocused()
    await expect(result).toBeInViewport()
    await expect(page.locator('.notifications-drawer')).toBeHidden()
    await expect(badge).toBeHidden()
    await page.reload()
    await expect(page.getByText('站内通知', { exact: true })).toBeVisible()
    await expect(page.locator('.notif-badge')).toBeHidden()
  } finally {
    await app.close()
  }
})

test('执行过的后台委托可以在「我的委托」里删除，对话里的执行结果保留', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('睡前把今天讨论的要点交给你整理，明早我来看')
    await expect(page.getByText('后台交付：已整理完三条要点。')).toBeVisible({ timeout: 10000 })
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const card = page.locator('.agreement').filter({ hasText: '夜间整理' })
    await expect(card.getByLabel('执行用量')).toContainText('已执行 1 次')
    await card.getByRole('button', { name: '删除委托' }).click()
    const dialog = page.getByRole('dialog', { name: '删除委托确认' })
    await expect(dialog).toContainText('删除 1 条后台执行记录')
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(card).toHaveCount(0)
    await expect(page.getByText('删除失败')).toHaveCount(0)
    const list = (await (await page.request.get(app.server.address + '/api/private/delegations')).json()) as {
      terms: { goal: string }
    }[]
    expect(list.some((d) => d.terms.goal === '夜间整理')).toBe(false)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByText('后台交付：已整理完三条要点。')).toBeVisible()
  } finally {
    await app.close()
  }
})
