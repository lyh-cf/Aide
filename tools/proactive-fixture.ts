import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

type ScriptedStep =
  | { tool: string; args: Record<string, unknown>; say?: string }
  | { answer: (toolOutputs: string[]) => string }

export { resolveSystemChromePath as resolveChromeBinary } from '../apps/server/src/modules/browser/index.js'

export async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to bind server')
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}

export async function startScriptedSseModel(
  decide: (ctx: {
    prompt: string
    system: string
    tools: string[]
    toolOutputs: string[]
    messages: { role: string; content: unknown }[]
  }) => ScriptedStep,
) {
  const requests: {
    prompt: string
    system: string
    tools: string[]
    messages: { role: string; content: unknown }[]
  }[] = []

  const srv = await startHttpServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages = (body.messages ?? []) as { role: string; content: unknown }[]
    const tools = (body.tools ?? []).map(
      (item: { function: { name: string } }) => item.function.name,
    )
    const system = String(messages.find((m) => m.role === 'system')?.content ?? '')
    const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
    const prompt = String(lastUserIdx >= 0 ? messages[lastUserIdx]?.content ?? '' : '')
    const toolOutputs = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages)
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content ?? ''))

    requests.push({ prompt, system, tools, messages })

    const step =
      body.tool_choice === 'none'
        ? { answer: (outs: string[]) => `收尾：${outs.length}` }
        : decide({ prompt, system, tools, toolOutputs, messages })

    const delta =
      'tool' in step
        ? {
            role: 'assistant',
            ...(step.say ? { content: step.say } : {}),
            tool_calls: [
              {
                index: 0,
                id: `call_${requests.length}_${toolOutputs.length}`,
                type: 'function',
                function: {
                  name: step.tool,
                  arguments: JSON.stringify(step.args),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: step.answer(toolOutputs),
          }

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta,
              finish_reason: 'tool' in step ? 'tool_calls' : 'stop',
            },
          ],
        }) +
        '\n\n' +
        'data: ' +
        JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 800,
            completion_tokens: 120,
            prompt_cache_hit_tokens: 200,
          },
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })

  return { ...srv, requests }
}
