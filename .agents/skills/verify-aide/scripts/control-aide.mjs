#!/usr/bin/env node
import { auditLayout } from './layout-audit.mjs'
import { verifyImageChat } from './image-chat.mjs'
import { runMonkeyPass, runSmokeKernels } from './smoke-kernels.mjs'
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
  const evidenceDir = resolve(
    customEvidence ?? join(tmpdir(), `aide-verify-evidence-${runId}`),
  )
  return {
    home,
    evidenceDir,
    metaFile: join(home, 'instance.json'),
    serverLog: join(home, 'server.log'),
    mockLog: join(home, 'mock.log'),
  }
}

const SECRETS = [
  'verify-key-a',
  'verify-key-b',
  'verify-tavily-key',
  'verify-tg-token',
]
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
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

let patrolChanged = false
function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('\\n')
  }
  return ''
}

function hasImagePart(content) {
  return Array.isArray(content) && content.some((part) => part && part.type === 'image_url' && part.image_url?.url)
}

function latestImageUrl(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.content
    if (!Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j--) {
      const url = content[j]?.type === 'image_url' ? content[j]?.image_url?.url : null
      if (typeof url === 'string' && url.startsWith('data:image/')) return url
    }
  }
  return null
}

function stripEpisodicPrefix(text) {
  let s = text.replace(/^(?:\\[sourceChannel=\\w+\\]\\n)?会话日期：[^\\n]+\\n+/u, '')
  while (
    s.startsWith('[本轮按需召回的情景与近期记忆') ||
    s.startsWith('[外部参考线索') ||
    s.startsWith('（若回答确实依据了上述某条记忆')
  ) {
    const sep = s.indexOf('\\n\\n')
    if (sep < 0) break
    s = s.slice(sep + 2)
  }
  return s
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
  const parsedUrl = new URL(url, 'http://127.0.0.1')
  const pathname = parsedUrl.pathname

  if (pathname === '/keyless' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<div class="result web-result">' +
        '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fkeyless-1">免配置搜索结果</a>' +
        '<a class="result__snippet">内置公开搜索摘要</a>' +
      '</div>',
    )
    return
  }

  if (pathname.startsWith('/telegram/')) {
    if (pathname === '/telegram/botverify-tg-token/getMe') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            id: 1001,
            is_bot: true,
            first_name: 'AideVerify',
            username: 'aide_verify_bot',
          },
        }),
      )
      return
    }
    if (pathname === '/telegram/botverify-tg-token/getUpdates') {
      await new Promise((r) => setTimeout(r, 40))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: [] }))
      return
    }
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }))
    return
  }

  if (pathname === '/fixtures/patrol/bump' && req.method === 'POST') {
    patrolChanged = true
    res.writeHead(204)
    res.end()
    return
  }
  if (pathname === '/fixtures/patrol/reset' && req.method === 'POST') {
    patrolChanged = false
    res.writeHead(204)
    res.end()
    return
  }
  if (pathname === '/fixtures/browser-public') {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>受控浏览器公开页</title></head>' +
        '<body style="margin:0;padding:24px;font-family:system-ui;background:#f8fafc;color:#0f172a">' +
        '<main><h1>自托管受控浏览器巡检样本</h1><p>右侧分栏按需展开且零弹窗打断。</p></main>' +
        '</body></html>',
    )
    return
  }
  if (pathname === '/fixtures/long-page') {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<p>合成报道首段</p><script>' + 'x'.repeat(2 * 1024 * 1024) + '</script><p>合成报道尾段</p>')
    return
  }
  if (pathname === '/tavily/search' && req.method === 'POST') {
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
        title: query + '条目' + i,
        url: 'https://news.example/' + i + '/' + 'a'.repeat(1350),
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

  const expectedKey = pathname.startsWith('/provider-a/')
    ? 'Bearer verify-key-a'
    : pathname.startsWith('/provider-b/')
      ? 'Bearer verify-key-b'
      : ''
  if (expectedKey && req.method === 'GET' && pathname.endsWith('/models')) {
    if (req.headers.authorization !== expectedKey) {
      res.writeHead(401)
      res.end('invalid key')
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: [{ id: 'model-a1' }, { id: 'model-a2' }] }))
    return
  }
  if (expectedKey && req.method === 'POST' && pathname.endsWith('/embeddings')) {
    if (req.headers.authorization !== expectedKey) {
      res.writeHead(401)
      res.end('invalid key')
      return
    }
    req.setEncoding('utf8')
    let embRaw = ''
    for await (const part of req) embRaw += part
    const embBody = JSON.parse(embRaw || '{}')
    const inputs = Array.isArray(embBody.input) ? embBody.input : [embBody.input]
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        data: inputs.map((_, index) => ({
          index,
          embedding: Array.from({ length: 16 }, (__, k) => (k === 0 ? 1 : 0)),
        })),
      }),
    )
    return
  }
  if (expectedKey && req.method === 'POST' && pathname.endsWith('/rerank')) {
    if (req.headers.authorization !== expectedKey) {
      res.writeHead(401)
      res.end('invalid key')
      return
    }
    req.setEncoding('utf8')
    let rrRaw = ''
    for await (const part of req) rrRaw += part
    const rrBody = JSON.parse(rrRaw || '{}')
    const docs = Array.isArray(rrBody.documents) ? rrBody.documents : []
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        results: docs.map((_, index) => ({
          index,
          relevance_score: Math.max(0.05, 0.92 - index * 0.12),
        })),
      }),
    )
    return
  }
  if (!expectedKey || !pathname.endsWith('/chat/completions')) {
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

  const messages = body.messages || []
  const toolNames = Array.isArray(body.tools)
    ? body.tools.map((t) => t.function?.name).filter(Boolean)
    : []
  const lastUserIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user' && !textOf(messages[i]?.content).startsWith('（Aide 提示）')) {
        return i
      }
    }
    return messages.map((m) => m.role).lastIndexOf('user')
  })()
  const lastUserMsg = lastUserIdx >= 0 ? messages[lastUserIdx] : null
  const turnTools =
    lastUserIdx >= 0
      ? messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool')
      : []
  const lastUserText = stripEpisodicPrefix(textOf(lastUserMsg?.content))
  const anyMessageHasImage = messages.some((m) => hasImagePart(m?.content))
  const lastUserHasImage = hasImagePart(lastUserMsg?.content)

  if (textOf(messages[0]?.content).includes('Aide Auto Mode Security Classifier')) {
    const promptText = textOf(messages.at(-1)?.content)
    const isBenignSearch = /"role":\s*"searchbox"|"label":\s*"(?:筛选|搜索)/.test(promptText)
    const reply = promptText.includes('STAGE 1 FAST FILTER')
      ? (isBenignSearch ? 'NO' : 'YES')
      : (isBenignSearch ? 'DECISION: ALLOW' : 'DECISION: DEFER 外部写操作需人工确认')
    sseReply(res, reply)
    return
  }

  if (textOf(messages[0]?.content).includes('只整理资料')) {
    sseReply(res, JSON.stringify({ episodicMerges: [], coreUpdates: [] }))
    return
  }

  if (body.model === 'ocr-fallback-model' && anyMessageHasImage) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: { message: 'Unsupported content type: image_url for text-only model' },
      }),
    )
    return
  }

  if (lastUserText === '这次不附清单') {
    if (lastUserHasImage || lastUserText.includes('图片识别文字')) {
      sseReply(res, '本轮错误附带了清单。')
      return
    }
    const historyHasImage = messages
      .slice(0, Math.max(0, lastUserIdx))
      .some((m) => hasImagePart(m?.content) || textOf(m?.content).includes('图片识别文字'))
    sseReply(
      res,
      historyHasImage ? '本次未新附图片，历史附图仍可见。' : '本次没有新附清单。',
    )
    return
  }

  if (lastUserText.includes('[图片本地识字回退]')) {
    const text = lastUserText.split('[图片本地识字回退]').at(-1)
    const numbers = text.match(/[0-9]{6}/g) ?? []
    sseReply(res, numbers.length === 1 ? '截图里的编号是 ' + numbers[0] + '。' : '未识别到唯一编号。')
    return
  }

  if (lastUserText.startsWith('图片识别文字')) {
    const [bodyText, question] = lastUserText.split('\\n\\n用户问题：')
    const clean =
      toolNames.length > 0 &&
      !bodyText.includes('data:image/') &&
      !bodyText.includes('不传文件名')
    const label = question?.match(/R[0-9]{3}/)?.[0]
    const lines = JSON.parse(bodyText.slice(bodyText.indexOf('\\n') + 1)).split('\\n')
    const matches = lines
      .filter((line) => !label || line.includes(label))
      .flatMap((line) => line.match(/[0-9]{6}/g) ?? [])
    sseReply(
      res,
      clean && matches.length === 1
        ? '截图里的编号是 ' + matches[0] + '。'
        : '没有收到可核验的截图文字。',
    )
    return
  }

  if ((lastUserHasImage || /R[0-9]{3}/.test(lastUserText)) && anyMessageHasImage) {
    const dataUrl = latestImageUrl(messages)
    const clean = toolNames.length > 0 && Boolean(dataUrl) && !lastUserText.includes('不传文件名')
    let matches = []
    if (clean) {
      try {
        const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
        const dir = mkdtempSync(join(tmpdir(), 'aide-visual-proof-'))
        let ocrText
        try {
          const imagePath = join(dir, 'frame')
          writeFileSync(imagePath, Buffer.from(b64, 'base64'), { mode: 0o600 })
          ocrText = execFileSync(join(process.cwd(), 'apps/server/dist/image-input'), ['text', imagePath], { encoding: 'utf8' })
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
        const label = lastUserText.match(/R[0-9]{3}/)?.[0]
        matches = ocrText
          .split('\\n')
          .filter((line) => !label || line.includes(label))
          .flatMap((line) => line.match(/[0-9]{6}/g) ?? [])
      } catch {}
    }
    sseReply(
      res,
      clean && matches.length === 1
        ? '截图里的编号是 ' + matches[0] + '。'
        : '没有收到可核验的视觉图像编号。',
    )
    return
  }

  if (
    lastUserText.includes('围绕产物《') ||
    lastUserText.includes('核心进展包含哪些方向')
  ) {
    sseReply(res, '追问核实：**核心进展**涵盖推理加速与量化部署。')
    return
  }

  if (
    lastUserText.includes('按用户要求修订并输出完整的新版正文') ||
    lastUserText.includes('补充风险与应对章节')
  ) {
    sseReply(
      res,
      '# 开源模型动态周报\\n\\n## 核心进展\\n\\n推理加速与量化部署取得突破。\\n\\n## 生态观察\\n\\n多模态小模型持续迭代。\\n\\n## 风险与应对\\n\\n关注评测基准过拟合与许可证合规。',
    )
    return
  }

  if (lastUserText.includes('[已附上文件:') && toolNames.includes('file_read')) {
    if (!turnTools.length) {
      const idMatch = /attachment_id=([0-9a-f-]{36})/i.exec(lastUserText)
      if (idMatch) {
        sseReply(res, '', {
          name: 'file_read',
          args: { attachment_id: idMatch[1], offset: 0, limit: 4000 },
        })
        return
      }
    } else {
      sseReply(
        res,
        '已读取文档：' +
          String(turnTools[0].content ?? '')
            .replace(/\\s+/g, ' ')
            .slice(0, 400),
      )
      return
    }
  }

  if (
    lastUserText.includes('请帮我规划书房桌面布局方案') &&
    toolNames.includes('ask_user')
  ) {
    sseReply(res, '先对齐桌面尺寸与预算约束。', {
      name: 'ask_user',
      args: {
        intro: '确认这两项条件后，我为你定制桌面布局清单：',
        questions: [
          {
            question: '桌面可用宽度大概是多少？',
            multiSelect: false,
            allowCustom: true,
            options: [
              { label: '120cm 标准书桌', description: '适合单屏或紧凑双屏', recommended: true },
              { label: '160cm 宽幅升降桌', description: '可容纳双屏与音箱' },
            ],
          },
        ],
      },
    })
    return
  }

  if (lastUserText.includes('补充确认：') && lastUserText.includes('160cm 宽幅升降桌')) {
    if (!turnTools.length && toolNames.includes('web_search')) {
      sseReply(res, '我先核实 160cm 桌面双屏支架间距参数。', {
        name: 'web_search',
        args: { query: '160cm 升降桌 双屏支架 布局间距', max_results: 3 },
      })
      return
    }
    sseReply(res, '已按 160cm 宽幅升降桌确认方案：建议采用双悬臂支架搭配桌面理线槽。')
    return
  }

  if (
    lastUserText.includes('回查之前关于网关限流的讨论') &&
    toolNames.includes('session_search')
  ) {
    if (!turnTools.length) {
      sseReply(res, '', { name: 'session_search', args: { query: '网关限流' } })
      return
    }
    const recalled = turnTools.some((tool) => String(tool.content).includes('DOC_BUCKET_2026'))
    sseReply(res, recalled ? '根据历史记录，之前讨论过网关限流与令牌桶策略。' : '未检索到文档讨论原文。')
    return
  }

  if (lastUserText === '核对合成历史文本预算') {
    const previous = messages.filter((m) => m.role !== 'system').slice(0, -1)
    const answer = Buffer.from(textOf(previous.at(-1)?.content))
    const original = Buffer.from('长文开头' + '甲a'.repeat(40000) + '松塔凭证' + '乙b'.repeat(40000) + '长文结尾')
    const valid = textOf(previous.at(-2)?.content).endsWith('合成问题 239') && answer.equals(original)
    sseReply(res, valid ? '历史文本核对通过，合计 ' + answer.length + ' 字节。' : '历史文本与原文不符。')
    return
  }

  if (lastUserText === '核对工具结果总量') {
    if (turnTools.length < 2) {
      sseReply(res, '', {
        name: 'web_search',
        args: { query: '合成预算搜索' + turnTools.length, max_results: 20 },
      })
      return
    }
    const calls = messages
      .slice(lastUserIdx + 1)
      .flatMap((m) => m.tool_calls || [])
    const chars = turnTools.reduce((sum, m) => sum + String(m.content).length, 0)
    const matched =
      calls.length === 2 &&
      turnTools.length === 2 &&
      calls.every((call, i) => call.id === turnTools[i].tool_call_id)
    const sources = Array.from(
      { length: 20 },
      (_, i) => 'https://news.example/' + i + '/' + 'a'.repeat(1350),
    )
    const valid =
      matched &&
      chars <= 48000 &&
      String(turnTools[0].content).includes('已移出上下文') &&
      String(turnTools[1].content).includes('摘要已缩短') &&
      sources.every(
        (u, i) =>
          String(turnTools[1].content).includes(u) &&
          String(turnTools[1].content).includes('依据' + i + ' '),
      )
    sseReply(
      res,
      valid
        ? '两次搜索配对正确，保留最新二十个来源，合计 ' + chars + ' 码元。'
        : '工具预算或配对错误。',
    )
    return
  }

  if (lastUserText === '核对超限搜索反馈') {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'web_search',
        args: { query: '合成超限新闻', topic: 'news' },
      })
      return
    }
    sseReply(
      res,
      String(turnTools[0].content).includes('搜索响应超过 2 MiB')
        ? '本次搜索响应过大，无法核实新闻。'
        : '未识别超限。',
    )
    return
  }

  if (lastUserText === '用受控浏览器查看公开巡检样本' && toolNames.includes('browser')) {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'browser',
        args: {
          action: 'open',
          url: 'http://127.0.0.1:' + server.address().port + '/fixtures/browser-public',
        },
      })
      return
    }
    const ok = String(turnTools[0]?.content ?? '').includes('自托管受控浏览器巡检样本')
    sseReply(res, ok ? '已通过受控浏览器读取公开巡检样本。' : '受控浏览器未读到公开巡检样本。')
    return
  }

  if (lastUserText === '核对合成报道的读取范围') {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'fetch_page',
        args: {
          url: 'http://127.0.0.1:' + server.address().port + '/fixtures/long-page',
        },
      })
      return
    }
    const text = String(turnTools[0].content)
    const complete =
      text.includes('只读取了前 2 MiB') &&
      text.includes('合成报道首段') &&
      !text.includes('合成报道尾段') &&
      !text.includes('xxxx') &&
      !text.includes('offset=')
    sseReply(
      res,
      complete
        ? '合成报道首段可核对，超出 2 MiB 的后文未读取。'
        : '读取范围和证据不符。',
    )
    return
  }

  if (lastUserText.includes('上文还剩几轮')) {
    const earlier = messages.filter((m) => m.role === 'user').length - 1
    sseReply(res, '上文 ' + earlier + ' 轮')
    return
  }

  if (lastUserText.includes('现在执行委托「模拟简报」')) {
    if (!turnTools.length && toolNames.includes('create_artifact')) {
      sseReply(res, '', {
        name: 'create_artifact',
        args: {
          kind: 'markdown',
          title: '开源模型动态周报',
          content:
            '# 开源模型动态周报\\n\\n## 核心进展\\n\\n推理加速与量化部署取得突破。\\n\\n## 生态观察\\n\\n多模态小模型持续迭代。',
        },
      })
      return
    }
    if (turnTools.length === 1 && toolNames.includes('notify_user')) {
      sseReply(res, '', {
        name: 'notify_user',
        args: {
          worth_notifying: true,
          headline: '模拟简报：今天有三条开源模型动态。',
        },
      })
      return
    }
    sseReply(res, '模拟简报：今天有三条开源模型动态。')
    return
  }

  if (lastUserText.includes('现在执行委托「开源版本巡检」')) {
    if (!patrolChanged) {
      sseReply(res, 'NO_REPLY')
      return
    }
    if (!turnTools.length && toolNames.includes('create_artifact')) {
      sseReply(res, '', {
        name: 'create_artifact',
        args: {
          kind: 'markdown',
          title: '开源版本巡检简报',
          content: '# 开源版本巡检简报\\n\\n## 核心变更\\n\\n检测到 v2.0 正式发布。',
        },
      })
      return
    }
    if (turnTools.length === 1 && toolNames.includes('notify_user')) {
      sseReply(res, '', {
        name: 'notify_user',
        args: {
          worth_notifying: true,
          headline: '检测到 v2.0 正式发布并生成简报',
        },
      })
      return
    }
    sseReply(res, '检测到 v2.0 正式发布，已生成巡检简报。')
    return
  }

  const canCreate = toolNames.includes('create_delegation')
  if (canCreate && lastUserText.includes('模拟早报')) {
    if (!turnTools.length) {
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
    sseReply(res, '好的。' + String(turnTools[turnTools.length - 1].content))
    return
  }

  if (canCreate && lastUserText.includes('模拟简报')) {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'create_delegation',
        args: {
          title: '模拟简报',
          instruction: '列出过去一天开源模型的重要动态，每条一句话',
          schedule: 'daily',
          time_of_day: '08:00',
        },
      })
      return
    }
    sseReply(res, '好的。' + String(turnTools[turnTools.length - 1].content))
    return
  }

  if (canCreate && lastUserText.includes('开源版本巡检')) {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'create_delegation',
        args: {
          title: '开源版本巡检',
          instruction: '巡检开源框架版本动态；无新变化直接回复 NO_REPLY',
          schedule: 'daily',
          time_of_day: '09:00',
        },
      })
      return
    }
    sseReply(res, '已建立巡检委托：开源版本巡检。')
    return
  }

  if (raw.includes('只回答用户问题')) {
    sseReply(res, '选区追问核实：SDK 仅负责循环调度，权限校验由应用完成。')
    return
  }

  if (lastUserText.includes('记住我习惯用 Vim') && toolNames.includes('remember')) {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'remember',
        args: { text: '用户习惯用 Vim', quote: '我习惯用 Vim', scope: 'global' },
      })
      return
    }
    sseReply(res, '好的，记下了。')
    return
  }

  if (lastUserText.includes('最近最关心的事是什么') && toolNames.includes('memory_search')) {
    if (!turnTools.length) {
      sseReply(res, '', {
        name: 'memory_search',
        args: { query: '下个月的面试', limit: 3 },
      })
      return
    }
    const foundIds = [
      ...new Set(
        [...String(turnTools[0]?.content ?? '').matchAll(/^- id=([0-9a-f-]{36})｜/gm)].map((m) => m[1]),
      ),
    ]
    sseReply(
      res,
      foundIds.length
        ? '已按需检索到你近期关注下个月的面试。\\n⟦记忆：' + foundIds[0] + '⟧'
        : '未检索到近期关注记录。',
    )
    return
  }

  const combinedMemorySource =
    textOf(messages[0]?.content) + '\\n' + textOf(lastUserMsg?.content)
  const memoryIds = [
    ...new Set(
      [...combinedMemorySource.matchAll(/^- id=([0-9a-f-]{36})｜/gm)].map((m) => m[1]),
    ),
  ]
  if (lastUserText.includes('我的背景') && memoryIds.length) {
    sseReply(
      res,
      '可以做一个本地运行的 Agent 小工具，正好用上你的 TypeScript 经验。\\n⟦记忆：' +
        memoryIds.join(',') +
        '⟧',
    )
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
  mkdirSync(p.evidenceDir, { recursive: true })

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
        AIDE_CALL_MAX_USD: '0.20',
        AIDE_TEST_PAGE_ORIGIN: mockOrigin,
        AIDE_BROWSER_ALLOW_LOOPBACK_TEST: '1',
        AIDE_SEARCH_BASE: mockOrigin + '/tavily',
        AIDE_KEYLESS_SEARCH_URL: mockOrigin + '/keyless',
        AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS: '0',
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
    home: p.home,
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
  const session = await page.evaluate(async () => (await fetch('/api/session')).json())
  if (!session.initialized) {
    await page.getByLabel('密码', { exact: true }).fill('verify-passphrase-1234')
    await page.getByRole('button', { exact: true, name: '创建账户' }).click()
    await page.getByLabel('助手名称', { exact: true }).waitFor()
  } else if (!session.profile) {
    await page.getByLabel('密码', { exact: true }).fill('verify-passphrase-1234')
    await page.getByRole('button', { exact: true, name: '登录' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  }
  const model = await page.evaluate(async () => (await fetch('/api/private/model')).json())
  if (!model.model) {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByLabel('服务地址', { exact: true }).fill(meta.mockBaseB)
    await page.getByLabel('模型名称', { exact: true }).fill('verify-model-b')
    await page.getByLabel('API 密钥', { exact: true }).fill('verify-key-b')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    // 首次验证成功后自动跳转到主对话（#chat），顶栏提示胶囊显示「已验证 · verify-model-b」
    await page.getByText('已验证 · verify-model-b').waitFor()
  }
}

async function driveAccountAndModel(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await page.goto(meta.url)

  const session = await (await page.request.get(meta.url + '/api/session')).json()
  if (!session.initialized) {
    await page.getByLabel('密码', { exact: true }).fill(' '.repeat(12))
    await page.getByRole('button', { exact: true, name: '创建账户' }).click()
    await assertInViewport(
      page.getByText('密码不能只有空白字符'),
      viewport,
      'whitespace-password-alert',
    )
    await page.getByLabel('密码', { exact: true }).fill('verify-passphrase-1234')
    await page.getByRole('button', { exact: true, name: '创建账户' }).click()
  } else if (!session.profile) {
    await page.getByLabel('密码', { exact: true }).fill('verify-passphrase-1234')
    await page.getByRole('button', { exact: true, name: '登录' }).click()
  }

  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('助手名称', { exact: true }).fill('   ')
  await page.getByRole('button', { exact: true, name: '保存资料' }).click()
  await assertInViewport(
    page.getByText(/请填写助手名称/),
    viewport,
    'empty-name-alert',
  )

  await page.getByLabel('助手名称', { exact: true }).fill('知微')
  await page.getByRole('combobox', { name: '头像', exact: true }).selectOption('🌿')
  await page.getByLabel('如何称呼我', { exact: true }).fill('老罗')
  await page.getByRole('button', { exact: true, name: '保存资料' }).click()
  const savedBox = await assertInViewport(
    page.getByText('资料已保存'),
    viewport,
    'profile-saved-feedback',
  )

  // v2.0 全局侧边栏展示助手名称，顶栏展示当前视图上下文标题，标签页标题为「知微 · 设置」
  await page.locator('.app-sidebar h1', { hasText: '知微' }).waitFor()
  if ((await page.locator('.app-sidebar').innerText()).includes('Aide')) {
    throw new Error('Sidebar still shows the product name Aide')
  }
  await page.locator('.app-topbar .topbar-context-title', { hasText: '设置' }).waitFor()
  if ((await page.title()) !== '知微 · 设置') {
    throw new Error('Tab title is ' + (await page.title()))
  }
  if ((await page.locator('.app-sidebar .service-status-wrap').innerText()).trim()) {
    throw new Error('Sidebar shows a connection status while connected')
  }

  await page.getByRole('button', { name: 'DeepSeek', exact: true }).click()
  const presetVal = await page.getByLabel('服务地址', { exact: true }).inputValue()
  if (presetVal !== 'https://api.deepseek.com/v1') {
    throw new Error('Preset button did not populate DeepSeek base URL')
  }

  await page.getByLabel('服务地址', { exact: true }).fill('http://external.example.com/v1')
  await page.getByLabel('模型名称', { exact: true }).fill('model-a1')
  await page.getByLabel('API 密钥', { exact: true }).fill('verify-key-a')
  await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
  await assertInViewport(
    page.getByText(/服务地址无效/),
    viewport,
    'invalid-base-alert',
  )

  const wasUnconfigured = !(
    await (await page.request.get(meta.url + '/api/private/model')).json()
  ).model
  await page
    .getByLabel('服务地址', { exact: true })
    .fill(meta.mockBaseA + '/chat/completions/')
  await page.getByLabel('模型名称', { exact: true }).fill('model-a1')
  await page.getByLabel('API 密钥', { exact: true }).fill('verify-key-a')
  await page.getByRole('button', { exact: true, name: '验证并保存' }).click()

  let initialVerifiedToastBox = null
  if (wasUnconfigured) {
    initialVerifiedToastBox = await assertInViewport(
      page.locator('.verified-toast-pill', { hasText: '已验证 · model-a1' }),
      viewport,
      'initial-verified-toast',
    )
    await page.locator('.app-topbar .topbar-context-title', { hasText: '主对话' }).waitFor()
    if ((await page.locator('.chat-turn').count()) === 0) {
      await assertInViewport(
        page.getByText('你好，老罗，我是 知微'),
        viewport,
        'welcome-greeting',
      )
    }
    await page.getByRole('button', { name: '设置', exact: true }).click()
  }

  const modelCard = page.locator('#settings-model')
  await modelCard.getByText('已验证 · model-a1').waitFor()
  if ((await page.getByLabel('服务地址', { exact: true }).inputValue()) !== meta.mockBaseA) {
    throw new Error('Base URL trailing /chat/completions/ was not normalized')
  }
  if ((await page.getByLabel('API 密钥', { exact: true }).inputValue()) !== '') {
    throw new Error('API key field was not cleared after save')
  }

  // 同一服务地址复用密钥与模型列表筛选
  await page.getByRole('button', { name: '获取模型', exact: true }).click()
  await page.getByLabel('筛选模型', { exact: true }).fill('a2')
  await page.getByRole('combobox', { name: '模型名称', exact: true }).selectOption('model-a2')
  await page.screenshot({ path: join(meta.evidenceDir, 'model-selection.png') })
  await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
  await modelCard.getByText('已验证 · model-a2').waitFor()

  // 切换服务地址必须重新填写密钥
  await page.getByLabel('服务地址', { exact: true }).fill(meta.mockBaseB)
  await page.getByLabel('模型名称', { exact: true }).fill('verify-model-b')
  const blockedCross = await page.request.post(meta.url + '/api/private/model', {
    headers: { origin: meta.url },
    data: { base: meta.mockBaseB, model: 'verify-model-b', key: '' },
  })
  if (blockedCross.status() !== 400) {
    throw new Error('Expected 400 when switching base URL with empty key')
  }
  await page.getByLabel('API 密钥', { exact: true }).fill('verify-key-b')
  await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
  const modelSavedBox = await assertInViewport(
    modelCard.getByText('配置已保存'),
    viewport,
    'model-saved-feedback',
  )
  const secretMode = statSync(join(meta.home, 'model.secret')).mode & 0o777
  if (secretMode !== 0o600) {
    throw new Error(`Expected model.secret mode 0600, got ${secretMode.toString(8)}`)
  }

  // 双向消息通道：6 位主人安全配对码刷新、Telegram 测试与启用保存（0600）后停用
  const settingsNav = page.getByRole('complementary', { exact: true, name: '设置目录' })
  await settingsNav.getByRole('button', { name: '双向消息通道', exact: true }).click()
  const pairingEl = page.getByLabel('通道配对码', { exact: true })
  await pairingEl.waitFor()
  const pairingBefore = (await pairingEl.innerText()).trim()
  if (!/^\d{6}$/.test(pairingBefore)) {
    throw new Error('Invalid 6-digit pairing code: ' + pairingBefore)
  }
  let pairingAfter = pairingBefore
  for (let attempt = 0; attempt < 3 && pairingAfter === pairingBefore; attempt++) {
    await page.getByRole('button', { exact: true, name: '刷新配对码' }).click()
    await page.waitForTimeout(150)
    pairingAfter = (await pairingEl.innerText()).trim()
  }
  if (!/^\d{6}$/.test(pairingAfter) || pairingAfter === pairingBefore) {
    throw new Error(`Pairing code did not rotate: ${pairingBefore} -> ${pairingAfter}`)
  }

  const tgForm = page.getByRole('form', { exact: true, name: 'Telegram Bot 配置' })
  await tgForm.getByLabel('Telegram 服务地址', { exact: true }).fill(meta.mockOrigin + '/telegram')
  await tgForm.getByLabel('Telegram Bot Token', { exact: true }).fill('verify-tg-wrong')
  await tgForm.getByRole('button', { exact: true, name: '测试 Telegram 连接' }).click()
  await assertInViewport(
    tgForm.getByRole('alert'),
    viewport,
    'telegram-invalid-token-alert',
  )

  await tgForm.getByLabel('Telegram Bot Token', { exact: true }).fill('verify-tg-token')
  await tgForm.getByRole('button', { exact: true, name: '测试 Telegram 连接' }).click()
  await tgForm.getByRole('status').waitFor()
  await tgForm.getByRole('button', { exact: true, name: '启用并保存 Telegram' }).click()
  const telegramSavedBox = await assertInViewport(
    tgForm.getByText('Telegram 长轮询已启用并保存'),
    viewport,
    'telegram-saved-feedback',
  )
  await page.waitForFunction(() =>
    document
      .querySelector('[aria-label="Telegram 通道状态"]')
      ?.textContent?.includes('轮询在线'),
  )
  if ((await tgForm.getByLabel('Telegram Bot Token', { exact: true }).inputValue()) !== '') {
    throw new Error('Telegram Bot Token field was not cleared after save')
  }
  const channelsMode = statSync(join(meta.home, 'channels.secret')).mode & 0o777
  if (channelsMode !== 0o600) {
    throw new Error(`Expected channels.secret mode 0600, got ${channelsMode.toString(8)}`)
  }
  await tgForm.getByRole('button', { exact: true, name: '停用 Telegram 通道' }).click()
  await tgForm.getByText('Telegram 通道已停用').waitFor()
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="Telegram 通道状态"]')?.textContent?.trim() ===
      '未启用',
  )

  // 联网搜索：默认就绪免配置搜索，错误密钥被拒，正确密钥保存后启用 Tavily
  await settingsNav.getByRole('button', { name: '联网搜索', exact: true }).click()
  const searchCard = page.locator('#settings-search')
  const searchAlready = (
    await (await page.request.get(meta.url + '/api/private/search')).json()
  ).configured
  if (!searchAlready) {
    await searchCard.getByText('默认就绪 · 免配置搜索', { exact: true }).waitFor()
  }
  await searchCard.getByLabel('Tavily 搜索密钥', { exact: true }).fill('verify-tavily-wrong')
  await searchCard.getByRole('button', { exact: true, name: '保存搜索密钥' }).click()
  await assertInViewport(
    searchCard.getByText('密钥无效，请检查后重试'),
    viewport,
    'search-invalid-key-alert',
  )
  await searchCard.getByLabel('Tavily 搜索密钥', { exact: true }).fill('verify-tavily-key')
  await searchCard.getByRole('button', { exact: true, name: '保存搜索密钥' }).click()
  const searchSavedBox = await assertInViewport(
    searchCard.getByText('已验证并保存 Tavily 增强密钥'),
    viewport,
    'search-saved-feedback',
  )
  await searchCard.getByText('已启用 · Tavily').waitFor()
  await searchCard.getByText(/^最近一次搜索：\d{1,2}月\d{1,2}日 \d{2}:\d{2} 成功$/).waitFor()
  await searchCard.getByRole('button', { exact: true, name: '停用联网搜索' }).waitFor()
  if ((await searchCard.getByLabel('Tavily 搜索密钥', { exact: true }).inputValue()) !== '') {
    throw new Error('Search key field was not cleared after save')
  }
  const searchMode = statSync(join(meta.home, 'search.secret')).mode & 0o777
  if (searchMode !== 0o600) {
    throw new Error(`Expected search.secret mode 0600, got ${searchMode.toString(8)}`)
  }

  // 检索与精排（#settings-embedding）与容器沙盒（#settings-sandbox）
  const embCard = page.locator('#settings-embedding')
  await embCard.scrollIntoViewIfNeeded()
  const embAlready = (
    await (await page.request.get(meta.url + '/api/private/embedding')).json()
  ).configured
  if (!embAlready) {
    await embCard.locator('.status-badge').first().getByText(/本机语义向量就绪|纯词面降级|本机模型加载中/).waitFor()
  }
  await embCard.getByLabel('复用主模型服务的地址与密钥', { exact: true }).check()
  await embCard.getByLabel('Embedding 模型标识', { exact: true }).fill('text-embedding-3-small')
  await embCard.getByRole('button', { exact: true, name: '验证并启用云端向量' }).click()
  const embeddingSavedBox = await assertInViewport(
    embCard.getByText('云端向量模型已验证并启用'),
    viewport,
    'embedding-saved-feedback',
  )
  await embCard.getByText('云端向量 · text-embedding-3-small').waitFor()
  const embeddingMode = statSync(join(meta.home, 'embedding.secret')).mode & 0o777
  if (embeddingMode !== 0o600) {
    throw new Error(`Expected embedding.secret mode 0600, got ${embeddingMode.toString(8)}`)
  }
  await embCard.getByRole('button', { exact: true, name: '切回本机语义向量' }).click()
  await embCard.getByText('已切回本机语义向量').waitFor()
  await embCard.locator('.status-badge').first().getByText(/本机语义向量就绪|纯词面降级|本机模型加载中/).waitFor()

  // 折叠精排（Reranker）面板：验证启用云端 /rerank、0600 凭据落盘与关闭恢复
  const rerankPanel = embCard.locator('details.retrieval-subpanel').first()
  await rerankPanel.locator('summary').click()
  await rerankPanel.getByLabel('精排复用主模型服务的地址与密钥', { exact: true }).check()
  await rerankPanel.getByLabel('Rerank 模型标识', { exact: true }).fill('BAAI/bge-reranker-v2-m3')
  await rerankPanel.getByRole('button', { exact: true, name: '验证并启用精排' }).click()
  await rerankPanel.getByText('云端精排已验证并启用').waitFor()
  const rerankMode = statSync(join(meta.home, 'rerank.secret')).mode & 0o777
  if (rerankMode !== 0o600) {
    throw new Error(`Expected rerank.secret mode 0600, got ${rerankMode.toString(8)}`)
  }
  await rerankPanel.getByRole('button', { exact: true, name: '关闭精排' }).click()
  await rerankPanel.getByText('已关闭云端精排').waitFor()
  await rerankPanel.locator('summary').click()

  const sandboxCard = page.locator('#settings-sandbox')
  await sandboxCard.scrollIntoViewIfNeeded()
  await sandboxCard.getByText(/已就绪 · (OrbStack|Docker)|未启动 · 优雅降级/).waitFor()
  await sandboxCard.getByRole('button', { exact: true, name: '重新检测' }).click()
  await sandboxCard.getByRole('button', { exact: true, name: '重新检测' }).waitFor()
  const sandboxBadge = (
    await sandboxCard.locator('.status-badge').first().innerText()
  ).trim()

  // 资料与记忆 -> 受控浏览器登录态（自定义豆瓣站点的刷新、清理和移除）
  const primaryNav = page.getByRole('navigation', { exact: true, name: '主导航' })
  await primaryNav.getByRole('button', { name: '资料与记忆', exact: true }).click()
  await page.getByRole('button', { name: '受控浏览器登录态', exact: true }).click()
  const browserSection = page.getByRole('region', { exact: true, name: '受控浏览器登录态' })
  await browserSection.waitFor()
  for (const presetName of ['小红书', 'Bilibili', '知乎', 'GitHub']) {
    await browserSection.getByRole('listitem', { exact: true, name: `站点 ${presetName}` }).waitFor()
  }
  await browserSection.getByLabel('添加自定义站点域名', { exact: true }).fill('douban.com')
  await browserSection.getByLabel('自定义站点名称', { exact: true }).fill('豆瓣')
  await browserSection.getByRole('button', { exact: true, name: '添加站点' }).click()
  const doubanItem = browserSection.getByRole('listitem', { exact: true, name: '站点 豆瓣' })
  await doubanItem.waitFor()
  await doubanItem.scrollIntoViewIfNeeded()
  await browserSection.getByRole('button', { exact: true, name: '刷新状态' }).click()
  await browserSection.getByText('已刷新受控浏览器站点登录态', { exact: true }).waitFor()
  await doubanItem.getByText('未登录', { exact: true }).waitFor()
  await doubanItem.getByRole('button', { exact: true, name: '清除站点 Cookie' }).click()
  await browserSection.getByText('已清除 豆瓣（douban.com）在受控浏览器中的 Cookie', { exact: true }).waitFor()
  await doubanItem.getByRole('button', { exact: true, name: '移除站点' }).click()
  await doubanItem.waitFor({ state: 'detached' })
  const remainingSites = await (await page.request.get(meta.url + '/api/private/browser/sites')).json()
  const removed = !remainingSites.sites.some((site) => site.domain === 'douban.com')
  if (!removed) throw Error('已移除的自定义站点仍然存在')

  // 回到设置页核对退出登录、错误密码拦截与重新登录后的持久化状态
  await primaryNav.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { exact: true, name: '退出登录' }).click()
  await page.getByLabel('密码', { exact: true }).fill('wrong-passphrase-0000')
  await page.getByRole('button', { exact: true, name: '登录' }).click()
  await assertInViewport(
    page.getByText('密码不正确'),
    viewport,
    'wrong-password-alert',
  )
  await page.getByLabel('密码', { exact: true }).fill('verify-passphrase-1234')
  await page.getByRole('button', { exact: true, name: '登录' }).click()
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('助手名称', { exact: true }).waitFor()
  await page.reload()
  await page.getByLabel('助手名称', { exact: true }).waitFor()

  const overflow = await assertNoHorizontalOverflow(page, 'account-and-model')
  await page.screenshot({
    path: join(meta.evidenceDir, 'account-and-model.png'),
  })
  const persistedBase = await page.getByLabel('服务地址', { exact: true }).inputValue()
  const persistedAssistantName = await page.getByLabel('助手名称', { exact: true }).inputValue()
  if (persistedBase !== meta.mockBaseB) {
    throw new Error(`Expected reloaded model base ${meta.mockBaseB}, got ${persistedBase}`)
  }
  if (persistedAssistantName !== '知微') {
    throw new Error(`Expected reloaded assistant name 知微, got ${persistedAssistantName}`)
  }
  return {
    feature: 'account-and-model',
    profileSavedFeedbackBox: savedBox,
    initialVerifiedToastBox,
    modelSavedFeedbackBox: modelSavedBox,
    selectedFromCatalog: true,
    persistedBase,
    persistedAssistantName,
    secretFileModeOctal: secretMode.toString(8),
    pairingRotated: [pairingBefore, pairingAfter],
    telegramSavedFeedbackBox: telegramSavedBox,
    channelsSecretFileModeOctal: channelsMode.toString(8),
    searchSavedFeedbackBox: searchSavedBox,
    searchSecretFileModeOctal: searchMode.toString(8),
    embeddingSavedFeedbackBox: embeddingSavedBox,
    embeddingSecretFileModeOctal: embeddingMode.toString(8),
    sandboxStatusBadge: sandboxBadge,
    customSite: { domain: 'douban.com', refreshed: true, cookiesCleared: true, removed },
    horizontalOverflowPx: overflow,
  }
}

