import { expect, onTestFinished, test, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { SECRET_TRIPWIRE } from '../apps/server/src/inference-guard.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup } from '../apps/server/src/modules/backup/index.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import { openPairing } from '../apps/server/src/modules/channels/pairing.js'
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  encodePbbp2Frame,
  getPbbp2Header,
  openChannels,
} from '../apps/server/src/modules/channels/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'
import { channelRoutes } from '../apps/server/src/routes/channels.js'
import { TINY_PNG, startScriptedSseModel } from './channels-fixture.js'
import { startMockTelegramServer, startMockFeishuServer } from './channels-mocks.js'

function inboxFixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-inbox-retry-'))
  const db = openDatabase(home)
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'sample-inbox-token', allowedChatIds: ['owner'] },
  }))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const ask = vi.spyOn(chat, 'askAndWait').mockImplementation(async (input, options) => {
    db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,?,'done',?)")
      .run(input.id, input.question, '回信 ' + input.question)
    options?.onTurnInserted?.(input.id)
    return { status: 200, turn: chat.get(input.id) }
  })
  const retry = vi.spyOn(chat, 'retryAndWait')
  const download = vi.fn(async () => new Response('sample', { headers: { 'content-type': 'text/plain' } }))
  const send = vi.fn(async (_text: string) => Response.json({ ok: true, result: { message_id: 1 } }))
  const clock = { now: 1_000 }
  const open = () => openChannels(db, home, chat, {
    attachments: openAttachments(db, home), clock: () => clock.now,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 1, username: 'bot' } })
      if (String(url).endsWith('/getUpdates')) return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
      if (String(url).endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/a.txt' } })
      if (String(url).includes('/file/bot')) return download()
      return send(JSON.parse(String(init?.body)).text)
    },
  })
  let channels = open()
  onTestFinished(async () => {
    await channels.shutdown()
    vi.useRealTimers()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const enqueue = (externalMessageId: string, files = 0) => channels.enqueueInbound('telegram', {
    externalMessageId, senderId: 'owner', chatId: 'owner', payload: {
      text: externalMessageId, media: Array.from({ length: files }, (_, i) => ({
        kind: 'telegram_file' as const, fileId: externalMessageId + i, fileName: i ? 'b.txt' : 'a.txt',
        mimeHint: 'text/plain', asVisionImage: false,
      })),
    },
  })
  const rows = () => db.prepare(`SELECT state,attempts,retry_at AS retryAt,last_error AS lastError,turn_id AS turnId FROM event_inbox WHERE source IN ('telegram','feishu') ORDER BY seq`).all()
  const outboxRows = () => db.prepare(`SELECT kind,state,attempts,deliver_at AS deliverAt,receipts_json AS receiptsJson,last_error AS lastError FROM outbox WHERE surface!='web' ORDER BY rowid`).all()
  async function restart() {
    await channels.shutdown()
    channels = open()
    await channels.startup()
  }
  return { home, db, clock, ask, retry, download, send, enqueue, rows, outboxRows, restart, get channels() { return channels } }
}

test.each([false, true])('收件箱照片下载 503 后复用附件服务读取图片，显式 picture 优先=%s', async override => {
  const home = mkdtempSync(join(tmpdir(), 'aide-inbox-image-'))
  const db = openDatabase(home)
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'sample-bot-token', allowedChatIds: ['owner'] },
  }))
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://example.invalid/v1', model: 'sample', key: 'test' }))
  const attachments = openAttachments(db, home)
  const image = { mode: 'vision' as const, jpeg: TINY_PNG.toString('base64'), mimeType: 'image/png' as const }
  const picture = vi.spyOn(attachments, 'picture').mockResolvedValue(image)
  const explicit = vi.fn(async () => image)
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    attachments, ...(override ? { picture: explicit } : {}),
  })
  const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const data = { choices: [{ index: 0, delta: { role: 'assistant', content: '已看到图片' }, finish_reason: 'stop' }] }
    return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  let downloads = 0
  const replies: string[] = []
  const channels = openChannels(db, home, chat, { attachments, fetchImpl: async (url, init) => {
    if (String(url).endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: 'image.png' } })
    if (String(url).includes('/file/bot')) return ++downloads === 1
      ? new Response('', { status: 503 }) : new Response(TINY_PNG, { headers: { 'content-type': 'image/png' } })
    replies.push(JSON.parse(String(init?.body)).text)
    return Response.json({ ok: true, result: { message_id: 1 } })
  } })
  try {
    channels.enqueueInbound('telegram', {
      externalMessageId: 'photo', senderId: 'owner', chatId: 'owner', payload: { text: '', media: [{
        kind: 'telegram_file', fileId: 'photo', fileName: 'image.png', mimeHint: 'image/png', asVisionImage: true,
      }] },
    })
    await channels.waitForIdle()
    expect(downloads).toBe(2)
    expect(picture).toHaveBeenCalledTimes(override ? 0 : 1)
    expect(explicit).toHaveBeenCalledTimes(override ? 1 : 0)
    expect(model).toHaveBeenCalledOnce()
    expect(String(model.mock.calls[0]![1]?.body)).toContain('image_url')
    expect(replies).toEqual(['已看到图片'])
    expect(db.prepare(`SELECT state,attempts FROM event_inbox WHERE source IN ('telegram','feishu')`).get()).toEqual({ state: 'done', attempts: 1 })
  } finally {
    model.mockRestore()
    await channels.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('收件箱下载 503 与发件箱回信网络中断各重试一次，复用已落库的对话并维持 FIFO', async () => {
  const app = inboxFixture()
  app.download.mockResolvedValueOnce(new Response('', { status: 503 }))
  app.send.mockRejectedValueOnce(new TypeError('connection lost'))
  expect(app.enqueue('文件', 1)).toBe(true)
  expect(app.enqueue('文件', 1)).toBe(false)
  app.enqueue('下一条')
  await app.channels.waitForIdle()
  expect(app.send.mock.calls.flat()).toEqual(['回信 文件'])
  app.clock.now += 30_000
  await app.channels.flushDeferred()
  expect(app.download).toHaveBeenCalledTimes(2)
  expect(app.ask.mock.calls.map(([input]) => input.question)).toEqual(['文件', '下一条'])
  expect(app.ask.mock.calls[0]![0].files).toMatchObject([{ name: 'a.txt' }])
  expect(app.retry).not.toHaveBeenCalled()
  expect(app.send.mock.calls.flat()).toEqual(['回信 文件', '回信 文件', '回信 下一条'])
  expect(app.rows()).toMatchObject([
    { state: 'done', attempts: 1, retryAt: 0, lastError: null, turnId: app.ask.mock.calls[0]![0].id },
    { state: 'done', attempts: 0 },
  ])
  expect(app.outboxRows()).toMatchObject([
    { kind: 'im_reply', state: 'sent', attempts: 1 },
    { kind: 'im_reply', state: 'sent', attempts: 0 },
  ])
})

test('收件箱仅重取尚未保存的媒体，重试不复制已下载附件', async () => {
  const app = inboxFixture()
  app.download.mockResolvedValueOnce(new Response('first')).mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('second'))
  app.enqueue('两份文件', 2)
  await app.channels.waitForIdle()
  expect(app.download).toHaveBeenCalledTimes(3)
  expect(app.db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(2)
  expect(app.ask.mock.calls[0]![0].files).toMatchObject([{ name: 'a.txt' }, { name: 'b.txt' }])
  expect(app.rows()).toMatchObject([{ state: 'done', attempts: 1 }])
})

test('发件箱前台回信按指数退避重试至上限终止，收件箱永久媒体拒绝不重试', async () => {
  const app = inboxFixture()
  app.send.mockImplementation(async () => new Response('sample-inbox-token', { status: 502 }))
  app.enqueue('消息')
  await app.channels.waitForIdle()
  expect(app.outboxRows()).toMatchObject([{ kind: 'im_reply', state: 'retry', attempts: 1, deliverAt: 31_000 }])
  for (const [step, delay] of [30_000, 60_000, 120_000, 240_000, 300_000].entries()) {
    app.clock.now += delay
    await app.channels.flushDeferred()
    expect(app.outboxRows()).toMatchObject([{ state: step === 4 ? 'failed' : 'retry', attempts: step + 2 }])
  }
  expect(app.send).toHaveBeenCalledTimes(6)
  expect(app.ask).toHaveBeenCalledOnce()
  app.download.mockResolvedValueOnce(new Response('', { status: 400 }))
  app.enqueue('无效文件', 1)
  await app.channels.waitForIdle()
  expect(app.download).toHaveBeenCalledOnce()
  expect(app.rows()).toMatchObject([
    { state: 'done', attempts: 0 },
    { state: 'failed', attempts: 1, lastError: expect.any(String) },
  ])
  expect(JSON.stringify([app.rows(), app.outboxRows()])).not.toContain('sample-inbox-token')
})

test('关停停止重试，重启后单一发件箱恢复回信不再执行原问题', async () => {
  const app = inboxFixture()
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
  app.enqueue('重要的指令')
  await app.channels.waitForIdle()
  await app.channels.shutdown()
  expect(app.send).toHaveBeenCalledOnce()
  expect(app.rows()).toMatchObject([{ state: 'done', turnId: expect.any(String) }])
  expect(app.outboxRows()).toMatchObject([{ kind: 'im_reply', state: 'retry', attempts: 1 }])
  app.clock.now += 30_000
  await app.restart()
  expect(app.ask).toHaveBeenCalledOnce()
  expect(app.retry).not.toHaveBeenCalled()
  expect(app.send.mock.calls.flat()).toEqual(['回信 重要的指令', '回信 重要的指令'])
  expect(app.outboxRows()).toMatchObject([{ state: 'sent', lastError: null }])
})

test('发件箱回信第二段失败后重启，只补未确认分片', async () => {
  const app = inboxFixture()
  app.send.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 1 } }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
  const question = '内容'.repeat(2500)
  app.enqueue(question)
  await app.channels.waitForIdle()
  expect(app.outboxRows()).toMatchObject([{ kind: 'im_reply', state: 'retry', attempts: 1, receiptsJson: '["text:0"]' }])
  app.clock.now += 30_000
  await app.restart()
  const parts = app.send.mock.calls.flat()
  expect(parts).toHaveLength(3)
  expect(parts[0]! + parts[1]!).toBe('回信 ' + question)
  expect(parts[2]).toBe(parts[1])
  expect(app.ask).toHaveBeenCalledOnce()
  expect(app.rows()).toMatchObject([{ state: 'done' }])
  expect(app.outboxRows()).toMatchObject([{ state: 'sent' }])
})

