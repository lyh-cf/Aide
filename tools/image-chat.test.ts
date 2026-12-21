import { expect, test } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import {
  IMAGE_EVICTION_BATCH,
  MAX_INLINE_IMAGES,
  MAX_INLINE_IMAGE_BYTES,
  archivedImageMarker,
  computeEvictedImageCount,
  openChat,
} from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { prepareImage, type Picture } from '../apps/server/src/modules/attachments/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-image-retry-'))
  const db = openDatabase(home)
  const recipient = { model: 'local', base: 'http://127.0.0.1:1/v1' }
  const set = (model: string) =>
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...recipient, model, key: 'test-only' }))
  set('local')
  const pending: { signal: AbortSignal; complete: (value: Picture | string) => void }[] = []
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, undefined, {
    picture: (_id, _mode, signal) => new Promise((complete) => { pending.push({ signal, complete }) }),
  })
  const input = { id: randomUUID(), question: '看一下', image: { id: randomUUID(), mode: 'vision' as const } }
  return { input, chat, db, pending, set, close() { db.close(); rmSync(home, { recursive: true, force: true }) } }
}

test('停止后立即重试，第一次迟到的清理不能覆盖第二次停止', async () => {
  const app = fixture()
  try {
    const { chat, input, pending } = app
    expect(chat.ask(input)).toBe(202)
    expect(chat.stop(input.id)).toBe(202)
    expect(chat.retry(input.id)).toBe(202)
    pending[0]!.complete('旧结果')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.stop(input.id)).toBe(202)
    expect(pending.map((item) => item.signal.aborted)).toEqual([true, true])
    pending[1]!.complete('迟到结果')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.get(input.id)).toMatchObject({ state: 'interrupted', stopped: true, answer: '' })
  } finally {
    app.close()
  }
})

test('重试时原件已删除，保留停止前的片段', async () => {
  const app = fixture()
  try {
    const { chat, input } = app
    app.db.prepare("INSERT INTO turns(id,question,answer,image,state) VALUES(?,?,?,?,'interrupted')")
      .run(input.id, input.question, '保留已读到的部分', JSON.stringify(input.image))
    expect(chat.retry(input.id)).toBe(202)
    app.pending[0]!.complete('图片已删除')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.get(input.id)).toMatchObject({ state: 'interrupted', answer: '保留已读到的部分' })
  } finally {
    app.close()
  }
})

test('切换模型不返回 412，附图轮次完整保留工具与记忆，无视觉模型自动回退本机识字', async () => {
  const requests: any[] = []
  let rejectVision = false
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const hasImageUrl = JSON.stringify(body.messages).includes('"image_url"')
    if (rejectVision && hasImageUrl) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unsupported content type: image_url is not supported by this model' } }))
      return
    }
    const toolMessages = body.messages.filter((m: any) => m.role === 'tool')
    const delta =
      toolMessages.length === 0
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_remember_1',
                type: 'function',
                function: {
                  name: 'remember',
                  arguments: JSON.stringify({
                    text: '用户喜欢深色图标风格',
                    quote: '记住我喜欢深色图标风格',
                    scope: 'global',
                  }),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: hasImageUrl ? '已看图并记下偏好' : '已回退识字并记下偏好：OCR-778899',
          }
    const finishReason = toolMessages.length === 0 ? 'tool_calls' : 'stop'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'aide-vision-tools-'))
  const db = openDatabase(home)
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ model: 'vision-v1', base, key: 'sk-test' }))
    const account = openAccount(home, db)
    const memory = openMemory(db)
    const existing = memory.consider({
      text: '用户常驻城市：杭州',
      quote: '我常驻杭州',
      source: 'user',
      scope: 'global',
    }).memory!
    const chat = openChat(db, account.model, openDelegations(db), memory, undefined, undefined, {
      picture: async (_id, mode) =>
        mode === 'text'
          ? { mode: 'text', text: '截图编号 OCR-778899', truncated: false }
          : { mode: 'vision', jpeg: TINY_PNG.toString('base64'), mimeType: 'image/png' },
    })

    writeFileSync(join(home, 'model.secret'), JSON.stringify({ model: 'vision-v2', base, key: 'sk-test' }))
    const turn1 = randomUUID()
    expect(
      chat.ask({
        id: turn1,
        question: '看看杭州这张图，并记住我喜欢深色图标风格',
        image: { id: randomUUID(), mode: 'vision', model: 'vision-v1', base },
      }),
    ).toBe(202)
    await expect.poll(() => chat.get(turn1)?.state, { timeout: 5000 }).toBe('done')
    expect(chat.get(turn1)?.answer).toBe('已看图并记下偏好')
    expect(requests[0].model).toBe('vision-v2')
    expect(requests[0].messages[0].content).toContain(existing.id)
    expect(requests[0].messages[0].content).toContain('用户常驻城市：杭州')
    expect((requests[0].tools ?? []).map((t: any) => t.function.name)).toContain('remember')
    expect(memory.list().some((m) => m.status === 'active' && m.text.includes('深色图标风格'))).toBe(true)

    writeFileSync(join(home, 'model.secret'), JSON.stringify({ model: 'text-only-v1', base, key: 'sk-test' }))
    rejectVision = true
    const beforeFallback = requests.length
    const turn2 = randomUUID()
    expect(
      chat.ask({
        id: turn2,
        question: '读一下这张图，记住我喜欢深色图标风格',
        image: { id: randomUUID(), mode: 'vision' },
      }),
    ).toBe(202)
    await expect.poll(() => chat.get(turn2)?.state, { timeout: 5000 }).toBe('done')
    expect(chat.get(turn2)?.answer).toContain('OCR-778899')
    const fallbackCalls = requests.slice(beforeFallback)
    expect(fallbackCalls[0].messages.some((m: any) => JSON.stringify(m).includes('image_url'))).toBe(true)
    const retried = fallbackCalls[1]
    expect(JSON.stringify(retried.messages)).not.toContain('image_url')
    expect(JSON.stringify(retried.messages)).toContain('OCR-778899')
    expect((retried.tools ?? []).map((t: any) => t.function.name)).toContain('remember')
    expect(account.model.failure()).toBeNull()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    server.close()
  }
})

