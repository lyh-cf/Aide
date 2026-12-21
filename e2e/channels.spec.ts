import { test, expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { join } from 'node:path'
import { start, setup } from './fixture.js'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const chunk of req) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(parts)
}

function writeVarint(out: number[], raw: bigint): void {
  let val = BigInt.asUintN(64, raw)
  while (val >= 0x80n) {
    out.push(Number(val & 0x7fn) | 0x80)
    val >>= 7n
  }
  out.push(Number(val))
}

function encodeSimplePbbp2Event(seqId: bigint, payloadJson: string): Uint8Array {
  const enc = new TextEncoder()
  const out: number[] = []
  const writeBytes = (field: number, bytes: Uint8Array) => {
    writeVarint(out, BigInt((field << 3) | 2))
    writeVarint(out, BigInt(bytes.byteLength))
    for (const b of bytes) out.push(b)
  }
  const writeHeader = (k: string, v: string) => {
    const h: number[] = []
    const kb = enc.encode(k)
    const vb = enc.encode(v)
    writeVarint(h, 0x0an)
    writeVarint(h, BigInt(kb.byteLength))
    for (const b of kb) h.push(b)
    writeVarint(h, 0x12n)
    writeVarint(h, BigInt(vb.byteLength))
    for (const b of vb) h.push(b)
    writeBytes(5, Uint8Array.from(h))
  }
  writeVarint(out, 0x08n)
  writeVarint(out, seqId)
  writeVarint(out, 0x10n)
  writeVarint(out, seqId + 10n)
  writeVarint(out, 0x18n)
  writeVarint(out, 42n)
  writeVarint(out, 0x20n)
  writeVarint(out, 1n)
  writeHeader('type', 'event')
  writeHeader('sum', '1')
  writeHeader('seq', '0')
  writeBytes(8, enc.encode(payloadJson))
  return Uint8Array.from(out)
}

function wrapWsBinary(payload: Uint8Array): Buffer {
  const len = payload.byteLength
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([0x82, len])
  } else {
    header = Buffer.alloc(4)
    header[0] = 0x82
    header[1] = 126
    header.writeUInt16BE(len, 2)
  }
  return Buffer.concat([header, Buffer.from(payload)])
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('listen failed')
  return `http://127.0.0.1:${addr.port}`
}