async function checkTimelineWindow(page, meta, viewport) {
  const { openDatabase } = await import(resolve(repoRoot, 'apps/server/dist/database.js'))
  const db = openDatabase(meta.home)
  db.pragma('busy_timeout = 5000')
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
    if (pathname === '/api/private/chat/search' && request.method() === 'POST') {
      requests.search++
    }
    if (pathname === '/api/private/chat' && request.method() === 'GET') {
      requests.full++
    }
    if (pathname === '/api/private/history/references') {
      requests.references++
    }
  }
  page.on('request', record)
  try {
    const baseTs = Date.now()
    const insert = db.prepare(
      "INSERT INTO turns(id,question,answer,state,kind,topic,created) VALUES(?,?,?,'done','chat',1,?)",
    )
    db.transaction(() => {
      ids.forEach((id, i) =>
        insert.run(
          id,
          `合成问题 ${i}`,
          i === 3 ? marker : '合成回答',
          baseTs + i,
        ),
      )
    }).immediate()

    await page.reload()
    const turns = page.locator('.chat-turn')
    await turns.last().getByText('合成问题 239', { exact: true }).waitFor()
    const initial = await turns.count()
    if (initial !== 60 || (await page.getByText(marker).count())) {
      throw Error(`初次显示的轮次范围不符: initial=${initial}`)
    }

    // 滚动到顶部触发 IntersectionObserver 自动向上分页加载更早的 60 轮
    const first = page.locator(`[id="${ids[180]}"]`)
    const top = await page.locator('.conversation-scroll').evaluate((el, anchorId) => {
      el.scrollTop = 0
      return document.getElementById(anchorId).getBoundingClientRect().y
    }, ids[180])
    await turns.nth(119).waitFor({ timeout: 10000 })
    const expanded = await turns.count()
    const shift = Math.abs((await first.boundingBox()).y - top)
    if (expanded !== 120 || shift > 4) {
      throw Error(`自动展开后轮数或阅读锚点偏移不符: expanded=${expanded}, shift=${shift}`)
    }

    await page.getByLabel('搜索记录', { exact: true }).fill(marker)
    await page.getByRole('button', { exact: true, name: '定位消息' }).click()
    await page.waitForFunction((id) => {
      const el = document.getElementById(id)
      const area = el?.closest('.conversation-scroll')?.getBoundingClientRect()
      const rect = el?.getBoundingClientRect()
      return (
        el === document.activeElement &&
        area &&
        rect &&
        rect.top >= area.top - 1 &&
        rect.bottom <= area.bottom + 1
      )
    }, ids[3])
    const targetBox = await assertInViewport(
      page.getByText(marker, { exact: true }),
      viewport,
      '窗口外消息',
    )
    const located = await turns.count()
    if (located > 180) throw Error('定位旧消息时展开了无关轮次')
    await page.screenshot({ path: join(meta.evidenceDir, 'timeline-window.png') })
    if (
      !requests.recent ||
      !requests.earlier ||
      !requests.around ||
      !requests.search ||
      requests.full ||
      requests.references
    ) {
      throw Error('时间线请求范围不符 ' + JSON.stringify(requests))
    }
    page.off('request', record)

    const original =
      '长文开头' +
      '甲a'.repeat(40000) +
      '松塔凭证' +
      '乙b'.repeat(40000) +
      '长文结尾'
    db.prepare('UPDATE turns SET answer=? WHERE id=?').run(original, ids[239])
    const input = page.getByLabel('输入消息', { exact: true })
    await input.fill('核对合成历史文本预算')
    await input.press('Enter')
    const reply = page
      .getByRole('article')
      .filter({ hasText: '核对合成历史文本预算' })
      .last()
    const bytes = Buffer.byteLength(original)
    await reply.getByText('历史文本核对通过，合计 ' + bytes + ' 字节。', { exact: true }).waitFor()
    ids.push(await reply.getAttribute('id'))
    const stored = db.prepare('SELECT answer FROM turns WHERE id=?').pluck().get(ids[239])
    const retained = Buffer.from(stored).equals(Buffer.from(original))
    if (!retained) throw Error('长回答与数据库原文不符')
    return {
      initial,
      expanded,
      shift,
      located,
      targetBox,
      requests,
      historyRetention: { bytes, retained },
    }
  } finally {
    page.off('request', record)
    await new Promise((r) => setTimeout(r, 350))
    const remove = db.prepare('DELETE FROM turns WHERE id=?')
    db.transaction(() => {
      for (const id of ids) if (id) remove.run(id)
      db.prepare('DELETE FROM compaction_epochs WHERE topic = 1').run()
      db.prepare('UPDATE turns SET compacted = 0, compaction_epoch_id = NULL, compacted_generation = NULL WHERE topic = 1').run()
      db.prepare(
        `UPDATE chat_topics
         SET compacted_through_rowid = 0,
             compaction_count = 0,
             checkpoint_summary = '',
             checkpoint_anchors = '[]',
             anchor_turn_id = NULL,
             anchor_prompt_tokens = 0,
             estimated_tokens = 0
         WHERE id = 1`,
      ).run()
    }).immediate()
    db.close()
    await page.reload()
  }
}

