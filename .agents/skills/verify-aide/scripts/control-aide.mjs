#!/usr/bin/env node
import { auditLayout } from './layout-audit.mjs'
import { verifyImageChat } from './image-chat.mjs'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../..',
)

function parseArgs(argv) {
  const [subcommand = '', ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]
    if (key?.startsWith('--')) {
      flags[key.slice(2)] = rest[i + 1] ?? 'true'
      i++
    }
  }
  return { subcommand, flags }
}

function pathsFor(runId, customEvidence) {
  if (!runId || !/^[a-zA-Z0-9._-]+$/.test(runId)) {
    throw new Error('Provide a safe --run-id (letters, digits, ., _, -)')
  }
  const home = join(tmpdir(), `aide-verify-${runId}`)
  const sourceRoot = join(tmpdir(), `aide-src-${runId}`)
  const evidenceDir = resolve(
    customEvidence ?? join(tmpdir(), `aide-verify-evidence-${runId}`),
  )
  return {
    home,
    sourceRoot,
    evidenceDir,
    metaFile: join(home, 'instance.json'),
    serverLog: join(home, 'server.log'),
    mockLog: join(home, 'mock.log'),
  }
}

const SECRETS = ['verify-key-a', 'verify-key-b', 'verify-tavily-key']
const leaksSecret = (text) => SECRETS.some((secret) => text.includes(secret))

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM')
  }
}

async function waitForLine(file, pattern, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const content = readFileSync(file, 'utf8')
      const match = pattern.exec(content)
      if (match) return match[0].trim()
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(`Timed out waiting for ${pattern} in ${file}`)
}

const MOCK_SERVER_SOURCE = `
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

let paged = false
let releases = [
  {
    id: 1,
    tag_name: 'v1.0.0',
    body: '常规文档更新，不影响循环设计。',
    html_url: 'https://example.test/releases/1',
    published_at: '2026-12-15T00:00:00Z',
  },
]

const jobsPayload = {
  jobs: [
    {
      id: 501,
      title: 'AI Agent Runtime Engineer',
      location: { name: '上海' },
      absolute_url: 'https://example.test/jobs/501',
      content: 'TypeScript SQLite Agent Loop runtime architecture',
      updated_at: '2026-12-16T00:00:00Z',
    },
    {
      id: 502,
      title: 'AI Agent Runtime Engineer',
      location: { name: '深圳' },
      absolute_url: 'https://example.test/jobs/502',
      content: 'TypeScript SQLite Agent Loop runtime architecture',
      updated_at: '2026-12-16T00:00:00Z',
    },
  ],
  meta: { total: 2 },
}

function sseReply(res, content, toolCall) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (toolCall) {
    const chunk = {
      id: 'chatcmpl-' + randomUUID(),
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_' + randomUUID().slice(0, 8),
                type: 'function',
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.args),
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    }
    res.write('data: ' + JSON.stringify(chunk) + '\\n\\n')
    res.end('data: [DONE]\\n\\n')
    return
  }
  const chunk = {
    id: 'chatcmpl-' + randomUUID(),
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
  }
  res.write('data: ' + JSON.stringify(chunk) + '\\n\\n')
  res.end('data: [DONE]\\n\\n')
}

const server = createServer(async (req, res) => {
  const url = req.url || '/'
  if (url === '/fixtures/long-page') {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<p>合成报道首段</p><script>' + 'x'.repeat(2 * 1024 * 1024) + '</script><p>合成报道尾段</p>')
    return
  }
  if (url === '/fixtures/jobs') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(jobsPayload))
    return
  }
  if (url === '/fixtures/releases' && req.method === 'GET') {
    res.setHeader('content-type', 'application/json')
    if (paged) res.setHeader('link', '</fixtures/releases?page=2>; rel="next"')
    res.end(JSON.stringify(paged ? releases.slice(-1) : releases))
    return
  }
  if (url === '/fixtures/releases/restore' && req.method === 'POST') {
    paged = false
    res.writeHead(204)
    res.end()
    return
  }
  if (url === '/fixtures/releases/bump' && req.method === 'POST') {
    paged = true
    releases = [
      ...releases,
      {
        id: 2,
        tag_name: 'v2.0.0 breaking change',
        body: 'breaking change 调整工具调用循环接口。',
        html_url: 'https://example.test/releases/2',
        published_at: '2026-12-16T08:00:00Z',
      },
    ]
    res.writeHead(204)
    res.end()
    return
  }
  if (url === '/tavily/search' && req.method === 'POST') {
    if (req.headers.authorization !== 'Bearer verify-tavily-key') {
      res.writeHead(401)
      res.end('invalid key')
      return
    }
    res.setHeader('content-type', 'application/json')
    let payload = ''
    for await (const part of req) payload += part
    const query = JSON.parse(payload).query
    if (query.startsWith('合成预算搜索')) {
      const results = Array.from({ length: 20 }, (_, i) => ({
        title: query + '条目' + i, url: 'https://news.example/' + i + '/' + 'a'.repeat(1350),
        content: '依据' + i + ' ' + '合成'.repeat(720),
      }))
      res.end(JSON.stringify({ results }))
      return
    }
    if (query === '合成超限新闻') {
      res.end(JSON.stringify({ results: [], padding: 'x'.repeat(2 * 1024 * 1024) }))
      return
    }
    res.end(
      JSON.stringify({
        results: [
          { title: '模拟搜索结果', url: 'https://example.test/search/1', content: '摘要' },
        ],
      }),
    )
    return
  }

  const expectedKey = url.startsWith('/provider-a/')
    ? 'Bearer verify-key-a'
    : url.startsWith('/provider-b/')
      ? 'Bearer verify-key-b'
      : ''
  if (expectedKey && req.method === 'GET' && url.endsWith('/models') && req.headers.authorization === expectedKey) {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({data: [{id: 'model-a1'}, {id: 'model-a2'}]}))
    return
  }
  if (!expectedKey || !url.endsWith('/chat/completions')) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  if (req.headers.authorization !== expectedKey) {
    res.writeHead(401)
    res.end('invalid key')
    return
  }
  req.setEncoding('utf8')
  let raw = ''
  for await (const part of req) raw += part
  const body = JSON.parse(raw || '{}')
  if (!body.stream) {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'OK' } }],
      }),
    )
    return
  }
  const hasTools =
    Array.isArray(body.tools) &&
    body.tools.some((t) => t.function?.name === 'read_source')
  if (hasTools) {
    const toolResults = (body.messages || []).filter((m) => m.role === 'tool')
    const nextFile = ['package-lock.json', 'main.ts', 'sdk.ts'][toolResults.length]
    if (nextFile) {
      sseReply(res, '', { name: 'read_source', args: { path: nextFile, line: 1 } })
      return
    }
    sseReply(
      res,
      '研究结论：应用层持有授权与状态，SDK 负责驱动工具循环。\\n[应用] main.ts:2 runAgentLoop 应用入口调用研究循环\\n[SDK] sdk.ts:1 runAgentLoop SDK 执行工具批次',
    )
    return
  }
  const lastUser = String(
    [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content ?? '',
  )
  if (lastUser.startsWith('图片识别文字')) {
    const [bodyText, question] = lastUser.split('\\n\\n用户问题：')
    const clean = !body.tools?.length && !bodyText.includes('data:image/') && !bodyText.includes('不传文件名')
    const label = question?.match(/R[0-9]{3}/)?.[0]
    const lines = JSON.parse(bodyText.slice(bodyText.indexOf('\\n') + 1)).split('\\n')
    const matches = lines.filter((line) => !label || line.includes(label)).flatMap((line) => line.match(/[0-9]{6}/g) ?? [])
    sseReply(res, clean && matches.length === 1 ? '截图里的编号是 ' + matches[0] + '。' : '没有收到可核验的截图文字。')
    return
  }
  if (lastUser === '这次不附清单') {
    sseReply(res, raw.includes('图片识别文字') || raw.includes('核对编号') ? '清单被重发。' : '本次没有清单。')
    return
  }
  if (lastUser === '核对合成历史文本预算') {
    const previous = body.messages.filter((m) => m.role !== 'system').slice(0, -1)
    const chars = previous.reduce((sum, m) => sum + m.content.length, 0)
    const answer = previous.at(-1)?.content ?? ''
    const valid = previous.length === 40 && previous.at(-2).content.endsWith('合成问题 239') &&
      answer.startsWith('长文开头') && answer.endsWith('长文结尾') && answer.includes('中段已省略') &&
      !answer.includes('松塔凭证') && !answer.includes('�') && chars <= 96000
    sseReply(res, valid ? '历史文本核对通过，合计 ' + chars + ' 码元。' : '历史文本超限或片段不符。')
    return
  }
  if (lastUser === '核对工具结果总量') {
    const results = body.messages.filter((m) => m.role === 'tool')
    if (results.length < 2) {
      sseReply(res, '', { name: 'web_search', args: { query: '合成预算搜索' + results.length, max_results: 20 } })
      return
    }
    const calls = body.messages.flatMap((m) => m.tool_calls || [])
    const chars = results.reduce((sum, m) => sum + m.content.length, 0)
    const matched = calls.length === 2 && results.length === 2 && calls.every((call, i) => call.id === results[i].tool_call_id)
    const sources = Array.from({ length: 20 }, (_, i) => 'https://news.example/' + i + '/' + 'a'.repeat(1350))
    const valid = matched && chars <= 48000 && results[0].content.includes('已移出上下文') &&
      results[1].content.includes('摘要已缩短') && sources.every((url, i) =>
        results[1].content.includes(url) && results[1].content.includes('依据' + i + ' '))
    sseReply(res, valid ? '两次搜索配对正确，保留最新二十个来源，合计 ' + chars + ' 码元。' : '工具预算或配对错误。')
    return
  }
  if (lastUser === '核对超限搜索反馈') {
    const result = body.messages.find((m) => m.role === 'tool')
    if (!result) {
      sseReply(res, '', { name: 'web_search', args: { query: '合成超限新闻', topic: 'news' } })
      return
    }
    sseReply(res, String(result.content).includes('搜索响应超过 2 MiB') ? '本次搜索响应过大，无法核实新闻。' : '未识别超限。')
    return
  }
  if (lastUser === '核对合成报道的读取范围') {
    const result = body.messages.find((m) => m.role === 'tool')
    if (!result) {
      sseReply(res, '', { name: 'fetch_page', args: { url: 'http://127.0.0.1:' + server.address().port + '/fixtures/long-page' } })
      return
    }
    const text = String(result.content)
    const complete = text.includes('只读取了前 2 MiB') && text.includes('合成报道首段') &&
      !text.includes('合成报道尾段') && !text.includes('xxxx') && !text.includes('offset=')
    sseReply(res, complete ? '合成报道首段可核对，超出 2 MiB 的后文未读取。' : '读取范围和证据不符。')
    return
  }
  if (lastUser.includes('上文还剩几轮')) {
    const earlier = (body.messages || []).filter((m) => m.role === 'user').length - 1
    sseReply(res, '上文 ' + earlier + ' 轮')
    return
  }
  const canCreate =
    Array.isArray(body.tools) &&
    body.tools.some((t) => t.function?.name === 'create_delegation')
  if (canCreate && lastUser.includes('模拟早报')) {
    const results = (body.messages || []).filter((m) => m.role === 'tool')
    if (!results.length) {
      sseReply(res, '', {
        name: 'create_delegation',
        args: {
          title: '模拟早报',
          instruction: '整理当天的公开新闻。\\n- 不选融资类新闻',
          schedule: 'daily',
          time_of_day: '09:00',
          until: '2099-12-31T23:59:00+08:00',
        },
      })
      return
    }
    sseReply(res, '好的。' + String(results[results.length - 1].content))
    return
  }
  // 每天的模拟简报：对话里建立，到点执行时交付一段固定正文，供驱动评价这次交付
  if (lastUser.includes('现在执行委托「模拟简报」')) {
    sseReply(res, '模拟简报：今天有三条开源模型动态。')
    return
  }
  if (canCreate && lastUser.includes('模拟简报')) {
    const results = (body.messages || []).filter((m) => m.role === 'tool')
    if (!results.length) {
      sseReply(res, '', {
        name: 'create_delegation',
        args: { title: '模拟简报', instruction: '列出过去一天开源模型的重要动态，每条一句话', schedule: 'daily', time_of_day: '08:00' },
      })
      return
    }
    sseReply(res, '好的。' + String(results[results.length - 1].content))
    return
  }
  if (raw.includes('只回答用户问题')) {
    sseReply(res, '选区追问核实：SDK 仅负责循环调度，权限校验由应用完成。')
    return
  }
  // 用户说「记住我习惯用 Vim」时调用 remember，供驱动核对回答下方的「新增」与撤销
  if (lastUser.includes('记住我习惯用 Vim') && raw.includes('"remember"')) {
    const results = (body.messages || []).filter((m) => m.role === 'tool')
    if (!results.length) {
      sseReply(res, '', { name: 'remember', args: { text: '用户习惯用 Vim', quote: '我习惯用 Vim', scope: 'global' } })
      return
    }
    sseReply(res, '好的，记下了。')
    return
  }
  // 提问带「我的背景」时，像真实模型一样在末尾标注系统提示里列出的全部记忆
  const memoryIds = [
    ...String(body.messages?.[0]?.content ?? '').matchAll(/^- id=([0-9a-f-]{36})｜/gm),
  ].map((match) => match[1])
  if (lastUser.includes('我的背景') && memoryIds.length) {
    sseReply(res, '可以做一个本地运行的 Agent 小工具，正好用上你的 TypeScript 经验。\\n⟦记忆：' + memoryIds.join(',') + '⟧')
    return
  }
  sseReply(
    res,
    '### 架构建议：采用薄适配层隔离 SDK\\n\\n1. **短事务边界**：模型流式调用不占用 SQLite 写锁。\\n2. **不可变快照**：按 \`SHA-256\` 锁定授权文件。\\n\\n\`\`\`ts\\nconst isolated = true\\n\`\`\`',
  )
})

server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  console.log('http://127.0.0.1:' + addr.port)
})
`

