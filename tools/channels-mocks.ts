import { once } from 'node:events'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'
import { PBBP2_METHOD_DATA, decodePbbp2Frame, encodePbbp2Frame, type Pbbp2Frame } from '../apps/server/src/modules/channels/index.js'
import { type WsPeer, readRawBody, attachRfc6455Server } from './channels-fixture.js'

export async function startMockTelegramServer(validToken = '123456:TEST_BOT_TOKEN') {
  const updates: {
    update_id: number
    message?: Record<string, unknown>
  }[] = []
  const files = new Map<
    string,
    { filePath: string; bytes: Uint8Array; contentType: string }
  >()
  const sentMessages: {
    chatId: string
    text: string
    parseMode?: string
    entities?: Record<string, unknown>[]
  }[] = []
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
  let rejectRichCount = 0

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
          parse_mode?: string
          entities?: Record<string, unknown>[]
        }
        if (rejectRichCount > 0 && (body.parse_mode || (body.entities && body.entities.length > 0))) {
          rejectRichCount--
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }))
          return
        }
        sentMessages.push({
          chatId: String(body.chat_id),
          text: body.text,
          parseMode: body.parse_mode,
          entities: body.entities,
        })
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
    rejectNextRichMessages(count = 1) {
      rejectRichCount += count
    },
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

export async function startMockFeishuServer(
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
    rawBytes: number
  }[] = []
  let rejectRichCount = 0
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
        if (rejectRichCount > 0 && (body.msg_type === 'interactive' || body.msg_type === 'post')) {
          rejectRichCount--
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 230099, msg: 'card content invalid' }))
          return
        }
        sentMessages.push({
          receiveId: body.receive_id,
          msgType: body.msg_type,
          content: JSON.parse(body.content || '{}') as Record<string, unknown>,
          rawBytes: Buffer.byteLength(body.content || '', 'utf8'),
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