async function driveChatAndHistory(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)
  await page.getByRole('button', { name: '主对话', exact: true }).click()

  const input = page.getByLabel('输入消息', { exact: true })
  const picker = page.getByLabel('添加文件', { exact: true })
  const api = meta.url + '/api/private/attachments'

  // 1. 统一「+ 添加」入口：Markdown 文档磁盘指针与 file_read 按需读取
  const docBody = '# 网关限流纪要\n采用令牌桶策略控制突发流量，内部编号 DOC_BUCKET_2026。'
  await picker.setInputFiles({
    name: '网关限流纪要.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(docBody),
  })
  const docChip = page.getByRole('region', { exact: true, name: '本条消息的文档' })
  const docChipBox = await assertInViewport(docChip, viewport, '待发送文档卡片')
  await docChip.getByText('网关限流纪要.md', { exact: true }).waitFor()
  await input.fill('请总结这份网关限流文档')
  await input.press('Enter')
  const docTurn = page
    .getByRole('article')
    .filter({ hasText: '请总结这份网关限流文档' })
    .last()
  await docTurn.getByText(/已读取文档：.*DOC_BUCKET_2026/).waitFor()
  if ((await docTurn.locator('.question').innerText()).includes('attachment_id=')) {
    throw Error('磁盘指针内部字段泄漏到用户提问气泡')
  }
  const docTurnId = await docTurn.getAttribute('id')

  // 2. 合成 WebM 视频附件：窄屏 390 检查、逐字节下载比对、/video-header 与删除后 404
  const clip = readFileSync(join(repoRoot, 'experiments/attachments/green.webm'))
  await picker.setInputFiles({
    name: '合成视频.webm',
    mimeType: 'video/webm',
    buffer: clip,
  })
  const mediaChip = page.getByRole('region', { exact: true, name: '本条消息的附件' })
  const attachmentBox = await assertInViewport(mediaChip, viewport, '待发送视频卡片')
  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoHorizontalOverflow(page, '窄屏视频附件卡片')
  await assertInViewport(mediaChip, { height: 844 }, '窄屏视频附件')
  await page.screenshot({ path: join(meta.evidenceDir, 'video-390.png') })
  await page.setViewportSize(viewport)

  const downloadPromise = page.waitForEvent('download')
  await mediaChip.getByRole('link', { exact: true, name: '下载原件' }).click()
  const downloaded = readFileSync(await (await downloadPromise).path())
  const matchesSample = downloaded.equals(clip)
  if (!matchesSample) throw Error('下载的视频原件与样本字节不符')

  const allFiles = await (await page.request.get(api)).json()
  const videoFile = allFiles.find((f) => f.name === '合成视频.webm')
  if (!videoFile || videoFile.bytes !== clip.length) {
    throw Error('视频附件元数据记录不符')
  }
  const vhRes = await page.request.get(`${api}/${videoFile.id}/video-header`)
  if (vhRes.status() !== 200) {
    throw Error(`Expected 200 from /video-header, got ${vhRes.status()}`)
  }
  const videoHeader = await vhRes.json()
  if (videoHeader.width !== 192 || videoHeader.height !== 108) {
    throw Error('视频轨道尺寸不符: ' + JSON.stringify(videoHeader))
  }
  await mediaChip.getByRole('button', { exact: true, name: '从消息移除附件' }).click()
  await mediaChip.waitFor({ state: 'hidden' })
  const delRes = await page.request.post(`${api}/${videoFile.id}/delete`, {
    headers: { origin: meta.url },
    data: {},
  })
  if (delRes.status() !== 204) throw Error('视频附件删除返回状态异常')
  const statusAfterDelete = (await page.request.get(`${api}/${videoFile.id}`)).status()
  const headerAfterDelete = (
    await page.request.get(`${api}/${videoFile.id}/video-header`)
  ).status()
  if (statusAfterDelete !== 404 || headerAfterDelete !== 404) {
    throw Error('视频附件删除后仍可读取')
  }

  // 3. Shift+Enter 换行、GFM Markdown 渲染、原地重新生成、原地编辑提问、划词引用与悬停显示操作栏
  await input.fill('架构选型建议第一行')
  await input.press('Shift+Enter')
  await input.type('第二行补充条件')
  if ((await input.inputValue()) !== '架构选型建议第一行\n第二行补充条件') {
    throw new Error('Shift+Enter did not insert newline')
  }
  await input.press('Enter')

  const mdTurn = page.getByRole('article').last()
  await mdTurn.locator('h3', { hasText: '架构建议' }).waitFor()
  await mdTurn.locator('pre code').waitFor()
  const mdTurnId = await mdTurn.getAttribute('id')

  // 原地重新生成（同一 turn ID）
  await mdTurn.getByRole('button', { exact: true, name: '重新生成' }).click()
  await mdTurn.locator('h3', { hasText: '架构建议' }).waitFor()
  await page.waitForFunction(
    (id) => !document.getElementById(id)?.querySelector('[aria-label="重新生成"]')?.hasAttribute('disabled'),
    mdTurnId,
  )
  if ((await page.getByRole('article').last().getAttribute('id')) !== mdTurnId) {
    throw new Error('重新生成未在原轮次原地更新')
  }

  // 原地编辑提问
  await mdTurn.getByRole('button', { exact: true, name: '编辑提问' }).click()
  await mdTurn.getByLabel('编辑提问内容', { exact: true }).fill('架构选型建议第一行（已补充网关限流条件）')
  await mdTurn.getByRole('button', { exact: true, name: '发送修改' }).click()
  await mdTurn
    .locator('.question', { hasText: '架构选型建议第一行（已补充网关限流条件）' })
    .waitFor()
  await mdTurn.locator('h3', { hasText: '架构建议' }).waitFor()
  if ((await page.getByRole('article').last().getAttribute('id')) !== mdTurnId) {
    throw new Error('编辑提问未在原轮次原地更新')
  }

  // 较早一轮的操作栏无底色，鼠标移开隐藏、悬停显现
  const copyBg = await docTurn
    .getByRole('button', { exact: true, name: '复制回答' })
    .evaluate((el) => getComputedStyle(el).backgroundColor)
  if (copyBg !== 'rgba(0, 0, 0, 0)') {
    throw new Error('Answer action has a filled background: ' + copyBg)
  }
  const actionsOpacity = () =>
    docTurn
      .locator('.answer-actions')
      .evaluate((el) => Number(getComputedStyle(el).opacity))
  await page.mouse.move(2, 2)
  await page.waitForTimeout(300)
  if ((await actionsOpacity()) !== 0) {
    throw new Error('Older turn actions are visible without hover')
  }
  await docTurn.hover()
  await page.waitForTimeout(300)
  if ((await actionsOpacity()) !== 1) {
    throw new Error('Older turn actions do not appear on hover')
  }

  // 划词引用
  await mdTurn.locator('.answer-markdown h3').first().selectText()
  await page.getByRole('button', { exact: true, name: '引用所选内容' }).waitFor()
  await page.screenshot({ path: join(meta.evidenceDir, 'selection-quote.png') })
  await page.getByRole('button', { exact: true, name: '引用所选内容' }).click()
  const quotedDraft = await input.inputValue()
  if (!quotedDraft.startsWith('> 架构建议')) {
    throw new Error('Selection quote did not reach the composer: ' + quotedDraft.slice(0, 60))
  }
  await input.fill('')

  // 4. 主对话跨 7 小时自动插入日期分隔线且不断短期上下文 + 「新话题」物理隔离短期上下文与重命名
  const dividers = page.locator('.topic-divider')
  const beforeDividers = await dividers.count()
  const { openDatabase } = await import(resolve(repoRoot, 'apps/server/dist/database.js'))
  const db = openDatabase(meta.home)
  try {
    db.pragma('busy_timeout = 5000')
    db.prepare('UPDATE turns SET created = created - ? WHERE topic = 1').run(
      7 * 3600_000,
    )
  } finally {
    db.close()
  }
  await page.reload()
  await input.fill('上文还剩几轮')
  await input.press('Enter')
  await page
    .getByRole('article')
    .last()
    .getByText(/^上文 [1-9]\d* 轮$/)
    .waitFor()
  if ((await dividers.count()) !== beforeDividers + 1) {
    throw new Error('Expected one new topic divider after the 7h gap in 主对话')
  }
  const dividerLabel = (await dividers.last().innerText()).trim()
  if (!/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/.test(dividerLabel)) {
    throw new Error('Topic divider is not a date and time: ' + dividerLabel)
  }

  // 新建独立话题：短期上下文为 0 轮，支持侧栏内联重命名，随后切回主对话
  await page.getByRole('button', { exact: true, name: '新话题' }).click()
  await page.locator('.topic-context-pill', { hasText: '独立话题' }).waitFor()
  await input.fill('上文还剩几轮')
  await input.press('Enter')
  await page.getByText('上文 0 轮', { exact: true }).waitFor()

  const threadList = page.getByRole('region', { exact: true, name: '独立话题列表' })
  await threadList.getByRole('button', { exact: true, name: '重命名话题 上文还剩几轮' }).click()
  await threadList.getByLabel('重命名话题输入', { exact: true }).fill('网关架构独立讨论')
  await threadList.getByRole('button', { name: '保存', exact: true }).click()
  await threadList.getByText('网关架构独立讨论', { exact: true }).waitFor()
  await page
    .locator('.app-topbar .topbar-context-title', { hasText: '网关架构独立讨论' })
    .waitFor()
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  await page.locator('.app-topbar .topbar-context-title', { hasText: '主对话' }).waitFor()

  // 5. 顶栏持久多轮无痕模式：连续两轮保持开启并标记「临时交流」，用完显式关闭
  const incognito = page.getByLabel('临时交流（禁止写入记忆）', { exact: true })
  await incognito.check()
  await page.locator('.chat-composer.composer-incognito').waitFor()
  const incogPlaceholder = (await input.getAttribute('placeholder')) ?? ''
  if (!incogPlaceholder.includes('无痕交流')) {
    throw new Error('Incognito placeholder did not reflect active state: ' + incogPlaceholder)
  }
  await input.fill('临时帮朋友看一段配置')
  await input.press('Enter')
  await page.getByRole('article').last().getByText('临时交流', { exact: true }).waitFor()
  if (!(await incognito.isChecked())) {
    throw new Error('Incognito mode did not persist across turns in v2.0')
  }
  await page.getByRole('article').last().getByRole('button', { name: '复制回答', exact: true }).waitFor()
  await page.getByRole('button', { name: '停止回答', exact: true }).waitFor({ state: 'hidden' })
  await input.fill('无痕第二轮确认保持开启')
  await input.press('Enter')
  const secondIncog = page
    .getByRole('article')
    .filter({ hasText: '无痕第二轮确认保持开启' })
    .last()
  await secondIncog.getByText('临时交流', { exact: true }).waitFor()
  const turnTime = (await secondIncog.locator('.turn-time').innerText()).trim()
  if (!/^\d{2}:\d{2}$/.test(turnTime)) {
    throw new Error('Turn time is not 24-hour HH:MM: ' + turnTime)
  }
  await page.getByRole('article').last().getByRole('button', { name: '复制回答', exact: true }).waitFor()
  await page.getByRole('button', { name: '停止回答', exact: true }).waitFor({ state: 'hidden' })
  await incognito.uncheck()
  if (await incognito.isChecked()) {
    throw new Error('Incognito checkbox did not uncheck')
  }

  // 6. 受控浏览器常规浏览默认收起（流内卡片 + 右侧实时分栏按需展开）、网页读取 2 MiB 截断、48k 多轮工具预算与超限搜索反馈
  await input.fill('用受控浏览器查看公开巡检样本')
  await input.press('Enter')
  await page
    .getByText('已通过受控浏览器读取公开巡检样本。', { exact: true })
    .waitFor({ timeout: 20000 })
  const liveBrowserPanel = page.getByRole('complementary', { exact: true, name: '受控浏览器' })
  if ((await liveBrowserPanel.count()) !== 0) {
    throw new Error('Normal ungated browser turn unexpectedly auto-opened right browser panel')
  }
  const openBrowserCardBtn = page.getByRole('button', { exact: true, name: '打开浏览器' }).last()
  await openBrowserCardBtn.scrollIntoViewIfNeeded()
  await assertInViewport(openBrowserCardBtn, viewport, '对话内受控浏览器卡片按钮')
  await openBrowserCardBtn.click()
  await liveBrowserPanel.waitFor({ state: 'visible' })
  await page.getByText('已在右侧分栏打开', { exact: true }).waitFor()
  await page.waitForFunction(
    () => {
      const c = document.querySelector('.browser-panel canvas')
      return Boolean(c && c.width > 0 && c.height > 0 && Number(c.dataset.framesDrawn || '0') > 0)
    },
    null,
    { timeout: 8000 },
  )
  await liveBrowserPanel.getByRole('button', { exact: true, name: '关闭受控浏览器' }).click()
  await liveBrowserPanel.waitFor({ state: 'detached' })

  await input.fill('核对合成报道的读取范围')
  await input.press('Enter')
  const coverage = page.getByText(
    '合成报道首段可核对，超出 2 MiB 的后文未读取。',
    { exact: true },
  )
  const coverageBox = await assertInViewport(coverage, viewport, '截断说明')
  await page.screenshot({ path: join(meta.evidenceDir, 'page-coverage.png') })
  const coverageText = await coverage.innerText()

  const searchApi = meta.url + '/api/private/search'
  const settingsBtn = page.getByRole('button', { name: '设置', exact: true })
  const mainChatBtn = page.getByRole('button', { name: '主对话', exact: true })
  if (!(await (await page.request.get(searchApi)).json()).configured) {
    await settingsBtn.click()
    await page.getByLabel('Tavily 搜索密钥', { exact: true }).fill('verify-tavily-key')
    await page.getByRole('button', { exact: true, name: '保存搜索密钥' }).click()
    await page.getByText('已启用 · Tavily').waitFor()
    await mainChatBtn.click()
  }

  await input.fill('核对工具结果总量')
  await input.press('Enter')
  const budgetReply = page.getByText(
    /两次搜索配对正确，保留最新二十个来源，合计 \d+ 码元。/,
  )
  await assertInViewport(budgetReply, viewport, '多轮工具结果预算')
  const toolBudget = await budgetReply.innerText()

  await input.fill('核对超限搜索反馈')
  await input.press('Enter')
  await page
    .getByText('本次搜索响应过大，无法核实新闻。', { exact: true })
    .waitFor()
  await settingsBtn.click()
  const warning = page
    .locator('#settings-search')
    .getByText(/最近一次搜索失败：搜索响应超过 2 MiB/)
  await warning.scrollIntoViewIfNeeded()
  const searchLimitBox = await assertInViewport(warning, viewport, '超限搜索反馈')
  const searchLimit = (await (await page.request.get(searchApi)).json()).last
  if (
    searchLimit?.ok !== false ||
    !searchLimit.message?.includes('搜索响应超过 2 MiB')
  ) {
    throw Error('超限搜索没有留下明确的失败原因')
  }
  await page.screenshot({ path: join(meta.evidenceDir, 'search-limit.png') })
  await mainChatBtn.click()

  // 7. 回查原文，核验「思考与执行轨迹」完成后自动折叠、点击可展开查看「工具调用」，并核验高分叉澄清卡片与原卡打勾回显
  const historyQuestion = '回查之前关于网关限流的讨论'
  await input.fill(historyQuestion)
  await input.press('Enter')
  const related = page
    .getByRole('article')
    .filter({ hasText: historyQuestion })
    .last()
  await related
    .getByText('根据历史记录，之前讨论过网关限流与令牌桶策略。')
    .waitFor()
  const relatedTrajectory = related.locator('details.cognitive-trajectory')
  await relatedTrajectory.waitFor()
  if (await relatedTrajectory.evaluate((el) => el.hasAttribute('open'))) {
    throw Error('Settled cognitive trajectory should auto-collapse after answer completes')
  }
  await relatedTrajectory.locator('summary').click()
  const historyRegion = related.getByRole('list', { exact: true, name: '工具调用' })
  const label = '回查会话原文：网关限流'
  await historyRegion.getByText('✓ ' + label, { exact: true }).waitFor()
  await historyRegion.scrollIntoViewIfNeeded()
  const hintBox = await assertInViewport(historyRegion, viewport, '原文回查记录')
  const recentPage = await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  const relatedId = await related.getAttribute('id')
  const historyTurn = recentPage.entries.find((e) => e.turn.id === relatedId)?.turn
  const lookup = historyTurn?.activity.find((item) => item.label === label)
  if (lookup?.tool !== 'session_search' || lookup.status !== 'done') throw Error('session_search 没有成功完成')
  await page.screenshot({ path: join(meta.evidenceDir, 'history-related.png') })

  const clarifyPrompt = '请帮我规划书房桌面布局方案'
  await input.fill(clarifyPrompt)
  await input.press('Enter')
  const clarifyArticle = page.getByRole('article').filter({ hasText: clarifyPrompt }).last()
  const clarifyCard = clarifyArticle.getByRole('region', { exact: true, name: '确认关键偏好' })
  await clarifyCard.waitFor()
  await clarifyCard.scrollIntoViewIfNeeded()
  await assertInViewport(clarifyCard, viewport, '高分叉偏好澄清卡片')
  const recBtn = clarifyCard.locator('button.clarify-option', { hasText: '120cm 标准书桌' })
  if ((await recBtn.getAttribute('aria-pressed')) === 'true') {
    throw Error('Recommended option must only show badge and must NOT pre-select by default')
  }
  await clarifyCard.locator('button.clarify-option', { hasText: '160cm 宽幅升降桌' }).click()
  await clarifyCard.getByRole('button', { exact: true, name: '确认并继续' }).click()
  await clarifyCard.getByText('已确认', { exact: true }).waitFor()
  const followupArticle = page.getByRole('article').last()
  await followupArticle
    .getByText('已按 160cm 宽幅升降桌确认方案：建议采用双悬臂支架搭配桌面理线槽。')
    .waitFor()
  const followupBody = await followupArticle.locator('.answer-markdown').innerText()
  if (followupBody.includes('我先核实 160cm 桌面双屏支架间距参数')) {
    throw Error('Intermediate tool narration leaked into formal answer body')
  }
  await page.getByLabel('搜索记录', { exact: true }).fill('请总结这份网关限流文档')
  await page.getByRole('button', { exact: true, name: '定位消息' }).click()
  await page.waitForFunction((id) => document.activeElement?.id === id, docTurnId)

  await page.getByLabel('搜索记录', { exact: true }).fill('架构选型建议第一行')
  await page.getByRole('button', { exact: true, name: '定位消息' }).first().click()
  await page.waitForFunction((id) => document.activeElement?.id === id, mdTurnId)

  const overflow = await assertNoHorizontalOverflow(page, 'chat-and-history')
  await page.screenshot({
    path: join(meta.evidenceDir, 'chat-and-history.png'),
  })

  const timelineWindow = await checkTimelineWindow(page, meta, viewport)
  const imageChat = await verifyImageChat(
    page,
    meta,
    assertInViewport,
    assertNoHorizontalOverflow,
  )
  await page.setViewportSize(viewport)
  return {
    feature: 'chat-and-history',
    imageChat,
    relatedHistory: {
      status: lookup.status,
      tool: 'session_search',
      docTurnId,
      hintBox,
      located: true,
    },
    timelineWindow,
    coverageBox,
    coverageText,
    searchLimitBox,
    searchLimit,
    toolBudget,
    docChipBox,
    attachmentBox,
    attachment: {
      videoHeader,
      headerAfterDelete,
      uploadedBytes: videoFile.bytes,
      downloadedBytes: downloaded.length,
      matchesSample,
      statusAfterDelete,
    },
    markdownRendered: true,
    regeneratedAndEditedInPlace: true,
    sideThreadIsolatedAndRenamed: '网关架构独立讨论',
    persistentIncognitoVerified: true,
    liveBrowserSplitPanelVerified: true,
    horizontalOverflowPx: overflow,
  }
}

