import { createServer } from 'node:http'
import { once } from 'node:events'
type RequestTool = { name: string; args: Record<string, string | number> }
export async function scriptedServer(
  plan?: (results: string[], raw: string) => RequestTool | undefined,
) {
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
      return
    }
    requests.push(raw)
    control.beforeResponse()
    await (control.gateFor ? control.gateFor(raw) : control.gate)
    if(control.retryErrors>0){
      control.retryErrors--
      res.writeHead(503,{'content-type':'text/plain'})
      res.end('temporary failure')
      return
    }
    const results = input.messages.filter(
      (m: { role: string }) => m.role === 'tool',
    )
    const last = results.at(-1)?.content ?? ''
    const path =
      results.length === 0
        ? 'package-lock.json'
        : last.match(/ENTRY=([a-z-]+\.ts)/)?.[1]
    const tool = input.tool_choice === 'none'
      ? undefined
      : plan
      ? plan(results.map((m: { content: string }) => m.content), raw)
      : path
        ? { name: 'read_source', args: { path, line: 1 } }
        : undefined
    const delta = tool
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_' + results.length,
              type: 'function',
              function: {
                name: tool.name,
                arguments: JSON.stringify(tool.args),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: control.answerFor ? control.answerFor(raw) : control.answer,
        }
    const chunk = {
      id: 'sample',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test',
      choices: [
        { index: 0, delta, finish_reason: tool ? 'tool_calls' : control.truncate ? 'length' : 'stop' },
      ],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const control = {
    answer:'研究草稿，应用调用 SDK，SDK 负责执行。',
    gate: Promise.resolve(),
    beforeResponse: () => {},
    gateFor: null as null | ((raw: string) => Promise<void>),
    answerFor: null as null | ((raw: string) => string),
    truncate: false,
    retryErrors: 0,
    base: 'http://127.0.0.1:' + address.port + '/v1',
    requests,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
  return control
}
