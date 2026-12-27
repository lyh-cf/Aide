import { expect, test } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { converse } from '../apps/server/src/adapters/pi/index.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import {
  archivedImageMarker,
  openChat,
} from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import {
  prepareImage,
  prepareVisionImageInput,
  openAttachments,
  type Picture,
} from '../apps/server/src/modules/attachments/index.js'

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
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    picture: (_id, _mode, signal) =>
      new Promise((complete) => {
        pending.push({ signal, complete })
      }),
  })
  const input = { id: randomUUID(), question: '看一下', image: { id: randomUUID(), mode: 'vision' as const } }
  return {
    input,
    chat,
    db,
    pending,
    set,
    close() {
      db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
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
    app.db
      .prepare("INSERT INTO turns(id,question,answer,image,state) VALUES(?,?,?,?,'interrupted')")
      .run(input.id, input.question, '保留已读到的部分', JSON.stringify(input.image))
    expect(chat.retry(input.id)).toBe(202)
    app.pending[0]!.complete('图片已删除')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.get(input.id)).toMatchObject({ state: 'interrupted', answer: '保留已读到的部分' })
  } finally {
    app.close()
  }
})

test('附图重试在读图失败后仍保留 partial，读图成功才清除上一代片段', async () => {
  const app = fixture()
  try {
    const { chat, input, db, pending } = app
    const partial = '图中显示了一半'
    db.prepare("INSERT INTO turns(id,question,image,state) VALUES(?,?,?,'interrupted')")
      .run(input.id, input.question, JSON.stringify(input.image))
    db.prepare('INSERT INTO turn_output(turn_id,partial) VALUES(?,?)').run(input.id, partial)
    expect(chat.retry(input.id)).toBe(202)
    expect.soft(chat.get(input.id)).toMatchObject({ state: 'writing', generation: 1, partial })
    pending[0]!.complete('图片已删除')
    await expect.poll(() => chat.get(input.id)?.state).toBe('interrupted')
    expect(chat.get(input.id)).toMatchObject({ answer: '', partial, failure: { message: '图片已删除' } })
    expect(chat.retry(input.id)).toBe(202)
    pending[1]!.complete({ mode: 'text', text: '已恢复', truncated: false })
    await expect.poll(() => chat.get(input.id)?.state).toBe('interrupted')
    expect(chat.get(input.id)).toMatchObject({ generation: 2, partial: null })
  } finally {
    app.close()
  }
})