async function approveIfDeferred(page, article, expectedLocator, viewport, meta, shotName) {
  const card = article.getByRole('region', { exact: true, name: '待确认操作' })
  const outcome = await Promise.race([
    expectedLocator.waitFor({ timeout: 12000 }).then(() => 'direct'),
    card.waitFor({ timeout: 12000 }).then(() => 'deferred'),
  ])
  if (outcome === 'direct') return { deferred: false, cardBox: null }
  await card.scrollIntoViewIfNeeded()
  const cardBox = await assertInViewport(card, viewport, 'deferred-taint-approval-card')
  await card.getByRole('button', { exact: true, name: '拒绝' }).waitFor()
  const approveBtn = card.getByRole('button', { exact: true, name: '批准并执行' })
  await approveBtn.waitFor()
  if ((await page.getByRole('button', { exact: true, name: '确认委托' }).count()) !== 0) {
    throw new Error('Unexpected legacy draft confirmation gate appeared alongside deferred card')
  }
  if (shotName) {
    await page.screenshot({ path: join(meta.evidenceDir, shotName) })
  }
  await approveBtn.click()
  await expectedLocator.waitFor({ timeout: 12000 })
  return { deferred: true, cardBox }
}

async function driveDelegationAndResearch(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)

  // 关掉免打扰，使后台交付通知立即进入站内通知与「你不在时」简报
  const quiet = await page.request.put(
    meta.url + '/api/private/notifications/preferences',
    {
      headers: { origin: meta.url },
      data: {
        timezone: 'Asia/Shanghai',
        dndStart: '00:00',
        dndEnd: '00:00',
        digestMinutes: 0,
      },
    },
  )
  if (quiet.status() !== 204) {
    throw new Error(`Turning off quiet hours failed: ${quiet.status()}`)
  }
  await page.request.post(meta.url + '/api/private/notifications/read', {
    headers: { origin: meta.url },
    data: {},
  })

  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const input = page.getByLabel('输入消息', { exact: true })

  // 1. 自然语言直接建立后台委托「模拟早报」（零 $0 草稿阻塞；若主话题已有外部污点历史则走「待确认操作」批准并继承回执），核对对话内轻量「委托回执」跳转「委托与产物」，暂停/恢复、修改为约定 v2、结束委托与删除
  const morningPrompt = '每天早上 9 点帮我整理模拟早报'
  await input.fill(morningPrompt)
  await input.press('Enter')
  const morningArticle = page.getByRole('article').filter({ hasText: morningPrompt }).last()
  const morningDefer = await approveIfDeferred(
    page,
    morningArticle,
    morningArticle.getByText(/已建立并生效：模拟早报.*到 12月31日 23:59 为止/).first(),
    viewport,
    meta,
    'deferred-approval.png',
  )
  if ((await page.getByRole('button', { exact: true, name: '确认委托' }).count()) !== 0) {
    throw new Error('Unexpected legacy draft confirmation gate appeared')
  }
  const receipt = page
    .getByRole('region', { exact: true, name: '委托回执' })
    .filter({ hasText: '模拟早报' })
    .first()
  await receipt.waitFor()
  if ((await receipt.getByRole('button', { exact: true, name: '暂停' }).count()) !== 0) {
    throw new Error('Chat receipt leaked full management lifecycle controls')
  }
  await receipt.getByRole('button', { exact: true, name: '管理委托' }).click()
  await page.locator('.app-topbar .topbar-context-title', { hasText: '委托与产物' }).waitFor()

  const task = page
    .locator('.agreement')
    .filter({ hasText: '后台委托' })
    .filter({ hasText: '模拟早报' })
  await task
    .getByLabel('执行规律', { exact: true })
    .filter({ hasText: '每天 09:00，到 12月31日 23:59 为止' })
    .waitFor()
  for (const legacyBtn of ['取消委托', '只停未来']) {
    if ((await task.getByRole('button', { exact: true, name: legacyBtn }).count()) !== 0) {
      throw new Error(`Unexpected legacy button ${legacyBtn} on delegation card`)
    }
  }

  await task.getByRole('button', { name: '暂停', exact: true }).click()
  await task.getByText('已暂停', { exact: true }).waitFor()
  await task.getByRole('button', { name: '恢复', exact: true }).click()
  await task.getByText('约定已生效', { exact: true }).waitFor()

  await task.getByRole('button', { name: '修改', exact: true }).click()
  const taskForm = task.locator('.revision-form')
  await taskForm
    .getByRole('textbox', { name: '每次要做的事', exact: true })
    .fill('整理当天的公开新闻。\n- 只看开源模型')
  await taskForm.getByRole('button', { name: '保存', exact: true }).click()
  const taskSavedBox = await assertInViewport(
    task.getByText('已保存，下次执行按新的要求'),
    viewport,
    'task-terms-saved-feedback',
  )
  if (
    (await task.getByLabel('每次要做的事', { exact: true }).innerText()) !==
    '整理当天的公开新闻。\n- 只看开源模型'
  ) {
    throw new Error('Background delegation instruction did not update on the card')
  }
  await task.getByText('约定 v2').waitFor()
  await task.getByRole('button', { exact: true, name: '结束委托' }).click()
  await task.getByText('已结束', { exact: true }).waitFor()
  await task.getByRole('button', { exact: true, name: '删除委托' }).click()
  const deleteDialog = page.getByRole('dialog', { exact: true, name: '删除委托确认' })
  await deleteDialog.getByRole('button', { exact: true, name: '确认删除' }).click()
  await task.waitFor({ state: 'detached' })
  const remaining = await (
    await page.request.get(meta.url + '/api/private/delegations')
  ).json()
  if (remaining.some((d) => d.terms.goal === '模拟早报')) {
    throw new Error('Background delegation still listed after delete')
  }

  // 2. 建立「模拟简报」，一键「立即执行」产出《开源模型动态周报》Artifact，在右侧非模态分栏追问与修订生成 v2
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const briefPrompt = '每天早上 8 点帮我整理模拟简报'
  await input.fill(briefPrompt)
  await input.press('Enter')
  const briefArticle = page.getByRole('article').filter({ hasText: briefPrompt }).last()
  await approveIfDeferred(
    page,
    briefArticle,
    briefArticle.getByText(/已建立并生效：模拟简报/).first(),
    viewport,
    meta,
  )

  await page.getByRole('button', { name: '委托与产物', exact: true }).click()
  const briefCard = page
    .locator('.agreement')
    .filter({ hasText: '后台委托' })
    .filter({ hasText: '模拟简报' })
  await briefCard.getByRole('button', { exact: true, name: '立即执行' }).click()
  const openBriefArtifact = briefCard.getByRole('button', { exact: true,
    name: '打开产物 开源模型动态周报',
  })
  await openBriefArtifact.waitFor({ timeout: 12000 })

  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const deliveryText = '模拟简报：今天有三条开源模型动态。'
  await page.getByRole('article').filter({ hasText: deliveryText }).first().waitFor()
  await page
    .getByRole('button', { exact: true, name: '打开产物 开源模型动态周报' })
    .first()
    .click()

  const drawer = page.getByRole('complementary', { exact: true, name: '产物预览' })
  await drawer.waitFor({ state: 'visible' })
  // 非模态分栏：主对话输入框在抽屉打开期间依然可见可用
  await assertInViewport(input, viewport, 'composer-with-artifact-drawer')
  await assertNoHorizontalOverflow(page, 'artifact-drawer-1280')

  const toc = drawer.getByRole('navigation', { exact: true, name: '目录' })
  await toc.getByRole('button', { exact: true, name: '核心进展' }).click()
  await page.waitForFunction(
    () =>
      document.activeElement?.tagName === 'H2' &&
      document.activeElement?.textContent?.includes('核心进展'),
  )

  const followup = drawer.getByRole('region', { exact: true, name: '产物追问与修订' })
  await followup.getByLabel('追问或修订要求', { exact: true }).fill('核心进展包含哪些方向？')
  await followup.getByRole('button', { name: '追问', exact: true }).click()
  const askAnswer = drawer.getByRole('region', { exact: true, name: '追问回答' })
  await askAnswer.getByText(/推理加速与量化部署/).waitFor()

  await followup.getByLabel('追问或修订要求', { exact: true }).fill('补充风险与应对章节')
  await followup
    .getByRole('button', { name: '修订生成新版', exact: true })
    .click()
  const reviseFeedbackBox = await assertInViewport(
    followup.getByText('已生成 v2 · 历史旧版已完整保留'),
    viewport,
    'artifact-v2-revised-feedback',
  )
  await drawer.getByRole('heading', { exact: true, name: '风险与应对' }).waitFor()

  const versionGroup = drawer.getByRole('group', { exact: true, name: '产物版本' })
  const versionNames = (await versionGroup.getByRole('button').allInnerTexts()).map((t) =>
    t.trim(),
  )
  if (JSON.stringify(versionNames) !== JSON.stringify(['v1', 'v2 · 最新'])) {
    throw new Error('Artifact version selector reads ' + JSON.stringify(versionNames))
  }
  if (
    (await versionGroup
      .getByRole('button', { exact: true, name: 'v2 · 最新' })
      .getAttribute('aria-pressed')) !== 'true'
  ) {
    throw new Error('Newest artifact version v2 is not selected by default')
  }

  const dlPromise = page.waitForEvent('download')
  await drawer.getByRole('link', { name: '下载', exact: true }).click()
  const dlBytes = readFileSync(await (await dlPromise).path())
  if (!dlBytes.toString('utf8').includes('## 风险与应对')) {
    throw new Error('Downloaded v2 Markdown does not contain revised section')
  }
  const artifactV2Digest = createHash('sha256').update(dlBytes).digest('hex')
  await drawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()
  await drawer.waitFor({ state: 'detached' })

  // 3. 上翻「回到最新」期间定时交付到达 -> 「1 条新消息」胶囊不拉走视口，点击定位后评价交付
  const brief = (
    await (await page.request.get(meta.url + '/api/private/delegations')).json()
  ).find((d) => d.terms.goal === '模拟简报')
  const scroller = page.locator('.conversation-scroll')
  if (!(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight > 420))) {
    await input.fill('补充一轮对话以便向上滚动检查新消息胶囊')
    await input.press('Enter')
    await page
      .getByRole('article')
      .filter({ hasText: '补充一轮对话以便向上滚动检查新消息胶囊' })
      .waitFor()
  }
  const deliveriesBefore = await page
    .getByRole('article')
    .filter({ hasText: deliveryText })
    .count()
  // 向上滚到顶；若前序旅程累积超过单页窗口而存在 .timeline-gap，先让向上分页全部展开并再次归零，避免将分页锚点补偿误判为后台交付拉动滚动条
  for (let pass = 0; pass < 4; pass++) {
    await scroller.evaluate((el) => {
      el.scrollTop = 0
    })
    await page.waitForTimeout(220)
    const hasGap = await scroller.locator('.timeline-gap').count()
    const pos = await scroller.evaluate((el) => el.scrollTop)
    if (hasGap === 0 && pos === 0) break
  }
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
  const settledTopBeforeDelivery = await scroller.evaluate((el) => el.scrollTop)
  await page
    .getByRole('button', { exact: true, name: '回到最新' })
    .waitFor({ timeout: 3000 })
    .catch(() => {
      throw new Error('No 回到最新 button after scrolling to the top')
    })

  const rescheduled = await page.request.put(
    meta.url + '/api/private/schedules/' + brief.id,
    {
      headers: { origin: meta.url },
      data: {
        plan: {
          purpose: 'agent',
          kind: 'fixed_interval',
          timezone: 'Asia/Shanghai',
          everyMs: 86400000,
          at: Date.now() + 1000,
          firstBehavior: 'notify',
        },
      },
    },
  )
  if (rescheduled.status() !== 204) {
    throw new Error(`Reschedule failed: ${rescheduled.status()}`)
  }

  await page.waitForFunction(
    ({ text, minCount }) =>
      [...document.querySelectorAll('article.chat-turn')].filter((el) =>
        el.textContent?.includes(text),
      ).length >= minCount,
    { text: deliveryText, minCount: deliveriesBefore + 1 },
    { timeout: 12000 },
  )
  const newMessages = page.getByRole('button', { exact: true, name: '1 条新消息' })
  await newMessages.waitFor({ timeout: 3000 }).catch(() => {
    throw new Error('No 1 条新消息 pill while scrolled up during a delivery')
  })
  if ((await scroller.evaluate((el) => el.scrollTop)) !== settledTopBeforeDelivery) {
    throw new Error('Delivery moved the page while the user was scrolled up')
  }
  const pillBox = await newMessages.boundingBox()
  if (!pillBox || pillBox.height < 28) {
    throw new Error(`1 条新消息 pill is squashed: height ${pillBox?.height}`)
  }
  await page.screenshot({ path: join(meta.evidenceDir, 'new-message-pill.png') })
  await newMessages.click()

  const latestDeliveryArticle = page
    .getByRole('article')
    .filter({ hasText: deliveryText })
    .last()
  const rating = latestDeliveryArticle.getByRole('group', { exact: true, name: '评价这次交付' })
  await rating.waitFor({ state: 'visible', timeout: 10000 })
  await rating.getByRole('button', { name: '没用', exact: true }).click()
  await rating.getByLabel('补一句说明', { exact: true }).fill('太长了，只要三条')
  await rating.getByRole('button', { exact: true, name: '保存说明' }).click()
  const feedbackLine = rating.getByText('下次执行会参考：没用 · 太长了，只要三条')
  const feedbackBox = await assertInViewport(
    feedbackLine,
    viewport,
    'delivery-feedback-saved',
  )
  if (
    (await rating
      .getByRole('button', { name: '没用', exact: true })
      .getAttribute('aria-pressed')) !== 'true'
  ) {
    throw new Error('Selected rating is not marked pressed')
  }
  const narrowView = { width: 390, height: 844 }
  await page.setViewportSize(narrowView)
  await feedbackLine.scrollIntoViewIfNeeded()
  await assertInViewport(feedbackLine, narrowView, 'delivery-feedback at 390')
  await assertNoHorizontalOverflow(page, 'delivery feedback at 390')
  await page.screenshot({
    path: join(meta.evidenceDir, 'delivery-feedback-390.png'),
  })
  await page.setViewportSize(viewport)
  await page.reload()
  await feedbackLine.waitFor()
  await page.screenshot({
    path: join(meta.evidenceDir, 'delivery-feedback-1280.png'),
  })

  const chatPageEntries = (
    await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  ).entries
  const savedFeedback = chatPageEntries
    .map((e) => e.turn)
    .filter((t) => t.answer === deliveryText)
    .at(-1)?.delivery?.feedback
  if (
    savedFeedback?.rating !== 'not_useful' ||
    savedFeedback.note !== '太长了，只要三条'
  ) {
    throw new Error('Delivery feedback not persisted: ' + JSON.stringify(savedFeedback))
  }

  // 4. 「你不在时」回来简报：核对状态胶囊、「查看」定位单条与「都看过了」清空
  const awayBrief = page.getByRole('region', { exact: true, name: '委托进展简报' })
  const briefItems = awayBrief.getByRole('listitem')
  const deliveryItems = briefItems.filter({ hasText: '模拟简报 已完成' })
  await deliveryItems.first().waitFor({ timeout: 8000 })

  const pulse = page.locator('.activity-pulse-pill')
  const notifDataBefore = await (
    await page.request.get(meta.url + '/api/private/notifications')
  ).json()
  const unreadBefore = notifDataBefore.unread
  const pulseText = (await pulse.innerText()).trim()
  if (unreadBefore > 0 && pulseText !== `${unreadBefore} 条新结果`) {
    throw new Error(`Status pill "${pulseText}" does not match ${unreadBefore} unread results`)
  }
  const briefText = await awayBrief.innerText()
  if (!/就这些。\s*下一次：模拟简报 \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/.test(briefText)) {
    throw new Error('Away brief closing line missing: ' + briefText)
  }
  const briefBox = await assertInViewport(awayBrief, viewport, 'away-brief at 1280')
  await page.screenshot({ path: join(meta.evidenceDir, 'away-brief-1280.png') })

  await page.setViewportSize(narrowView)
  await assertInViewport(
    awayBrief.getByRole('button', { exact: true, name: '都看过了' }),
    narrowView,
    'away-brief seen button at 390',
  )
  await assertInViewport(input, narrowView, 'composer with away brief at 390')
  await assertNoHorizontalOverflow(page, 'away brief at 390')
  const narrowBriefBox = await awayBrief.boundingBox()
  await page.screenshot({ path: join(meta.evidenceDir, 'away-brief-390.png') })

  const targetActionTurn = notifDataBefore.items.find(
    (n) => !n.read && n.title.includes('模拟简报 已完成'),
  )?.action
  await deliveryItems.first().getByRole('button', { exact: true, name: '查看' }).click()
  await page.waitForFunction(
    (id) => document.activeElement?.id === id,
    targetActionTurn,
  )
  await page.waitForTimeout(500)
  const focused = await page.evaluate((id) => {
    const turn = document.getElementById(id).getBoundingClientRect()
    const area = document.querySelector('.conversation-scroll').getBoundingClientRect()
    return { turnTop: turn.top, areaTop: area.top, areaBottom: area.bottom }
  }, targetActionTurn)
  if (
    focused.turnTop < focused.areaTop - 1 ||
    focused.turnTop > focused.areaBottom - 24
  ) {
    throw new Error(
      'Opened delivery turn is not visible in the conversation: ' +
        JSON.stringify(focused),
    )
  }

  await page.setViewportSize(viewport)
  if ((await awayBrief.count()) > 0) {
    await awayBrief.getByRole('button', { exact: true, name: '都看过了' }).click()
    await awayBrief.waitFor({ state: 'detached' })
  }
  await page.reload()
  await page.getByRole('article').filter({ hasText: deliveryText }).first().waitFor()
  await page.waitForTimeout(1500)
  if ((await awayBrief.count()) !== 0) {
    throw new Error('Away brief came back after everything was seen and reloaded')
  }
  const unreadAfter = (
    await (await page.request.get(meta.url + '/api/private/notifications')).json()
  ).unread
  if (unreadAfter !== 0) {
    throw new Error(`Notifications still unread after 都看过了: ${unreadAfter}`)
  }

  // 点击普通文字不画焦点外框
  const clicked = page.getByRole('article').filter({ hasText: deliveryText }).last()
  await clicked.locator('.answer-markdown').first().click()
  const outline = await clicked.evaluate((el) => getComputedStyle(el).outlineStyle)
  if (outline !== 'none') {
    throw new Error('Clicked turn shows an outline: ' + outline)
  }

  // 5. 委托到期结束通知 -> 删除「模拟简报」委托后，「产物库」仍持久保留《开源模型动态周报》
  const expiring = await page.request.put(
    meta.url + '/api/private/schedules/' + brief.id,
    {
      headers: { origin: meta.url },
      data: {
        plan: {
          purpose: 'agent',
          kind: 'fixed_interval',
          timezone: 'Asia/Shanghai',
          everyMs: 86400000,
          at: Date.now() + 86400000,
          expiresAt: Date.now() + 2000,
          firstBehavior: 'notify',
        },
      },
    },
  )
  if (expiring.status() !== 204) {
    throw new Error(`Setting the end time failed: ${expiring.status()}`)
  }
  const endedItem = briefItems.filter({ hasText: '模拟简报 已结束' })
  await endedItem.waitFor({ timeout: 15000 })
  if (!(await endedItem.innerText()).includes('之后不再执行')) {
    throw new Error('Ended notice does not say it stops')
  }
  const endedStatus = (
    await (await page.request.get(meta.url + '/api/private/delegations')).json()
  ).find((d) => d.id === brief.id)?.schedule?.status
  if (endedStatus !== 'expired') {
    throw new Error(`Ended delegation schedule is ${endedStatus}, expected expired`)
  }
  await assertInViewport(endedItem, viewport, 'ended notice in away brief')
  await page.screenshot({ path: join(meta.evidenceDir, 'away-brief-ended.png') })
  await endedItem.getByRole('button', { exact: true, name: '查看' }).click()
  await awayBrief.waitFor({ state: 'detached' })

  await page.getByRole('button', { name: '委托与产物', exact: true }).click()
  const endedCard = page.locator('.agreement').filter({ hasText: '模拟简报' })
  await endedCard.getByText('已结束', { exact: true }).waitFor()
  const catalog = await (await page.request.get(meta.url + '/api/private/delegations')).json()
  const inactiveCount = catalog.filter(
    (entry) =>
      entry.state !== 'Active' ||
      (entry.schedule?.status === 'expired' &&
        entry.runState !== 'running' &&
        entry.runState !== 'queued'),
  ).length
  await page.getByRole('button', { name: '已暂停、取消或完成 (' + inactiveCount + ')', exact: true }).click()
  await endedCard.waitFor()
  await page.getByRole('button', { name: '全部 (' + catalog.length + ')', exact: true }).click()

  await endedCard.getByRole('button', { exact: true, name: '删除委托' }).click()
  await page
    .getByRole('dialog', { exact: true, name: '删除委托确认' })
    .getByRole('button', { exact: true, name: '确认删除' })
    .click()
  await endedCard.waitFor({ state: 'detached' })

  const library = page.getByRole('region', { exact: true, name: '产物库' })
  const retainedCard = library
    .locator('article.artifact-library-card')
    .filter({ hasText: '开源模型动态周报' })
    .filter({ hasText: 'v2 · 最新' })
  await retainedCard.first().waitFor()

  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const overflow = await assertNoHorizontalOverflow(
    page,
    'delegation-and-research',
  )
  await page.screenshot({
    path: join(meta.evidenceDir, 'delegation-and-research.png'),
  })
  return {
    feature: 'delegation-and-research',
    deferredApprovalCardVerified: morningDefer.deferred,
    deferredApprovalCardBox: morningDefer.cardBox,
    artifactV2DigestVerified: artifactV2Digest,
    artifactReviseFeedbackBox: reviseFeedbackBox,
    artifactRetainedInLibraryAfterDelegationDelete: true,
    backgroundTaskSavedFeedbackBox: taskSavedBox,
    backgroundTaskPausedResumedAndDeleted: true,
    deliveryFeedbackBox: feedbackBox,
    deliveryFeedbackPersisted: savedFeedback,
    awayBriefBox: briefBox,
    awayBriefBoxAt390: narrowBriefBox,
    awayBriefOpenedTurn: { turn: targetActionTurn, ...focused },
    awayBriefUnreadAfterSeen: unreadAfter,
    endedNoticeScheduleStatus: endedStatus,
    horizontalOverflowPx: overflow,
  }
}

