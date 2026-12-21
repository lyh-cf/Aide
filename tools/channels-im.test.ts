import { expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { chromium } from 'playwright-core'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup } from '../apps/server/src/modules/backup/index.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  downloadFeishuResource,
  downloadTelegramFile,
  encodePbbp2Frame,
  fetchFeishuWsEndpoint,
  getPbbp2Header,
  openChannels,
  type Pbbp2Frame,
} from '../apps/server/src/modules/channels/index.js'
import { openChat, type MainDeliveryEvent } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'
import { channelRoutes } from '../apps/server/src/routes/channels.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

type ScriptedStep =
  | { tool: string; args: Record<string, unknown>; say?: string }
  | { answer: (toolOutputs: string[]) => string }

function resolveChromeBinary(): string | undefined {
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

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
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

type WsPeer = {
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

function attachRfc6455Server(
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

async function startScriptedSseModel(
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
                finish_reason: 'tool' in step ? 'tool_calls' : 'stop',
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

async function startMockTelegramServer(validToken = '123456:TEST_BOT_TOKEN') {
  const updates: {
    update_id: number
    message?: Record<string, unknown>
  }[] = []
  const files = new Map<
    string,
    { filePath: string; bytes: Uint8Array; contentType: string }
  >()
  const sentMessages: { chatId: string; text: string }[] = []
  const sentDocuments: {
    chatId: string
    caption: string
    filename: string
    mimeType: string
    bytes: Uint8Array
  }[] = []
  const sentPhotos: {
    chatId: string
    caption: string
    filename: string
    mimeType: string
    bytes: Uint8Array
  }[] = []
  let nextUpdateId = 100

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      const filePrefix = `/file/bot${validToken}/`
      if (url.pathname.startsWith(filePrefix)) {
        const relPath = url.pathname.slice(filePrefix.length)
        const found = [...files.values()].find((item) => item.filePath === relPath)
        if (!found) {
          res.writeHead(404)
          res.end('file not found')
          return
        }
        res.writeHead(200, { 'content-type': found.contentType })
        res.end(Buffer.from(found.bytes))
        return
      }

      const botMatch = /^\/bot([^/]+)\/([a-zA-Z0-9_]+)$/.exec(url.pathname)
      if (!botMatch) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const [, token, method] = botMatch
      if (token !== validToken) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }))
        return
      }

      const rawBody = await readRawBody(req)

      if (method === 'getMe') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              id: 777000,
              is_bot: true,
              first_name: 'Aide Bot',
              username: 'aide_personal_bot',
            },
          }),
        )
        return
      }

      if (method === 'getUpdates') {
        const body = rawBody.byteLength ? JSON.parse(rawBody.toString('utf8')) : {}
        const offset = typeof body.offset === 'number' ? body.offset : 0
        const ready = updates.filter((u) => u.update_id >= offset)
        if (!ready.length) {
          await new Promise((r) => setTimeout(r, 35))
        }
        const batch = updates.filter((u) => u.update_id >= offset)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result: batch }))
        return
      }

      if (method === 'getFile') {
        const body = JSON.parse(rawBody.toString('utf8')) as { file_id?: string }
        const found = body.file_id ? files.get(body.file_id) : undefined
        if (!found) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, description: 'bad file_id' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              file_id: body.file_id,
              file_size: found.bytes.byteLength,
              file_path: found.filePath,
            },
          }),
        )
        return
      }

      if (method === 'sendMessage') {
        const body = JSON.parse(rawBody.toString('utf8')) as {
          chat_id: string | number
          text: string
        }
        sentMessages.push({ chatId: String(body.chat_id), text: body.text })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: sentMessages.length },
          }),
        )
        return
      }

      if (method === 'sendDocument' || method === 'sendPhoto') {
        const contentType = req.headers['content-type'] ?? ''
        const form = await new Request('http://127.0.0.1/upload', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: new Uint8Array(rawBody),
        }).formData()
        const chatId = String(form.get('chat_id') ?? '')
        const caption = String(form.get('caption') ?? '')
        const field = method === 'sendPhoto' ? 'photo' : 'document'
        const uploaded = form.get(field) as File | null
        const bytes = uploaded ? new Uint8Array(await uploaded.arrayBuffer()) : new Uint8Array(0)
        const record = {
          chatId,
          caption,
          filename: uploaded?.name ?? 'unknown',
          mimeType: uploaded?.type ?? 'application/octet-stream',
          bytes,
        }
        if (method === 'sendPhoto') sentPhotos.push(record)
        else sentDocuments.push(record)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result: { message_id: 900 } }))
        return
      }

      res.writeHead(404)
      res.end('unknown method')
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to bind telegram mock')

  return {
    origin: `http://127.0.0.1:${addr.port}`,
    validToken,
    sentMessages,
    sentDocuments,
    sentPhotos,
    registerFile(fileId: string, filePath: string, bytes: Uint8Array, contentType: string) {
      files.set(fileId, { filePath, bytes, contentType })
    },
    pushMessage(message: Record<string, unknown>, explicitUpdateId?: number) {
      const id = explicitUpdateId ?? ++nextUpdateId
      if (id > nextUpdateId) nextUpdateId = id
      updates.push({ update_id: id, message })
      return id
    },
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}