test('切换模型不返回 412，附图轮次完整保留工具与记忆，无视觉模型自动回退本机识字', { timeout: 25000 }, async () => {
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
      res.end(
        JSON.stringify({ error: { message: 'Unsupported content type: image_url is not supported by this model' } }),
      )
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
            content: hasImageUrl
              ? '已看图并记下偏好'
              : JSON.stringify(body.messages).includes('778899')
                ? '识别出编号 778899'
                : '未识别',
          }
    const finishReason = toolMessages.length === 0 ? 'tool_calls' : 'stop'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`,
    )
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
    const attachments = openAttachments(db, home)
    const path = join(home, 'ocr.png')
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=white:s=950x200',
      '-vf',
      'drawtext=text=Sample 778899:fontsize=80:x=40:y=40:fontcolor=black',
      '-frames:v',
      '1',
      path,
    ])
    const image = await attachments.saveFromPath(path, 'ocr.png')
    if (!image) throw Error('缺少图片')
    const chat = openChat(db, account.model, openDelegations(db), memory, undefined, {
      attachments,
      picture: attachments.picture,
    })

    writeFileSync(join(home, 'model.secret'), JSON.stringify({ model: 'vision-v2', base, key: 'sk-test' }))
    const turn1 = randomUUID()
    expect(
      chat.ask({
        id: turn1,
        question: '看看杭州这张图，并记住我喜欢深色图标风格',
        image: { id: image.id, mode: 'vision', model: 'vision-v1', base },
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
        image: { id: image.id, mode: 'vision' },
      }),
    ).toBe(202)
    await expect.poll(() => chat.get(turn2)?.state, { timeout: 18000 }).toBe('done')
    expect(chat.get(turn2)?.answer).toContain('778899')
    const fallbackCalls = requests.slice(beforeFallback)
    expect(fallbackCalls[0].messages.some((m: any) => JSON.stringify(m).includes('image_url'))).toBe(true)
    const retried = fallbackCalls[1]
    expect(JSON.stringify(retried.messages)).not.toContain('image_url')
    expect(JSON.stringify(retried.messages)).toContain('778899')
    expect(JSON.stringify(retried.messages)).toContain('[图片本地识字回退]')
    expect((retried.tools ?? []).map((t: any) => t.function.name)).toContain('remember')
    const cutoff = requests.length
    const again = await chat.askAndWait({ id: randomUUID(), question: '再读一次', image: { id: image.id, mode: 'vision' } })
    expect(again.turn?.answer).toContain('778899')
    expect(JSON.stringify(requests.slice(cutoff))).not.toContain('image_url')
    expect(account.model.failure()).toBeNull()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    server.close()
  }
})

test('仅最新三个媒体轮次持续可见，历史媒体归档标记持久且前缀稳定', async () => {
  const requests: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    )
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
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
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

    const after20 = await sendTurn('检查最新三张')
    const countInline = (msgs: any[]) =>
      msgs
        .slice(1, -1)
        .filter(
          (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c: any) => c.type === 'image_url'),
        ).length
    const countArchived = (msgs: any[]) =>
      msgs
        .slice(1, -1)
        .filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[历史媒体已归档:'))
        .length

    expect(countInline(after20.messages)).toBe(3)
    expect(countArchived(after20.messages)).toBe(17)

    const img21 = randomUUID()
    imageIds.push(img21)
    await sendTurn('第 21 张图', img21)

    const after21 = await sendTurn('第 21 张后检查归档')
    expect(countArchived(after21.messages)).toBe(18)
    expect(countInline(after21.messages)).toBe(3)
    for (let k = 0; k < 8; k++) {
      expect(JSON.stringify(after21.messages)).toContain(archivedImageMarker(imageIds[k]!))
    }
    const prefixAt21 = JSON.stringify(after21.messages.slice(1, 1 + 16))

    for (let i = 22; i <= 28; i++) {
      const imgId = randomUUID()
      imageIds.push(imgId)
      await sendTurn(`第 ${i} 张图`, imgId)
    }
    const after28 = await sendTurn('第 28 张检查归档')
    expect(countArchived(after28.messages)).toBe(25)
    expect(countInline(after28.messages)).toBe(3)
    expect(JSON.stringify(after28.messages.slice(1, 1 + 16))).toBe(prefixAt21)

    const img29 = randomUUID()
    imageIds.push(img29)
    await sendTurn('第 29 张图', img29)
    const after29 = await sendTurn('第 29 张后检查持久化')
    expect(countArchived(after29.messages)).toBe(26)
    expect(countInline(after29.messages)).toBe(3)
    const ids = db.prepare('SELECT retired_media_ids FROM chat_topics WHERE id=1').pluck().get() as string
    const archived = db.prepare("SELECT id || ':' || json_extract(image,'$.id') FROM turns WHERE image IS NOT NULL ORDER BY rowid LIMIT 26").pluck().all()
    expect(JSON.parse(ids)).toEqual(archived)
    await sendTurn('重新发送最早一张', imageIds[0]!)
    const again = await sendTurn('同图重新进入视觉窗口')
    expect(countInline(again.messages)).toBe(3)
    expect(countArchived(again.messages)).toBe(27)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    server.close()
  }
})

test.each([400, 415, 422])('网关 %i 拒绝工具图片时仅重试该次生成，写操作只执行一次', async (status) => {
  const calls: { role: string; content: unknown; tool_call_id?: string }[][] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { messages } = JSON.parse(raw)
    calls.push(messages)
    const first = !messages.some((m: { role: string }) => m.role === 'tool')
    if (!first && raw.includes('image_url')) {
      res.writeHead(status, { 'content-type': 'application/json' })
      const message = status === 422 ? 'This model only accepts text' : 'unsupported image content blocks'
      res.end(JSON.stringify({ error: { message } }))
      return
    }
    const delta = first
      ? {
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'save_1', type: 'function', function: { name: 'save', arguments: '{}' } }],
        }
      : { role: 'assistant', content: 'ok' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const home = mkdtempSync(join(tmpdir(), 'aide-step-'))
  const path = join(home, 'effect')
  const image = { data: TINY_PNG.toString('base64'), mimeType: 'image/png' as const }
  const port = (server.address() as { port: number }).port
  try {
    const answer = await converse({
      config: { base: `http://127.0.0.1:${port}/v1`, key: 'local', model: 'fixture' },
      prompt: '执行一次',
      history: [{ role: 'user', content: '历史', image }],
      image,
      system: 'test',
      onTool() {},
      onText() {},
      signal: AbortSignal.timeout(5000),
      tools: [
        {
          name: 'save',
          label: '写入',
          parameters: { type: 'object', properties: {} },
          description: '生成图片',
          async execute() {
            writeFileSync(path, 'saved', { flag: 'wx' })
            return { text: 'output-id', image }
          },
        },
      ],
      downgradeImagePart: async (part) => (part.data === image.data ? 'OCR-247' : 'unexpected'),
    })
    expect(answer).toBe('ok')
    expect(calls).toHaveLength(3)
    expect(JSON.stringify(calls[1])).toContain('image_url')
    const retry = JSON.stringify(calls[2])
    expect(retry).not.toContain('image_url')
    expect(retry.match(/图片本地识字回退/g)).toHaveLength(3)
    expect(retry).toContain('OCR-247')
    expect(calls[2]?.filter((m) => m.role === 'tool')).toMatchObject([{ tool_call_id: 'save_1' }])
    expect(retry).toContain('output-id')
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each([
  ['invalid temperature', 1],
  ['unsupported image content blocks', 2],
] as const)('网关持续拒绝 %s 时不误重试、不重复降级', async (message, expected) => {
  let requests = 0
  let ocr = 0
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    requests++
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const port = (server.address() as { port: number }).port
    await expect(
      converse({
        config: { base: `http://127.0.0.1:${port}/v1`, key: 'local', model: 'fixture' },
        prompt: '读取图像',
        system: 'test',
        history: [],
        tools: [],
        signal: AbortSignal.timeout(5000),
        image: { data: TINY_PNG.toString('base64'), mimeType: 'image/png' },
        onTool() {},
        onText() {},
        async downgradeImagePart() {
          ocr++
          return '一张图片'
        },
      }),
    ).rejects.toThrow(expected === 2 ? /模型拒绝/ : /invalid temperature/)
    expect(requests).toBe(expected)
    expect(ocr).toBe(expected - 1)
  } finally {
    server.close()
  }
})