async function driveMaterialsAndMemory(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)

  // 若先前旅程已写入记忆，先清空并重置「了解你」localStorage 标记，确保单跑与 --feature all 均能完整覆盖「了解你」卡片
  const existingMemories = await (
    await page.request.get(meta.url + '/api/private/memories/all')
  ).json()
  for (const item of existingMemories) {
    await page.request.post(`${meta.url}/api/private/memories/${item.id}/delete`, {
      headers: { origin: meta.url },
      data: {},
    })
  }
  await page.evaluate(() => {
    try {
      localStorage.removeItem('aide-get-to-know-dismissed')
    } catch {}
  })

  await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
  const library = page.getByRole('region', { exact: true, name: '个人资料库' })
  const attachmentsUrl = meta.url + '/api/private/attachments'
  const listFiles = async () => (await page.request.get(attachmentsUrl)).json()
  const profileBytes = Buffer.from('# 候选人资料\n熟悉 TypeScript、SQLite 与 Agent 工程')
  await library.getByLabel('选择资料文件', { exact: true }).setInputFiles({
    name: 'candidate-profile.md', mimeType: 'text/markdown', buffer: profileBytes,
  })
  const profileCard = library.getByRole('region', { exact: true, name: '资料 candidate-profile.md' })
  await profileCard.getByRole('button', { exact: true, name: '预览' }).click()
  await profileCard.getByText(/熟悉 TypeScript、SQLite 与 Agent 工程/).waitFor()
  const profileFile = (await listFiles()).find((item) => item.name === 'candidate-profile.md')
  if (!profileFile?.inLibrary) throw Error('上传的文件没有加入资料库')
  const downloadHref = await profileCard.getByRole('link', { exact: true, name: '下载' }).getAttribute('href')
  const download = await page.request.get(new URL(downloadHref, meta.url).href)
  if (!download.ok() || !(await download.body()).equals(profileBytes)) throw Error('下载的文件与原件不符')
  await library.getByRole('button', { exact: true, name: '新建笔记' }).click()
  await library.getByLabel('笔记标题', { exact: true }).fill('面试笔记')
  await library.getByLabel('笔记正文', { exact: true }).fill('整理 SQLite 的隔离级别')
  await library.getByLabel('备注（可选）', { exact: true }).fill('第一版')
  await library.getByRole('button', { exact: true, name: '保存笔记' }).click()
  const noteCard = library.getByRole('region', { exact: true, name: '资料 面试笔记' })
  await noteCard.getByRole('button', { exact: true, name: '编辑' }).click()
  await noteCard.getByLabel('显示名称', { exact: true }).fill('面试复习')
  await noteCard.getByLabel('备注', { exact: true }).fill('数据库专题')
  await noteCard.getByRole('button', { exact: true, name: '保存修改' }).click()
  const updatedNote = library.getByRole('region', { exact: true, name: '资料 面试复习' })
  await updatedNote.getByText('数据库专题', { exact: true }).waitFor()
  const noteFile = (await listFiles()).find((file) => file.title === '面试复习')
  if (!noteFile?.inLibrary || noteFile.note !== '数据库专题') throw Error('笔记修改未持久化')
  await updatedNote.scrollIntoViewIfNeeded()
  const noteBox = await assertInViewport(updatedNote, viewport, '资料库笔记')
  await page.screenshot({ path: join(meta.evidenceDir, 'library-note.png') })
  page.once('dialog', (dialog) => dialog.accept())
  await updatedNote.getByRole('button', { exact: true, name: '删除' }).click()
  await updatedNote.waitFor({ state: 'detached' })
  const deletedStatus = (await page.request.get(attachmentsUrl + '/' + noteFile.id)).status()
  if (deletedStatus !== 404) throw Error('删除后仍然可以下载笔记')

  // 「了解你」分别写入核心画像、近期情景和回答要求
  const assistant = (await (await page.request.get(meta.url + '/api/session')).json()).profile.name
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const intro = page.getByRole('region', { exact: true, name: '了解你' })
  await intro.waitFor()
  await intro.scrollIntoViewIfNeeded()
  const start = intro.getByRole('button', { exact: true, name: '开始' })
  await assertInViewport(start, viewport, 'get-to-know start')
  await start.click()
  await intro.getByRole('textbox').fill('做 TypeScript 后端，业余写 Agent')
  await intro.getByRole('button', { exact: true, name: '保存并继续' }).click()
  await intro
    .getByText('已记住「我平时主要做：做 TypeScript 后端，业余写 Agent」')
    .waitFor()
  await intro.getByRole('textbox').fill('下个月的面试')
  await intro.getByRole('button', { exact: true, name: '保存并继续' }).click()
  await intro.getByText('已记住「我最近最关心：下个月的面试」').waitFor()
  await intro.getByRole('textbox').fill('先给结论，再给理由')
  await intro.getByRole('button', { exact: true, name: '保存并继续' }).click()
  const introDone = intro
    .getByRole('status')
    .filter({ hasText: '已记住 2 条，回答要求已更新' })
  await assertInViewport(introDone, viewport, 'get-to-know done')

  const propose = intro.getByRole('button', { exact: true, name: '让 ' + assistant + ' 提议一项' })
  await assertInViewport(propose, viewport, 'get-to-know propose button')
  await page.screenshot({ path: join(meta.evidenceDir, 'get-to-know-propose.png') })
  const turnsBefore = await page.getByRole('article').count()
  await propose.click()
  await intro.waitFor({ state: 'detached' })
  const composer = page.getByLabel('输入消息', { exact: true })
  const proposal = await composer.inputValue()
  if (
    !proposal.startsWith('我最近最关心：下个月的面试。') ||
    !proposal.includes('我同意后再建立')
  ) {
    throw new Error('Propose button did not fill the request: ' + proposal)
  }
  if (!(await composer.evaluate((el) => el === document.activeElement))) {
    throw new Error('Composer not focused after propose')
  }
  await page.waitForTimeout(400)
  if ((await page.getByRole('article').count()) !== turnsBefore) {
    throw new Error('Propose button sent a message by itself')
  }
  await composer.fill('')

  await page.reload()
  await page.getByLabel('输入消息', { exact: true }).waitFor()
  if ((await page.getByRole('region', { exact: true, name: '了解你' }).count()) !== 0) {
    throw new Error('Get-to-know card reappeared after reload')
  }

  await page.getByRole('button', { name: '设置', exact: true }).click()
  if (
    !(await page.getByLabel('回答要求', { exact: true }).inputValue()).endsWith('先给结论，再给理由')
  ) {
    throw new Error('Get-to-know answer was not appended to 回答要求')
  }

  await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
  const coreGroup = page.getByRole('region', { exact: true, name: '核心画像' })
  const workCard = coreGroup.getByRole('region', { exact: true,
    name: '记忆 我平时主要做：做 TypeScript 后端，业余写 Agent',
  })
  const recentGroup = page.getByRole('region', { exact: true, name: '情景与外部线索' })
  const focusCard = recentGroup.getByRole('region', { exact: true,
    name: '记忆 我最近最关心：下个月的面试',
  })
  await workCard.waitFor()
  await focusCard.waitFor()
  const captured = await (await page.request.get(meta.url + '/api/private/memories/all')).json()
  const tiers = ['我平时主要做：做 TypeScript 后端，业余写 Agent', '我最近最关心：下个月的面试']
    .map((text) => captured.find((memory) => memory.text === text)?.tier)
  if (tiers[0] !== 'core' || tiers[1] !== 'episodic') throw Error('引导问题记忆分层错误')
  if (!(await workCard.innerText()).includes('你手动添加')) {
    throw new Error('Get-to-know memory source label is not 你手动添加')
  }

  // 对话回答下方的「这一轮的记忆」引用、忘掉/恢复，以及 remember 工具「新增」与撤销/恢复
  const learned = '我平时主要做：做 TypeScript 后端，业余写 Agent'
  const backgroundQuestion = '结合我的背景，推荐一个周末项目'
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const submitted = []
  const recordChat = (response) => {
    if (
      response.url() === meta.url + '/api/private/chat' &&
      response.request().method() === 'POST'
    ) {
      submitted.push(response.status())
    }
  }
  page.on('response', recordChat)
  await composer.fill(backgroundQuestion)
  await composer.press('Enter')
  const citedTurn = page
    .getByRole('article')
    .filter({ hasText: backgroundQuestion })
    .last()
  const cited = citedTurn.getByRole('group', { exact: true, name: '这一轮的记忆' })
  try {
    await cited.locator('summary').click()
  } catch (error) {
    const { entries } = await (
      await page.request.get(meta.url + '/api/private/chat/page')
    ).json()
    const turn = entries.find(({ turn: t }) => t.question === backgroundQuestion)?.turn
    const diagnostic = {
      submitted,
      draftRetained: (await composer.inputValue()) === backgroundQuestion,
      articles: await citedTurn.count(),
      state: turn?.state,
      kind: turn?.kind,
      citations: turn?.memories?.length,
      expectedReply: turn?.answer?.includes('正好用上你的 TypeScript 经验'),
      writing: entries.filter(({ turn: t }) => t.state === 'writing').length,
    }
    writeFileSync(
      join(meta.evidenceDir, 'citation-failure.json'),
      JSON.stringify(diagnostic, null, 2),
    )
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

  await usedMemory.getByRole('button', { exact: true, name: '忘掉' }).click()
  await assertInViewport(
    usedMemory.getByText(/已忘掉/),
    viewport,
    'used memory forgotten',
  )
  await usedMemory.getByRole('button', { exact: true, name: '恢复' }).click()
  await usedMemory.getByRole('button', { name: '更正', exact: true }).waitFor()
  await usedMemory.getByRole('button', { exact: true, name: '忘掉' }).click()
  await usedMemory.getByText(/已忘掉/).waitFor()

  // 索引优先按需 memory_search 检索情景记忆并进入「这一轮的记忆」引用
  const episodicLookupQuestion = '我最近最关心的事是什么？'
  await composer.fill(episodicLookupQuestion)
  await composer.press('Enter')
  const episodicLookupTurn = page
    .getByRole('article')
    .filter({ hasText: episodicLookupQuestion })
    .last()
  await episodicLookupTurn.getByText('已按需检索到你近期关注下个月的面试。').waitFor({ timeout: 10000 })
  const episodicLookupCited = episodicLookupTurn.getByRole('group', { exact: true, name: '这一轮的记忆' })
  await episodicLookupCited.locator('summary').click()
  await episodicLookupCited.getByRole('listitem').filter({ hasText: '我最近最关心：下个月的面试' }).waitFor()

  const vimQuestion = '记住我习惯用 Vim'
  await composer.fill(vimQuestion)
  await composer.press('Enter')
  const vimTurn = page.getByRole('article').filter({ hasText: vimQuestion }).last()
  const vimGroup = vimTurn.getByRole('group', { exact: true, name: '这一轮的记忆' })
  await approveIfDeferred(page, vimTurn, vimGroup.locator('summary'), viewport, meta, null)
  if ((await vimGroup.locator('summary').innerText()).trim() !== '记忆：新增 1') {
    throw new Error(
      'Remember turn summary: ' + (await vimGroup.locator('summary').innerText()),
    )
  }
  await vimGroup.locator('summary').click()
  const vimItem = vimGroup
    .getByRole('listitem')
    .filter({ hasText: '用户习惯用 Vim' })
  await vimItem.getByRole('button', { exact: true, name: '撤销' }).click()
  await vimItem.getByText(/已撤销/).waitFor()
  await vimItem.scrollIntoViewIfNeeded()
  await assertInViewport(vimItem, viewport, 'undone memory item')
  await page.screenshot({
    path: join(meta.evidenceDir, 'memory-changes-1280.png'),
  })
  const vimStatus = async () =>
    (
      await (await page.request.get(meta.url + '/api/private/memories/all')).json()
    ).find((m) => m.text === '用户习惯用 Vim')?.status
  if ((await vimStatus()) !== 'forgotten') {
    throw new Error('Undone memory is not archived: ' + (await vimStatus()))
  }
  await vimItem.getByRole('button', { exact: true, name: '恢复' }).click()
  await vimItem.getByRole('button', { exact: true, name: '撤销' }).waitFor()
  if ((await vimStatus()) !== 'active') {
    throw new Error('Restored memory is not active: ' + (await vimStatus()))
  }

  // 回到「资料与记忆」：核对 800 字核心预算与手动「立即整理记忆」（Dreaming）
  await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
  await page.getByText(/\/ 800 字/).waitFor()
  const dreamBtn = page.getByRole('button', { exact: true, name: '立即整理记忆' })
  await dreamBtn.scrollIntoViewIfNeeded()
  await assertInViewport(dreamBtn, viewport, 'dream-button')
  await dreamBtn.click()
  const dreamStatus = page.locator('.dream-status [role="status"]')
  await dreamStatus.filter({ hasText: /上次已整理/ }).waitFor({ timeout: 12000 })
  const dreamAfter = await (await page.request.get(meta.url + '/api/private/memories/dream')).json()
  if (dreamAfter.lastStatus !== 'completed' || dreamAfter.totalCompleted < 1) {
    throw new Error('Manual dreaming did not complete cleanly: ' + JSON.stringify(dreamAfter))
  }
  const dreamBadStatus = (
    await page.request.post(meta.url + '/api/private/memories/dream', {
      headers: { origin: meta.url },
      data: { unexpected: true },
    })
  ).status()
  if (dreamBadStatus !== 400) {
    throw new Error(`POST /api/private/memories/dream expected 400 on unknown field, got ${dreamBadStatus}`)
  }

  // 核对按状态筛选记忆胶囊（已遗忘 -> 全部）以及话题检查点接口契约
  const statusFilters = page.getByRole('group', { exact: true, name: '按状态筛选记忆' })
  await statusFilters.waitFor()
  await statusFilters.getByRole('button', { name: /^已遗忘/ }).click()
  await page
    .getByRole('region', { exact: true, name: '记忆 ' + learned })
    .getByText(/已遗忘/)
    .waitFor()
  await statusFilters.getByRole('button', { name: /^全部/ }).click()

  const epochsResp = await page.request.get(meta.url + '/api/private/chat/topics/1/epochs')
  if (!epochsResp.ok()) {
    throw new Error(`GET /api/private/chat/topics/1/epochs failed: ${epochsResp.status()}`)
  }
  const compactBadStatus = (
    await page.request.post(meta.url + '/api/private/chat/topics/1/compact', {
      headers: { origin: meta.url },
      data: { unexpected: true },
    })
  ).status()
  if (compactBadStatus !== 400) {
    throw new Error(`POST /api/private/chat/topics/1/compact expected 400 on unknown field, got ${compactBadStatus}`)
  }

  const forgottenHistory = page.getByRole('group', { exact: true, name: '记忆历史' })
  if (!(await forgottenHistory.evaluate((el) => el.open))) {
    await forgottenHistory.locator('summary').click()
  }
  await page
    .getByRole('region', { exact: true, name: '记忆 ' + learned })
    .getByText(/已遗忘/)
    .waitFor()

  // 新增情景记忆并提升为核心画像
  await page.getByLabel('记忆内容', { exact: true }).fill('本周五下午有系统架构评审')
  await page.getByRole('combobox', { name: '记忆层级', exact: true }).selectOption('episodic')
  await page.getByRole('button', { name: '记住', exact: true }).click()
  await page.getByText('已记住', { exact: true }).first().waitFor()
  const episodicRegion = page.getByRole('region', { exact: true, name: '情景与外部线索' })
  const episodicCard = episodicRegion.getByRole('region', { exact: true,
    name: '记忆 本周五下午有系统架构评审',
  })
  await episodicCard.waitFor()
  await episodicCard.getByRole('button', { exact: true, name: '提升为核心画像' }).click()
  await page
    .getByRole('status', { exact: true, name: '操作提示' })
    .getByText('已提升为核心画像「本周五下午有系统架构评审」')
    .waitFor()
  await page
    .getByRole('region', { exact: true, name: '核心画像' })
    .getByRole('region', { exact: true, name: '记忆 本周五下午有系统架构评审' })
    .waitFor()

  // 限期记忆：有效至、编辑、纠正、遗忘 + 8 秒撤销提示，以及单条「删除此条」（不影响同级生效记忆）
  await page.getByLabel('记忆内容', { exact: true }).fill('只关注上海自托管 Agent 岗位')
  const deadlineField = page.getByLabel('有效至（可选，含当天）', { exact: true })
  const deadline = await page.evaluate(() => {
    const day = new Date()
    day.setDate(day.getDate() + 7)
    return { date: day.toLocaleDateString('sv-SE'), end: day.setHours(24, 0, 0, 0) }
  })
  await deadlineField.fill(deadline.date)
  await page.getByRole('button', { name: '记住', exact: true }).click()
  await page.getByText('已记住', { exact: true }).first().waitFor()
  if ((await page.getByLabel('记忆内容', { exact: true }).inputValue()) !== '') {
    throw new Error('Memory form did not reset after save')
  }
  if (await deadlineField.inputValue()) {
    throw Error('保存后有效期没有清空')
  }

  const memCard = page.getByRole('region', { exact: true,
    name: '记忆 只关注上海自托管 Agent 岗位',
  })
  const deadlineNote = memCard.getByText(/起失效/)
  await deadlineNote.scrollIntoViewIfNeeded()
  const deadlineBox = await assertInViewport(deadlineNote, viewport, '记忆有效期')
  await page.screenshot({ path: join(meta.evidenceDir, 'memory-deadline.png') })

  await memCard.getByRole('button', { name: '编辑', exact: true }).click()
  await memCard
    .getByRole('textbox', { name: '编辑记忆内容', exact: true })
    .fill('只关注上海本地自托管 Agent 岗位')
  await memCard.getByRole('button', { exact: true, name: '保存编辑' }).click()
  const editedCard = page.getByRole('region', { exact: true,
    name: '记忆 只关注上海本地自托管 Agent 岗位',
  })
  await editedCard.waitFor()

  await editedCard.getByRole('button', { name: '纠正', exact: true }).click()
  await editedCard
    .getByLabel('纠正后的记忆内容', { exact: true })
    .fill('关注上海与杭州自托管 Agent 岗位')
  await editedCard.getByRole('button', { exact: true, name: '保存纠正' }).click()
  const corrected = page.getByRole('region', { exact: true,
    name: '记忆 关注上海与杭州自托管 Agent 岗位',
  })
  await corrected.waitFor()

  await corrected.getByRole('button', { name: '遗忘', exact: true }).click()
  const toast = page.getByRole('status', { exact: true, name: '操作提示' })
  await toast.getByText('已遗忘「关注上海与杭州自托管 Agent 岗位」').waitFor()
  await assertInViewport(
    toast.getByRole('button', { exact: true, name: '撤销' }),
    viewport,
    'memory undo toast',
  )
  await page.screenshot({ path: join(meta.evidenceDir, 'memory-undo-toast.png') })
  await toast.getByRole('button', { exact: true, name: '撤销' }).click()
  await toast.getByText('已恢复「关注上海与杭州自托管 Agent 岗位」').waitFor()
  await corrected.getByText(/生效中/).waitFor()

  const rowsBeforeDelete = await (
    await page.request.get(meta.url + '/api/private/memories/all')
  ).json()
  const restored = rowsBeforeDelete.find(
    (item) => item.text === '关注上海与杭州自托管 Agent 岗位',
  )
  if (
    restored?.status !== 'active' ||
    restored.validUntil !== deadline.end ||
    restored.expiresAt !== deadline.end
  ) {
    throw Error('编辑、纠正与撤销遗忘后记忆有效期不符')
  }

  await corrected.getByRole('button', { exact: true, name: '删除此条' }).click()
  await toast.getByText('已删除「关注上海与杭州自托管 Agent 岗位」').waitFor()
  await corrected.waitFor({ state: 'detached' })

  const rowsAfterDelete = await (
    await page.request.get(meta.url + '/api/private/memories/all')
  ).json()
  if (rowsAfterDelete.some((item) => item.id === restored.id)) {
    throw new Error('Deleted memory item still returned by /api/private/memories/all')
  }
  for (const siblingText of [
    '我最近最关心：下个月的面试',
    '用户习惯用 Vim',
    '本周五下午有系统架构评审',
  ]) {
    const sibling = rowsAfterDelete.find((item) => item.text === siblingText)
    if (sibling?.status !== 'active') {
      throw new Error(`Sibling memory "${siblingText}" did not stay active after single-item delete`)
    }
  }

  const overflow = await assertNoHorizontalOverflow(
    page,
    'materials-and-memory',
  )
  await page.screenshot({
    path: join(meta.evidenceDir, 'materials-and-memory.png'),
  })
  return {
    feature: 'materials-and-memory',
    library: { bytes: profileFile.bytes, noteBox, deletedStatus },
    tiers,
    deadlineBox,
    selectedDeadline: deadline.end,
    restoredDeadline: restored.validUntil,
    getToKnowSavedMemoryAndInstructions: true,
    onDemandMemorySearchCitationVerified: true,
    manualDreamCompleted: dreamAfter.totalCompleted,
    episodicPromotedToCore: true,
    usedMemoryShownAndForgottenUnderAnswer: true,
    memoryEditedCorrectedForgottenAndSingleDeleted: true,
    siblingsStayedActive: true,
    horizontalOverflowPx: overflow,
  }
}