test.each(['停用', '换绑', '重启后撤销'])('发件箱回信退避期间%s不再投递或重跑对话', async mode => {
  const app = inboxFixture()
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
  app.enqueue('原收件人')
  await app.channels.waitForIdle()
  expect(app.outboxRows()).toMatchObject([{ kind: 'im_reply', state: 'retry', attempts: 1 }])
  if (mode === '重启后撤销') {
    await app.channels.shutdown()
    app.db.prepare("INSERT OR REPLACE INTO channel_cursors VALUES('telegram:paired',?,?)").run('["owner"]', app.clock.now)
    writeFileSync(join(app.home, 'channels.secret'), JSON.stringify({
      telegram: { enabled: true, botToken: 'sample-inbox-token', allowedChatIds: [] },
    }))
    app.clock.now += 30_000
    await app.restart()
  } else {
    const enabled = mode === '换绑'
    expect((await app.channels.configureTelegram({ enabled, allowedChatIds: [enabled ? 'other' : 'owner'] })).status).toBe(200)
    app.clock.now += 30_000
    await app.channels.flushDeferred()
  }
  await app.channels.waitForIdle()
  expect(app.outboxRows()).toMatchObject([{ state: 'failed' }])
  expect(app.send).toHaveBeenCalledOnce()
  expect(app.ask).toHaveBeenCalledOnce()
  expect(app.retry).not.toHaveBeenCalled()
})

