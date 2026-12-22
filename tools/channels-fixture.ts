import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { chromium } from 'playwright-core'

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

type ScriptedStep =
  | { tool: string; args: Record<string, unknown>; say?: string }
  | { answer: (toolOutputs: string[]) => string; finishReason?: 'stop' | 'length' }

export function resolveChromeBinary(): string | undefined {
  const bundled = chromium.executablePath()
  if (bundled && existsSync(bundled)) return bundled
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
        ]
  return candidates.find((item) => existsSync(item))
}

export async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const part of req) {
    chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
  }
  return Buffer.concat(chunks)
}

function extractMessageContent(raw: unknown): { text: string; hasImage: boolean } {
  if (typeof raw === 'string') return { text: raw, hasImage: false }
  if (!Array.isArray(raw)) return { text: String(raw ?? ''), hasImage: false }
  const texts: string[] = []
  let hasImage = false
  for (const part of raw) {
    if (!part || typeof part !== 'object') continue
    const obj = part as { type?: string; text?: string }
    if (obj.type === 'text' && typeof obj.text === 'string') {
      texts.push(obj.text)
    } else if (obj.type === 'image_url') {
      hasImage = true
    }
  }
  return { text: texts.join('\n'), hasImage }
}

export type WsPeer = {
  url: string
  sendBinary: (payload: Uint8Array) => void
  close: () => void
}

function encodeServerWsFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, Buffer.from(payload)])
}

export function attachRfc6455Server(
  server: Server,
  onConnect: (peer: WsPeer, onBinary: (cb: (data: Uint8Array) => void) => void) => void,
) {
  const sockets = new Set<Duplex>()

  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.destroy()
      return
    }
    const accept = createHash('sha1')
      .update(key + WS_MAGIC)
      .digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    )
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))

    const listeners: ((data: Uint8Array) => void)[] = []
    let buffer: Buffer = head.byteLength > 0 ? Buffer.from(head) : Buffer.alloc(0)
    let fragments: Buffer[] = []

    const peer: WsPeer = {
      url: req.url ?? '/',
      sendBinary(payload: Uint8Array) {
        if (!socket.destroyed) {
          socket.write(encodeServerWsFrame(0x02, payload))
        }
      },
      close() {
        if (!socket.destroyed) {
          try {
            socket.write(encodeServerWsFrame(0x08, new Uint8Array(0)))
          } catch {}
          socket.end()
        }
      },
    }

    onConnect(peer, (cb) => listeners.push(cb))

    const parseFrames = () => {
      while (buffer.byteLength >= 2) {
        const b0 = buffer[0]!
        const b1 = buffer[1]!
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let payloadLen = b1 & 0x7f
        let offset = 2
        if (payloadLen === 126) {
          if (buffer.byteLength < 4) return
          payloadLen = buffer.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (buffer.byteLength < 10) return
          payloadLen = Number(buffer.readBigUInt64BE(2))
          offset = 10
        }
        const maskBytes = masked ? 4 : 0
        if (buffer.byteLength < offset + maskBytes + payloadLen) return
        const mask = masked ? buffer.subarray(offset, offset + 4) : null
        offset += maskBytes
        const body = Buffer.from(buffer.subarray(offset, offset + payloadLen))
        buffer = Buffer.from(buffer.subarray(offset + payloadLen))
        if (mask) {
          for (let i = 0; i < body.byteLength; i++) {
            body[i] = body[i]! ^ mask[i % 4]!
          }
        }
        if (opcode === 0x08) {
          peer.close()
          return
        }
        if (opcode === 0x09) {
          if (!socket.destroyed) {
            socket.write(encodeServerWsFrame(0x0a, body))
          }
          continue
        }
        if (opcode === 0x0a) continue
        if (opcode === 0x00) {
          fragments.push(body)
          if (fin) {
            const full = Buffer.concat(fragments)
            fragments = []
            for (const fn of listeners) fn(new Uint8Array(full))
          }
        } else if (opcode === 0x01 || opcode === 0x02) {
          if (fin) {
            for (const fn of listeners) fn(new Uint8Array(body))
          } else {
            fragments = [body]
          }
        }
      }
    }

    if (buffer.byteLength > 0) parseFrames()
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      parseFrames()
    })
  })

  return {
    closeAll() {
      for (const s of sockets) {
        try {
          s.destroy()
        } catch {}
      }
      sockets.clear()
    },
  }
}

export async function startScriptedSseModel(
  decide: (ctx: {
    prompt: string
    hasImage: boolean
    system: string
    tools: string[]
    toolOutputs: string[]
    messages: { role: string; content: unknown }[]
  }) => ScriptedStep | Promise<ScriptedStep>,
) {
  const requests: {
    prompt: string
    hasImage: boolean
    system: string
    tools: string[]
    messages: { role: string; content: unknown }[]
  }[] = []

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const raw = (await readRawBody(req)).toString('utf8')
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
      const system = extractMessageContent(messages.find((m) => m.role === 'system')?.content).text
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
      const extracted = extractMessageContent(
        lastUserIdx >= 0 ? messages[lastUserIdx]?.content : '',
      )
      const toolOutputs = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages)
        .filter((m) => m.role === 'tool')
        .map((m) => extractMessageContent(m.content).text)

      requests.push({
        prompt: extracted.text,
        hasImage: extracted.hasImage,
        system,
        tools,
        messages,
      })

      const step =
        body.tool_choice === 'none'
          ? { answer: (outs: string[]) => `收尾：${outs.length}` }
          : await decide({
              prompt: extracted.text,
              hasImage: extracted.hasImage,
              system,
              tools,
              toolOutputs,
              messages,
            })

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
                finish_reason: 'tool' in step ? 'tool_calls' : (step.finishReason ?? 'stop'),
              },
            ],
          }) +
          '\n\n' +
          'data: ' +
          JSON.stringify({
            choices: [],
            usage: {
              prompt_tokens: 400,
              completion_tokens: 80,
              total_tokens: 480,
            },
          }) +
          '\n\ndata: [DONE]\n\n',
      )
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to bind model server')

  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}
