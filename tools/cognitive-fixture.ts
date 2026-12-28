import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'
import { readRawBody } from './channels-fixture.js'

type MockToolCall = { name: string; args: Record<string, unknown>; id?: string }
type MockModelPlan =
  | {
      thinking?: string
      narration?: string
      calls: MockToolCall[]
      finishReason?: 'tool_calls' | 'stop'
    }
  | {
      thinking?: string
      answer: string
      finishReason?: 'stop' | 'length'
    }

type CapturedModelRequest = {
  body: Record<string, unknown>
  system: string
  tools: string[]
  toolDefsJson: string
  toolChoice: unknown
  lastUserPrompt: string
  toolOutputs: string[]
  messages: { role: string; content: unknown; tool_calls?: unknown[] }[]
}

function textContent(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (!Array.isArray(raw)) return String(raw ?? '')
  return raw
    .map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : ''))
    .join('\n')
}

export async function startCognitiveMockGateway(
  decide: (req: CapturedModelRequest, reqIndex: number) => MockModelPlan | Promise<MockModelPlan>,
) {
  const requests: CapturedModelRequest[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const raw = (await readRawBody(req)).toString('utf8')
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
        return
      }
      const messages = (body.messages ?? []) as CapturedModelRequest['messages']
      const rawTools = (body.tools ?? []) as { function: { name: string } }[]
      const tools = rawTools.map((t) => t.function.name)
      const system = textContent(messages.find((m) => m.role === 'system')?.content)
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
      const lastUserPrompt = lastUserIdx >= 0 ? textContent(messages[lastUserIdx]?.content) : ''
      const toolOutputs = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages)
        .filter((m) => m.role === 'tool')
        .map((m) => textContent(m.content))
      const captured: CapturedModelRequest = {
        body,
        system,
        tools,
        toolDefsJson: JSON.stringify(rawTools),
        toolChoice: body.tool_choice ?? null,
        lastUserPrompt,
        toolOutputs,
        messages,
      }
      const idx = requests.length
      requests.push(captured)
      const plan = await decide(captured, idx)

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl_${idx}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'sample',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        )
      }

      sendChunk({ role: 'assistant' })
      if (plan.thinking) {
        sendChunk({ reasoning_content: plan.thinking })
      }
      if ('calls' in plan) {
        if (plan.narration) {
          sendChunk({ content: plan.narration })
        }
        const toolCalls = plan.calls.map((c, callIdx) => ({
          index: callIdx,
          id: c.id ?? `call_${idx}_${callIdx}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }))
        sendChunk({ tool_calls: toolCalls }, plan.finishReason ?? 'tool_calls')
      } else {
        const mid = Math.max(1, Math.floor(plan.answer.length / 2))
        sendChunk({ content: plan.answer.slice(0, mid) })
        await new Promise((r) => setTimeout(r, 8))
        sendChunk({ content: plan.answer.slice(mid) }, plan.finishReason ?? 'stop')
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 320, completion_tokens: 64, total_tokens: 384 },
        })}\n\ndata: [DONE]\n\n`,
      )
      res.end()
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}

export async function createCognitiveFixture(
  decide: (req: CapturedModelRequest, reqIndex: number) => MockModelPlan | Promise<MockModelPlan>,
) {
  const prevKeyless = process.env.AIDE_KEYLESS_SEARCH_URL
  const searchQueries: string[] = []
  const searchServer = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (parsed.pathname.startsWith('/keyless')) {
      const q = parsed.searchParams.get('q') ?? ''
      searchQueries.push(q)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://public.example/item')}">公开检索结果：${q}</a><a class="result__snippet">来自公开搜索的客观摘要。</a></div>`,
      )
      return
    }
    if (parsed.pathname === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><head><title>参考页</title></head><body><main><p>详细核实内容：参数 A 优于参数 B。</p></main></body></html>')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  searchServer.listen(0, '127.0.0.1')
  await once(searchServer, 'listening')
  const searchPort = (searchServer.address() as { port: number }).port
  const searchOrigin = `http://127.0.0.1:${searchPort}`
  process.env.AIDE_KEYLESS_SEARCH_URL = `${searchOrigin}/keyless`

  const gateway = await startCognitiveMockGateway(decide)
  const home = mkdtempSync(join(tmpdir(), 'aide-cognitive-flow-'))
  const db = openDatabase(home)
  writeFileSync(
    join(home, 'model.secret'),
    JSON.stringify({ base: `${gateway.origin}/v1`, model: 'sample', key: 'sk-test' }),
    { mode: 0o600 },
  )
  const account = openAccount(home, db)
  const attachments = openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { model: account.model, attachments })
  const delegations = openDelegations(db)
  const memory = openMemory(db)
  const scheduler = openScheduler(db)
  const search = openSearch(home)
  const chat = openChat(db, account.model, delegations, memory, () => account.profile(), {
    home,
    attachments,
    picture: attachments.picture,
    artifacts,
    search,
    fetchPage: async (url) => ({
      url, html: false, truncated: false, body: `标题：参考页\n来源：${url}\n正文：详细核实内容：参数 A 优于参数 B。`,
    }),
    configureSchedule: (id, plan) => scheduler.configure(id, plan),
  })

  const app = new Hono()
  app.route('/api', accountRoutes(account))
  app.route('/api/private/chat', chatRoutes(chat, () => true))

  async function waitTurn(id: string) {
    for (let i = 0; i < 400 && chat.get(id)?.state === 'writing'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    return chat.get(id)!
  }

  async function ask(question: string, topic?: number) {
    const id = randomUUID()
    expect(chat.ask({ id, question, ...(topic ? { topic } : {}) })).toBe(202)
    return waitTurn(id)
  }

  return {
    home,
    db,
    account,
    attachments,
    artifacts,
    delegations,
    memory,
    search,
    chat,
    app,
    gateway,
    searchQueries,
    searchOrigin,
    ask,
    waitTurn,
    async privateHeaders() {
      const session = await account.setup('test-only-passphrase')
      return { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie: 'aide=' + session }
    },
    async close() {
      process.env.AIDE_KEYLESS_SEARCH_URL = prevKeyless
      db.close()
      await gateway.close()
      searchServer.closeAllConnections()
      searchServer.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

export const routeCard = { name: 'ask_user', args: { intro: '方案甲是火车，方案乙是自驾', questions: [
  { question: '怎么出发？', options: [{ label: '方案甲' }, { label: '方案乙' }] },
] } }