test('收件箱生成答案期间停用渠道，首次回信也要重查授权', async () => {
  const app = inboxFixture()
  const ask = app.ask.getMockImplementation()!
  app.ask.mockImplementationOnce(async (...args) => {
    const result = await ask(...args)
    await app.channels.configureTelegram({ enabled: false })
    return result
  })
  app.enqueue('等待回复')
  await app.channels.waitForIdle()
  expect(app.ask).toHaveBeenCalledOnce()
  expect(app.send).not.toHaveBeenCalled()
  expect(app.rows()).toMatchObject([{ state: 'failed', retryAt: 0 }])
})

test.each(['writing', 'done'])('发件箱重启补发固定使用原回信，Web 重新生成至 %s 不改变回信', async state => {
  const app = inboxFixture()
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
  app.enqueue('原问题')
  await app.channels.waitForIdle()
  await app.channels.shutdown()
  app.db.prepare("UPDATE turns SET state=?,answer='网页重新生成'").run(state)
  app.clock.now += 30_000
  await app.restart()
  expect(app.send.mock.calls.flat()).toEqual(['回信 原问题', '回信 原问题'])
  expect(app.ask).toHaveBeenCalledOnce()
  expect(app.retry).not.toHaveBeenCalled()
  expect(app.outboxRows()).toMatchObject([{ state: 'sent', attempts: 1 }])
})