async function driveContinuousAndResponsive(page, meta) {
  const viewport = { width: 1280, height: 900 }
  await page.setViewportSize(viewport)
  await ensureAuthenticatedAndConfigured(page, meta)

  // 1. 从站内通知抽屉点「免打扰设置」直达设置页「通知与免打扰」表单，设为 00:00–00:00 确保巡检交付立即送达
  const notifToggle = page.locator('summary').filter({ hasText: '站内通知' })
  await notifToggle.click()
  const notifDrawer = page.locator('.notifications-drawer')
  await notifDrawer.waitFor({ state: 'visible' })
  const markAllInitial = notifDrawer.getByRole('button', { exact: true, name: '全部标为已读' })
  if (await markAllInitial.isVisible().catch(() => false)) {
    await markAllInitial.click()
  }
  await notifDrawer.getByRole('button', { exact: true, name: '免打扰设置' }).click()
  await notifDrawer.waitFor({ state: 'hidden' })
  const notifForm = page.getByRole('form', { exact: true, name: '通知与免打扰' })
  await notifForm.waitFor({ state: 'visible' })
  await notifForm.getByLabel('免打扰开始时间', { exact: true }).fill('00:00')
  await notifForm.getByLabel('免打扰结束时间', { exact: true }).fill('00:00')
  const strictQuietBtn = notifForm.getByRole('button', { exact: true, name: '严格安静 0.80' })
  await strictQuietBtn.click()
  if ((await strictQuietBtn.getAttribute('aria-pressed')) !== 'true') {
    throw new Error('Expected 严格安静 0.80 preset button to have aria-pressed=true')
  }
  await notifForm.getByRole('button', { exact: true, name: '保存免打扰设置' }).click()
  await assertInViewport(
    notifForm.getByText('通知设置已保存'),
    viewport,
    'notification-dnd-saved-feedback',
  )
  const prefsAfterStrict = (await (await page.request.get(meta.url + '/api/private/notifications')).json()).preferences
  if (prefsAfterStrict.quietThreshold !== 0.8) {
    throw new Error(`Expected persisted quietThreshold=0.8, got ${JSON.stringify(prefsAfterStrict)}`)
  }
  const partialRes = await page.request.put(meta.url + '/api/private/notifications/preferences', {
    headers: { origin: meta.url },
    data: { dndStart: '00:00', dndEnd: '00:00' },
  })
  if (partialRes.status() !== 204) {
    throw new Error(`Partial notification preference PUT expected 204, got ${partialRes.status()}`)
  }
  const prefsAfterPartial = (await (await page.request.get(meta.url + '/api/private/notifications')).json()).preferences
  if (prefsAfterPartial.quietThreshold !== 0.8) {
    throw new Error(`Partial PUT clobbered quietThreshold: ${JSON.stringify(prefsAfterPartial)}`)
  }
  const balancedQuietBtn = notifForm.getByRole('button', { exact: true, name: '平衡 0.65' })
  await balancedQuietBtn.click()
  await notifForm.getByRole('button', { exact: true, name: '保存免打扰设置' }).click()
  await assertInViewport(
    notifForm.getByText('通知设置已保存'),
    viewport,
    'notification-dnd-balanced-feedback',
  )

  // 2. 在主对话建立「开源版本巡检」，在「委托与产物」配置固定间隔 60 分钟持续运行计划
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const input = page.getByLabel('输入消息', { exact: true })
  const patrolPrompt = '每天帮我做开源版本巡检，无新变化时静默'
  await input.fill(patrolPrompt)
  await input.press('Enter')
  const patrolArticle = page.getByRole('article').filter({ hasText: patrolPrompt }).last()
  await approveIfDeferred(
    page,
    patrolArticle,
    patrolArticle.getByText('已建立巡检委托：开源版本巡检。').first(),
    viewport,
    meta,
  )

  await page.getByRole('button', { name: '委托与产物', exact: true }).click()
  const patrolCard = page
    .locator('.agreement')
    .filter({ hasText: '开源版本巡检' })
    .first()
  await patrolCard.waitFor()
  await patrolCard.getByText('设置持续运行计划', { exact: true }).click()
  await patrolCard.getByRole('combobox', { name: '执行方式', exact: true }).selectOption('fixed_interval')
  await patrolCard.getByLabel('间隔（分钟）', { exact: true }).fill('60')
  const saveScheduleBtn = patrolCard.getByRole('button', { exact: true, name: '保存计划' })
  await saveScheduleBtn.scrollIntoViewIfNeeded()
  await saveScheduleBtn.click()
  const scheduleSaved = patrolCard.getByText('计划已保存')
  await scheduleSaved.waitFor()
  await scheduleSaved.scrollIntoViewIfNeeded()
  const scheduleSavedBox = await assertInViewport(
    scheduleSaved,
    viewport,
    'patrol-schedule-saved',
  )

  // 3. 无变化时立即执行 -> NO_REPLY 静默巡检：更新巡检健康状态，不污染主对话时间线与未读通知
  await fetch(meta.mockOrigin + '/fixtures/patrol/reset', { method: 'POST' })
  const turnsBeforeSilent = (
    await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  ).total
  const unreadBeforeSilent = (
    await (await page.request.get(meta.url + '/api/private/notifications')).json()
  ).unread
  await patrolCard.getByRole('button', { exact: true, name: '立即执行' }).click()
  const healthBadge = patrolCard.getByLabel('巡检健康状态', { exact: true })
  await healthBadge
    .getByText(/检查正常，暂无新变化（已静默检查 1 次）/)
    .waitFor({ timeout: 12000 })
  await healthBadge.scrollIntoViewIfNeeded()
  const silentHealthBox = await assertInViewport(
    healthBadge,
    viewport,
    'silent-patrol-health',
  )
  const turnsAfterSilent = (
    await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  ).total
  const unreadAfterSilent = (
    await (await page.request.get(meta.url + '/api/private/notifications')).json()
  ).unread
  if (
    turnsAfterSilent !== turnsBeforeSilent ||
    unreadAfterSilent !== unreadBeforeSilent
  ) {
    throw new Error(
      `Silent NO_REPLY check polluted chat (${turnsBeforeSilent}->${turnsAfterSilent}) or notifications (${unreadBeforeSilent}->${unreadAfterSilent})`,
    )
  }

  // 4. 有新变化时立即执行 -> 产出《开源版本巡检简报》并主动通知
  await fetch(meta.mockOrigin + '/fixtures/patrol/bump', { method: 'POST' })
  await patrolCard.getByRole('button', { exact: true, name: '立即执行' }).click()
  await healthBadge.getByText(/最近交付/).waitFor({ timeout: 12000 })
  await patrolCard
    .getByRole('button', { exact: true, name: '打开产物 开源版本巡检简报' })
    .waitFor({ timeout: 12000 })

  // 5. 等待调度器将队列通知派发为未读角标，再验证打开站内通知抽屉是非破坏性的（不会自动清零未读）
  const dispatchDeadline = Date.now() + 5000
  let unreadBeforeOpen = 0
  while (Date.now() < dispatchDeadline) {
    unreadBeforeOpen = (
      await (await page.request.get(meta.url + '/api/private/notifications')).json()
    ).unread
    if (unreadBeforeOpen >= 1) break
    await page.waitForTimeout(200)
  }
  if (unreadBeforeOpen < 1) {
    throw new Error('Patrol delivery notification was not dispatched within 5s')
  }
  await notifToggle.click()
  await notifDrawer.waitFor({ state: 'visible' })
  await page.waitForTimeout(300)
  const notifWhileOpen = await (
    await page.request.get(meta.url + '/api/private/notifications')
  ).json()
  if (notifWhileOpen.unread < unreadBeforeOpen) {
    throw new Error('Opening 站内通知 destructively cleared unread notifications')
  }
  await notifDrawer.getByText(/\d+ 条未读/).waitFor()
  await notifDrawer.getByRole('button', { exact: true, name: '全部标为已读' }).waitFor()
  const patrolNotice = notifDrawer
    .getByRole('region', { exact: true, name: '站内通知项' })
    .filter({ hasText: '开源版本巡检 已完成' })
    .first()
  await patrolNotice.waitFor()
  await patrolNotice.getByRole('button', { exact: true, name: '查看结果' }).click()
  const patrolDeliveryTurn = page
    .getByRole('article')
    .filter({ hasText: '检测到 v2.0 正式发布，已生成巡检简报。' })
  await patrolDeliveryTurn.waitFor()
  const outcomeFirstOrder = await patrolDeliveryTurn.evaluate((el) => {
    const prose = el.querySelector('.answer-markdown')
    const traj = el.querySelector('.cognitive-trajectory')
    if (!prose) return { ok: false, reason: 'missing .answer-markdown' }
    if (!traj) return { ok: true, hasTrajectory: false }
    const proseFirst = Boolean(prose.compareDocumentPosition(traj) & Node.DOCUMENT_POSITION_FOLLOWING)
    return { ok: proseFirst && !traj.hasAttribute('open'), hasTrajectory: true, proseFirst, open: traj.hasAttribute('open') }
  })
  if (!outcomeFirstOrder.ok) {
    throw new Error('Outcome-first DOM order violated on background task turn: ' + JSON.stringify(outcomeFirstOrder))
  }

  // 6. 外观循环切换（auto -> light -> dark -> auto）与桌面侧边栏折叠/展开
  const themeButton = page.getByRole('button', { name: '外观：自动', exact: true })
    .or(page.getByRole('button', { name: '外观：浅色', exact: true }))
    .or(page.getByRole('button', { name: '外观：深色', exact: true }))
  for (let i = 0; i < 3; i++) {
    if ((await page.evaluate(() => document.documentElement.dataset.theme)) === 'auto') {
      break
    }
    await themeButton.click()
  }
  const themes = [
    await page.evaluate(() => document.documentElement.dataset.theme),
  ]
  for (const expected of ['外观：浅色', '外观：深色']) {
    await themeButton.click()
    await page.getByRole('button', { exact: true, name: expected }).waitFor()
    themes.push(
      await page.evaluate(() => document.documentElement.dataset.theme),
    )
  }
  if (themes.join(',') !== 'auto,light,dark') {
    throw new Error(`Theme cycle mismatch: ${themes.join(',')}`)
  }
  await themeButton.click()
  await page.getByRole('button', { exact: true, name: '外观：自动' }).waitFor()

  await page.getByRole('button', { exact: true, name: '折叠侧边栏' }).click()
  await page.locator('.workspace-shell.sidebar-collapsed').waitFor()
  await assertNoHorizontalOverflow(page, 'sidebar-collapsed-1280')
  await page.getByRole('button', { exact: true, name: '展开侧边栏' }).click()
  await page
    .locator('.workspace-shell.sidebar-collapsed')
    .waitFor({ state: 'detached' })

  // 7. ArtifactDrawer 在 1280×900 与 390×844 下打开/关闭均零横向溢出
  await page.getByRole('button', { name: '委托与产物', exact: true }).click()
  await page
    .getByRole('region', { exact: true, name: '产物库' })
    .getByRole('button', { exact: true, name: '预览 开源版本巡检简报' })
    .first()
    .click()
  const drawer = page.getByRole('complementary', { exact: true, name: '产物预览' })
  await drawer.waitFor({ state: 'visible' })
  await assertNoHorizontalOverflow(page, 'artifact-drawer-1280')
  await page.setViewportSize({ width: 390, height: 844 })
  await drawer.waitFor({ state: 'visible' })
  await assertNoHorizontalOverflow(page, 'artifact-drawer-390')
  await drawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()
  await drawer.waitFor({ state: 'detached' })
  await assertNoHorizontalOverflow(page, 'artifact-drawer-closed-390')
  await page.setViewportSize(viewport)

  const diagBeforeDelete = await (await page.request.get(meta.url + '/api/private/diagnostics')).json()
  if (
    typeof diagBeforeDelete.runOutcomes?.silent !== 'number' ||
    diagBeforeDelete.runOutcomes.silent < 1 ||
    typeof diagBeforeDelete.outboxBySurface?.web?.sent !== 'number' ||
    diagBeforeDelete.outboxBySurface.web.sent < 1
  ) {
    throw new Error(`Expected silent run & sent web outbox before patrol delete: ${JSON.stringify(diagBeforeDelete)}`)
  }

  // 清理巡检委托（产物库仍保留简报）
  await patrolCard.getByRole('button', { exact: true, name: '删除委托' }).click()
  await page
    .getByRole('dialog', { exact: true, name: '删除委托确认' })
    .getByRole('button', { exact: true, name: '确认删除' })
    .click()
  await patrolCard.waitFor({ state: 'detached' })

  // 8. 开发诊断：从设置目录直达自动展开，渲染七子系统运行概况（含 WAL 与缓存/收发箱/安全计数）且不泄露任何测试密钥
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page
    .getByRole('complementary', { exact: true, name: '设置目录' })
    .getByRole('button', { name: '诊断', exact: true })
    .click()
  const diagnostics = page.locator('#settings-diagnostics details')
  await diagnostics.getByText('运行记录').waitFor()
  await diagnostics.getByText('运行概况').waitFor()
  await diagnostics.getByText('运行结果').waitFor()
  await diagnostics.getByText(/已交付 \d+ · 静默 \d+ · 待确认 \d+ · 失败 \d+ · 已取消 \d+/).waitFor()
  await diagnostics.getByText('分渠道投递').waitFor()
  await diagnostics.getByText(/网页 · 待送达 \d+ · 已送达 \d+ · 失败 \d+/).waitFor()
  await diagnostics.getByText(/提示缓存命中率/).waitFor()
  await diagnostics.getByText(/记忆整理已完成 \d+ 次 · 活跃任务 \d+ · 有效报告 \d+/).waitFor()
  await diagnostics.getByText(/含重试积压/).waitFor()
  await diagnostics.getByText(/待结算沙盒/).waitFor()
  await diagnostics.getByText(/巡检连续失败/).waitFor()
  await diagnostics.getByText(/数据库 · WAL/).waitFor()
  if (!(await diagnostics.evaluate((el) => el.open))) {
    throw new Error('Diagnostics did not open from the settings sidebar')
  }
  const diagJson = await page.evaluate(async () => {
    const res = await fetch('/api/private/diagnostics')
    if (!res.ok) throw new Error(`diagnostics HTTP ${res.status}`)
    return res.json()
  })
  if (
    diagJson.secretsIncluded !== false ||
    typeof diagJson.channels?.outboxRetryBacklog !== 'number' ||
    typeof diagJson.security?.readFailedStreaks !== 'number' ||
    typeof diagJson.storage?.pendingSandboxSettlements !== 'number' ||
    typeof diagJson.dreaming?.totalCompleted !== 'number' ||
    typeof diagJson.dreaming?.activeTaskProgress !== 'number' ||
    typeof diagJson.dreaming?.activeReportedItems !== 'number' ||
    typeof diagJson.runOutcomes?.delivered !== 'number' ||
    typeof diagJson.runOutcomes?.silent !== 'number' ||
    diagJson.runOutcomes.delivered < 1 ||
    typeof diagJson.outboxBySurface?.web?.sent !== 'number'
  ) {
    throw new Error(`Unexpected diagnostics payload: ${JSON.stringify(diagJson)}`)
  }
  if (leaksSecret(await page.locator('body').innerText())) {
    throw new Error('Secret rendered on the settings page')
  }

  // 8b. 核验分域 SSE 进度隔离（通知偏好变更不推进 chat 计数）与严格命令输入边界（400/413）
  const phase3Checks = await page.evaluate(async () => {
    const readFirstProgress = () =>
      new Promise((resolve, reject) => {
        const es = new EventSource('/api/private/progress')
        const timer = setTimeout(() => {
          es.close()
          reject(new Error('progress SSE timeout'))
        }, 4000)
        es.onmessage = (event) => {
          clearTimeout(timer)
          es.close()
          try {
            resolve(JSON.parse(event.data))
          } catch (err) {
            reject(err)
          }
        }
        es.onerror = () => {
          clearTimeout(timer)
          es.close()
          reject(new Error('progress SSE error'))
        }
      })

    const before = await readFirstProgress()
    const requiredDomains = [
      'version',
      'chat',
      'delegations',
      'artifacts',
      'memories',
      'notifications',
      'channels',
      'browser',
    ]
    for (const k of requiredDomains) {
      if (typeof before?.[k] !== 'number') {
        throw new Error(`progress snapshot missing numeric domain "${k}": ${JSON.stringify(before)}`)
      }
    }

    const prefRes = await fetch('/api/private/notifications/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timezone: 'Asia/Shanghai',
        dndStart: '00:00',
        dndEnd: '00:00',
        digestMinutes: 0,
      }),
    })
    if (prefRes.status !== 204) {
      throw new Error(`notification preferences PUT expected 204, got ${prefRes.status}`)
    }
    const after = await readFirstProgress()
    if (after.chat !== before.chat || after.notifications <= before.notifications) {
      throw new Error(
        `progress domain isolation failed: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
      )
    }

    const badJson = await fetch('/api/private/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    })
    const unknownKey = await fetch('/api/private/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'invalid-key' }),
    })
    const oversized = await fetch('/api/private/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: ' '.repeat(300 * 1024) + '{}',
    })
    if (badJson.status !== 400 || unknownKey.status !== 400 || oversized.status !== 413) {
      throw new Error(
        `fail-closed JSON boundary failed: badJson=${badJson.status}, unknownKey=${unknownKey.status}, oversized=${oversized.status}`,
      )
    }
    return {
      progressBefore: before,
      progressAfter: after,
      failClosedStatuses: {
        badJson: badJson.status,
        unknownKey: unknownKey.status,
        oversized: oversized.status,
      },
    }
  })

  // 9. 窄屏四主视图与 16 组多视口溢出巡检
  await page.setViewportSize({ width: 390, height: 844 })
  const mobileOverflows = {}
  for (const tab of ['主对话', '委托与产物', '资料与记忆', '设置']) {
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
    scheduleSavedBox,
    silentPatrolVerified: {
      turnsUnchanged: turnsBeforeSilent,
      unreadUnchanged: unreadBeforeSilent,
      silentHealthBox,
    },
    patrolDeliveryAndArtifactVerified: true,
    nonDestructiveNotificationDrawerVerified: {
      unreadWhileOpen: notifWhileOpen.unread,
    },
    sidebarCollapseVerified: true,
    artifactDrawerDualWidthVerified: true,
    themeCycle: themes,
    diagnosticsOpenedWithoutSecrets: true,
    phase3Checks,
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
  const selected = target === 'all' ? Object.keys(drivers) : [target]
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
    page.setDefaultTimeout(12000)
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    for (const name of selected) {
      const outcome = await drivers[name](page, meta)
      if (target === 'all' && name === 'continuous-and-responsive') {
        const audited = new Set(outcome.layouts.map(({ width, scheme, view }) => `${width}/${scheme}/${view}`))
        for (const width of [1280, 900, 390, 320]) {
          for (const scheme of ['light', 'dark']) {
            for (const view of ['主对话', '主对话+产物抽屉', '主对话+浏览器分栏', '独立话题', '委托与产物', '资料与记忆', '设置']) {
              const key = `${width}/${scheme}/${view}`
              if (!audited.has(key)) throw new Error(`缺少界面检查 ${key}`)
            }
          }
        }
      }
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

// 驱动之后逐页截图供人工检查界面：五个视图（四个主导航 + 展开的站内通知）× 两种宽度 × 浅色与深色
async function cmdTour(flags) {
  const meta = await cmdDoctor(flags)
  if (process.exitCode) return
  const views = [
    [
      'chat',
      async (page) =>
        page.getByRole('button', { name: '主对话', exact: true }).click(),
    ],
    [
      'delegations',
      async (page) =>
        page.getByRole('button', { name: '委托与产物', exact: true }).click(),
    ],
    [
      'library',
      async (page) =>
        page.getByRole('button', { name: '资料与记忆', exact: true }).click(),
    ],
    [
      'settings',
      async (page) =>
        page.getByRole('button', { name: '设置', exact: true }).click(),
    ],
    [
      'inbox',
      async (page) => {
        await page.getByRole('button', { name: '主对话', exact: true }).click()
        await page.locator('summary').filter({ hasText: '站内通知' }).click()
      },
    ],
  ]
  const sizes = [
    ['1280', { width: 1280, height: 900 }],
    ['390', { width: 390, height: 844 }],
  ]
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
          const screens = await page.evaluate(() => {
            const doc = document.scrollingElement
            const shown = (el) => {
              const r = el.getBoundingClientRect()
              return r.width > 0 && r.height > 0 && !el.closest('details:not([open])')
            }
            const inner = [...document.querySelectorAll('*')].filter((el) => {
              const style = getComputedStyle(el)
              return (
                /(auto|scroll)/.test(style.overflowY) &&
                el.scrollHeight > el.clientHeight + 40 &&
                el.clientHeight > 200 &&
                shown(el)
              )
            })
            const area =
              doc.scrollHeight > doc.clientHeight + 40
                ? doc
                : inner.sort((a, b) => b.clientHeight - a.clientHeight)[0]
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
          await page.evaluate(() =>
            document
              .querySelector('[data-tour-scroll]')
              ?.removeAttribute('data-tour-scroll'),
          )
          await page.keyboard.press('Escape')
        }
        if (pageErrors.length) {
          throw new Error(`Uncaught pageerror during tour: ${pageErrors.join('; ')}`)
        }
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
  const logs = readFileSync(join(meta.home, 'server.log'), 'utf8')
  if (leaksSecret(logs)) throw new Error('Secret leaked to server.log during tour')
  writeFileSync(
    join(meta.evidenceDir, 'tour.proof.json'),
    JSON.stringify(
      { shots, pageErrors: 0, secretsInLogs: false, verifiedAt: new Date().toISOString() },
      null,
      2,
    ),
  )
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
  const surviving = existsSync(evidenceDir) ? readdirSync(evidenceDir) : []
  console.log(
    JSON.stringify(
      {
        status: 'cleaned',
        killedPids: killed,
        homeRemoved: !existsSync(p.home),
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
  else if (subcommand === 'smoke-kernels') {
    const p = pathsFor(flags['run-id'] ?? 'kernels', flags['evidence-dir'])
    const ledger = await runSmokeKernels({ repoRoot, evidenceDir: p.evidenceDir })
    console.log(JSON.stringify({ status: 'smoke-kernels-passed', ledger }, null, 2))
  } else if (subcommand === 'monkey') {
    const meta = await cmdDoctor(flags)
    if (!process.exitCode) {
      const browser = await chromium.launch()
      try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
        const page = await context.newPage()
        await ensureAuthenticatedAndConfigured(page, meta)
        const report = await runMonkeyPass(page, meta, auditLayout)
        console.log(JSON.stringify({ status: 'monkey-passed', report }, null, 2))
      } finally {
        await browser.close()
      }
    }
  } else if (subcommand === 'cleanup') await cmdCleanup(flags)
  else {
    console.error(
      'Usage: control-aide.mjs <launch|doctor|drive|tour|smoke-kernels|monkey|cleanup> --run-id <id> [--evidence-dir <dir>] [--feature <name|all>]',
    )
    process.exitCode = 2
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