async function startMockFeishuServer(
  validAppId = 'cli_aide_test_01',
  validAppSecret = 'sec_feishu_secret_01',
) {
  const resources = new Map<
    string,
    { bytes: Uint8Array; contentType: string }
  >()
  const uploadedFiles = new Map<
    string,
    { filename: string; fileType: string; mimeType: string; bytes: Uint8Array }
  >()
  const sentMessages: {
    receiveId: string
    msgType: string
    content: Record<string, unknown>
  }[] = []
  const receivedFrames: { at: number; frame: Pbbp2Frame }[] = []
  const wsEndpointPaths: string[] = []
  const peers = new Set<WsPeer>()
  let origin = ''

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const rawBody = await readRawBody(req)

      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        const body = JSON.parse(rawBody.toString('utf8')) as {
          app_id?: string
          app_secret?: string
        }
        if (body.app_id !== validAppId || body.app_secret !== validAppSecret) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 10014, msg: 'app secret invalid' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: 't-feishu-mock-token',
            expire: 7200,
          }),
        )
        return
      }

      if (url.pathname === '/callback/ws/endpoint') {
        wsEndpointPaths.push(url.pathname)
        const body = JSON.parse(rawBody.toString('utf8')) as {
          AppID?: string
          AppSecret?: string
        }
        if (body.AppID !== validAppId || body.AppSecret !== validAppSecret) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 10014, msg: 'invalid credentials' }))
          return
        }
        const wsUrl = `${origin.replace(/^http:/, 'ws:')}/ws/feishu?device_id=dev1&service_id=42`
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              URL: wsUrl,
              ClientConfig: {
                ReconnectCount: 5,
                ReconnectInterval: 1,
                ReconnectNonce: 1,
                PingInterval: 60,
              },
            },
          }),
        )
        return
      }

      const resourceMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(
        url.pathname,
      )
      if (resourceMatch && req.method === 'GET') {
        if (req.headers.authorization !== 'Bearer t-feishu-mock-token') {
          res.writeHead(401)
          res.end('unauthorized')
          return
        }
        const msgId = decodeURIComponent(resourceMatch[1]!)
        const resKey = decodeURIComponent(resourceMatch[2]!)
        const resType = url.searchParams.get('type') ?? 'file'
        const found = resources.get(`${msgId}:${resKey}:${resType}`)
        if (!found) {
          res.writeHead(404)
          res.end('resource missing')
          return
        }
        res.writeHead(200, { 'content-type': found.contentType })
        res.end(Buffer.from(found.bytes))
        return
      }

      if (url.pathname === '/open-apis/im/v1/files' && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer t-feishu-mock-token') {
          res.writeHead(401)
          res.end('unauthorized')
          return
        }
        const contentType = req.headers['content-type'] ?? ''
        const form = await new Request('http://127.0.0.1/upload', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: new Uint8Array(rawBody),
        }).formData()
        const fileType = String(form.get('file_type') ?? 'stream')
        const fileName = String(form.get('file_name') ?? '')
        const uploaded = form.get('file') as File | null
        const bytes = uploaded ? new Uint8Array(await uploaded.arrayBuffer()) : new Uint8Array(0)
        const fileKey = `file_v3_${uploadedFiles.size + 1}`
        uploadedFiles.set(fileKey, {
          filename: fileName || uploaded?.name || 'artifact.bin',
          fileType,
          mimeType: uploaded?.type ?? 'application/octet-stream',
          bytes,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { file_key: fileKey } }))
        return
      }

      if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer t-feishu-mock-token') {
          res.writeHead(401)
          res.end('unauthorized')
          return
        }
        const body = JSON.parse(rawBody.toString('utf8')) as {
          receive_id: string
          msg_type: string
          content: string
        }
        sentMessages.push({
          receiveId: body.receive_id,
          msgType: body.msg_type,
          content: JSON.parse(body.content || '{}') as Record<string, unknown>,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { message_id: `om_out_${sentMessages.length}` },
          }),
        )
        return
      }

      res.writeHead(404)
      res.end('not found')
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })

  const wsLayer = attachRfc6455Server(server, (peer, onBinary) => {
    peers.add(peer)
    onBinary((bytes) => {
      try {
        const frame = decodePbbp2Frame(bytes)
        receivedFrames.push({ at: Date.now(), frame })
      } catch {}
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to bind feishu mock')
  origin = `http://127.0.0.1:${addr.port}`

  return {
    origin,
    wsEndpointPaths,
    validAppId,
    validAppSecret,
    sentMessages,
    uploadedFiles,
    receivedFrames,
    connectedCount: () => peers.size,
    registerResource(
      messageId: string,
      resourceKey: string,
      resourceType: 'image' | 'file',
      bytes: Uint8Array,
      contentType: string,
    ) {
      resources.set(`${messageId}:${resourceKey}:${resourceType}`, { bytes, contentType })
    },
    sendFrameToClients(frameBytes: Uint8Array) {
      for (const peer of peers) {
        peer.sendBinary(frameBytes)
      }
    },
    sendReceiveMessageEvent(input: {
      seqId: bigint
      messageId: string
      openId: string
      chatType?: 'p2p' | 'group'
      messageType: 'text' | 'post' | 'image' | 'file'
      content: Record<string, unknown>
      gzip?: boolean
    }) {
      const jsonText = JSON.stringify({
        schema: '2.0',
        header: {
          event_id: `ev_${input.messageId}`,
          event_type: 'im.message.receive_v1',
        },
        event: {
          sender: {
            sender_type: 'user',
            sender_id: { open_id: input.openId },
          },
          message: {
            message_id: input.messageId,
            chat_id: `oc_${input.openId}`,
            chat_type: input.chatType ?? 'p2p',
            message_type: input.messageType,
            content: JSON.stringify(input.content),
          },
        },
      })
      const rawBytes = new TextEncoder().encode(jsonText)
      const payload = input.gzip ? new Uint8Array(gzipSync(rawBytes)) : rawBytes
      const frame = encodePbbp2Frame({
        seqId: input.seqId,
        logId: input.seqId + 1000n,
        service: 42,
        method: PBBP2_METHOD_DATA,
        headers: [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: `ws_${input.messageId}` },
          { key: 'sum', value: '1' },
          { key: 'seq', value: '0' },
        ],
        ...(input.gzip ? { payloadEncoding: 'gzip' } : {}),
        payload,
      })
      for (const peer of peers) {
        peer.sendBinary(frame)
      }
    },
    async close() {
      wsLayer.closeAll()
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}

test('pbbp2 纯 TypeScript 二进制帧编解码支持 uint64 SeqID/LogID、控制帧与 gzip 压缩事件载荷', () => {
  const originalPayload = {
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1' },
    event: { message: { content: JSON.stringify({ text: '飞书长连接测试' }) } },
  }
  const compressed = new Uint8Array(
    gzipSync(Buffer.from(JSON.stringify(originalPayload), 'utf8')),
  )
  const encoded = encodePbbp2Frame({
    seqId: 9007199254740993n,
    logId: 18014398509481984n,
    service: 33554432,
    method: PBBP2_METHOD_DATA,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'msg_001' },
    ],
    payloadEncoding: 'gzip',
    payloadType: 'application/json',
    payload: compressed,
  })
  const decoded = decodePbbp2Frame(encoded)
  expect(decoded.seqId).toBe(9007199254740993n)
  expect(decoded.logId).toBe(18014398509481984n)
  expect(decoded.service).toBe(33554432)
  expect(decoded.method).toBe(PBBP2_METHOD_DATA)
  expect(getPbbp2Header(decoded.headers, 'type')).toBe('event')
  expect(getPbbp2Header(decoded.headers, 'message_id')).toBe('msg_001')
  expect(decodePbbp2PayloadJson(decoded)).toEqual(originalPayload)
})

test(
  'Telegram 长轮询端到端：getMe 校验、首条私聊自动配对与陌生人拦截、图片与文件入站、小红书无人值守远程自动降级、Artifact 投递与重复消息幂等去重',
  { timeout: 35_000 },
  async () => {
    const prevKeyless = process.env.AIDE_KEYLESS_SEARCH_URL
    const home = mkdtempSync(join(tmpdir(), 'aide-tg-e2e-'))
    const tg = await startMockTelegramServer()

    const webWorld = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/xiaohongshu/explore') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
          <html lang="zh-CN"><head><meta charset="utf-8"><title>小红书登录</title></head>
          <body>
            <div data-login-wall="true" role="dialog">
              <h2>扫码登录小红书</h2>
              <p>请先扫码登录以查看收藏笔记</p>
            </div>
          </body></html>`)
        return
      }
      if (url.pathname === '/keyless') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`
          <div class="result web-result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://trail.example/jiuxi-quiet')}">九溪十八涧清晨清静徒步路线</a>
            <a class="result__snippet">避开主干道，沿溪石板路人少安静，适合周末半日放空。</a>
          </div>
        `)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    webWorld.listen(0, '127.0.0.1')
    await once(webWorld, 'listening')
    const worldPort = (webWorld.address() as { port: number }).port
    const worldOrigin = `http://127.0.0.1:${worldPort}`
    process.env.AIDE_KEYLESS_SEARCH_URL = `${worldOrigin}/keyless`

    const db = openDatabase(home)
    db.prepare('UPDATE browser_sites SET url=? WHERE siteKey=?').run(
      `${worldOrigin}/xiaohongshu/explore`,
      'xiaohongshu',
    )

    const attachments = openAttachments(db, home)
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const browser = openBrowserPool(db, home, { allowLoopbackTest: true })
    const search = openSearch(home)
    const delegations = openDelegations(db)

    const chartSaved = await (async () => {
      async function* oneChunk() {
        yield new Uint8Array(TINY_PNG)
      }
      const res = await attachments.save(
        { name: '海拔示意图.png', type: 'image/png', bytes: TINY_PNG.byteLength },
        oneChunk(),
        () => true,
      )
      if (typeof res === 'string') throw Error(res)
      return res
    })()

    const model = await startScriptedSseModel(({ prompt, toolOutputs }) => {
      if (prompt.includes('去小红书看看周末徒步')) {
        if (toolOutputs.length === 0) {
          return {
            tool: 'browser',
            args: { action: 'open', url: `${worldOrigin}/xiaohongshu/explore` },
          }
        }
        if (toolOutputs.length === 1) {
          return {
            tool: 'web_search',
            args: { query: '杭州 九溪 清静 徒步' },
          }
        }
        if (toolOutputs.length === 2) {
          return {
            tool: 'create_artifact',
            args: {
              title: '周末徒步保底攻略.md',
              content:
                '# 周末徒步保底攻略\n\n## 推荐路线\n\n九溪十八涧清晨清静路线（https://trail.example/jiuxi-quiet）。',
              summary: '九溪十八涧清晨清静徒步保底方案',
            },
          }
        }
        const createdMatch = /artifact_id=([0-9a-f-]{36})/.exec(toolOutputs[2] ?? '')
        if (createdMatch) {
          const turnRow = db
            .prepare("SELECT id FROM turns WHERE sourceChannel='telegram' ORDER BY rowid DESC LIMIT 1")
            .get() as { id: string } | undefined
          if (turnRow) {
            artifacts.registerAttachment({
              attachmentId: chartSaved.id,
              title: '路线海拔图.png',
              turnId: turnRow.id,
            })
          }
        }
        return {
          answer: () =>
            '小红书登录态已过期，回电脑扫一次码即可恢复；我已自动改走公开搜索为你整理好九溪保底徒步攻略与海拔图。',
        }
      }

      if (prompt.includes('attachment_id=')) {
        if (toolOutputs.length === 0) {
          const idMatch = /attachment_id=([0-9a-f-]{36})/.exec(prompt)
          return {
            tool: 'file_read',
            args: { attachment_id: idMatch?.[1] ?? '' },
          }
        }
        return {
          answer: (outs) => `已读取你发来的装备清单：${outs[0]?.slice(0, 400) ?? ''}`,
        }
      }

      return { answer: () => '收到你的 Telegram 消息。' }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const chat = openChat(db, account.model, delegations, undefined, undefined, () => null, {
      home,
      attachments,
      picture: attachments.picture,
      artifacts,
      browser,
      search,
    })

    const channels = openChannels(db, home, chat, {
      attachments,
      artifacts,
      telegramPollTimeoutSeconds: 0,
      retryDelayMs: 50,
    })

    const app = new Hono()
    app.route('/api', accountRoutes(account))
    app.route('/api/private/channels', channelRoutes(channels))

    try {
      const setupRes = await app.request('http://127.0.0.1/api/setup', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-only-passphrase' }),
      })
      expect(setupRes.status).toBe(204)
      const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''

      const badTestRes = await app.request('http://127.0.0.1/api/private/channels/telegram/test', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
        body: JSON.stringify({ apiBase: tg.origin, botToken: 'wrong-token' }),
      })
      expect(badTestRes.status).toBe(403)

      const okTestRes = await app.request('http://127.0.0.1/api/private/channels/telegram/test', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
        body: JSON.stringify({ apiBase: tg.origin, botToken: tg.validToken }),
      })
      expect(okTestRes.status).toBe(200)
      expect(await okTestRes.json()).toMatchObject({
        ok: true,
        identity: '@aide_personal_bot',
      })

      const saveRes = await app.request('http://127.0.0.1/api/private/channels/telegram', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          enabled: true,
          apiBase: tg.origin,
          botToken: tg.validToken,
          allowedChatIds: [],
        }),
      })
      expect(saveRes.status).toBe(200)

      const overviewRes = await app.request('http://127.0.0.1/api/private/channels', {
        headers: { cookie },
      })
      const overviewRaw = await overviewRes.text()
      expect(overviewRaw).not.toContain(tg.validToken)
      const overviewParsed = JSON.parse(overviewRaw) as {
        pairingCode: string
        telegram: Record<string, unknown>
      }
      expect(overviewParsed.pairingCode).toMatch(/^\d{6}$/)
      expect(overviewParsed.telegram).toMatchObject({
        enabled: true,
        configured: true,
        botUsername: '@aide_personal_bot',
        autoPairPending: true,
      })

      const rotateRes = await app.request('http://127.0.0.1/api/private/channels/pairing-code', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
      })
      expect(rotateRes.status).toBe(200)
      const rotatedOverview = (await rotateRes.json()) as { pairingCode: string }
      expect(rotatedOverview.pairingCode).toMatch(/^\d{6}$/)
      expect(rotatedOverview.pairingCode).not.toBe(overviewParsed.pairingCode)
      const activeCode = rotatedOverview.pairingCode

      const secretMode = statSync(join(home, 'channels.secret')).mode & 0o777
      expect(secretMode).toBe(0o600)

      await expect
        .poll(() => channels.overview().telegram.state, { timeout: 5_000 })
        .toBe('online')

      tg.registerFile('photo_small', 'photos/small.jpg', new Uint8Array([1, 2, 3]), 'image/jpeg')
      tg.registerFile('photo_large', 'photos/trail-map.png', new Uint8Array(TINY_PNG), 'image/png')

      tg.pushMessage({
        message_id: 1,
        chat: { id: -500123, type: 'group' },
        from: { id: 99999, is_bot: false },
        text: `/pair ${activeCode} 群聊消息即使带配对码也不应触发绑定`,
      })

      tg.pushMessage({
        message_id: 2,
        chat: { id: 77777, type: 'private' },
        from: { id: 77777, is_bot: false },
        text: '未带配对码的陌生人私聊必须被拦截且不调用 chat.ask',
      })

      tg.pushMessage({
        message_id: 3,
        chat: { id: 77777, type: 'private' },
        from: { id: 77777, is_bot: false },
        text: `/pair ${overviewParsed.pairingCode} 已失效的旧配对码也必须被拦截`,
      })

      await new Promise((r) => setTimeout(r, 180))
      expect(channels.overview().telegram.allowedChatIds).toEqual([])
      expect(model.requests).toHaveLength(0)

      tg.pushMessage({
        message_id: 10,
        chat: { id: 88001, type: 'private' },
        from: { id: 88001, is_bot: false },
        caption: `/pair ${activeCode} 参考这张路线图，帮我去小红书看看周末徒步攻略`,
        photo: [
          { file_id: 'photo_small', width: 90, height: 90, file_size: 3 },
          { file_id: 'photo_large', width: 800, height: 600, file_size: TINY_PNG.byteLength },
        ],
      })

      await expect
        .poll(() => tg.sentMessages.length, { timeout: 15_000 })
        .toBe(1)
      await expect
        .poll(() => tg.sentDocuments.length, { timeout: 5_000 })
        .toBe(1)
      await expect
        .poll(() => tg.sentPhotos.length, { timeout: 5_000 })
        .toBe(1)

      expect(channels.overview().telegram.allowedChatIds).toEqual(['88001'])
      expect(channels.overview().telegram.autoPairPending).toBe(false)

      expect(model.requests[0]?.hasImage).toBe(true)
      expect(tg.sentMessages[0]).toMatchObject({
        chatId: '88001',
      })
      expect(tg.sentMessages[0]!.text).toContain('小红书登录态已过期')
      expect(tg.sentDocuments[0]!.filename).toContain('周末徒步保底攻略')
      expect(new TextDecoder().decode(tg.sentDocuments[0]!.bytes)).toContain(
        '九溪十八涧清晨清静路线',
      )
      expect(tg.sentPhotos[0]!.filename).toContain('路线海拔图')

      const xhsSite = browser.overview().sites.find((s) => s.siteKey === 'xiaohongshu')
      expect(xhsSite).toMatchObject({
        status: 'needs_login',
        pendingReminder: true,
      })

      const mainTurns = chat.timeline(MAIN_TOPIC_ID)
      expect(mainTurns).toHaveLength(1)
      expect(mainTurns[0]!.sourceChannel).toBe('telegram')
      expect(mainTurns[0]!.image?.mode).toBe('vision')

      const reqCountBeforeDupes = model.requests.length

      tg.pushMessage({
        message_id: 10,
        chat: { id: 88001, type: 'private' },
        from: { id: 88001, is_bot: false },
        text: '重复投递的同 message_id 消息',
      })
      tg.pushMessage({
        message_id: 20,
        chat: { id: 99999, type: 'private' },
        from: { id: 99999, is_bot: false },
        text: '陌生人的私聊消息必须被拒绝',
      })

      tg.registerFile(
        'doc_gear_csv',
        'documents/gear.csv',
        new TextEncoder().encode('装备,重量g\n登山杖,220\n冲锋衣,340\n'),
        'text/csv',
      )
      tg.pushMessage({
        message_id: 11,
        chat: { id: 88001, type: 'private' },
        from: { id: 88001, is_bot: false },
        caption: '帮我核对一下这份徒步装备表',
        document: {
          file_id: 'doc_gear_csv',
          file_name: '徒步装备清单.csv',
          mime_type: 'text/csv',
        },
      })

      await expect
        .poll(() => tg.sentMessages.length, { timeout: 10_000 })
        .toBe(2)

      expect(tg.sentMessages.every((m) => m.chatId === '88001')).toBe(true)
      expect(tg.sentMessages[1]!.text).toContain('登山杖')
      expect(model.requests.length).toBe(reqCountBeforeDupes + 2)

      const updatedTurns = chat.timeline(MAIN_TOPIC_ID)
      expect(updatedTurns).toHaveLength(2)
      expect(updatedTurns[1]!.sourceChannel).toBe('telegram')
      expect(updatedTurns[1]!.files).toHaveLength(1)
      expect(updatedTurns[1]!.files[0]!.name).toContain('徒步装备清单.csv')
    } finally {
      if (prevKeyless === undefined) delete process.env.AIDE_KEYLESS_SEARCH_URL
      else process.env.AIDE_KEYLESS_SEARCH_URL = prevKeyless
      await channels.shutdown()
      await browser.shutdown()
      await model.close()
      await tg.close()
      webWorld.closeAllConnections()
      webWorld.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  '飞书官方长连接端到端：鉴权与 WS 握手、ping/pong 控制帧、<1s 快速 ACK、重复帧幂等去重、自动配对、图片/文件下载、Artifact 回传、崩溃恢复与备份排除密钥',
  { timeout: 30_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-feishu-e2e-'))
    const backupDir = mkdtempSync(join(tmpdir(), 'aide-feishu-backup-'))
    const feishu = await startMockFeishuServer()
    const db = openDatabase(home)
    const attachments = openAttachments(db, home)
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const delegations = openDelegations(db)

    let holdSlowTurn: Promise<void> = Promise.resolve()
    let releaseSlowTurn!: () => void

    const model = await startScriptedSseModel(async ({ prompt, toolOutputs }) => {
      await holdSlowTurn
      if (prompt.includes('飞书周末方案')) {
        if (toolOutputs.length === 0) {
          return {
            tool: 'create_artifact',
            args: {
              title: '飞书周末露营清单.md',
              content: '# 飞书周末露营清单\n\n- 天幕与防潮垫\n- 手冲咖啡壶',
              summary: '周末露营装备与采购清单',
            },
          }
        }
        return {
          answer: () => '已为你生成《飞书周末露营清单.md》，请查收附件。',
        }
      }
      if (prompt.includes('attachment_id=')) {
        if (toolOutputs.length === 0) {
          const idMatch = /attachment_id=([0-9a-f-]{36})/.exec(prompt)
          return {
            tool: 'file_read',
            args: { attachment_id: idMatch?.[1] ?? '' },
          }
        }
        return {
          answer: (outs) => `飞书文件解析完毕：${outs[0]?.slice(0, 400) ?? ''}`,
        }
      }
      if (prompt.includes('崩溃前未执行完的飞书消息')) {
        return {
          answer: () => '服务重启后已自动恢复并处理这条飞书消息。',
        }
      }
      return {
        answer: () => '飞书附图已识别完毕。',
      }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const chat = openChat(db, account.model, delegations, undefined, undefined, () => null, {
      home,
      attachments,
      picture: attachments.picture,
      artifacts,
    })

    db.prepare(
      `INSERT INTO channel_inbox(id, channel, externalMessageId, senderId, chatId, payload, state, turnId, createdAt)
       VALUES(?, 'feishu', 'om_crash_recover_1', 'ou_owner_001', 'ou_owner_001', ?, 'running', NULL, ?)`,
    ).run(
      randomUUID(),
      JSON.stringify({ text: '崩溃前未执行完的飞书消息', media: [] }),
      Date.now() - 5_000,
    )

    const channels = openChannels(db, home, chat, {
      attachments,
      artifacts,
      retryDelayMs: 50,
    })

    const app = new Hono()
    app.route('/api', accountRoutes(account))
    app.route('/api/private/channels', channelRoutes(channels))

    try {
      const setupRes = await app.request('http://127.0.0.1/api/setup', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-only-passphrase' }),
      })
      expect(setupRes.status).toBe(204)
      const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''

      const saveRes = await app.request('http://127.0.0.1/api/private/channels/feishu', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          enabled: true,
          apiBase: feishu.origin,
          appId: feishu.validAppId,
          appSecret: feishu.validAppSecret,
          allowedOpenIds: [],
        }),
      })
      expect(saveRes.status).toBe(200)

      const overviewJson = await (
        await app.request('http://127.0.0.1/api/private/channels', { headers: { cookie } })
      ).text()
      expect(overviewJson).not.toContain(feishu.validAppSecret)
      expect(overviewJson).toContain(feishu.validAppId)
      const feishuPairingCode = (JSON.parse(overviewJson) as { pairingCode: string }).pairingCode
      expect(feishuPairingCode).toMatch(/^\d{6}$/)

      await channels.startup()

      await expect
        .poll(() => channels.overview().feishu.state, { timeout: 5_000 })
        .toBe('online')
      expect(feishu.connectedCount()).toBeGreaterThanOrEqual(1)
      expect(feishu.wsEndpointPaths).toContain('/callback/ws/endpoint')

      await expect
        .poll(
          () =>
            feishu.sentMessages.some((m) =>
              String(m.content.text ?? '').includes('服务重启后已自动恢复'),
            ),
          { timeout: 6_000 },
        )
        .toBe(true)

      feishu.sendReceiveMessageEvent({
        seqId: 99n,
        messageId: 'om_unpaired_intruder_0',
        openId: 'ou_unpaired_intruder',
        chatType: 'p2p',
        messageType: 'text',
        content: { text: '未带配对码的飞书陌生私聊必须被拦截' },
      })
      await new Promise((r) => setTimeout(r, 120))
      expect(channels.overview().feishu.allowedOpenIds).toEqual([])

      feishu.sendFrameToClients(
        encodePbbp2Frame({
          seqId: 77n,
          logId: 88n,
          service: 42,
          method: PBBP2_METHOD_CONTROL,
          headers: [{ key: 'type', value: 'ping' }],
        }),
      )
      await expect
        .poll(
          () =>
            feishu.receivedFrames.some(
              (item) =>
                item.frame.method === PBBP2_METHOD_CONTROL &&
                item.frame.seqId === 77n &&
                getPbbp2Header(item.frame.headers, 'type') === 'pong',
            ),
          { timeout: 3_000 },
        )
        .toBe(true)

      holdSlowTurn = new Promise<void>((resolve) => {
        releaseSlowTurn = resolve
      })

      const sentAt = Date.now()
      feishu.sendReceiveMessageEvent({
        seqId: 101n,
        messageId: 'om_feishu_001',
        openId: 'ou_owner_001',
        chatType: 'p2p',
        messageType: 'text',
        content: { text: `@_user_1 /pair ${feishuPairingCode} 请给我做一份飞书周末方案` },
        gzip: true,
      })

      await expect
        .poll(
          () =>
            feishu.receivedFrames.find(
              (item) => item.frame.method === PBBP2_METHOD_DATA && item.frame.seqId === 101n,
            ),
          { timeout: 1_000 },
        )
        .toBeTruthy()
      const ackEntry = feishu.receivedFrames.find(
        (item) => item.frame.method === PBBP2_METHOD_DATA && item.frame.seqId === 101n,
      )!
      expect(ackEntry.at - sentAt).toBeLessThan(1_000)
      expect(decodePbbp2PayloadJson(ackEntry.frame)).toEqual({ code: 200 })

      feishu.sendReceiveMessageEvent({
        seqId: 102n,
        messageId: 'om_feishu_001',
        openId: 'ou_owner_001',
        chatType: 'p2p',
        messageType: 'text',
        content: { text: '重推同 message_id 不应二次执行' },
        gzip: true,
      })

      feishu.sendReceiveMessageEvent({
        seqId: 103n,
        messageId: 'om_stranger_999',
        openId: 'ou_stranger_999',
        chatType: 'p2p',
        messageType: 'text',
        content: { text: '陌生飞书账号消息必须被拦截' },
      })

      releaseSlowTurn()
      holdSlowTurn = Promise.resolve()

      await expect
        .poll(
          () => feishu.sentMessages.filter((m) => m.msgType === 'file').length,
          { timeout: 10_000 },
        )
        .toBe(1)

      expect(channels.overview().feishu.allowedOpenIds).toEqual(['ou_owner_001'])
      expect(feishu.sentMessages.every((m) => m.receiveId === 'ou_owner_001')).toBe(true)

      const fileMsg = feishu.sentMessages.find((m) => m.msgType === 'file')!
      const uploadedArtifact = feishu.uploadedFiles.get(String(fileMsg.content.file_key))
      expect(uploadedArtifact).toBeTruthy()
      expect(uploadedArtifact!.filename).toContain('飞书周末露营清单')
      expect(new TextDecoder().decode(uploadedArtifact!.bytes)).toContain('手冲咖啡壶')

      feishu.registerResource(
        'om_feishu_img_2',
        'img_v3_002',
        'image',
        new Uint8Array(TINY_PNG),
        'image/png',
      )
      feishu.sendReceiveMessageEvent({
        seqId: 104n,
        messageId: 'om_feishu_img_2',
        openId: 'ou_owner_001',
        chatType: 'p2p',
        messageType: 'image',
        content: { image_key: 'img_v3_002' },
      })

      feishu.registerResource(
        'om_feishu_file_3',
        'file_v3_budget',
        'file',
        new TextEncoder().encode('项目,预算\n帐篷租赁,300\n'),
        'text/csv',
      )
      feishu.sendReceiveMessageEvent({
        seqId: 105n,
        messageId: 'om_feishu_file_3',
        openId: 'ou_owner_001',
        chatType: 'p2p',
        messageType: 'file',
        content: { file_key: 'file_v3_budget', file_name: '露营预算.csv' },
      })

      await expect
        .poll(
          () =>
            feishu.sentMessages.some((m) =>
              String(m.content.text ?? '').includes('帐篷租赁'),
            ),
          { timeout: 10_000 },
        )
        .toBe(true)

      const feishuTurns = chat.timeline(MAIN_TOPIC_ID)
      expect(feishuTurns.map((t) => t.sourceChannel)).toEqual([
        'feishu',
        'feishu',
        'feishu',
        'feishu',
      ])
      expect(feishuTurns[2]!.image?.mode).toBe('vision')
      expect(feishuTurns[3]!.files[0]!.name).toContain('露营预算.csv')

      const snapshotOut = join(backupDir, 'snap')
      const manifest = createBackup(db, home, snapshotOut)
      expect(existsSync(join(home, 'channels.secret'))).toBe(true)
      expect(existsSync(join(snapshotOut, 'channels.secret'))).toBe(false)
      expect(manifest.files.some((f) => f.path.includes('channels.secret'))).toBe(false)
      expect(manifest.excluded).toContain('channels.secret')
      const rawSecret = readFileSync(join(home, 'channels.secret'), 'utf8')
      expect(rawSecret).toContain(feishu.validAppSecret)
    } finally {
      releaseSlowTurn?.()
      await channels.shutdown()
      await model.close()
      await feishu.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
      rmSync(backupDir, { recursive: true, force: true })
    }
  },
)