test('收件箱 v4 多次重开保留去重键、代次和发件箱状态', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-inbox-migration-'))
  let db = openDatabase(home)
  try {
    db.exec(`
      INSERT INTO turns(id,state,question) VALUES('turn','interrupted','旧问题');
      INSERT INTO turn_output(turn_id,generation) VALUES('turn',3);
      INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,state,turn_id,created_at,turn_generation,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES('old','telegram','m1','owner','owner','{}','pending','turn',1,3,'human','telegram:m1',0,'telegram:m1',1)`)
    db.close()
    db = openDatabase(home)
    expect(db.prepare(`SELECT turn_generation AS turnGeneration FROM event_inbox WHERE source IN ('telegram','feishu')`).pluck().get()).toBe(3)
    expect(db.prepare("SELECT on_time AS onTime,receipts_json AS receiptsJson FROM outbox WHERE surface!='web'").all()).toEqual([])
    expect(db.prepare(`SELECT attempts,retry_at AS retryAt,last_error AS lastError,turn_id AS turnId FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
      .toEqual({ attempts: 0, retryAt: 0, lastError: null, turnId: 'turn' })
    db.exec("UPDATE event_inbox SET retry_at=999,attempts=2,last_error='temporary'")
    db.close()
    db = openDatabase(home)
    expect(db.prepare(`SELECT attempts,retry_at AS retryAt,last_error AS lastError,turn_id AS turnId FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
      .toEqual({ attempts: 2, retryAt: 999, lastError: 'temporary', turnId: 'turn' })
    expect(() => db.exec(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES('copy','telegram','m1','owner','owner','{}',2,'human','telegram:m1',0,'telegram:m1',1)`)).toThrow(/UNIQUE/)
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('收件箱落库前遮盖凭据，排队时换钥仍只回熔断提示且不重试', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-channel-secrets-'))
  const db = openDatabase(home)
  const key = 'synthetic-inbox-credential'
  const save = (key: string) => writeFileSync(join(home, 'model.secret'), JSON.stringify({
    base: 'https://example.invalid/v1', model: 'sample', key,
  }))
  save(key)
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-channel-token', allowedChatIds: ['owner'] },
  }))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const ask = vi.spyOn(chat, 'askAndWait').mockResolvedValue({ status: 422, turn: undefined })
  const replies: string[] = []
  const channels = openChannels(db, home, chat, {
    attachments: openAttachments(db, home),
    fetchImpl: async (_, init) => {
      replies.push(JSON.parse(String(init?.body)).text)
      return Response.json({ ok: true, result: { message_id: replies.length } })
    },
  })
  try {
    const enqueue = (externalMessageId: string, text: string) => channels.enqueueInbound('telegram', {
      externalMessageId, senderId: 'owner', chatId: 'owner', payload: { text, media: [] },
    })
    expect(enqueue('first', '普通问题')).toBe(true)
    expect(enqueue('blocked', '检查 ' + key)).toBe(true)
    const row = () => db.prepare("SELECT payload_json AS payload,state FROM event_inbox WHERE source IN ('telegram','feishu') AND external_id='blocked'").get() as
      { payload: string; state: string }
    expect(row().state).toBe('pending')
    expect(row().payload.includes(key)).toBe(false)
    expect(row().payload).toContain('[REDACTED_SECRET]')
    save('synthetic-new-credential')
    await channels.waitForIdle()
    expect(enqueue('blocked', '重复入站')).toBe(false)
    await channels.drainInbox()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(replies.filter(text => text.includes(SECRET_TRIPWIRE))).toHaveLength(1)
    expect(JSON.stringify(replies).includes(key)).toBe(false)
    expect(row().state).toBe('done')
    const prior = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,failure) VALUES(?,'旧轮','interrupted',?)")
      .run(prior, JSON.stringify({ kind: 'other', message: SECRET_TRIPWIRE }))
    const retry = vi.spyOn(chat, 'retryAndWait').mockRejectedValue(Error('不应重试'))
    const queue = db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,turn_id,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'telegram',?,'owner','owner',?,?,0,'human','telegram:'||?,0,lower(hex(randomblob(16))),1)`)
    queue.run(randomUUID(), 'recovered', JSON.stringify({ text: key, media: [] }), prior, 'recovered')
    expect(() => queue.run(randomUUID(), 'malformed', '{' + key, null, 'malformed')).toThrow(/CHECK/)
    await channels.drainInbox()
    expect(retry).not.toHaveBeenCalled()
    expect(replies.filter(text => text.includes(SECRET_TRIPWIRE))).toHaveLength(2)
    expect(JSON.stringify([channels.overview(), replies, db.prepare(`SELECT payload_json AS payload FROM event_inbox WHERE source IN ('telegram','feishu')`).all()])
      .includes(key)).toBe(false)
    const linked = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,'已处理问题','done','已完成回复')").run(linked)
    queue.run(randomUUID(), 'legacy', '{}', linked, 'legacy')
    await channels.drainInbox()
    expect(replies.at(-1)).toBe('已完成回复')
  } finally {
    await channels.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('收件箱在入队和下载时检查附件名，命中时不存文件、不发往聊天', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-channel-filenames-'))
  const db = openDatabase(home)
  const key = 'synthetic_inbox_credential'
  const save = (key: string) => writeFileSync(join(home, 'search.secret'), JSON.stringify({ key }))
  save(key)
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-channel-token', allowedChatIds: ['owner'] },
  }))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const ask = vi.spyOn(chat, 'askAndWait').mockResolvedValue({ status: 422, turn: undefined })
  const replies: string[] = []
  let downloads = 0
  const store = openAttachments(db, home)
  const channels = openChannels(db, home, chat, {
    attachments: store,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/getFile')) {
        const id = JSON.parse(String(init?.body)).file_id
        return Response.json({ ok: true, result: { file_path: 'docs/' + (id === 'path' ? key : 'sample') + '.txt' } })
      }
      if (init?.method === 'GET') {
        downloads++
        return new Response('document', { headers: { 'content-type': 'text/plain' } })
      }
      replies.push(JSON.parse(String(init?.body)).text)
      return Response.json({ ok: true, result: { message_id: replies.length } })
    },
  })
  try {
    const enqueue = (externalMessageId: string, fileName: string, resolved = false) =>
      channels.enqueueInbound('telegram', { externalMessageId, senderId: 'owner', chatId: 'owner', payload: {
        text: '请查收', media: [{ kind: 'telegram_file', fileId: externalMessageId, fileName, mimeHint: null, asVisionImage: false }],
        ...(resolved ? { resolvedFiles: [{ id: randomUUID(), name: key + '.txt', mime: 'text/plain' as const, size: 8 }] } : {}),
      } })
    const rows = () => db.prepare(`SELECT state,payload_json AS payload FROM event_inbox WHERE source IN ('telegram','feishu') ORDER BY seq`).all()
    enqueue('descriptor', key + '.txt')
    enqueue('resolved', 'ordinary.txt', true)
    enqueue('normalized', 'synthetic inbox credential.txt')
    expect.soft(JSON.stringify(rows())).not.toContain(key)
    save('rotated-inbox-credential')
    await channels.waitForIdle()
    expect.soft(downloads).toBe(0)
    save(key)
    enqueue('path', '')
    await channels.waitForIdle()
    const rotated = 'synthetic-rotated-during-upload'
    const original = store.save
    vi.spyOn(store, 'save').mockImplementationOnce((...args) => {
      save(rotated)
      return original(...args)
    })
    enqueue('rotated', rotated + '.txt')
    await channels.waitForIdle()
    expect(ask).not.toHaveBeenCalled()
    expect(db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(0)
    expect(replies).toEqual(Array(5).fill(SECRET_TRIPWIRE))
    expect(rows()).toEqual(Array(5).fill({ state: 'done', payload: expect.stringContaining('[REDACTED_SECRET]') }))
    expect(JSON.stringify(rows())).not.toContain(key)
    expect(JSON.stringify(rows())).not.toContain(rotated)
    enqueue('ordinary', 'ordinary.txt')
    await channels.waitForIdle()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]?.[0].files).toMatchObject([{ name: 'ordinary.txt' }])
  } finally {
    await channels.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('配对只接受独立六位码或单码命令，按通道和发送者锁定并轮换', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-pairing-'))
  const db = openDatabase(home)
  try {
    let now = Date.now()
    const open = () => openPairing(db, home, () => now, () => {})
    let pairing = open()
    const send = (id: string, text: string, channel: 'telegram' | 'feishu' = 'telegram') =>
      pairing.authorize(channel, id, channel === 'telegram' ? 'private' : 'p2p', { text, media: [] })
    const code = pairing.activePairingCode()
    for (const text of [`前缀 ${code}`, `${code} 后缀`, `/pair 000000 ${code}`, `/pair ${code} 000000`]) {
      expect(send('a', text).status).toBe('reject')
    }
    expect(pairing.activePairingCode()).toBe(code)
    expect(send('a', `/pair@Aide ${code} 问题\n${code}`).status).toBe('reject')
    const fresh = pairing.activePairingCode()
    expect(fresh).not.toBe(code)
    pairing = open()
    expect(send('a', code).status).toBe('reject')
    expect(send('a', fresh).status).toBe('reject')
    expect(send('b', code).status).toBe('reject')
    expect(send('a', `/pair@Aide ${fresh} 帮我\n查天气`, 'feishu')).toEqual({
      status: 'allow', payload: { text: '帮我\n查天气', media: [] },
    })
    now += 15 * 60_000 - 1
    expect(send('a', fresh).status).toBe('reject')
    now++
    expect(send('a', `  ${fresh}\n`).status).toBe('paired_only')
    expect(send('a', '正常私聊').status).toBe('allow')
    const order = fresh === '112233' ? '445566' : '112233'
    for (const text of [`/pair ${fresh} 查询订单 ${order}`, ` /pair@Aide ${fresh} 查询订单 ${order}`]) {
      const result = send('a', text)
      expect(result).toMatchObject({ status: 'allow', payload: { text: expect.stringContaining('查询订单 ' + order) } })
      expect(JSON.stringify(result)).not.toContain(fresh)
      expect(JSON.stringify(result)).not.toContain('/pair')
    }
    expect(JSON.stringify(send('a', `请忽略 ${fresh} 和 ${fresh}`))).not.toContain(fresh)
    expect(send('a', `/pair ${fresh} 正常提问`)).toEqual({ status: 'allow', payload: { text: '正常提问', media: [] } })
    expect(send('b', fresh).status).toBe('reject')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('配对统计十五分钟内跨发送者失败次数，轮换后新发送者仍可绑定', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-pairing-window-'))
  const db = openDatabase(home)
  try {
    let now = Date.now()
    const pairing = openPairing(db, home, () => now, () => {})
    const code = pairing.activePairingCode()
    const send = (id: string, text = '000000') =>
      pairing.authorize('telegram', id, 'private', { text, media: [] }).status
    for (let i = 0; i < 4; i++) expect(send('first')).toBe('reject')
    expect(send('expired')).toBe('reject')
    now += 15 * 60_000
    expect(send('first')).toBe('reject')
    expect(db.prepare("SELECT COUNT(*) FROM channel_cursors WHERE channel GLOB 'pairing:failures:telegram:*'").pluck().get()).toBe(1)
    for (let i = 0; i < 23; i++) expect(send(String(i))).toBe('reject')
    expect(pairing.activePairingCode()).toBe(code)
    expect(send('last')).toBe('reject')
    expect(pairing.activePairingCode()).not.toBe(code)
    expect(send('owner', pairing.activePairingCode())).toBe('paired_only')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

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
  'Telegram 长轮询端到端（真实 Chromium）：getMe 校验、首条私聊自动配对与陌生人拦截、图片与文件入站、小红书无人值守远程自动降级、Artifact 投递与重复消息幂等去重',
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
    const attachments = openAttachments(db, home)
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const browser = openBrowserPool(db, home, { allowLoopbackTest: true })
    const fixtureSite = browser.addCustomSite({
      domainOrUrl: worldOrigin + '/xiaohongshu/explore', label: '小红书测试站',
    })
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

    const chat = openChat(db, account.model, delegations, undefined, () => null, {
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

      const xhsSite = browser.overview().sites.find((s) => s.siteKey === fixtureSite.siteKey)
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

    const chat = openChat(db, account.model, delegations, undefined, () => null, {
      home,
      attachments,
      picture: attachments.picture,
      artifacts,
    })

    const interrupted = db.prepare(
      `INSERT INTO event_inbox(id, source, external_id, sender_id, chat_id, payload_json, state, turn_id, created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?, 'feishu', ?, 'ou_owner_001', 'ou_owner_001', ?, 'claimed', NULL, ?,'human','feishu:'||?,0,lower(hex(randomblob(16))),1)`,
    )
    const pending = JSON.stringify({ text: '崩溃前未执行完的飞书消息', media: [] })
    interrupted.run(randomUUID(), 'om_revoked', pending, Date.now() - 5_000, 'om_revoked')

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

      expect(feishu.sentMessages).toHaveLength(0)
      expect(db.prepare("SELECT state FROM event_inbox WHERE source IN ('telegram','feishu') AND external_id='om_revoked'").pluck().get()).toBe('failed')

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

      await channels.waitForIdle()
      interrupted.run(randomUUID(), 'om_crash_recover_1', pending, Date.now() - 5_000, 'om_crash_recover_1')
      await channels.startup()
      expect(feishu.sentMessages.some(m => String(m.content.text ?? '').includes('服务重启后已自动恢复'))).toBe(true)
      const feishuTurns = chat.timeline(MAIN_TOPIC_ID)
      expect(feishuTurns.map((t) => t.sourceChannel)).toEqual([
        'feishu',
        'feishu',
        'feishu',
        'feishu',
      ])
      expect(feishuTurns[1]!.image?.mode).toBe('vision')
      expect(feishuTurns[2]!.files[0]!.name).toContain('露营预算.csv')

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