async function cmdLaunch(flags) {
  const p = pathsFor(flags['run-id'], flags['evidence-dir'])
  if (existsSync(p.metaFile)) {
    throw new Error(
      `Instance ${flags['run-id']} already exists; run cleanup first`,
    )
  }
  if (
    !existsSync(join(repoRoot, 'apps/server/dist/main.js')) ||
    !existsSync(join(repoRoot, 'apps/web/dist/index.html'))
  ) {
    throw new Error('Build artifacts missing; run `npm run build` first')
  }
  mkdirSync(p.home, { recursive: true, mode: 0o700 })
  mkdirSync(join(p.sourceRoot, 'sample'), { recursive: true, mode: 0o700 })
  mkdirSync(p.evidenceDir, { recursive: true })

  writeFileSync(
    join(p.sourceRoot, 'sample/package-lock.json'),
    '{"version":"1.0.0","entry":"ENTRY=main.ts"}',
  )
  writeFileSync(
    join(p.sourceRoot, 'sample/main.ts'),
    'import {runAgentLoop} from "./sdk" // ENTRY=sdk.ts\nrunAgentLoop()',
  )
  writeFileSync(
    join(p.sourceRoot, 'sample/sdk.ts'),
    'export function runAgentLoop(){ executeTool() }',
  )

  const mockScript = join(p.home, 'mock-fixture.mjs')
  writeFileSync(mockScript, MOCK_SERVER_SOURCE)
  const mockOut = openSync(p.mockLog, 'a')
  const mockProc = spawn(process.execPath, [mockScript], {
    cwd: repoRoot,
    detached: true,
    stdio: ['ignore', mockOut, mockOut],
  })
  mockProc.unref()
  closeSync(mockOut)
  const mockOrigin = await waitForLine(p.mockLog, /http:\/\/127\.0\.0\.1:\d+/)

  const srvOut = openSync(p.serverLog, 'a')
  const srvProc = spawn(
    process.execPath,
    [join(repoRoot, 'apps/server/dist/main.js')],
    {
      cwd: repoRoot,
      detached: true,
      env: {
        ...process.env,
        PORT: '0',
        AIDE_HOME: p.home,
        AIDE_SOURCE_ROOT: p.sourceRoot,
        AIDE_CALL_MAX_USD: '0.20',
        AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1',
        AIDE_SEARCH_BASE: mockOrigin + '/tavily',
      },
      stdio: ['ignore', srvOut, srvOut],
    },
  )
  srvProc.unref()
  closeSync(srvOut)
  const url = await waitForLine(p.serverLog, /http:\/\/127\.0\.0\.1:\d+/)

  const statusRes = await fetch(url + '/api/status')
  const sessionRes = await fetch(url + '/api/session')
  if (!statusRes.ok || !sessionRes.ok) {
    throw new Error('Aide process answered stdout but HTTP readiness failed')
  }

  const meta = {
    runId: flags['run-id'],
    pid: srvProc.pid,
    mockPid: mockProc.pid,
    url,
    mockOrigin,
    mockBaseA: mockOrigin + '/provider-a/v1',
    mockBaseB: mockOrigin + '/provider-b/v1',
    jobsUrl: mockOrigin + '/fixtures/jobs',
    releasesUrl: mockOrigin + '/fixtures/releases',
    home: p.home,
    sourceRoot: p.sourceRoot,
    evidenceDir: p.evidenceDir,
    startedAt: new Date().toISOString(),
  }
  writeFileSync(p.metaFile, JSON.stringify(meta, null, 2))
  console.log(JSON.stringify({ status: 'launched', ...meta }, null, 2))
}

async function cmdDoctor(flags) {
  const p = pathsFor(flags['run-id'], flags['evidence-dir'])
  if (!existsSync(p.metaFile)) {
    throw new Error(`No instance metadata at ${p.metaFile}`)
  }
  const meta = JSON.parse(readFileSync(p.metaFile, 'utf8'))
  const checks = {
    serverPidAlive: isAlive(meta.pid),
    mockPidAlive: isAlive(meta.mockPid),
    serverDistExists: existsSync(join(repoRoot, 'apps/server/dist/main.js')),
    webDistExists: existsSync(join(repoRoot, 'apps/web/dist/index.html')),
    sqliteExists: existsSync(join(meta.home, 'aide.sqlite')),
    statusOk: false,
    sessionOk: false,
    secretsLeakedInLogs: false,
  }
  const statusRes = await fetch(meta.url + '/api/status', {
    signal: AbortSignal.timeout(3000),
  }).catch(() => null)
  const sessionRes = await fetch(meta.url + '/api/session', {
    signal: AbortSignal.timeout(3000),
  }).catch(() => null)
  checks.statusOk = Boolean(statusRes?.ok)
  checks.sessionOk = Boolean(sessionRes?.ok)
  const logs = existsSync(p.serverLog) ? readFileSync(p.serverLog, 'utf8') : ''
  checks.secretsLeakedInLogs = leaksSecret(logs)

  const healthy =
    checks.serverPidAlive &&
    checks.mockPidAlive &&
    checks.serverDistExists &&
    checks.webDistExists &&
    checks.sqliteExists &&
    checks.statusOk &&
    checks.sessionOk &&
    !checks.secretsLeakedInLogs
  console.log(JSON.stringify({ healthy, url: meta.url, checks }, null, 2))
  if (!healthy) process.exitCode = 1
  return meta
}

async function assertInViewport(locator, viewport, label) {
  await locator.waitFor({ state: 'visible', timeout: 8000 })
  const box = await locator.boundingBox()
  if (!box) throw new Error(`${label}: missing boundingBox`)
  if (box.y < 0 || box.y + box.height > viewport.height) {
    throw new Error(
      `${label}: rendered outside viewport (y=${box.y}, h=${box.height}, viewportH=${viewport.height})`,
    )
  }
  return box
}

async function assertNoHorizontalOverflow(page, label) {
  const delta = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  if (delta > 1) {
    throw new Error(`${label}: horizontal overflow detected (${delta}px)`)
  }
  return delta
}