test.skipIf(process.platform !== 'darwin')('本机识字使用新版缓存，忽略旧版缺列文本', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'aide-ocr-cache-'))
  try {
    const path = join(cacheDir, 'table.png')
    const digest = createHash('sha256').update(TINY_PNG).digest('hex')
    const file = {
      id: randomUUID(), name: 'table.png', type: 'image/png' as const, bytes: TINY_PNG.length,
      digest, created: Date.now(), inLibrary: false, title: '', note: '',
    }
    writeFileSync(path, TINY_PNG)
    writeFileSync(join(cacheDir, `${digest}-text.txt`), '410957')
    writeFileSync(join(cacheDir, `${digest}-text-v2.txt`), 'PARK\t410957')
    expect(await prepareImage(path, file, 'text', AbortSignal.timeout(5000), { cacheDir }))
      .toEqual({ mode: 'text', text: 'PARK\t410957', truncated: false })
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('107 MiB BMP 直接从磁盘缩放，Node RSS 增量小于 30 MiB，ffmpeg 路径也生成 JPEG', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-large-bmp-'))
  const db = openDatabase(home)
  const store = openAttachments(db, home)
  try {
    const bytes = 5400 * 5200 * 4 + 54
    const header = Buffer.alloc(54)
    header.write('BM')
    for (const [offset, n] of [
      [2, bytes],
      [10, 54],
      [14, 40],
      [18, 5400],
      [22, -5200],
      [34, bytes - 54],
    ] as const)
      header.writeInt32LE(n, offset)
    header.writeUInt16LE(1, 26)
    header.writeUInt16LE(32, 28)
    async function* bmp() {
      yield header
      const stripe = Buffer.alloc(5400 * 4 * 100, Buffer.from([20, 160, 30, 255]))
      for (let i = 0; i < 52; i++) yield stripe
    }
    const uploaded = await store.upload({ name: 'large.bmp', bytes, type: 'image/bmp', body: bmp() })
    if (!uploaded.ok) throw Error(uploaded.error)
    const file = uploaded.attachment
    expect(file.bytes).toBeGreaterThan(105 * 1024 * 1024)
    const baseline = process.memoryUsage.rss()
    let peak = baseline
    const sample = () => {
      peak = Math.max(peak, process.memoryUsage.rss())
    }
    const timer = setInterval(sample, 5)
    const vision = await prepareVisionImageInput(store, file.id).finally(() => {
      sample()
      clearInterval(timer)
    })
    const delta = (peak - baseline) / 1048576
    console.info(`107 MiB BMP, Node RSS +${delta.toFixed(2)} MiB`)
    expect(delta).toBeLessThan(30)
    expect(vision.dataUrl).toMatch(/^data:image\/jpeg;base64,\/9j/)
    const path = store.verifiedPath(file.id)!.path
    const forged = { ...file, digest: '1'.repeat(64) }
    const result = await prepareImage(path, forged, 'vision', AbortSignal.timeout(15000), { cacheDir: home })
    expect(typeof result).toBe('string')
    expect(existsSync(join(home, forged.digest + '-vision.jpg'))).toBe(false)
    const portable = await prepareImage(path, file, 'vision', AbortSignal.timeout(15000), { platform: 'linux' })
    if (typeof portable === 'string' || portable.mode !== 'vision') throw Error(String(portable))
    for (const result of [vision, portable]) {
      const size = execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-'],
        { input: Buffer.from(result.jpeg, 'base64'), encoding: 'utf8' },
      )
      expect(size.trim()).toMatch(/^1568,15[01]\d$/)
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)

test.each(['png', 'jpeg', 'webp', 'gif', 'tiff'] as const)('ffmpeg 从无扩展名的 %s 磁盘指针读取首帧', async (ext) => {
  const dir = mkdtempSync(join(tmpdir(), 'image-format-'))
  try {
    const data = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=100x60',
      '-frames:v',
      '1',
      '-c:v',
      ext === 'jpeg' ? 'mjpeg' : ext,
      '-f',
      'image2pipe',
      '-',
    ])
    const path = join(dir, 'source')
    writeFileSync(path, data)
    const picture = await prepareImage(
      path,
      {
        id: randomUUID(),
        name: `image.${ext}`,
        type: `image/${ext}`,
        created: Date.now(),
        digest: createHash('sha256').update(data).digest('hex'),
        bytes: data.length,
        inLibrary: false,
        title: '',
        note: '',
      },
      'vision',
      AbortSignal.timeout(5000),
      { platform: 'linux' },
    )
    expect(picture).toMatchObject({ mode: 'vision', mimeType: 'image/jpeg', jpeg: expect.stringMatching(/^\/9j/) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