test('设置页配置飞书长连接与 Telegram 长轮询后，手机端发消息实时在主对话显示渠道徽标与产物', async ({
  page,
}) => {
  const tgUpdates: { update_id: number; message: Record<string, unknown> }[] = []
  const tgReplies: string[] = []
  const feishuSockets = new Set<Duplex>()
  const feishuReplies: string[] = []

  const modelServer = createServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8')
    const input = JSON.parse(raw || '{}')
    if (!input.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages = (input.messages ?? []) as { role: string; content: unknown }[]
    const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
    const prompt = String(lastUserIdx >= 0 ? messages[lastUserIdx]?.content ?? '' : '')
    const hasTool =
      lastUserIdx >= 0 && messages.slice(lastUserIdx + 1).some((m) => m.role === 'tool')
    const shouldArtifact = prompt.includes('生成出行清单产物') && !hasTool
    const delta = shouldArtifact
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_art_1',
              type: 'function',
              function: {
                name: 'create_artifact',
                arguments: JSON.stringify({
                  title: '跨端出行清单.md',
                  content: '# 跨端出行清单\n\n身份证、充电宝、雨伞。',
                  summary: '随身三件套清单',
                }),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: prompt.includes('飞书')
            ? '飞书消息已同步至主对话。'
            : 'Telegram 清单已生成并投递。',
        }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: shouldArtifact ? 'tool_calls' : 'stop' }],
      })}\n\ndata: [DONE]\n\n`,
    )
  })

  const tgServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const raw = await readBody(req)
    if (url.pathname.endsWith('/getMe')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          result: { id: 1001, is_bot: true, username: 'aide_e2e_bot' },
        }),
      )
      return
    }
    if (url.pathname.endsWith('/getUpdates')) {
      const body = raw.byteLength ? JSON.parse(raw.toString('utf8')) : {}
      const offset = typeof body.offset === 'number' ? body.offset : 0
      const batch = tgUpdates.filter((u) => u.update_id >= offset)
      if (!batch.length) await new Promise((r) => setTimeout(r, 40))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          result: tgUpdates.filter((u) => u.update_id >= offset),
        }),
      )
      return
    }
    if (url.pathname.endsWith('/sendMessage')) {
      const body = JSON.parse(raw.toString('utf8')) as { text: string }
      tgReplies.push(body.text)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { message_id: tgReplies.length } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, result: { message_id: 99 } }))
  })

  let feishuOrigin = ''
  const feishuServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const raw = await readBody(req)
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, tenant_access_token: 't-e2e', expire: 7200 }))
      return
    }
    if (url.pathname === '/callback/ws/endpoint') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            URL: `${feishuOrigin.replace(/^http:/, 'ws:')}/ws?service_id=42`,
            ClientConfig: { PingInterval: 60, ReconnectInterval: 1 },
          },
        }),
      )
      return
    }
    if (url.pathname === '/open-apis/im/v1/files') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { file_key: 'file_e2e_1' } }))
      return
    }
    if (url.pathname === '/open-apis/im/v1/messages') {
      const body = JSON.parse(raw.toString('utf8')) as { content: string }
      feishuReplies.push(body.content)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { message_id: 'om_reply' } }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  feishuServer.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1')
      .update(key + WS_MAGIC)
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    feishuSockets.add(socket)
    socket.on('close', () => feishuSockets.delete(socket))
  })

  const modelOrigin = await listen(modelServer)
  const tgOrigin = await listen(tgServer)
  feishuOrigin = await listen(feishuServer)

  const appServer = await start('0', {
    AIDE_MODEL_BASE: `${modelOrigin}/v1`,
    AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS: '0',
  })
  writeFileSync(
    join(appServer.dir, 'model.secret'),
    JSON.stringify({ base: `${modelOrigin}/v1`, model: 'sample', key: 'sk-test' }),
    { mode: 0o600 },
  )

  try {
    await setup(page, appServer.address)
    await page.getByRole('button', { exact: true, name: '双向消息通道' }).click()

    const fsForm = page.getByRole('form', { exact: true, name: '飞书机器人配置' })
    await fsForm.getByLabel('飞书服务地址', { exact: true }).fill(feishuOrigin)
    await fsForm.getByLabel('飞书 App ID', { exact: true }).fill('cli_e2e_01')
    await fsForm.getByLabel('飞书 App Secret', { exact: true }).fill('sec_e2e_01')
    await fsForm.getByRole('button', { exact: true, name: '启用并保存飞书' }).click()
    await expect(fsForm.getByLabel('飞书通道状态', { exact: true })).toContainText('长连接在线')

    const tgForm = page.getByRole('form', { exact: true, name: 'Telegram Bot 配置' })
    await tgForm.getByLabel('Telegram 服务地址', { exact: true }).fill(tgOrigin)
    await tgForm.getByLabel('Telegram Bot Token', { exact: true }).fill('999:E2E_TOKEN')
    await tgForm.getByRole('button', { exact: true, name: '启用并保存 Telegram' }).click()
    await expect(tgForm.getByLabel('Telegram 通道状态', { exact: true })).toContainText('轮询在线 (@aide_e2e_bot)')

    const pairingCode = ((await page.getByLabel('通道配对码', { exact: true }).textContent()) ?? '').trim()
    expect(pairingCode).toMatch(/^\d{6}$/)

    await page.getByRole('button', { name: '主对话', exact: true }).click()

    for (const sock of feishuSockets) {
      sock.write(
        wrapWsBinary(
          encodeSimplePbbp2Event(
            1n,
            JSON.stringify({
              schema: '2.0',
              header: { event_type: 'im.message.receive_v1' },
              event: {
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_e2e_user' } },
                message: {
                  message_id: 'om_e2e_1',
                  chat_type: 'p2p',
                  message_type: 'text',
                  content: JSON.stringify({ text: `/pair ${pairingCode} 飞书端即时同步测试` }),
                },
              },
            }),
          ),
        ),
      )
    }

    const fsArticle = page.getByRole('article').filter({ hasText: '飞书端即时同步测试' })
    await expect(fsArticle).toBeVisible()
    await expect(fsArticle.getByText('来自飞书')).toBeVisible()

    tgUpdates.push({
      update_id: 500,
      message: {
        message_id: 71,
        chat: { id: 123001, type: 'private' },
        from: { id: 123001, is_bot: false },
        text: `/pair ${pairingCode} 请生成出行清单产物`,
      },
    })

    const tgArticle = page.getByRole('article').filter({ hasText: '请生成出行清单产物' })
    await expect(tgArticle).toBeVisible()
    await expect(tgArticle.getByText('来自 Telegram')).toBeVisible()
    await expect(
      tgArticle.getByRole('button', { exact: true, name: '打开产物 跨端出行清单.md' }),
    ).toBeVisible()
  } finally {
    await appServer.stop()
    for (const s of feishuSockets) s.destroy()
    feishuServer.closeAllConnections()
    feishuServer.close()
    tgServer.closeAllConnections()
    tgServer.close()
    modelServer.closeAllConnections()
    modelServer.close()
  }
})