async function ensureAuthenticatedAndConfigured(page, meta) {
  await page.goto(meta.url)
  const session = await (await page.request.get(meta.url + '/api/session')).json()
  if (!session.initialized) {
    await page.getByLabel('密码').fill('verify-passphrase-1234')
    await page.getByRole('button', { name: '创建账户' }).click()
    await page.getByLabel('助手名称').waitFor()
  } else if (!session.profile) {
    await page.getByLabel('密码').fill('verify-passphrase-1234')
    await page.getByRole('button', { name: '登录' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  }
  const model = await (
    await page.request.get(meta.url + '/api/private/model')
  ).json()
  if (!model.model) {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByLabel('服务地址').fill(meta.mockBaseB)
    await page.getByLabel('模型名称').fill('verify-model-b')
    await page.getByLabel('API 密钥').fill('verify-key-b')
    await page.getByRole('button', { name: '验证并保存' }).click()
    await page.getByText('已验证 · verify-model-b').waitFor()
  }
}

async function driveAccountAndModel(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await page.goto(meta.url)

  const session = await (await page.request.get(meta.url + '/api/session')).json()
  if (!session.initialized) {
    await page.getByLabel('密码').fill(' '.repeat(12))
    await page.getByRole('button', { name: '创建账户' }).click()
    await assertInViewport(
      page.getByText('密码不能只有空白字符'),
      viewport,
      'whitespace-password-alert',
    )
    await page.getByLabel('密码').fill('verify-passphrase-1234')
    await page.getByRole('button', { name: '创建账户' }).click()
  } else if (!session.profile) {
    await page.getByLabel('密码').fill('verify-passphrase-1234')
    await page.getByRole('button', { name: '登录' }).click()
  }

  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('助手名称').fill('   ')
  await page.getByRole('button', { name: '保存资料' }).click()
  await assertInViewport(
    page.getByText(/请填写助手名称/),
    viewport,
    'empty-name-alert',
  )

  await page.getByLabel('助手名称').fill('知微')
  await page.getByLabel('头像').selectOption('🌿')
  await page.getByLabel('如何称呼我').fill('老罗')
  await page.getByRole('button', { name: '保存资料' }).click()
  const savedBox = await assertInViewport(
    page.getByText('资料已保存'),
    viewport,
    'profile-saved-feedback',
  )
  // 顶栏标题与浏览器标签页用用户起的名字
  await page.locator('.app-topbar h1', { hasText: '知微' }).waitFor()
  if ((await page.locator('.app-topbar').innerText()).includes('Aide')) throw new Error('Top bar still shows the product name Aide')
  if ((await page.title()) !== '知微 · 设置') throw new Error('Tab title is ' + (await page.title()))
  // 服务连得上时顶栏不显示连接状态
  if ((await page.locator('.app-topbar .service-status-wrap').innerText()).trim()) throw new Error('Topbar shows a connection status while connected')

  await page.getByRole('button', { name: 'DeepSeek', exact: true }).click()
  const presetVal = await page.getByLabel('服务地址').inputValue()
  if (presetVal !== 'https://api.deepseek.com/v1') {
    throw new Error('Preset button did not populate DeepSeek base URL')
  }

  await page.getByLabel('服务地址').fill('http://external.example.com/v1')
  await page.getByLabel('模型名称').fill('model-a1')
  await page.getByLabel('API 密钥').fill('verify-key-a')
  await page.getByRole('button', { name: '验证并保存' }).click()
  await assertInViewport(
    page.getByText(/服务地址无效/),
    viewport,
    'invalid-base-alert',
  )

  await page
    .getByLabel('服务地址')
    .fill(meta.mockBaseA + '/chat/completions/')
  await page.getByLabel('模型名称').fill('model-a1')
  await page.getByLabel('API 密钥').fill('verify-key-a')
  await page.getByRole('button', { name: '验证并保存' }).click()
  await page.getByText('已验证 · model-a1').waitFor()
  if ((await page.getByLabel('服务地址').inputValue()) !== meta.mockBaseA) {
    throw new Error('Base URL trailing /chat/completions/ was not normalized')
  }
  if ((await page.getByLabel('API 密钥').inputValue()) !== '') {
    throw new Error('API key field was not cleared after save')
  }

  // Same base URL key reuse
  await page.getByRole('button', {name: '获取模型', exact: true}).click()
  await page.getByLabel('筛选模型').fill('a2')
  await page.getByLabel('模型名称').selectOption('model-a2')
  await page.screenshot({ path: join(meta.evidenceDir, 'model-selection.png') })
  await page.getByRole('button', { name: '验证并保存' }).click()
  await page.getByText('已验证 · model-a2').waitFor()

  // Switch base URL requires fresh key
  await page.getByLabel('服务地址').fill(meta.mockBaseB)
  await page.getByLabel('模型名称').fill('verify-model-b')
  const blockedCross = await page.request.post(meta.url + '/api/private/model', {
    headers: { origin: meta.url },
    data: { base: meta.mockBaseB, model: 'verify-model-b', key: '' },
  })
  if (blockedCross.status() !== 400) {
    throw new Error('Expected 400 when switching base URL with empty key')
  }
  await page.getByLabel('API 密钥').fill('verify-key-b')
  await page.getByRole('button', { name: '验证并保存' }).click()
  const modelSavedBox = await assertInViewport(
    page.getByText('配置已保存'),
    viewport,
    'model-saved-feedback',
  )

  // 联网搜索：错误密钥被拒，正确密钥保存后清空输入框并启用
  const searchCard = page.locator('#settings-search')
  // 没启用时徽标写「未启用」，并用白话说明查不了最新信息；同一实例重复驱动时搜索已启用，跳过这一步
  const searchAlready = (await (await page.request.get(meta.url + '/api/private/search')).json()).configured
  if (!searchAlready) {
    await searchCard.getByText('未启用', { exact: true }).waitFor()
    if (!(await searchCard.innerText()).includes('查不了今天的新闻、价格这类最新信息'))
      throw new Error('Search card does not explain what is missing without a key')
  }
  await searchCard.getByLabel('Tavily 搜索密钥').fill('verify-tavily-wrong')
  await searchCard.getByRole('button', { name: '保存搜索密钥' }).click()
  await assertInViewport(
    searchCard.getByText('密钥无效，请检查后重试'),
    viewport,
    'search-invalid-key-alert',
  )
  await searchCard.getByLabel('Tavily 搜索密钥').fill('verify-tavily-key')
  await searchCard.getByRole('button', { name: '保存搜索密钥' }).click()
  const searchSavedBox = await assertInViewport(
    searchCard.getByText('已验证并保存，助手现在可以联网搜索'),
    viewport,
    'search-saved-feedback',
  )
  await searchCard.getByText('已启用 · Tavily').waitFor()
  await searchCard.getByText(/^最近一次搜索：\d{1,2}月\d{1,2}日 \d{2}:\d{2} 成功$/).waitFor()
  await searchCard.getByRole('button', { name: '停用联网搜索' }).waitFor()
  if ((await searchCard.getByLabel('Tavily 搜索密钥').inputValue()) !== '') {
    throw new Error('Search key field was not cleared after save')
  }
  const searchMode = statSync(join(meta.home, 'search.secret')).mode & 0o777
  if (searchMode !== 0o600) {
    throw new Error(`Expected search.secret mode 0600, got ${searchMode.toString(8)}`)
  }

  // Logout & relogin second-view persistence check
  await page.getByRole('button', { name: '退出登录' }).click()
  await page.getByLabel('密码').fill('wrong-passphrase-0000')
  await page.getByRole('button', { name: '登录' }).click()
  await assertInViewport(
    page.getByText('密码不正确'),
    viewport,
    'wrong-password-alert',
  )
  await page.getByLabel('密码').fill('verify-passphrase-1234')
  await page.getByRole('button', { name: '登录' }).click()
  await page.getByLabel('助手名称').waitFor()
  await page.reload()

  const secretMode = statSync(join(meta.home, 'model.secret')).mode & 0o777
  if (secretMode !== 0o600) {
    throw new Error(`Expected model.secret mode 0600, got ${secretMode.toString(8)}`)
  }
  const overflow = await assertNoHorizontalOverflow(page, 'account-and-model')
  await page.screenshot({
    path: join(meta.evidenceDir, 'account-and-model.png'),
  })
  return {
    feature: 'account-and-model',
    profileSavedFeedbackBox: savedBox,
    modelSavedFeedbackBox: modelSavedBox,
    selectedFromCatalog: true,
    persistedBase: await page.getByLabel('服务地址').inputValue(),
    persistedAssistantName: await page.getByLabel('助手名称').inputValue(),
    secretFileModeOctal: secretMode.toString(8),
    searchSavedFeedbackBox: searchSavedBox,
    searchSecretFileModeOctal: searchMode.toString(8),
    horizontalOverflowPx: overflow,
  }
}

async function checkTimelineWindow(page, meta, viewport) {
  const db = new (createRequire(join(repoRoot, 'apps/server/package.json'))('better-sqlite3'))(join(meta.home, 'aide.sqlite'))
  const ids = Array.from({ length: 240 }, () => randomUUID())
  const marker = '早期合成记录·松鼠'
  const requests = { recent: 0, earlier: 0, around: 0, search: 0, full: 0, references: 0 }
  const record = (request) => {
    const { pathname, searchParams } = new URL(request.url())
    if (pathname === '/api/private/chat/page') {
      if (searchParams.has('start')) requests.earlier++
      else if (searchParams.get('around') === ids[3]) requests.around++
      else requests.recent++
    }
    if (pathname === '/api/private/chat/search' && request.method() === 'POST') requests.search++
    if (pathname === '/api/private/chat' && request.method() === 'GET') requests.full++
    if (pathname === '/api/private/history/references') requests.references++
  }
  page.on('request', record)
  try {
    const insert = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,topic,created)
      SELECT ?,?,?,'done','chat',topic,? FROM current_topic`)
    db.transaction(() => {
      ids.forEach((id, i) => insert.run(id, `合成问题 ${i}`, i === 3 ? marker : '合成回答', Date.now()))
    }).immediate()
    await page.reload()
    const turns = page.locator('.chat-turn')
    await turns.last().getByText('合成问题 239', { exact: true }).waitFor()
    const initial = await turns.count()
    if (initial !== 60 || await page.getByText(marker).count()) throw Error('初次显示的轮次范围不符')
    await page.locator('.conversation-scroll').evaluate((el) => { el.scrollTop = 0 })
    const first = page.locator(`[id="${ids[180]}"]`)
    const top = (await first.boundingBox()).y
    await page.getByRole('button', { name: '查看更早的 60 轮' }).click()
    await turns.nth(119).waitFor()
    const expanded = await turns.count()
    const shift = Math.abs((await first.boundingBox()).y - top)
    if (expanded !== 120 || shift > 2) throw Error('展开后轮数或阅读位置不符')
    await page.getByLabel('搜索记录').fill(marker)
    await page.getByRole('button', { name: '定位消息' }).click()
    await page.waitForFunction((id) => {
      const el = document.getElementById(id)
      const area = el?.closest('.conversation-scroll')?.getBoundingClientRect()
      const rect = el?.getBoundingClientRect()
      return el === document.activeElement && area && rect && rect.top >= area.top && rect.bottom <= area.bottom
    }, ids[3])
    const targetBox = await assertInViewport(page.getByText(marker, { exact: true }), viewport, '窗口外消息')
    const located = await turns.count()
    if (located > 180) throw Error('定位旧消息时展开了无关轮次')
    await page.screenshot({ path: join(meta.evidenceDir, 'timeline-window.png') })
    if (!requests.recent || !requests.earlier || !requests.around || !requests.search || requests.full || requests.references)
      throw Error('时间线请求范围不符 ' + JSON.stringify(requests))
    page.off('request', record)
    const original = '长文开头' + '甲'.repeat(55000) + '松塔凭证' + '乙'.repeat(55000) + '长文结尾'
    db.prepare('UPDATE turns SET answer=? WHERE id=?').run(original, ids[239])
    const input = page.getByLabel('输入消息')
    await input.fill('核对合成历史文本预算')
    await input.press('Enter')
    const reply = page.getByRole('article').filter({ hasText: '核对合成历史文本预算' }).last()
    await reply.getByText(/历史文本核对通过，合计 \d+ 码元/).waitFor()
    ids.push(await reply.getAttribute('id'))
    const chars = Number((await reply.innerText()).match(/合计 (\d+) 码元/)[1])
    const retained = db.prepare('SELECT answer FROM turns WHERE id=?').pluck().get(ids[239]) === original
    if (!retained || chars !== 96000) throw Error('长回答原文或近期预算不符')
    return { initial, expanded, shift, located, targetBox, requests, recentBudget: { chars, retained } }
  } finally {
    page.off('request', record)
    const remove = db.prepare('DELETE FROM turns WHERE id=?')
    db.transaction(() => { for (const id of ids) remove.run(id) }).immediate()
    db.close()
    await page.reload()
  }
}

async function driveChatAndHistory(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)
  await page.getByRole('button', { name: '助手', exact: true }).click()

  const input = page.getByLabel('输入消息')
  const toggle = page.getByRole('button', { name: '附件', exact: true })
  const tray = page.getByRole('region', { name: '本机附件' })
  await toggle.click()
  const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  await tray.getByLabel('选择图片或视频').setInputFiles({ name: '合成图片.png', mimeType: 'image/png', buffer: sample })
  const attached = page.getByRole('region', { name: '本条消息的图片' })
  await attached.getByText('合成图片.png', { exact: true }).waitFor()
  await toggle.click()
  const uploaded = tray.getByText('合成图片.png', { exact: true })
  const attachmentBox = await assertInViewport(uploaded, viewport, '已保存的附件')
  const api = meta.url + '/api/private/attachments'
  const [file] = await (await page.request.get(api)).json()
  if (file.bytes !== sample.length || file.name !== '合成图片.png') throw Error('附件记录不符')
  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoHorizontalOverflow(page, '本机附件')
  await assertInViewport(uploaded, { height: 844 }, '窄屏附件')
  await tray.getByRole('button', { name: '查看图片信息' }).click()
  const details = tray.getByRole('status').filter({ hasText: 'PNG · 1 × 1 · 1 像素' })
  const imageHeaderBox = await assertInViewport(details, { height: 844 }, '图片头尺寸')
  const imageHeader = await details.innerText()
  if (!imageHeader.includes('未解码') || await input.inputValue()) throw Error('图片信息说明或草稿不符')
  await assertNoHorizontalOverflow(page, '窄屏图片信息')
  await page.screenshot({ path: join(meta.evidenceDir, 'attachment-390.png') })
  await page.setViewportSize(viewport)
  const download = page.waitForEvent('download')
  await tray.getByRole('link', { name: '下载原件' }).click()
  const downloaded = readFileSync(await (await download).path())
  const matchesSample = downloaded.equals(sample)
  if (!matchesSample) throw Error('下载的原件与样本不符')
  await tray.getByRole('button', { name: '引用信息' }).click()
  const quote = await input.inputValue()
  if (quote !== `【本机附件 ${file.id}，image/png，${sample.length} 字节。仅提供文件信息，未提供原件内容。】`)
    throw Error('附件引用内容不符')
  await toggle.click()
  await tray.getByRole('button', { name: '删除原件' }).click()
  await tray.getByRole('button', { name: '确认删除' }).click()
  await uploaded.waitFor({ state: 'detached' })
  const statusAfterDelete = (await page.request.get(`${api}/${file.id}`)).status()
  const headerAfterDelete = (await page.request.get(`${api}/${file.id}/image-header`)).status()
  if (statusAfterDelete !== 404 || headerAfterDelete !== 404) throw Error('附件删除后仍可读取')

  const clip = readFileSync(join(repoRoot, 'experiments/attachments/green.webm'))
  await tray.getByLabel('选择图片或视频').setInputFiles({ name: '合成视频.webm', mimeType: 'video/webm', buffer: clip })
  await page.setViewportSize({ width: 390, height: 844 })
  await tray.getByRole('button', { name: '查看视频信息' }).click()
  const videoDetails = tray.getByRole('status').filter({ hasText: 'WebM · 192 × 108 · 1.6 秒' })
  const videoHeaderBox = await assertInViewport(videoDetails, { height: 844 }, '视频轨尺寸和时长')
  const videoHeader = await videoDetails.innerText()
  if (!videoHeader.includes('未解码') || (await input.inputValue()) !== quote) throw Error('查看视频信息时说明或草稿不符')
  await assertNoHorizontalOverflow(page, '窄屏视频信息')
  await page.screenshot({ path: join(meta.evidenceDir, 'video-390.png') })
  await page.setViewportSize(viewport)
  await tray.getByRole('button', { name: '删除原件' }).click()
  await tray.getByRole('button', { name: '确认删除' }).click()
  await tray.getByText('合成视频.webm', { exact: true }).waitFor({ state: 'detached' })
  await toggle.click()
  await input.fill('架构选型建议第一行')
  await input.press('Shift+Enter')
  await input.type('第二行补充条件')
  if ((await input.inputValue()) !== '架构选型建议第一行\n第二行补充条件') {
    throw new Error('Shift+Enter did not insert newline')
  }
  await input.press('Enter')

  const firstTurn = page.getByRole('article').first()
  await firstTurn.locator('h3', { hasText: '架构建议' }).waitFor()
  await firstTurn.locator('pre code').waitFor()

  // Record decision as rejected
  await firstTurn.getByText('记录决定', { exact: true }).click()
  await firstTurn.getByLabel('决定', { exact: true }).selectOption('rejected')
  await firstTurn.getByLabel('决定说明').fill('压测后改用独立适配方案')
  await firstTurn.getByRole('button', { name: '保存决定' }).click()
  await page.getByRole('status').filter({ hasText: '已记录决定' }).waitFor()

  // Query history compare then vs now
  await firstTurn.getByRole('button', { name: '引用此消息' }).click()
  await page.getByLabel('时间范围').selectOption('compare')
  await input.fill('这条建议现在还被采纳吗？')
  await input.press('Enter')
  await page.getByText(/该建议已被否决/).first().waitFor()
  // 对比回答写“当时（…）的原话：”，时间写到分钟，与界面其他时间一致
  const compareText = await page.getByRole('article').filter({ hasText: '该建议已被否决' }).last().innerText()
  if (!/当时（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）的原话：/.test(compareText) || /\d{2}:\d{2}:\d{2}/.test(compareText)) {
    throw new Error('History compare answer wording or time format is off: ' + compareText.slice(0, 120))
  }
  // 证据卡片的类别是中文：对比回答里有一张「决定 · …」卡片，不出现 decision、memory
  const evidenceHeaders = await page.getByRole('article').filter({ hasText: '该建议已被否决' }).last().locator('.evidence-header small').allInnerTexts()
  if (!evidenceHeaders.some((text) => text.startsWith('决定 · ')) || /decision|memory/.test(evidenceHeaders.join(' ')))
    throw new Error('Evidence card kinds are not in Chinese: ' + evidenceHeaders.join(' | '))

  // 回答下方的操作是无底色的小按钮；更早的一轮鼠标移开时隐藏、移上去出现
  const copyBg = await firstTurn.getByRole('button', { name: '复制回答' }).evaluate((el) => getComputedStyle(el).backgroundColor)
  if (copyBg !== 'rgba(0, 0, 0, 0)') throw new Error('Answer action has a filled background: ' + copyBg)
  const actionsOpacity = () => firstTurn.locator('.answer-actions').evaluate((el) => Number(getComputedStyle(el).opacity))
  await page.mouse.move(2, 2)
  await page.waitForTimeout(300)
  if ((await actionsOpacity()) !== 0) throw new Error('Older turn actions are visible without hover')
  await firstTurn.hover()
  await page.waitForTimeout(300)
  if ((await actionsOpacity()) !== 1) throw new Error('Older turn actions do not appear on hover')

  // 选中回答里的一段文字，浮出的「引用」把这段作为引文放进输入框
  await firstTurn.locator('.answer-markdown h3').first().selectText()
  await page.getByRole('button', { name: '引用所选内容' }).waitFor()
  await page.screenshot({ path: join(meta.evidenceDir, 'selection-quote.png') })
  await page.getByRole('button', { name: '引用所选内容' }).click()
  const quotedDraft = await input.inputValue()
  if (!quotedDraft.startsWith('> 架构建议')) throw new Error('Selection quote did not reach the composer: ' + quotedDraft.slice(0, 60))
  await input.fill('')

  // 没有「新话题」按钮；隔了 6 小时以上再开口自动开始新话题，分隔线写日期与时刻，之前的对话不再发给模型
  if (await page.getByRole('button', { name: '新话题' }).count()) throw new Error('New-topic button is still shown')
  const dividers = page.locator('.topic-divider')
  const before = await dividers.count()
  const db = new (createRequire(join(repoRoot, 'apps/server/package.json'))('better-sqlite3'))(join(meta.home, 'aide.sqlite'))
  try {
    db.pragma('busy_timeout = 5000')
    db.prepare('UPDATE turns SET created=created-?').run(7 * 3600_000)
  } finally {
    db.close()
  }
  await page.reload()
  await input.fill('上文还剩几轮')
  await input.press('Enter')
  await page.getByText('上文 0 轮', { exact: true }).waitFor()
  await input.fill('上文还剩几轮')
  await input.press('Enter')
  await page.getByText('上文 1 轮', { exact: true }).waitFor()
  if ((await dividers.count()) !== before + 1) throw new Error('Expected one new topic divider after the idle gap')
  const label = (await dividers.last().innerText()).trim()
  if (!/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/.test(label)) throw new Error('Topic divider is not a date and time: ' + label)

  // Temporary exchange + search jump
  await page.getByLabel('临时交流（禁止写入记忆）').check()
  await input.fill('临时帮朋友看一段配置')
  await input.press('Enter')
  await page.getByRole('article').last().getByText('临时交流', { exact: true }).waitFor()
  // 每轮旁边的时间是 24 小时制，不随浏览器语言写成 PM（驱动的浏览器是英文环境）
  const turnTime = (await page.getByRole('article').last().locator('.turn-time').innerText()).trim()
  if (!/^\d{2}:\d{2}$/.test(turnTime)) throw new Error('Turn time is not HH:MM: ' + turnTime)

  await input.fill('核对合成报道的读取范围')
  await input.press('Enter')
  const coverage = page.getByText('合成报道首段可核对，超出 2 MiB 的后文未读取。', { exact: true })
  const coverageBox = await assertInViewport(coverage, viewport, '截断说明')
  await page.screenshot({ path: join(meta.evidenceDir, 'page-coverage.png') })
  const coverageText = await coverage.innerText()
  const searchApi = meta.url + '/api/private/search'
  const settings = page.getByRole('button', { name: '设置', exact: true })
  const chat = page.getByRole('button', { name: '助手', exact: true })
  if (!(await (await page.request.get(searchApi)).json()).configured) {
    await settings.click()
    await page.getByLabel('Tavily 搜索密钥').fill('verify-tavily-key')
    await page.getByRole('button', { name: '保存搜索密钥' }).click()
    await page.getByText('已启用 · Tavily').waitFor()
    await chat.click()
  }
  await input.fill('核对工具结果总量')
  await input.press('Enter')
  const budgetReply = page.getByText(/两次搜索配对正确，保留最新二十个来源，合计 \d+ 码元。/)
  await assertInViewport(budgetReply, viewport, '多轮工具结果预算')
  const toolBudget = await budgetReply.innerText()
  await input.fill('核对超限搜索反馈')
  await input.press('Enter')
  await page.getByText('本次搜索响应过大，无法核实新闻。', { exact: true }).waitFor()
  await settings.click()
  const warning = page.locator('#settings-search').getByText(/最近一次搜索失败：搜索响应超过 2 MiB/)
  await warning.scrollIntoViewIfNeeded()
  const searchLimitBox = await assertInViewport(warning, viewport, '超限搜索反馈')
  const searchLimit = (await (await page.request.get(searchApi)).json()).last
  if (searchLimit?.ok !== false || !searchLimit.message?.includes('搜索响应超过 2 MiB'))
    throw Error('超限搜索没有留下明确的失败原因')
  await page.screenshot({ path: join(meta.evidenceDir, 'search-limit.png') })
  await chat.click()
  await page.getByLabel('搜索记录').fill('架构选型建议第一行')
  await page.getByRole('button', { name: '定位消息' }).first().click()

  const overflow = await assertNoHorizontalOverflow(page, 'chat-and-history')
  await page.screenshot({
    path: join(meta.evidenceDir, 'chat-and-history.png'),
  })
  const firstId = await firstTurn.getAttribute('id')
  await page.getByLabel('启用历史提问').check()
  const relatedQuestion = '架构选型建议的采购金额是多少？'
  await input.fill(relatedQuestion)
  await input.press('Enter')
  const related = page.getByRole('article').filter({ hasText: relatedQuestion })
  const hint = related.getByText(/相关记录未必包含你问的细节/)
  await hint.scrollIntoViewIfNeeded()
  const hintBox = await assertInViewport(hint, viewport, '历史记录的依据提示')
  const recent = await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  const history = recent.entries.find((e) => e.turn.question === relatedQuestion)?.turn.history
  const source = history?.evidence.find((e) => e.objectId === firstId)
  if (history?.status !== 'related' || source?.decision !== 'rejected' || history.gap !== await hint.innerText())
    throw Error('自动回查的提示、来源或原决定不匹配')
  await page.screenshot({ path: join(meta.evidenceDir, 'history-related.png') })
  await related.getByRole('button', { name: '定位原消息' }).first().click()
  await page.waitForFunction((id) => document.activeElement?.id === id, firstId)
  const timelineWindow = await checkTimelineWindow(page, meta, viewport)
  const imageChat = await verifyImageChat(page, meta, assertInViewport, assertNoHorizontalOverflow)
  await page.setViewportSize(viewport)
  return {
    feature: 'chat-and-history',
    imageChat,
    relatedHistory: { status: history.status, decision: source.decision, hint: history.gap, hintBox, located: true },
    timelineWindow,
    coverageBox,
    coverageText,
    searchLimitBox,
    searchLimit,
    toolBudget,
    attachmentBox,
    attachment: {
      imageHeader,
      imageHeaderBox,
      videoHeader,
      videoHeaderBox,
      headerAfterDelete,
      uploadedBytes: file.bytes,
      downloadedBytes: downloaded.length,
      matchesSample,
      quotedId: quote.includes(file.id),
      quotedName: quote.includes(file.name),
      statusAfterDelete,
    },
    markdownRendered: true,
    decisionRecordedAndQueried: true,
    temporaryExchangeTagged: true,
    horizontalOverflowPx: overflow,
  }
}

async function driveDelegationAndResearch(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)
  // 关掉免打扰（与设置页保存通知设置用同一个接口），研究完成的通知立即送达，回来简报的断言与本机时刻无关
  const quiet = await page.request.put(meta.url + '/api/private/notifications/preferences', {
    headers: { origin: meta.url },
    data: { timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 },
  })
  if (quiet.status() !== 204) throw new Error(`Turning off quiet hours failed: ${quiet.status()}`)
  await page.getByRole('button', { name: '助手', exact: true }).click()

  const input = page.getByLabel('输入消息')
  await input.fill(
    '请研究源码，解释 Agent Loop 怎样调用工具并把 SDK 与应用分开。',
  )
  await input.press('Enter')
  await page.getByText('委托草稿').first().waitFor()
  // 命中服务端规则：直接回复这句、不调用模型
  await page.getByText('请指定要研究的项目与版本。确认前不会执行。').first().waitFor()
  await page.getByLabel('项目与版本').fill('sample@1.0')
  await page.getByLabel('费用上限').fill('3')
  await page.getByRole('button', { name: '确认委托' }).click()
  await page.getByText('约定已生效').first().waitFor()

  // 后台扫描先把研究置为待决定（需要资料及模型处理授权），之后再授权
  await page.getByText('需要你的决定').first().waitFor({ timeout: 10000 })
  await page.getByLabel('资料来源').selectOption('directory')
  await page.getByLabel('主机子目录').fill('sample')
  await page.getByLabel('允许外部模型处理').check()
  await page.getByRole('button', { name: '授予只读访问' }).click()
  await page.getByText('sample', { exact: true }).waitFor()

  await page.getByRole('button', { name: '资料已备齐，开始研究' }).click()
  await page.getByRole('heading', { name: '验收完成' }).waitFor({ timeout: 15000 })

  await page.getByRole('button', { name: '阅读报告' }).click()
  const reader = page.getByRole('dialog', { name: '研究报告' })
  await reader.waitFor()
  await reader.getByRole('button', { name: /SDK · sdk\.ts:1/ }).click()
  await reader.getByLabel('引用原文').waitFor()

  const dlPromise = page.waitForEvent('download')
  await reader.getByText('下载 Markdown').click()
  const dl = await dlPromise
  const dlBytes = readFileSync(await dl.path())
  const dlSha = createHash('sha256').update(dlBytes).digest('hex')
  await reader.getByText(dlSha).waitFor()

  const follow = reader.getByRole('region', { name: '报告追问与返工' })
  await follow.getByLabel('选中内容').fill('[SDK] sdk.ts:1 runAgentLoop')
  await follow.getByLabel('追问或修订要求').fill('核实 SDK 边界')
  await follow.getByRole('button', { name: '追问此版本' }).click()
  await reader.getByLabel('追问回答').waitFor()

  await follow.getByLabel('追问或修订要求').fill('补充错误恢复章节')
  await follow.getByRole('button', { name: '要求返工' }).click()
  await reader.getByText('关闭报告').click()
  await page.getByRole('button', { name: '报告 v2' }).waitFor({ timeout: 15000 })
  // 版本选择：最新一版写「· 最新」并默认选中，没有单独的「最新」按钮
  const versionGroup = page.getByRole('group', { name: '报告版本' })
  const versionNames = await versionGroup.getByRole('button').allInnerTexts()
  if (JSON.stringify(versionNames.map((t) => t.trim())) !== JSON.stringify(['报告 v1', '报告 v2 · 最新'])) {
    throw new Error('Report version selector reads ' + JSON.stringify(versionNames))
  }
  if ((await versionGroup.getByRole('button', { name: '报告 v2' }).getAttribute('aria-pressed')) !== 'true') {
    throw new Error('Newest report version is not selected by default')
  }

  // 后台委托：对话里建立，卡片上修改当场生效，未执行前删除
  await input.fill('每天早上 9 点帮我整理模拟早报')
  await input.press('Enter')
  // 带结束时间的周期委托：回复与卡片的执行规律都写明到什么时候为止
  await page.getByText(/已建立并生效：模拟早报.*到 12月31日 23:59 为止/).first().waitFor()
  await page.getByRole('button', { name: '我的委托', exact: true }).click()
  const task = page
    .locator('.agreement')
    .filter({ hasText: '后台委托' })
    .filter({ hasText: '模拟早报' })
  await task.getByLabel('执行规律').filter({ hasText: '每天 09:00，到 12月31日 23:59 为止' }).waitFor()
  await task.getByRole('button', { name: '修改', exact: true }).click()
  const taskForm = task.locator('.revision-form')
  await taskForm.getByLabel('每次要做的事').fill('整理当天的公开新闻。\n- 只看开源模型')
  await taskForm.getByRole('button', { name: '保存', exact: true }).click()
  const taskSavedBox = await assertInViewport(
    task.getByText('已保存，下次执行按新的要求'),
    viewport,
    'task-terms-saved-feedback',
  )
  if (
    (await task.getByLabel('每次要做的事').innerText()) !==
    '整理当天的公开新闻。\n- 只看开源模型'
  ) {
    throw new Error('Background delegation instruction did not update on the card')
  }
  await task.getByText('约定 v2').waitFor()
  await task.getByRole('button', { name: '删除委托' }).click()
  const deleteDialog = page.getByRole('dialog', { name: '删除委托确认' })
  await deleteDialog.getByRole('button', { name: '确认删除' }).click()
  await task.waitFor({ state: 'detached' })
  const remaining = await (
    await page.request.get(meta.url + '/api/private/delegations')
  ).json()
  if (remaining.some((d) => d.terms.goal === '模拟早报')) {
    throw new Error('Background delegation still listed after delete')
  }

  // 后台交付的评价：每天的模拟简报经计划接口提前到一秒后执行，交付下方点「没用」并补一句说明，重载后仍在
  await page.getByRole('button', { name: '助手', exact: true }).click()
  await input.fill('每天早上 8 点帮我整理模拟简报')
  await input.press('Enter')
  await page.getByText(/已建立并生效：模拟简报/).first().waitFor()
  const brief = (
    await (await page.request.get(meta.url + '/api/private/delegations')).json()
  ).find((d) => d.terms.goal === '模拟简报')
  // 交付前先往上翻到顶：交付到达时页面不能被拉走，底部出现「1 条新消息」，点一下才跳到这一轮
  const scroller = page.locator('.conversation-scroll')
  if (!(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight > 400))) {
    throw new Error('Conversation too short to scroll away from the bottom before the delivery')
  }
  await scroller.evaluate((el) => (el.scrollTop = 0))
  await page.getByRole('button', { name: '回到最新' }).waitFor({ timeout: 3000 }).catch(() => {
    throw new Error('No 回到最新 button after scrolling to the top')
  })
  const rescheduled = await page.request.put(meta.url + '/api/private/schedules/' + brief.id, {
    headers: { origin: meta.url },
    data: {
      plan: { purpose: 'agent', kind: 'fixed_interval', timezone: 'Asia/Shanghai', everyMs: 86400000, at: Date.now() + 1000, firstBehavior: 'notify' },
    },
  })
  if (rescheduled.status() !== 204) throw new Error(`Reschedule failed: ${rescheduled.status()}`)
  const deliveryText = '模拟简报：今天有三条开源模型动态。'
  await page.getByRole('article').filter({ hasText: deliveryText }).waitFor({ state: 'attached', timeout: 10000 }).catch(() => {
    throw new Error('Background delivery did not appear in the open timeline within 10s')
  })
  const newMessages = page.getByRole('button', { name: '1 条新消息' })
  await newMessages.waitFor({ timeout: 3000 }).catch(() => {
    throw new Error('No 1 条新消息 pill while scrolled up during a delivery')
  })
  if ((await scroller.evaluate((el) => el.scrollTop)) !== 0) {
    throw new Error('Delivery moved the page while the user was scrolled up')
  }
  const pillBox = await newMessages.boundingBox()
  if (!pillBox || pillBox.height < 28) throw new Error(`1 条新消息 pill is squashed: height ${pillBox?.height}`)
  await page.screenshot({ path: join(meta.evidenceDir, 'new-message-pill.png') })
  await newMessages.click()
  // 页面一直开着，交付写完后要自己出现在时间线里，不刷新；点了「1 条新消息」之后在视口里
  const rating = page
    .getByRole('article')
    .filter({ hasText: deliveryText })
    .getByRole('group', { name: '评价这次交付' })
  await rating.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
    throw new Error('Background delivery did not appear in the open timeline within 10s')
  })
  await rating.getByRole('button', { name: '没用', exact: true }).click()
  await rating.getByLabel('补一句说明').fill('太长了，只要三条')
  await rating.getByRole('button', { name: '保存说明' }).click()
  const feedbackLine = rating.getByText('下次执行会参考：没用 · 太长了，只要三条')
  const feedbackBox = await assertInViewport(feedbackLine, viewport, 'delivery-feedback-saved')
  if ((await rating.getByRole('button', { name: '没用', exact: true }).getAttribute('aria-pressed')) !== 'true') {
    throw new Error('Selected rating is not marked pressed')
  }
  const narrowView = { width: 390, height: 844 }
  await page.setViewportSize(narrowView)
  await feedbackLine.scrollIntoViewIfNeeded()
  await assertInViewport(feedbackLine, narrowView, 'delivery-feedback at 390')
  await assertNoHorizontalOverflow(page, 'delivery feedback at 390')
  await page.screenshot({ path: join(meta.evidenceDir, 'delivery-feedback-390.png') })
  await page.setViewportSize(viewport)
  await page.reload()
  await feedbackLine.waitFor()
  await page.screenshot({ path: join(meta.evidenceDir, 'delivery-feedback-1280.png') })
  // 第二视角：接口里这一轮交付的评价与说明
  const savedFeedback = (
    await (await page.request.get(meta.url + '/api/private/chat')).json()
  ).find((t) => t.answer === deliveryText)?.delivery?.feedback
  if (savedFeedback?.rating !== 'not_useful' || savedFeedback.note !== '太长了，只要三条') {
    throw new Error('Delivery feedback not persisted: ' + JSON.stringify(savedFeedback))
  }

  // 回来简报：刚才的交付和两版研究报告都列在「你不在时」里，带一句话概括；「查看」定位到那一轮，「都看过了」后刷新不再出现
  const awayBrief = page.getByRole('region', { name: '委托进展简报' })
  const briefItems = awayBrief.getByRole('listitem')
  const deliveryItem = briefItems.filter({ hasText: '模拟简报 已完成' })
  await deliveryItem.waitFor({ timeout: 8000 })
  if (!(await deliveryItem.innerText()).includes(deliveryText)) {
    throw new Error('Away brief item does not carry the delivery headline')
  }
  // 第一版完成时只有一版，标题不带版本号；返工后的第二版写「v2」，两条分得开
  const researchFirst = await briefItems.filter({ hasText: 'sample@1.0 研究报告已完成' }).count()
  const researchSecond = await briefItems.filter({ hasText: 'sample@1.0 研究报告 v2 已完成' }).count()
  if (researchFirst !== 1 || researchSecond !== 1) {
    throw new Error(`Away brief research titles: first=${researchFirst} v2=${researchSecond}, expected 1 and 1`)
  }
  // 顶部状态胶囊数的是同一批未读通知；执行中或待决定的委托优先显示
  const pulse = page.locator('.activity-pulse-pill')
  const unreadBefore = (await (await page.request.get(meta.url + '/api/private/notifications')).json()).unread
  const pulseText = (await pulse.innerText()).trim()
  if (!(pulseText === `${unreadBefore} 条新结果` || /项委托后台执行中|项待你决定/.test(pulseText))) {
    throw new Error(`Status pill "${pulseText}" does not match ${unreadBefore} unread results`)
  }
  const briefText = await awayBrief.innerText()
  if (!/就这些。\s*下一次：模拟简报 \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/.test(briefText)) {
    throw new Error('Away brief closing line missing: ' + briefText)
  }
  const briefBox = await assertInViewport(awayBrief, viewport, 'away-brief at 1280')
  await page.screenshot({ path: join(meta.evidenceDir, 'away-brief-1280.png') })
  await page.setViewportSize(narrowView)
  await assertInViewport(awayBrief.getByRole('button', { name: '都看过了' }), narrowView, 'away-brief seen button at 390')
  await assertInViewport(input, narrowView, 'composer with away brief at 390')
  await assertNoHorizontalOverflow(page, 'away brief at 390')
  const narrowBriefBox = await awayBrief.boundingBox()
  await page.screenshot({ path: join(meta.evidenceDir, 'away-brief-390.png') })
  const deliveryTurn = (
    await (await page.request.get(meta.url + '/api/private/chat')).json()
  ).find((t) => t.answer === deliveryText).id
  await deliveryItem.getByRole('button', { name: '查看' }).click()
  await page.waitForFunction((id) => document.activeElement?.id === id, deliveryTurn)
  await page.waitForTimeout(600)
  // 定位后这一轮的开头要在对话区可见的范围里，而不只是在窗口里
  const focused = await page.evaluate((id) => {
    const turn = document.getElementById(id).getBoundingClientRect()
    const area = document.querySelector('.conversation-scroll').getBoundingClientRect()
    return { turnTop: turn.top, areaTop: area.top, areaBottom: area.bottom }
  }, deliveryTurn)
  if (focused.turnTop < focused.areaTop - 1 || focused.turnTop > focused.areaBottom - 24) {
    throw new Error('Opened delivery turn is not visible in the conversation: ' + JSON.stringify(focused))
  }
  if ((await deliveryItem.count()) !== 0) throw new Error('Opened delivery still listed in the away brief')
  await page.setViewportSize(viewport)
  await awayBrief.getByRole('button', { name: '都看过了' }).click()
  await awayBrief.waitFor({ state: 'detached' })
  await page.reload()
  await page.getByRole('article').filter({ hasText: deliveryText }).waitFor()
  await page.waitForTimeout(2500)
  if ((await awayBrief.count()) !== 0) throw new Error('Away brief came back after everything was seen and the page reloaded')
  const unreadAfter = (
    await (await page.request.get(meta.url + '/api/private/notifications')).json()
  ).unread
  if (unreadAfter !== 0) throw new Error(`Notifications still unread after 都看过了: ${unreadAfter}`)
  // 没有执行中、待决定或新结果时不显示状态胶囊
  if (await pulse.count()) {
    const left = (await pulse.innerText()).trim()
    if (!/项委托后台执行中|项待你决定/.test(left)) throw new Error('Status pill still shown with nothing to report: ' + left)
  }
  // 点一轮里的文字（比如为了选中复制）不会给这一轮画描边
  const clicked = page.getByRole('article').filter({ hasText: deliveryText }).first()
  await clicked.locator('.answer-markdown').first().click()
  const outline = await clicked.evaluate((el) => getComputedStyle(el).outlineStyle)
  if (outline !== 'none') throw new Error('Clicked turn shows an outline: ' + outline)

  // 到了结束时间：计划经接口改为 2 秒后结束，变为已到期后通知一次「模拟简报 已结束」，「查看」跳到最后一次交付
  const expiring = await page.request.put(meta.url + '/api/private/schedules/' + brief.id, {
    headers: { origin: meta.url },
    data: {
      plan: { purpose: 'agent', kind: 'fixed_interval', timezone: 'Asia/Shanghai', everyMs: 86400000, at: Date.now() + 86400000, expiresAt: Date.now() + 2000, firstBehavior: 'notify' },
    },
  })
  if (expiring.status() !== 204) throw new Error(`Setting the end time failed: ${expiring.status()}`)
  const endedItem = briefItems.filter({ hasText: '模拟简报 已结束' })
  await endedItem.waitFor({ timeout: 15000 })
  if (!(await endedItem.innerText()).includes('之后不再执行')) throw new Error('Ended notice does not say it stops')
  const endedStatus = (
    await (await page.request.get(meta.url + '/api/private/delegations')).json()
  ).find((d) => d.id === brief.id)?.schedule?.status
  if (endedStatus !== 'expired') throw new Error(`Ended delegation schedule is ${endedStatus}, expected expired`)
  await assertInViewport(endedItem, viewport, 'ended notice in away brief')
  await page.screenshot({ path: join(meta.evidenceDir, 'away-brief-ended.png') })
  await endedItem.getByRole('button', { name: '查看' }).click()
  await page.waitForFunction((id) => document.activeElement?.id === id, deliveryTurn)
  await awayBrief.waitFor({ state: 'detached' })
  // 「我的委托」目录里这项写「已结束」，不显示后台委托固定的来源文字，归到已暂停、取消或完成
  await page.getByRole('button', { name: /^我的委托/ }).click()
  const endedEntry = page.getByRole('button', { name: /^打开委托 模拟简报/ })
  await endedEntry.waitFor()
  const endedLine = await endedEntry.innerText()
  if (!endedLine.includes('已结束') || endedLine.includes('联网搜索与已授权资料')) {
    throw new Error('Ended delegation index line is wrong: ' + endedLine)
  }
  await page.getByRole('button', { name: /^已暂停、取消或完成 \(\d+\)$/ }).click()
  await endedEntry.waitFor()
  await page.getByRole('button', { name: /^全部 \(\d+\)$/ }).click()
  await page.getByRole('button', { name: '助手', exact: true }).click()

  const overflow = await assertNoHorizontalOverflow(
    page,
    'delegation-and-research',
  )
  await page.screenshot({
    path: join(meta.evidenceDir, 'delegation-and-research.png'),
  })
  return {
    feature: 'delegation-and-research',
    reportV1DigestVerified: dlSha,
    reworkVersionV2Created: true,
    backgroundTaskSavedFeedbackBox: taskSavedBox,
    backgroundTaskDeletedBeforeFirstRun: true,
    deliveryFeedbackBox: feedbackBox,
    deliveryFeedbackPersisted: savedFeedback,
    awayBriefBox: briefBox,
    awayBriefBoxAt390: narrowBriefBox,
    awayBriefOpenedTurn: { turn: deliveryTurn, ...focused },
    awayBriefUnreadAfterSeen: unreadAfter,
    endedNoticeScheduleStatus: endedStatus,
    horizontalOverflowPx: overflow,
  }
}

async function driveMaterialsAndMemory(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)
  await page.getByRole('button', { name: '设置', exact: true }).click()

  await page
    .locator('#settings-materials input[type="file"]')
    .setInputFiles({
      name: 'candidate-profile.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(
        '熟悉 TypeScript、SQLite 与 Agent Loop 运行时工程（上海）',
      ),
    })
  await page.locator('#settings-materials').getByLabel('用途').first().fill('了解我的技术背景')
  await page.locator('#settings-materials').getByLabel('允许已授权模型处理').first().check()
  const content = page.getByPlaceholder('粘贴资料正文…')
  const imported = await content.inputValue()
  const oversized = ('a'.repeat(511) + '\n').repeat(1024) + '末'
  await content.fill(oversized)
  const saveMaterial = page.getByRole('button', { name: '保存个人资料' })
  await saveMaterial.click()
  const limitWarning = page.getByRole('alert').filter({ hasText: '资料正文过长，请分段保存' })
  const materialLimitBox = await assertInViewport(limitWarning, viewport, '个人资料正文超限提示')
  if ((await content.inputValue()) !== oversized) throw new Error('资料超限后正文发生变化')
  const current = await (await page.request.get(meta.url + '/api/private/materials')).json()
  if (current.some((item) => item.name === 'candidate-profile')) throw new Error('超限资料被保存')
  await page.screenshot({ path: join(meta.evidenceDir, 'material-limit.png') })
  await content.fill(imported)
  await saveMaterial.click()
  await page.getByText('已保存个人资料新版本').waitFor()
  if ((await page.getByLabel('资料名称').inputValue()) !== '') {
    throw new Error('Material form did not reset after save')
  }

  const card = page.getByRole('region', { name: '资料 candidate-profile' })
  await card.getByText('更新为新版本').click()
  const updateForm = card.locator('details form')
  await updateForm
    .getByLabel('新内容')
    .fill('熟悉 TypeScript、SQLite 与 Agent Loop 运行时工程 v2（上海）')
  await updateForm.getByLabel('来源').fill('candidate-profile-v2.md')
  await updateForm.getByLabel('用途').fill('求职匹配')
  await updateForm.getByLabel('允许已授权模型处理').check()
  await updateForm.getByRole('button', { name: '创建新版本' }).click()
  await card.getByText(/当前版本 v2/).waitFor()

  // 卡片上一键切换模型处理（各生成一个新版本），再撤权最早的 v1
  await card.getByRole('button', { name: '改为仅本地' }).click()
  await card.getByText('已生成 v3，助手不再读取这份资料').waitFor()
  await card.getByText(/当前版本 v3 · 仅本地 · 可用/).waitFor()
  await card.getByRole('button', { name: '允许模型处理' }).click()
  await card.getByText('已生成 v4，助手可以按用途读取这份资料').waitFor()
  await card.getByText(/当前版本 v4 · 允许模型处理 · 可用/).waitFor()
  const v1 = card.locator('.version-item').filter({ hasText: /^v1 ·/ })
  await v1.getByRole('button', { name: '撤权此版本' }).click()
  await card.getByText('已撤权该版本').waitFor()
  await v1.getByText(/已撤权/).waitFor()
  await card.getByText(/当前版本 v4 · 允许模型处理 · 可用/).waitFor()

  // 还没有长期记忆时，对话里的「了解你」卡片一次问一个问题：三题都答，第 2 题的“最近最关心”30 天后复查
  await page.getByRole('button', { name: '助手', exact: true }).click()
  const intro = page.getByRole('region', { name: '了解你' })
  const start = intro.getByRole('button', { name: '开始' })
  await assertInViewport(start, viewport, 'get-to-know start')
  await start.click()
  await intro.getByRole('textbox').fill('做 TypeScript 后端，业余写 Agent')
  await intro.getByRole('button', { name: '保存并继续' }).click()
  await intro.getByText('已记住「我平时主要做：做 TypeScript 后端，业余写 Agent」').waitFor()
  await intro.getByRole('textbox').fill('下个月的面试')
  await intro.getByRole('button', { name: '保存并继续' }).click()
  await intro.getByText('已记住「我最近最关心：下个月的面试」').waitFor()
  await intro.getByRole('textbox').fill('先给结论，再给理由')
  await intro.getByRole('button', { name: '保存并继续' }).click()
  const introDone = intro.getByRole('status').filter({ hasText: '已记住 2 条，回答要求已更新' })
  await assertInViewport(introDone, viewport, 'get-to-know done')
  // 答了最近最关心的事：结束页可以让助手提议一项后台委托，点了只把请求填进输入框，不替用户发送
  const propose = intro.getByRole('button', { name: /提议一项/ })
  await assertInViewport(propose, viewport, 'get-to-know propose button')
  await page.screenshot({ path: join(meta.evidenceDir, 'get-to-know-propose.png') })
  const turnsBefore = await page.getByRole('article').count()
  await propose.click()
  await intro.waitFor({ state: 'detached' })
  const composer = page.getByLabel('输入消息')
  const proposal = await composer.inputValue()
  if (!proposal.startsWith('我最近最关心：下个月的面试。') || !proposal.includes('我同意后再建立')) {
    throw new Error('Propose button did not fill the request: ' + proposal)
  }
  if (!(await composer.evaluate((el) => el === document.activeElement))) throw new Error('Composer not focused after propose')
  await page.waitForTimeout(500)
  if ((await page.getByRole('article').count()) !== turnsBefore) throw new Error('Propose button sent a message by itself')
  await composer.fill('')
  // 第二视角：重载后卡片不再出现，设置里有这条长期记忆，回答要求末尾是第 3 题的答案
  await page.reload()
  await page.getByLabel('输入消息').waitFor()
  if ((await page.getByRole('region', { name: '了解你' }).count()) !== 0) {
    throw new Error('Get-to-know card reappeared after reload')
  }
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const workCard = page.getByRole('region', { name: '记忆 我平时主要做：做 TypeScript 后端，业余写 Agent' })
  await workCard.waitFor()
  if (!(await page.getByLabel('回答要求').inputValue()).endsWith('先给结论，再给理由')) {
    throw new Error('Get-to-know answer was not appended to 回答要求')
  }
  // 复查日期：“最近最关心”是 30 天后，“平时主要做”没有；到期后的核对卡片要等 30 天，脚本走不到
  const reviewOn = new Date(Date.now() + 30 * 86_400_000).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
  const focusCard = page.getByRole('region', { name: '记忆 我最近最关心：下个月的面试' })
  await focusCard.scrollIntoViewIfNeeded()
  const focusReview = focusCard.getByText('复查：' + reviewOn)
  await assertInViewport(focusReview, viewport, 'focus memory review date')
  if (!(await workCard.innerText()).includes('你手动添加')) {
    throw new Error('Get-to-know memory source label is not 你手动添加')
  }
  if ((await workCard.innerText()).includes('复查')) {
    throw new Error('Stable get-to-know memory got a review date')
  }
  if ((await page.getByText('该复查了').count()) !== 0) {
    throw new Error('A fresh memory is already marked due')
  }

  // 回答下方这一轮的记忆：展开后在视口内，标注不进正文；当场「忘掉」后显示已忘掉，可以恢复，设置里也是已遗忘
  const learned = '我平时主要做：做 TypeScript 后端，业余写 Agent'
  const backgroundQuestion = '结合我的背景，推荐一个周末项目'
  await page.getByRole('button', { name: '助手', exact: true }).click()
  const submitted = []
  const recordChat = (response) => {
    if (response.url() === meta.url + '/api/private/chat' && response.request().method() === 'POST')
      submitted.push(response.status())
  }
  page.on('response', recordChat)
  await page.getByLabel('输入消息').fill(backgroundQuestion)
  await page.getByLabel('输入消息').press('Enter')
  const citedTurn = page.getByRole('article').filter({ hasText: backgroundQuestion }).last()
  const cited = citedTurn.getByRole('group', { name: '这一轮的记忆' })
  try {
    await cited.locator('summary').click()
  } catch (error) {
    const { entries } = await (await page.request.get(meta.url + '/api/private/chat/page')).json()
    const turn = entries.find(({ turn }) => turn.question === backgroundQuestion)?.turn
    const diagnostic = {
      submitted, draftRetained: (await composer.inputValue()) === backgroundQuestion,
      articles: await citedTurn.count(), state: turn?.state, kind: turn?.kind,
      citations: turn?.memories.length, expectedReply: turn?.answer.includes('正好用上你的 TypeScript 经验'),
      writing: entries.filter(({ turn }) => turn.state === 'writing').length,
    }
    writeFileSync(join(meta.evidenceDir, 'citation-failure.json'), JSON.stringify(diagnostic, null, 2))
    await page.screenshot({ path: join(meta.evidenceDir, 'citation-failure.png') })
    throw error
  } finally {
    page.off('response', recordChat)
  }
  const usedMemory = cited.getByRole('listitem').filter({ hasText: learned })
  await usedMemory.scrollIntoViewIfNeeded()
  await assertInViewport(usedMemory, viewport, 'used memory item')
  if (/⟦|[0-9a-f]{8}-[0-9a-f]{4}-/.test(await citedTurn.innerText())) {
    throw new Error('Memory citation marker leaked into the answer')
  }
  await page.screenshot({ path: join(meta.evidenceDir, 'used-memories-1280.png') })
  const narrow = { width: 390, height: 844 }
  await page.setViewportSize(narrow)
  await usedMemory.scrollIntoViewIfNeeded()
  await assertInViewport(usedMemory, narrow, 'used memory item at 390')
  await assertNoHorizontalOverflow(page, 'used memories at 390')
  await page.screenshot({ path: join(meta.evidenceDir, 'used-memories-390.png') })
  await page.setViewportSize(viewport)
  // 当场「忘掉」只是归档：可以「恢复」，恢复后又能更正；再忘掉一次，供下面核对设置页
  await usedMemory.getByRole('button', { name: '忘掉' }).click()
  await assertInViewport(usedMemory.getByText(/已忘掉/), viewport, 'used memory forgotten')
  await usedMemory.getByRole('button', { name: '恢复' }).click()
  await usedMemory.getByRole('button', { name: '更正', exact: true }).waitFor()
  await usedMemory.getByRole('button', { name: '忘掉' }).click()
  await usedMemory.getByText(/已忘掉/).waitFor()

  // 这一轮新记住的列在「新增」里：撤销后归档为已撤销，接口里是已遗忘；再恢复
  const vimQuestion = '记住我习惯用 Vim'
  await page.getByLabel('输入消息').fill(vimQuestion)
  await page.getByLabel('输入消息').press('Enter')
  const vimTurn = page.getByRole('article').filter({ hasText: vimQuestion }).last()
  const vimGroup = vimTurn.getByRole('group', { name: '这一轮的记忆' })
  await vimGroup.locator('summary').waitFor({ timeout: 10000 })
  if ((await vimGroup.locator('summary').innerText()).trim() !== '记忆：新增 1') {
    throw new Error('Remember turn summary: ' + (await vimGroup.locator('summary').innerText()))
  }
  await vimGroup.locator('summary').click()
  const vimItem = vimGroup.getByRole('listitem').filter({ hasText: '用户习惯用 Vim' })
  await vimItem.getByRole('button', { name: '撤销' }).click()
  await vimItem.getByText(/已撤销/).waitFor()
  await vimItem.scrollIntoViewIfNeeded()
  await assertInViewport(vimItem, viewport, 'undone memory item')
  await page.screenshot({ path: join(meta.evidenceDir, 'memory-changes-1280.png') })
  const vimStatus = async () =>
    (await (await page.request.get(meta.url + '/api/private/memories/all')).json()).find((m) => m.text === '用户习惯用 Vim')?.status
  if ((await vimStatus()) !== 'forgotten') throw new Error('Undone memory is not archived: ' + (await vimStatus()))
  await vimItem.getByRole('button', { name: '恢复' }).click()
  await vimItem.getByRole('button', { name: '撤销' }).waitFor()
  if ((await vimStatus()) !== 'active') throw new Error('Restored memory is not active: ' + (await vimStatus()))

  await page.getByRole('button', { name: '设置', exact: true }).click()
  const forgottenHistory = page.getByRole('group', { name: '记忆历史' })
  if (!(await forgottenHistory.evaluate((el) => el.open))) await forgottenHistory.locator('summary').click()
  await page.getByRole('region', { name: '记忆 ' + learned }).getByText(/已遗忘/).waitFor()

  // Scoped memory lifecycle
  await page.getByLabel('记忆内容').fill('只关注上海自托管 Agent 岗位')
  const deadlineField = page.getByLabel('有效至（可选，含当天）')
  const deadline = await page.evaluate(() => {
    const day = new Date()
    day.setDate(day.getDate() + 7)
    return { date: day.toLocaleDateString('sv-SE'), end: day.setHours(24, 0, 0, 0) }
  })
  await deadlineField.fill(deadline.date)
  await page.getByRole('button', { name: '记住', exact: true }).click()
  await page.getByText('已记住').waitFor()
  if ((await page.getByLabel('记忆内容').inputValue()) !== '') {
    throw new Error('Memory form did not reset after save')
  }

  const memCard = page.getByRole('region', {
    name: '记忆 只关注上海自托管 Agent 岗位',
  })
  const deadlineNote = memCard.getByText(/起失效/)
  await deadlineNote.scrollIntoViewIfNeeded()
  const deadlineBox = await assertInViewport(deadlineNote, viewport, '记忆有效期')
  if (await deadlineField.inputValue()) throw Error('保存后有效期没有清空')
  await page.screenshot({ path: join(meta.evidenceDir, 'memory-deadline.png') })
  await memCard.getByRole('button', { name: '纠正' }).click()
  await page
    .getByLabel('纠正后的记忆内容')
    .fill('关注上海与杭州自托管 Agent 岗位')
  await page.getByRole('button', { name: '保存纠正' }).click()
  const corrected = page.getByRole('region', {
    name: '记忆 关注上海与杭州自托管 Agent 岗位',
  })
  await corrected.waitFor()
  // 遗忘后底部提示可以撤销：提示与「撤销」在视口内，撤销后这条回到生效中；再遗忘一次，历史里出现「恢复」
  await corrected.getByRole('button', { name: '遗忘' }).click()
  const toast = page.getByRole('status', { name: '操作提示' })
  await toast.getByText('已遗忘「关注上海与杭州自托管 Agent 岗位」').waitFor()
  await assertInViewport(toast.getByRole('button', { name: '撤销' }), viewport, 'memory undo toast')
  await page.screenshot({ path: join(meta.evidenceDir, 'memory-undo-toast.png') })
  await toast.getByRole('button', { name: '撤销' }).click()
  await toast.getByText('已恢复「关注上海与杭州自托管 Agent 岗位」').waitFor()
  await corrected.getByText(/生效中/).waitFor()
  const rows = await (await page.request.get(meta.url + '/api/private/memories/all')).json()
  const restored = rows.find((item) => item.text === '关注上海与杭州自托管 Agent 岗位')
  if (restored?.status !== 'active' || restored.validUntil !== deadline.end || restored.expiresAt !== deadline.end)
    throw Error('纠正和撤销遗忘后记忆有效期不符')
  await corrected.getByRole('button', { name: '遗忘' }).click()
  const history = page.getByRole('group', { name: '记忆历史' })
  if (!(await history.evaluate((el) => el.open))) await history.locator('summary').click()
  await corrected.getByText(/已遗忘/).waitFor()
  await corrected.getByRole('button', { name: '恢复' }).waitFor()
  await corrected.getByRole('button', { name: '彻底删除此范围' }).click()
  const scopeDialog = page.getByRole('dialog', { name: '删除记忆范围确认' })
  await scopeDialog.getByRole('button', { name: '确认删除范围' }).click()
  await page.getByText(/已永久删除 \d+ 条长期记忆/).waitFor()
  await corrected.waitFor({ state: 'detached' })

  const overflow = await assertNoHorizontalOverflow(
    page,
    'materials-and-memory',
  )
  await page.screenshot({
    path: join(meta.evidenceDir, 'materials-and-memory.png'),
  })
  return {
    feature: 'materials-and-memory',
    materialLimitBox,
    deadlineBox,
    selectedDeadline: deadline.end,
    restoredDeadline: restored.validUntil,
    materialVersionsCreated: 4,
    materialV1Revoked: true,
    getToKnowSavedMemoryAndInstructions: true,
    focusMemoryReviewIn30Days: true,
    usedMemoryShownAndForgottenUnderAnswer: true,
    memoryCorrectedForgottenAndScopeDeleted: true,
    horizontalOverflowPx: overflow,
  }
}

async function driveContinuousAndResponsive(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)

  // Verify immediate delivery independently of the host clock.
  await page.getByText('站内通知', { exact: true }).click()
  await page.getByText('免打扰与摘要合并设置').click()
  await page.getByLabel('免打扰开始').fill('00:00')
  await page.getByLabel('免打扰结束').fill('00:00')
  await page.getByRole('button', { name: '保存通知设置' }).click()
  await page.getByText('通知设置已保存').waitFor()
  await page.getByText('站内通知', { exact: true }).click()
  // Ensure a completed research delegation & a resume material exist
  const mats = await (
    await page.request.get(meta.url + '/api/private/materials')
  ).json()
  if (!mats.length) {
    await page.request.post(meta.url + '/api/private/materials', {
      headers: { origin: meta.url },
      data: {
        name: '简历',
        text: 'TypeScript SQLite Agent Loop runtime architecture',
        source: 'seed',
        purpose: '求职匹配',
        allowModel: true,
      },
    })
  }
  const dels = await (
    await page.request.get(meta.url + '/api/private/delegations')
  ).json()
  if (!dels.some((d) => d.state === 'Active')) {
    await driveDelegationAndResearch(page, meta)
  }

  await page.getByRole('button', { name: '我的委托', exact: true }).click()
  // 后台委托卡片没有观察、岗位与追踪面板，只取带「持续观察来源」的研究委托
  const firstAgreement = page
    .locator('.agreement')
    .filter({ hasText: '持续观察来源' })
    .first()
  const firstId = (await firstAgreement.getAttribute('id'))?.replace(/^delegation-/, '')
  if (!firstId) throw new Error('Research delegation card has no id')
  await firstAgreement.getByText('持续观察来源').click()
  await firstAgreement.getByLabel('来源类型').selectOption('jobs')
  await firstAgreement.getByLabel('来源名称').fill('模拟招聘源')
  await firstAgreement.getByLabel('来源地址').fill(meta.jobsUrl)
  await firstAgreement.getByLabel('通知策略').selectOption('manual')
  await firstAgreement.getByRole('button', { name: '添加来源' }).click()
  await firstAgreement.getByText('来源已配置').waitFor()

  await firstAgreement.getByLabel('来源类型').selectOption('releases')
  await firstAgreement.getByLabel('来源名称').fill('模拟版本源')
  await firstAgreement.getByLabel('来源地址').fill(meta.releasesUrl)
  await firstAgreement.getByLabel('通知策略').selectOption('manual')
  await firstAgreement.getByRole('button', { name: '添加来源' }).click()
  // 版本源必须在发布更新前完成首次检查，否则新版本会被并入基准，不会产生追踪提醒
  await firstAgreement
    .getByRole('region', { name: '观察来源 模拟版本源' })
    .waitFor()
  await firstAgreement.getByRole('button', { name: '立即检查来源' }).click()
  await firstAgreement
    .getByRole('region', { name: '观察来源 模拟版本源' })
    .getByText(/覆盖：完整/)
    .waitFor()

  await firstAgreement.getByText(/岗位匹配结果/).click()
  await firstAgreement.getByLabel('岗位城市').fill('上海')
  await firstAgreement.getByLabel('岗位方向').fill('Agent')
  await firstAgreement.getByRole('button', { name: '保存匹配条件' }).click()
  await firstAgreement.getByText('匹配条件已保存').waitFor()
  await firstAgreement.getByRole('button', { name: '重新匹配' }).click()
  const matchedJob = firstAgreement
    .getByRole('region', { name: '岗位匹配 AI Agent Runtime Engineer' })
    .filter({ hasText: '上海' })
  await matchedJob.getByRole('button', { name: '不感兴趣' }).click()
  await matchedJob.getByText(/不匹配/).waitFor()
  // 第二视角：两个同名岗位里只有被点了「不感兴趣」的那个带上这条反馈
  const jobMatches = await (
    await page.request.get(meta.url + '/api/private/jobs/' + firstId)
  ).json()
  const rejectedNote = '用户已标记这个岗位不感兴趣'
  const flagged = jobMatches
    .filter((m) => m.job.title === 'AI Agent Runtime Engineer')
    .map((m) => [JSON.stringify(m.job).includes('上海') ? '上海' : '其他', m.gaps.includes(rejectedNote)])
  if (!(flagged.length >= 2 && flagged.every(([city, mark]) => mark === (city === '上海')))) {
    throw new Error('Job feedback not isolated to the rejected job: ' + JSON.stringify(flagged))
  }

  await firstAgreement.getByText(/报告影响追踪/).click()
  await firstAgreement
    .getByLabel('需要守住的原结论')
    .fill('SDK 仅负责驱动工具循环')
  await firstAgreement.getByLabel('关注词').fill('breaking change')
  await firstAgreement
    .getByRole('button', { name: '以后影响这个设计再告诉我' })
    .click()
  await firstAgreement.getByText('已建立报告影响追踪').waitFor()

  const releasePanel = firstAgreement.getByRole('region', { name: '观察来源 模拟版本源' })
  const checkSources = firstAgreement.getByRole('button', { name: '立即检查来源' })
  async function releaseSnapshot() {
    const snapshot = await (await page.request.get(meta.url + '/api/private/observations/' + firstId)).json()
    const source = snapshot.sources.find((s) => s.label === '模拟版本源')
    const changes = snapshot.changes.filter((c) => c.source === source.id)
    if (source.objects !== 2 || changes.length !== 1 || changes[0].kind !== 'new' || changes[0].objectId !== '2')
      throw Error('版本源应保留两个对象，只记录第二个版本的新增')
    return { coverage: source.coverage, note: source.coverageNote, objects: source.objects, newId: changes[0].objectId }
  }
  await fetch(meta.mockOrigin + '/fixtures/releases/bump', { method: 'POST' })
  await checkSources.click()
  const reason = releasePanel.getByText('来源还有其他分页。未看到的条目保留原状态。')
  await reason.scrollIntoViewIfNeeded()
  const coverageBox = await assertInViewport(reason, viewport, '分页说明')
  const partial = await releaseSnapshot()
  if (partial.coverage !== 'partial' || partial.note !== '来源还有其他分页') throw Error('分页说明与检查记录不符')
  await page.screenshot({ path: join(meta.evidenceDir, 'source-coverage.png') })
  await fetch(meta.mockOrigin + '/fixtures/releases/restore', { method: 'POST' })
  await checkSources.click()
  await releasePanel.getByText(/覆盖：完整/).waitFor()
  await reason.waitFor({ state: 'hidden' })
  const restored = await releaseSnapshot()
  if (restored.coverage !== 'complete' || restored.note !== null) throw Error('完整来源仍保留分页说明')

  await page.getByText('站内通知', { exact: true }).click()
  const notice = page
    .getByRole('region', { name: '站内通知项' })
    .filter({ hasText: '可能影响旧结论' })
  await notice.waitFor()
  await notice.getByRole('button', { name: '继续研究' }).click()
  await page.getByLabel('研究目标').first().waitFor()

  // Theme toggle & mobile 390px zero-overflow audit across all 3 views
  const themeButton = page.getByRole('button', { name: /^外观：/ })
  const themes = [await page.evaluate(() => document.documentElement.dataset.theme)]
  for (const expected of ['外观：浅色', '外观：深色']) {
    await themeButton.click()
    await page.getByRole('button', { name: expected }).waitFor()
    themes.push(await page.evaluate(() => document.documentElement.dataset.theme))
  }
  if (themes.join(',') !== 'auto,light,dark') {
    throw new Error(`Theme cycle mismatch: ${themes.join(',')}`)
  }

  // 开发诊断：从设置目录直达后自动展开，页面上不出现任何测试密钥
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page
    .getByRole('complementary', { name: '设置目录' })
    .getByRole('button', { name: '诊断', exact: true })
    .click()
  const diagnostics = page.locator('#settings-diagnostics details')
  await diagnostics.getByText('运行记录').waitFor()
  if (!(await diagnostics.evaluate((el) => el.open))) {
    throw new Error('Diagnostics did not open from the settings sidebar')
  }
  if (leaksSecret(await page.locator('body').innerText())) {
    throw new Error('Secret rendered on the settings page')
  }

  await page.setViewportSize({ width: 390, height: 844 })
  const mobileOverflows = {}
  for (const tab of ['助手', '我的委托', '设置']) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    mobileOverflows[tab] = await assertNoHorizontalOverflow(
      page,
      `mobile-390-${tab}`,
    )
  }
  await page.screenshot({
    path: join(meta.evidenceDir, 'continuous-and-responsive.png'),
  })
  return {
    feature: 'continuous-and-responsive',
    jobFeedbackIsolated: true,
    jobFeedbackFlags: flagged,
    sourceCoverage: { partial, restored, coverageBox },
    trackingNotificationContinuedToDraft: true,
    themeCycle: themes,
    diagnosticsOpenedWithoutSecrets: true,
    mobile390OverflowsPx: mobileOverflows,
    layouts: await auditLayout(page, meta.evidenceDir),
  }
}

async function cmdDrive(flags) {
  const meta = await cmdDoctor(flags)
  if (process.exitCode) return
  const target = flags.feature ?? 'all'
  const drivers = {
    'account-and-model': driveAccountAndModel,
    'chat-and-history': driveChatAndHistory,
    'delegation-and-research': driveDelegationAndResearch,
    'materials-and-memory': driveMaterialsAndMemory,
    'continuous-and-responsive': driveContinuousAndResponsive,
  }
  const selected =
    target === 'all' ? Object.keys(drivers) : [target]
  for (const name of selected) {
    if (!drivers[name]) {
      throw new Error(`Unknown --feature ${name}`)
    }
  }

  const browser = await chromium.launch()
  const results = []
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    for (const name of selected) {
      const outcome = await drivers[name](page, meta)
      const logs = readFileSync(join(meta.home, 'server.log'), 'utf8')
      if (leaksSecret(logs)) {
        throw new Error(`Secret leaked to server.log during ${name}`)
      }
      if (pageErrors.length > 0) {
        throw new Error(
          `Uncaught pageerror during ${name}: ${pageErrors.join('; ')}`,
        )
      }
      const proof = {
        ...outcome,
        pageErrors: 0,
        secretsInLogs: false,
        verifiedAt: new Date().toISOString(),
      }
      writeFileSync(
        join(meta.evidenceDir, `${name}.proof.json`),
        JSON.stringify(proof, null, 2),
      )
      results.push(proof)
    }
  } finally {
    await browser.close()
  }
  console.log(JSON.stringify({ status: 'verified', results }, null, 2))
}

// 驱动之后逐页截图供人工检查界面：四个视图 × 两种宽度 × 浅色与深色；每张都断言无横向溢出、无页面错误
async function cmdTour(flags) {
  const meta = await cmdDoctor(flags)
  if (process.exitCode) return
  const views = [
    ['chat', async (page) => page.getByRole('button', { name: '助手', exact: true }).click()],
    ['delegations', async (page) => page.getByRole('button', { name: /^我的委托/ }).click()],
    ['settings', async (page) => page.getByRole('button', { name: '设置', exact: true }).click()],
    ['inbox', async (page) => {
      await page.getByRole('button', { name: '助手', exact: true }).click()
      await page.getByText('站内通知').first().click()
    }],
  ]
  const sizes = [['1280', { width: 1280, height: 900 }], ['390', { width: 390, height: 844 }]]
  const dir = join(meta.evidenceDir, 'tour')
  mkdirSync(dir, { recursive: true })
  const shots = []
  const browser = await chromium.launch()
  try {
    for (const scheme of ['light', 'dark']) {
      for (const [width, viewport] of sizes) {
        const context = await browser.newContext({ viewport, colorScheme: scheme })
        const page = await context.newPage()
        const pageErrors = []
        page.on('pageerror', (err) => pageErrors.push(err.message))
        await ensureAuthenticatedAndConfigured(page, meta)
        await page.getByRole('button', { name: '设置', exact: true }).waitFor()
        for (const [name, open] of views) {
          await open(page)
          await page.waitForTimeout(500)
          await assertNoHorizontalOverflow(page, `tour ${name} ${width} ${scheme}`)
          // 设置页由整个页面滚动，对话页等由内部区域滚动：页面本身比视口高时滚页面，
          // 否则取最高的、看得见的内部滚动区域（收起的 details 里的不算）；从顶部起每次滚约一屏，最多拍 4 屏
          const screens = await page.evaluate(() => {
            const doc = document.scrollingElement
            const shown = (el) => {
              const r = el.getBoundingClientRect()
              return r.width > 0 && r.height > 0 && !el.closest('details:not([open])')
            }
            const inner = [...document.querySelectorAll('*')].filter((el) => {
              const style = getComputedStyle(el)
              return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 40 && el.clientHeight > 200 && shown(el)
            })
            const area = doc.scrollHeight > doc.clientHeight + 40 ? doc : inner.sort((a, b) => b.clientHeight - a.clientHeight)[0]
            if (!area) return 1
            area.setAttribute('data-tour-scroll', '')
            area.scrollTop = 0
            return Math.min(4, Math.ceil(area.scrollHeight / (area.clientHeight * 0.9)))
          })
          for (let screen = 0; screen < screens; screen++) {
            if (screen > 0) {
              await page.evaluate((n) => {
                const area = document.querySelector('[data-tour-scroll]')
                area.scrollTop = n * area.clientHeight * 0.9
              }, screen)
              await page.waitForTimeout(200)
            }
            const file = `${name}-${width}-${scheme}${screens > 1 ? `-${screen + 1}` : ''}.png`
            await page.screenshot({ path: join(dir, file) })
            shots.push(file)
          }
          await page.evaluate(() => document.querySelector('[data-tour-scroll]')?.removeAttribute('data-tour-scroll'))
          await page.keyboard.press('Escape')
        }
        if (pageErrors.length) throw new Error(`Uncaught pageerror during tour: ${pageErrors.join('; ')}`)
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
  const logs = readFileSync(join(meta.home, 'server.log'), 'utf8')
  if (leaksSecret(logs)) throw new Error('Secret leaked to server.log during tour')
  writeFileSync(join(meta.evidenceDir, 'tour.proof.json'), JSON.stringify({ shots, pageErrors: 0, secretsInLogs: false, verifiedAt: new Date().toISOString() }, null, 2))
  console.log(JSON.stringify({ status: 'toured', dir, shots }, null, 2))
}

async function cmdCleanup(flags) {
  const p = pathsFor(flags['run-id'], flags['evidence-dir'])
  let evidenceDir = p.evidenceDir
  const killed = []
  if (existsSync(p.metaFile)) {
    const meta = JSON.parse(readFileSync(p.metaFile, 'utf8'))
    evidenceDir = meta.evidenceDir || evidenceDir
    for (const pid of [meta.pid, meta.mockPid]) {
      if (isAlive(pid)) {
        try {
          process.kill(pid, 'SIGTERM')
          killed.push(pid)
        } catch (err) {
          if (err && typeof err === 'object' && err.code === 'EPERM') {
            throw new Error(
              `Cannot terminate PID ${pid} (EPERM); preserving ${p.metaFile} until rerun in the launch permission domain`,
            )
          }
        }
      }
    }
  }
  await new Promise((r) => setTimeout(r, 250))
  rmSync(p.home, { recursive: true, force: true })
  rmSync(p.sourceRoot, { recursive: true, force: true })
  const surviving = existsSync(evidenceDir) ? readdirSync(evidenceDir) : []
  console.log(
    JSON.stringify(
      {
        status: 'cleaned',
        killedPids: killed,
        homeRemoved: !existsSync(p.home),
        sourceRootRemoved: !existsSync(p.sourceRoot),
        evidenceDir,
        survivingArtifacts: surviving,
      },
      null,
      2,
    ),
  )
}

const { subcommand, flags } = parseArgs(process.argv.slice(2))
try {
  if (subcommand === 'launch') await cmdLaunch(flags)
  else if (subcommand === 'doctor') await cmdDoctor(flags)
  else if (subcommand === 'drive') await cmdDrive(flags)
  else if (subcommand === 'tour') await cmdTour(flags)
  else if (subcommand === 'cleanup') await cmdCleanup(flags)
  else {
    console.error(
      'Usage: control-aide.mjs <launch|doctor|drive|tour|cleanup> --run-id <id> [--evidence-dir <dir>] [--feature <name|all>]',
    )
    process.exitCode = 2
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