test('多轮历史图片持续可见，超出 20 张或 16 MiB 时按 8 张阶梯批次淘汰保前缀稳定', async () => {
  expect(IMAGE_EVICTION_BATCH).toBe(8)
  expect(MAX_INLINE_IMAGES).toBe(20)
  expect(MAX_INLINE_IMAGE_BYTES).toBe(16 * 1024 * 1024)
  const nearTwoMib = Math.floor(1.8 * 1024 * 1024)
  expect(computeEvictedImageCount(Array.from({ length: 8 }, () => nearTwoMib))).toBe(0)
  expect(computeEvictedImageCount(Array.from({ length: 10 }, () => nearTwoMib))).toBe(8)
  expect(computeEvictedImageCount(Array.from({ length: 16 }, () => nearTwoMib))).toBe(8)
  expect(computeEvictedImageCount(Array.from({ length: 17 }, () => nearTwoMib))).toBe(16)

  const requests: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'aide-image-eviction-'))
  const db = openDatabase(home)
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ model: 'vision-model', base, key: 'sk-test' }))
    const payloads = new Map<string, string>()
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, undefined, {
      picture: async (id) => ({
        mode: 'vision',
        jpeg: payloads.get(id) ?? TINY_PNG.toString('base64'),
        mimeType: 'image/jpeg',
      }),
    })

    const imageIds: string[] = []
    async function sendTurn(question: string, imageId?: string) {
      const id = randomUUID()
      expect(
        chat.ask({
          id,
          question,
          ...(imageId ? { image: { id: imageId, mode: 'vision' } } : {}),
        }),
      ).toBe(202)
      await expect.poll(() => chat.get(id)?.state).toBe('done')
      return requests.at(-1)!
    }

    const firstImg = randomUUID()
    imageIds.push(firstImg)
    await sendTurn('第 1 张图是什么', firstImg)

    const followUp = await sendTurn('不重新附图继续追问细节')
    const priorUserMsg = followUp.messages[1]
    expect(Array.isArray(priorUserMsg.content)).toBe(true)
    expect(priorUserMsg.content[1].type).toBe('image_url')

    for (let i = 2; i <= 20; i++) {
      const imgId = randomUUID()
      imageIds.push(imgId)
      await sendTurn(`第 ${i} 张图`, imgId)
    }

    const after20 = await sendTurn('检查 20 张上限内全量保留')
    const countInline = (msgs: any[]) =>
      msgs.slice(1, -1).filter((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c: any) => c.type === 'image_url')).length
    const countArchived = (msgs: any[]) =>
      msgs.slice(1, -1).filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[历史图片已归档:')).length

    expect(countInline(after20.messages)).toBe(20)
    expect(countArchived(after20.messages)).toBe(0)

    const img21 = randomUUID()
    imageIds.push(img21)
    await sendTurn('第 21 张图', img21)

    const after21 = await sendTurn('第 21 张后触发首批 8 张淘汰')
    expect(countArchived(after21.messages)).toBe(8)
    expect(countInline(after21.messages)).toBe(13)
    for (let k = 0; k < 8; k++) {
      expect(JSON.stringify(after21.messages)).toContain(archivedImageMarker(imageIds[k]!))
    }
    const prefixAt21 = JSON.stringify(after21.messages.slice(1, 1 + 16))

    for (let i = 22; i <= 28; i++) {
      const imgId = randomUUID()
      imageIds.push(imgId)
      await sendTurn(`第 ${i} 张图`, imgId)
    }
    const after28 = await sendTurn('第 28 张时淘汰数仍固定为 8')
    expect(countArchived(after28.messages)).toBe(8)
    expect(countInline(after28.messages)).toBe(20)
    expect(JSON.stringify(after28.messages.slice(1, 1 + 16))).toBe(prefixAt21)

    const img29 = randomUUID()
    imageIds.push(img29)
    await sendTurn('第 29 张图', img29)
    const after29 = await sendTurn('第 29 张后阶梯推进到 16 张淘汰')
    expect(countArchived(after29.messages)).toBe(16)
    expect(countInline(after29.messages)).toBe(13)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    server.close()
  }
})

test('非 darwin 平台对合法 PNG/JPEG/WebP 直接返回视觉载荷而不崩溃', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aide-nondarwin-'))
  const filePath = join(dir, 'tiny.png')
  writeFileSync(filePath, TINY_PNG)
  const handle = await open(filePath, 'r')
  try {
    const file = {
      id: randomUUID(),
      name: 'tiny.png',
      type: 'image/png' as const,
      bytes: TINY_PNG.length,
      digest: createHash('sha256').update(TINY_PNG).digest('hex'),
      created: Date.now(),
    }
    const vision = await prepareImage(handle, file, 'vision', new AbortController().signal, { platform: 'linux' })
    expect(vision).toEqual({
      mode: 'vision',
      jpeg: TINY_PNG.toString('base64'),
      mimeType: 'image/png',
    })
  } finally {
    await handle.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