test(
  '主动委托跨端推送与 session:main 串行 FIFO：周期委托新发现双端推送、NO_REPLY 严格 0 外发、免打扰安静时段延后投递与三端并发保序',
  { timeout: 30_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-proactive-push-'))
    const tg = await startMockTelegramServer()
    const feishu = await startMockFeishuServer()
    const clock = { now: Date.parse('2026-12-20T09:00:00+08:00') }

    const db = openDatabase(home)
    const attachments = openAttachments(db, home)
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const notifications = openNotifications(db)
    const delegations = openDelegations(db)
    const scheduler = openScheduler(db, { clock: () => clock.now })

    let patrolRunCount = 0
    const model = await startScriptedSseModel(({ prompt, toolOutputs }) => {
      if (prompt.includes('现在执行委托「周末演出盯盘」')) {
        if (toolOutputs.length === 0 && patrolRunCount === 0) {
          return {
            tool: 'create_artifact',
            args: {
              title: '本周演出速递.md',
              content: '# 本周演出速递\n\n周六晚大剧院交响乐加场开票。',
              summary: '周六晚交响乐加场开票',
            },
          }
        }
        patrolRunCount += 1
        if (patrolRunCount === 1) {
          return { answer: () => '发现周六交响乐新加场开票，已附上速递报告。' }
        }
        if (patrolRunCount === 2) {
          return { answer: () => 'NO_REPLY' }
        }
        return { answer: () => '深夜巡检发现周日室内弦乐四重奏余票释放。' }
      }
      return {
        answer: () => `顺序回答(${prompt.slice(-12)})`,
      }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const chat = openChat(db, account.model, delegations, undefined, undefined, () => null, {
      home,
      clock: () => clock.now,
      attachments,
      artifacts,
      notify: (input) => notifications.enqueue(input, clock.now),
      configureSchedule: (d, p) => scheduler.configure(d, p),
    })
    scheduler.register('agent', (d, at) => chat.runDelegation(d, at))

    const channels = openChannels(db, home, chat, {
      attachments,
      artifacts,
      notifications,
      clock: () => clock.now,
      telegramPollTimeoutSeconds: 0,
      retryDelayMs: 50,
    })

    try {
      const tgCfg = await channels.configureTelegram({
        enabled: true,
        apiBase: tg.origin,
        botToken: tg.validToken,
        allowedChatIds: ['88001'],
      })
      expect(tgCfg.status).toBe(200)

      const fsCfg = await channels.configureFeishu({
        enabled: true,
        apiBase: feishu.origin,
        appId: feishu.validAppId,
        appSecret: feishu.validAppSecret,
        allowedOpenIds: ['ou_owner_001'],
      })
      expect(fsCfg.status).toBe(200)

      const originTurn = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(
        originTurn,
        '盯紧周末音乐会开票',
        clock.now,
      )
      const sub = delegations.createScheduled(
        originTurn,
        {
          goal: '周末演出盯盘',
          source: '公开票务',
          budget: 0,
          deliverable: '发现新场次开票时汇总通知',
          acceptance: '无新变化时静默',
          stop: '取消时停止',
        },
        {
          purpose: 'agent',
          kind: 'fixed_interval',
          timezone: 'Asia/Shanghai',
          everyMs: 3_600_000,
          at: clock.now + 3_600_000,
          firstBehavior: 'notify',
        },
        clock.now,
      )!

      clock.now += 3_600_000 + 100
      await scheduler.tick()

      await expect.poll(() => tg.sentMessages.length, { timeout: 6_000 }).toBe(1)
      await expect.poll(() => tg.sentDocuments.length, { timeout: 6_000 }).toBe(1)
      await expect
        .poll(() => feishu.sentMessages.filter((m) => m.msgType === 'text').length, {
          timeout: 6_000,
        })
        .toBe(1)
      await expect
        .poll(() => feishu.sentMessages.filter((m) => m.msgType === 'file').length, {
          timeout: 6_000,
        })
        .toBe(1)

      expect(tg.sentMessages[0]!.text).toContain('周六交响乐新加场开票')
      expect(tg.sentDocuments[0]!.filename).toContain('本周演出速递')

      clock.now += 3_600_000 + 100
      await scheduler.tick()
      await new Promise((r) => setTimeout(r, 150))

      expect(tg.sentMessages).toHaveLength(1)
      expect(tg.sentDocuments).toHaveLength(1)
      expect(feishu.sentMessages).toHaveLength(2)

      clock.now = Date.parse('2026-12-20T23:30:00+08:00')
      await chat.runDelegation(sub.id, clock.now)
      await new Promise((r) => setTimeout(r, 120))
      expect(tg.sentMessages).toHaveLength(1)
      expect(feishu.sentMessages).toHaveLength(2)

      clock.now = Date.parse('2026-12-21T07:05:00+08:00')
      const flushed = await channels.flushDeferred(clock.now)
      expect(flushed).toBe(1)
      expect(tg.sentMessages).toHaveLength(2)
      expect(tg.sentMessages[1]!.text).toContain('弦乐四重奏')
      expect(feishu.sentMessages).toHaveLength(3)

      const webTurnId = randomUUID()
      expect(
        chat.ask({
          id: webTurnId,
          topic: MAIN_TOPIC_ID,
          question: '第一条来自桌面Web',
        }),
      ).toBe(202)
      channels.enqueueInbound('telegram', {
        externalMessageId: '88001:501',
        senderId: '88001',
        chatId: '88001',
        payload: { text: '第二条来自Telegram', media: [] },
      })
      channels.enqueueInbound('feishu', {
        externalMessageId: 'om_seq_502',
        senderId: 'ou_owner_001',
        chatId: 'ou_owner_001',
        payload: { text: '第三条来自飞书', media: [] },
      })

      await channels.waitForIdle()
      await expect
        .poll(() => chat.timeline(MAIN_TOPIC_ID).every((t) => t.state === 'done'), {
          timeout: 8_000,
        })
        .toBe(true)

      const chatOnly = chat
        .timeline(MAIN_TOPIC_ID)
        .filter((t) => t.kind === 'chat' && t.id !== originTurn)
      expect(chatOnly.map((t) => [t.sourceChannel, t.question])).toEqual([
        ['web', '第一条来自桌面Web'],
        ['telegram', '第二条来自Telegram'],
        ['feishu', '第三条来自飞书'],
      ])
      expect(tg.sentMessages).toHaveLength(3)
      expect(feishu.sentMessages.filter((m) => m.msgType === 'text')).toHaveLength(3)
    } finally {
      await channels.shutdown()
      await model.close()
      await tg.close()
      await feishu.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  '真实 Chromium 端到端 Web UI 闭环：在「设置 → 双向消息通道」配置测试飞书与 Telegram，手机端发消息实时在 Web 主对话呈现「来自飞书 / 来自 Telegram」徽标与产物预览',
  { timeout: 45_000 },
  async () => {
    const serverEntry = fileURLToPath(
      new URL('../apps/server/dist/main.js', import.meta.url),
    )
    const webIndex = fileURLToPath(
      new URL('../apps/web/dist/index.html', import.meta.url),
    )
    expect(existsSync(serverEntry)).toBe(true)
    expect(existsSync(webIndex)).toBe(true)

    const tg = await startMockTelegramServer()
    const feishu = await startMockFeishuServer()

    const model = await startScriptedSseModel(({ prompt, toolOutputs }) => {
      if (prompt.includes('Telegram手机端发来的周末攻略请求')) {
        if (toolOutputs.length === 0) {
          return {
            tool: 'create_artifact',
            args: {
              title: '手机跨端同步攻略.md',
              content:
                '# 手机跨端同步攻略\n\n## 行程亮点\n\n飞书与 Telegram 双向消息实时汇聚到桌面主对话。',
              summary: '手机与桌面主对话实时同步攻略',
            },
          }
        }
        return {
          answer: () => '已从 Telegram 收到你的请求，生成《手机跨端同步攻略.md》并同步到主对话。',
        }
      }
      return {
        answer: () => '已收到你在飞书手机端发来的消息，桌面主对话已同步记录。',
      }
    })

    const homeDir = mkdtempSync(join(tmpdir(), 'aide-live-ui-channels-'))
    writeFileSync(
      join(homeDir, 'model.secret'),
      JSON.stringify({
        base: `${model.origin}/v1`,
        model: 'sample',
        key: 'sk-test',
      }),
      { mode: 0o600 },
    )

    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        PORT: '0',
        AIDE_HOME: homeDir,
        AIDE_MODEL_BASE: `${model.origin}/v1`,
        AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const address = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()),
      once(child, 'exit').then(() => {
        throw Error('Aide server exited during startup')
      }),
    ])
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(address).not.toContain(':3765')

    const executablePath = resolveChromeBinary()
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    })

    try {
      const context = await browser.newContext({ viewport: { width: 1380, height: 900 } })
      const page = await context.newPage()
      await page.goto(address)

      await page.getByLabel('密码').fill('test-only-passphrase')
      await page.getByRole('button', { name: '创建账户' }).click()
      await page.getByLabel('助手名称').waitFor({ state: 'visible', timeout: 5_000 })

      await page.getByRole('button', { name: '双向消息通道' }).click()
      await page
        .getByRole('heading', { name: '双向消息通道（飞书 / Telegram）' })
        .waitFor({ state: 'visible', timeout: 5_000 })

      const feishuPanel = page.getByRole('form', { name: '飞书机器人配置' })
      await feishuPanel.getByLabel('飞书服务地址').fill(feishu.origin)
      await feishuPanel.getByLabel('飞书 App ID').fill(feishu.validAppId)
      await feishuPanel.getByLabel('飞书 App Secret').fill(feishu.validAppSecret)
      await feishuPanel.getByRole('button', { name: '测试飞书连接' }).click()
      await feishuPanel
        .getByText(`飞书应用鉴权验证成功（${feishu.validAppId}）`)
        .waitFor({ state: 'visible', timeout: 5_000 })
      await feishuPanel.getByRole('button', { name: '启用并保存飞书' }).click()

      await expect
        .poll(
          async () =>
            (await feishuPanel.getByLabel('飞书通道状态').textContent().catch(() => '')) ?? '',
          { timeout: 8_000 },
        )
        .toContain('长连接在线')

      const tgPanel = page.getByRole('form', { name: 'Telegram Bot 配置' })
      await tgPanel.getByLabel('Telegram 服务地址').fill(tg.origin)
      await tgPanel.getByLabel('Telegram Bot Token').fill(tg.validToken)
      await tgPanel.getByRole('button', { name: '测试 Telegram 连接' }).click()
      await tgPanel
        .getByText('Telegram 连通验证成功（@aide_personal_bot）')
        .waitFor({ state: 'visible', timeout: 5_000 })
      await tgPanel.getByRole('button', { name: '启用并保存 Telegram' }).click()

      await expect
        .poll(
          async () =>
            (await tgPanel.getByLabel('Telegram 通道状态').textContent().catch(() => '')) ?? '',
          { timeout: 8_000 },
        )
        .toContain('轮询在线 (@aide_personal_bot)')

      const initialUiCode = (await page.getByLabel('通道配对码').textContent())?.trim() ?? ''
      expect(initialUiCode).toMatch(/^\d{6}$/)
      await page.getByRole('button', { name: '刷新配对码' }).click()
      await expect
        .poll(
          async () => ((await page.getByLabel('通道配对码').textContent().catch(() => '')) ?? '').trim(),
          { timeout: 5_000 },
        )
        .not.toBe(initialUiCode)
      const uiPairingCode = ((await page.getByLabel('通道配对码').textContent()) ?? '').trim()
      expect(uiPairingCode).toMatch(/^\d{6}$/)

      await page.getByRole('button', { name: '主对话', exact: true }).click()

      feishu.sendReceiveMessageEvent({
        seqId: 501n,
        messageId: 'om_live_ui_1',
        openId: 'ou_live_owner',
        chatType: 'p2p',
        messageType: 'text',
        content: { text: `/pair ${uiPairingCode} 飞书手机端发来的实时问候` },
        gzip: true,
      })

      const feishuTurn = page
        .getByRole('article')
        .filter({ hasText: '飞书手机端发来的实时问候' })
      await feishuTurn.waitFor({ state: 'visible', timeout: 10_000 })
      await feishuTurn.getByText('来自飞书').waitFor({ state: 'visible', timeout: 5_000 })
      await feishuTurn
        .getByText('已收到你在飞书手机端发来的消息')
        .waitFor({ state: 'visible', timeout: 8_000 })

      tg.pushMessage({
        message_id: 801,
        chat: { id: 66001, type: 'private' },
        from: { id: 66001, is_bot: false },
        text: `/pair ${uiPairingCode} Telegram手机端发来的周末攻略请求`,
      })

      const tgTurn = page
        .getByRole('article')
        .filter({ hasText: 'Telegram手机端发来的周末攻略请求' })
      await tgTurn.waitFor({ state: 'visible', timeout: 10_000 })
      await tgTurn.getByText('来自 Telegram').waitFor({ state: 'visible', timeout: 5_000 })

      const artifactBtn = tgTurn.getByRole('button', {
        name: '打开产物 手机跨端同步攻略.md',
      })
      await artifactBtn.waitFor({ state: 'visible', timeout: 8_000 })
      await artifactBtn.click()

      const drawer = page.getByRole('complementary', { name: '产物预览' })
      await drawer.waitFor({ state: 'visible', timeout: 5_000 })
      await expect
        .poll(async () => (await drawer.textContent().catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('飞书与 Telegram 双向消息实时汇聚到桌面主对话')

      await expect
        .poll(() => tg.sentDocuments.length, { timeout: 6_000 })
        .toBe(1)
      expect(tg.sentDocuments[0]!.filename).toContain('手机跨端同步攻略')
    } finally {
      await browser.close().catch(() => {})
      if (child.exitCode === null && !child.signalCode) {
        child.kill()
        await once(child, 'exit').catch(() => {})
      }
      await model.close()
      await tg.close()
      await feishu.close()
      rmSync(homeDir, { recursive: true, force: true })
    }
  },
)

test('飞书 WS 节点获取默认请求 /callback/ws/endpoint（仅 HTTP 404 回退嵌套路径），且 IM 大附件流式直写磁盘并在超限时立即清理临时文件', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'aide-im-stream-'))
  const seenWsPaths: string[] = []
  let mode: 'primary' | 'nested-only' | 'primary-500' = 'primary'

  const stubServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    await readRawBody(req)

    if (url.pathname === '/callback/ws/endpoint') {
      seenWsPaths.push(url.pathname)
      if (mode === 'nested-only') {
        res.writeHead(404)
        res.end('not found')
        return
      }
      if (mode === 'primary-500') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 500, msg: 'upstream error' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { URL: 'wss://primary.feishu.test/ws' } }))
      return
    }

    if (url.pathname === '/open-apis/callback/ws/endpoint') {
      seenWsPaths.push(url.pathname)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { URL: 'wss://fallback.feishu.test/ws' } }))
      return
    }

    if (url.pathname.endsWith('/getFile')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { file_path: 'videos/sample.mp4' } }))
      return
    }

    if (url.pathname.startsWith('/file/bot') || url.pathname.includes('/resources/')) {
      const overflow = url.pathname.includes('overflow') || url.searchParams.get('type') === 'file'
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const chunk = Buffer.alloc(64 * 1024, 0x41)
      const count = overflow ? 20 : 4
      for (let i = 0; i < count; i++) {
        if (res.destroyed) break
        res.write(chunk)
      }
      res.end()
      return
    }

    res.writeHead(404)
    res.end()
  })

  stubServer.listen(0, '127.0.0.1')
  await once(stubServer, 'listening')
  const origin = `http://127.0.0.1:${(stubServer.address() as { port: number }).port}`

  try {
    const primary = await fetchFeishuWsEndpoint({
      apiBase: origin,
      appId: 'cli_1',
      appSecret: 'sec_1',
    })
    expect(primary.wsUrl).toBe('wss://primary.feishu.test/ws')
    expect(seenWsPaths).toEqual(['/callback/ws/endpoint'])

    seenWsPaths.length = 0
    mode = 'nested-only'
    const fallback = await fetchFeishuWsEndpoint({
      apiBase: origin,
      appId: 'cli_1',
      appSecret: 'sec_1',
    })
    expect(fallback.wsUrl).toBe('wss://fallback.feishu.test/ws')
    expect(seenWsPaths).toEqual(['/callback/ws/endpoint', '/open-apis/callback/ws/endpoint'])

    seenWsPaths.length = 0
    mode = 'primary-500'
    await expect(
      fetchFeishuWsEndpoint({
        apiBase: origin,
        appId: 'cli_1',
        appSecret: 'sec_1',
      }),
    ).rejects.toThrow()
    expect(seenWsPaths).toEqual(['/callback/ws/endpoint'])

    const okFeishu = await downloadFeishuResource({
      apiBase: origin,
      getToken: async () => 't-ok',
      messageId: 'om_1',
      resourceKey: 'img_1',
      resourceType: 'image',
      tempDir,
      maxBytes: 512 * 1024,
    })
    expect(okFeishu.bytes).toBe(256 * 1024)
    expect(existsSync(okFeishu.tempPath)).toBe(true)
    await okFeishu.cleanup()
    expect(existsSync(okFeishu.tempPath)).toBe(false)

    await expect(
      downloadFeishuResource({
        apiBase: origin,
        getToken: async () => 't-ok',
        messageId: 'om_2',
        resourceKey: 'big_1',
        resourceType: 'file',
        tempDir,
        maxBytes: 512 * 1024,
      }),
    ).rejects.toThrow(/超过 256 MiB 上限/)
    expect(readdirSync(tempDir)).toEqual([])

    const okTg = await downloadTelegramFile({
      apiBase: origin,
      botToken: '123:ABC',
      fileId: 'fid_1',
      tempDir,
      maxBytes: 512 * 1024,
    })
    expect(okTg.bytes).toBe(256 * 1024)
    expect(existsSync(okTg.tempPath)).toBe(true)
    await okTg.cleanup()
    expect(readdirSync(tempDir)).toEqual([])
  } finally {
    stubServer.closeAllConnections()
    stubServer.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('交互式长耗时 sandbox_exec 转入后台完成后，无 delegationId 也能将结果与 /outputs 产物主动推送到已配对的 Telegram 渠道', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-bg-im-push-'))
  const tg = await startMockTelegramServer()
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const account = openAccount(home, db)
  const artifacts = openArtifacts(db, home, { model: account.model, attachments })
  const delegations = openDelegations(db)
  const notifications = openNotifications(db)

  let deliverHook: (ev: MainDeliveryEvent) => void = () => {}
  const baseChat = openChat(db, account.model, delegations, undefined, undefined, undefined, {
    home,
    attachments,
    artifacts,
    onMainDelivery: (ev) => deliverHook(ev),
  })
  const chatWithHook = {
    ...baseChat,
    onMainDelivery: (fn: (ev: MainDeliveryEvent) => void | Promise<void>) => {
      deliverHook = (ev) => {
        void fn(ev)
      }
      return () => {
        deliverHook = () => {}
      }
    },
  }
  const channels = openChannels(db, home, chatWithHook, {
    attachments,
    artifacts,
    notifications,
    telegramPollTimeoutSeconds: 0,
    retryDelayMs: 50,
  })

  try {
    await channels.configureTelegram({
      apiBase: tg.origin,
      botToken: tg.validToken,
      allowedChatIds: ['778899'],
      enabled: true,
    })
    const { ref } = artifacts.createText({
      kind: 'data',
      title: '后台沙盒汇总.csv',
      content: 'item,count\nwidgets,128\n',
    })
    deliverHook({
      turnId: randomUUID(),
      question: '后台沙盒任务（python）',
      answer: '长耗时脚本执行完毕，已输出《后台沙盒汇总.csv》。',
      artifacts: [ref],
      backgroundJobId: 'bg-job-01',
      sourceChannel: 'telegram',
      at: Date.now(),
    })

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (tg.sentMessages.length === 0 || tg.sentDocuments.length === 0)) {
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(tg.sentMessages.length).toBeGreaterThanOrEqual(1)
    expect(tg.sentMessages[0]?.text).toContain('长耗时脚本执行完毕')
    expect(tg.sentDocuments.length).toBe(1)
    expect(tg.sentDocuments[0]?.filename).toContain('后台沙盒汇总')
  } finally {
    await channels.shutdown()
    db.close()
    await tg.close()
    rmSync(home, { recursive: true, force: true })
  }
})
