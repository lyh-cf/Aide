import { expect, onTestFinished, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { downloadFeishuResource, downloadTelegramFile, fetchFeishuWsEndpoint, openChannels } from '../apps/server/src/modules/channels/index.js'
import { channelFailure, channelTransportError, ChannelAuthError, ChannelFormatError, ChannelUpstreamError } from '../apps/server/src/modules/channels/shared.js'
import { formatClarificationForChannel, openChat, type Chat, type MainDeliveryEvent } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { resolveChromeBinary, readRawBody, startScriptedSseModel } from './channels-fixture.js'
import { startMockTelegramServer, startMockFeishuServer } from './channels-mocks.js'

const morning = Date.parse('2031-03-04T07:00:00+08:00')
const ack = () => Response.json({ ok: true, result: { message_id: 1 } })

test('通道识别原始网络异常、嵌套原因和超时，明确拒绝优先且诊断脱敏', () => {
  const codes = [
    'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EPIPE',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  ]
  for (const code of codes) {
    const cause = Object.assign(Error('private-detail'), { code })
    for (const error of [cause, Error('private-detail', { cause }), Error('read ' + code)]) {
      expect(channelFailure(error).retryable, code).toBe(true)
      expect(channelFailure(error).message).not.toContain('private-detail')
    }
  }
  for (const error of [
    TypeError('fetch failed'), Error('Network error'), Error('socket hang up'),
    new DOMException('timeout', 'AbortError'), new DOMException('expired', 'TimeoutError'),
    new AggregateError([Object.assign(Error('socket'), { code: 'ECONNREFUSED' })]),
  ]) expect(channelFailure(error).retryable, error.message).toBe(true)
  const circular = Object.assign(Error('invalid'), { cause: {} })
  circular.cause = circular
  for (const error of [
    new ChannelAuthError('fetch failed'), new ChannelFormatError('network'),
    new ChannelUpstreamError('timeout', 400), new ChannelUpstreamError('network', 403),
    TypeError('fetch failed', { cause: new ChannelAuthError() }),
    Object.assign(Error('fetch failed'), { status: 401 }), Error('invalid payload'), circular,
  ]) expect(channelFailure(error).retryable).toBe(false)
})

test('通道传输包装重建嵌套错误，保留拒绝类型、状态和限流码且不带上游原文', () => {
  for (const original of [
    new ChannelAuthError('private-detail'), new ChannelUpstreamError('private-detail', 403),
    new ChannelFormatError('private-detail', 400), new ChannelUpstreamError('private-detail', 400, 230020),
  ]) {
    const wrapped = new TypeError('fetch failed', { cause: new AggregateError([original]) })
    const safe = channelTransportError(wrapped, '网络中断')
    expect(safe).not.toBe(original)
    expect(safe).toBeInstanceOf(original.constructor)
    expect(safe.message).toBe(original instanceof ChannelAuthError ? '通道认证失败' : '通道请求失败')
    expect(safe.cause).toBeUndefined()
    if (original instanceof ChannelUpstreamError)
      expect(safe).toMatchObject({ status: original.status, code: original.code })
    expect(channelFailure(safe)).toEqual(channelFailure(original))
  }
})

function deliveryHooks(db: ReturnType<typeof openDatabase>, chat: Chat) {
  let enqueue!: Parameters<Chat['onMainDeliveryInTx']>[0]
  let wake!: Parameters<Chat['onMainDelivery']>[0]
  return {
    chat: {
      ...chat,
      onMainDeliveryInTx(fn) { enqueue = fn; return () => {} },
      onMainDelivery(fn) { wake = fn; return () => {} },
    } satisfies Chat,
    enqueue: (event: MainDeliveryEvent) => {
      if (event.delegationId) db.prepare("INSERT OR IGNORE INTO delegations(id,origin,state,terms) VALUES(?,?,'Active','{}')")
        .run(event.delegationId, event.delegationId)
      enqueue(event)
    },
    wake: (event: MainDeliveryEvent) => wake(event),
    deliver(event: MainDeliveryEvent) {
      db.transaction(() => this.enqueue(event)).immediate()
      return wake(event)
    },
  }
}

function deliveryFixture(telegram = ['owner'], feishu: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'aide-outbox-'))
  const db = openDatabase(home)
  const clock = { now: morning }
  const attachments = openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { attachments })
  const notifications = openNotifications(db)
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const send = vi.fn<typeof fetch>(async url => String(url).includes('open-apis') ? Response.json({ code: 0 }) : ack())
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 1, username: 'bot' } })
    if (String(url).endsWith('/getUpdates')) return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
    if (String(url).endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 'token' })
    return send(url, init)
  }
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: telegram.length > 0, botToken: 'test-token', allowedChatIds: telegram },
    feishu: { enabled: feishu.length > 0, appId: 'test-app', appSecret: 'test-secret', allowedOpenIds: feishu },
  }))
  const hooks = deliveryHooks(db, chat)
  const open = () => openChannels(db, home, hooks.chat, { attachments, artifacts, notifications, clock: () => clock.now, fetchImpl })
  let channels = open()
  onTestFinished(async () => {
    await channels.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const deliver = (event: Partial<MainDeliveryEvent> = {}) => hooks.deliver({
    turnId: randomUUID(), delegationId: randomUUID(), recurring: true, at: clock.now,
    question: '巡检', answer: '发现更新', artifacts: [], ...event,
  })
  const rows = () => db.prepare("SELECT surface AS channel,recipient_id AS recipientId,state,attempts,deliver_at AS deliverAt,last_error AS lastError FROM outbox WHERE surface!='web' ORDER BY rowid").all()
  async function restart() {
    await channels.shutdown()
    channels = open()
    await channels.startup()
  }
  return { home, db, clock, artifacts, send, get channels() { return channels }, hooks, deliver, rows, restart }
}

test('发件箱在事务内按轮次和收件人去重，提交后的回调只唤醒已有记录', async () => {
  const { db, hooks, send, rows } = deliveryFixture(['same', 'other'], ['same'])
  const event = {
    turnId: randomUUID(), delegationId: randomUUID(), recurring: true, question: '巡检', answer: '发现更新', artifacts: [],
  }
  await hooks.wake(event)
  expect(rows()).toEqual([])
  db.transaction(() => {
    hooks.enqueue(event)
    hooks.enqueue(event)
    expect(rows()).toMatchObject([
      { channel: 'telegram', recipientId: 'same', state: 'pending' },
      { channel: 'telegram', recipientId: 'other', state: 'pending' },
      { channel: 'feishu', recipientId: 'same', state: 'pending' },
    ])
    expect(send).not.toHaveBeenCalled()
  }).immediate()
  expect(send).not.toHaveBeenCalled()
  await Promise.all([hooks.wake(event), hooks.wake(event)])
  await hooks.deliver(event)
  expect(send).toHaveBeenCalledTimes(3)
  expect(rows()).toMatchObject(Array(3).fill({ state: 'sent' }))
})

test('发件箱第二位收件人写入失败时撤销整批，恢复后可安全补交', async () => {
  const { db, deliver, rows, send } = deliveryFixture(['a', 'b'])
  db.exec(`CREATE TRIGGER refuse_b BEFORE INSERT ON outbox WHEN NEW.recipient_id='b'
    BEGIN SELECT RAISE(ABORT,'模拟磁盘写入失败'); END`)
  const turnId = randomUUID()
  expect(() => deliver({ turnId })).toThrow('通道消息入队失败')
  expect(rows()).toEqual([])
  expect(send).not.toHaveBeenCalled()
  db.exec('DROP TRIGGER refuse_b')
  await deliver({ turnId })
  expect(rows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }])
})

test('发件箱保留传输层的明确拒绝，网络字样不触发 400 或认证重试', async () => {
  const { send, deliver, rows } = deliveryFixture()
  send.mockRejectedValueOnce(new ChannelUpstreamError('network', 400))
    .mockRejectedValueOnce(new ChannelAuthError('fetch failed'))
    .mockRejectedValueOnce(Object.assign(Error('socket hang up'), { statusCode: 403 }))
  await deliver()
  await deliver()
  await deliver()
  expect(rows()).toMatchObject(Array(3).fill({ state: 'failed', attempts: 1 }))
})

test('发件箱传输包装和混合聚合错误保留深层认证与协议拒绝', async () => {
  const { send, deliver, rows } = deliveryFixture()
  const cases = [
    new ChannelAuthError('private-detail'),
    new ChannelUpstreamError('private-detail', 400),
    { status: 401 }, { statusCode: 403 }, { status: 404 },
  ]
  for (const cause of cases) {
    const nested = new TypeError('fetch failed', { cause })
    const aggregate = new AggregateError([nested, new ChannelUpstreamError('time out', 503)])
    send.mockRejectedValueOnce(nested).mockRejectedValueOnce(aggregate)
    await deliver()
    await deliver()
  }
  expect(rows()).toMatchObject(Array(2 * cases.length).fill({ state: 'failed', attempts: 1 }))
  expect(JSON.stringify(rows())).not.toContain('private-detail')
  expect(send).toHaveBeenCalledTimes(2 * cases.length)
  const wrapper = Object.assign(new ChannelUpstreamError('network'), { cause: new ChannelFormatError() })
  expect(channelFailure(wrapper).retryable).toBe(false)
  send.mockRejectedValueOnce(Error('fetch failed', { cause: new ChannelUpstreamError('限流', 400, 230020) }))
  await deliver()
  expect(rows().at(-1)).toMatchObject({ state: 'retry', attempts: 1 })
})

test('收件箱传输层识别嵌套在网络异常里的永久拒绝，首次即停止', async () => {
  const { db, clock, channels, send } = deliveryFixture()
  const turnId = randomUUID()
  db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,'提问','done','答复')").run(turnId)
  db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,turn_id,reply_json,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'telegram','message','owner','owner','{}',?,?,?,'human','telegram:message',0,'telegram:message',1)`)
    .run(randomUUID(), turnId, JSON.stringify({ text: '答复' }), clock.now)
  send.mockRejectedValueOnce(new TypeError('fetch failed', { cause: new AggregateError([{ statusCode: 403 }]) }))
  await channels.drainInbox()
  expect(db.prepare(`SELECT state,attempts,last_error AS lastError FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
    .toEqual({ state: 'failed', attempts: 1, lastError: '通道请求失败（HTTP 403）' })
  expect(send).toHaveBeenCalledOnce()
})

test.each(['发件箱', '收件箱'] as const)('%s附件读取中断后只重试未确认的文件，原始异常不进诊断', async queue => {
  const app = deliveryFixture()
  const { db, artifacts, send, clock } = app
  const { ref } = artifacts.createText({ title: '速递', content: '摘要', kind: 'markdown' })
  const failure = Object.assign(Error('private-detail'), { code: 'UND_ERR_SOCKET' })
  vi.spyOn(artifacts, 'download').mockRejectedValueOnce(Error('读取失败', { cause: failure }))
  if (queue === '发件箱') {
    await app.deliver({ artifacts: [ref] })
    expect(app.rows()).toMatchObject([{ state: 'retry', attempts: 1, deliverAt: clock.now + 30_000 }])
    expect(JSON.stringify(app.rows())).not.toContain('private-detail')
    clock.now += 30_000
    await app.channels.flushDeferred()
    expect(app.rows()).toMatchObject([{ state: 'sent', attempts: 1 }])
  } else {
    const turnId = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,'提问','done','已答复')").run(turnId)
    db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,turn_id,reply_json,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'telegram','message','owner','owner','{}',?,?,?,'human','telegram:message',0,'telegram:message',1)`)
      .run(randomUUID(), turnId, JSON.stringify({ text: '已答复', artifacts: [ref] }), clock.now)
    const state = () => db.prepare(`SELECT state,attempts,receipts_json AS receiptsJson,last_error AS lastError FROM event_inbox WHERE source IN ('telegram','feishu')`).get()
    vi.useFakeTimers()
    try {
      const drain = app.channels.drainInbox()
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ state: 'pending', attempts: 1, receiptsJson: '["text:0"]' })
      expect(JSON.stringify(state())).not.toContain('private-detail')
      await vi.advanceTimersByTimeAsync(150)
      await drain
      expect(state()).toMatchObject({ state: 'done', attempts: 1 })
    } finally {
      vi.useRealTimers()
    }
  }
  expect(send.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual(['sendMessage', 'sendDocument'])
})

test('发件箱免打扰结束只补发未确认收件人，重启后按时重试并拒绝重复事件', async () => {
  const app = deliveryFixture(['a', 'b'])
  app.clock.now = morning - 8 * 3_600_000
  const turnId = randomUUID()
  await app.deliver({ turnId })
  expect(await app.channels.flushDeferred()).toBe(0)
  expect(app.send).not.toHaveBeenCalled()
  expect(app.rows()).toMatchObject(['a', 'b'].map(recipientId => ({ recipientId, state: 'pending', deliverAt: morning })))
  app.clock.now = morning + 300_000
  app.send.mockResolvedValueOnce(ack()).mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
  await Promise.all([app.channels.flushDeferred(), app.channels.flushDeferred()])
  expect(app.rows()).toMatchObject([
    { state: 'sent', attempts: 0 }, { state: 'retry', attempts: 1, deliverAt: app.clock.now + 30_000, lastError: expect.any(String) },
  ])
  app.clock.now += 120_000
  await app.restart()
  await app.deliver({ turnId })
  await app.channels.waitForIdle()
  expect(app.send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).chat_id)).toEqual(['a', 'b', 'b'])
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sent', attempts: 1, lastError: null }])
})

test('发件箱立即入库，收到成功回执前保持 sending，等待空闲涵盖在途及并发入队', async () => {
  const app = deliveryFixture()
  let finish!: (response: Response) => void
  app.send.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  void app.deliver()
  await expect.poll(() => app.send.mock.calls.length).toBe(1)
  void app.deliver()
  let idle = false
  const pending = app.channels.waitForIdle().then(() => { idle = true })
  try {
    await Promise.resolve()
    expect(idle).toBe(false)
    expect(app.rows()).toMatchObject([{ state: 'sending' }, { state: 'pending' }])
  } finally {
    finish(ack())
  }
  await pending
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }])
})

test('同名收件人按渠道独立投递，Telegram 挂起时飞书同批及后续消息立即完成', async () => {
  const app = deliveryFixture(['same'], ['same'])
  let resume!: (response: Response) => void
  const blocked = new Promise<Response>(resolve => { resume = resolve })
  const telegram: string[] = []
  app.send.mockImplementation(async (url, init) => {
    if (String(url).includes('open-apis')) return Response.json({ code: 0 })
    telegram.push(JSON.parse(String(init?.body)).text)
    return telegram.length === 1 ? blocked : ack()
  })
  const first = app.deliver({ answer: '第一条' })
  try {
    await expect.poll(app.rows).toMatchObject([{ state: 'sending' }, { state: 'sent' }])
    const second = app.deliver({ answer: '第二条' })
    await expect.poll(app.rows).toMatchObject([
      { state: 'sending' }, { state: 'sent' }, { state: 'pending' }, { state: 'sent' },
    ])
    await second
    expect(telegram).toEqual([expect.stringContaining('第一条')])
  } finally {
    resume(ack())
    await first
  }
  await app.channels.waitForIdle()
  expect(telegram).toEqual([expect.stringContaining('第一条'), expect.stringContaining('第二条')])
  expect(app.rows()).toMatchObject(Array(4).fill({ state: 'sent' }))
})

test('多个慢收件人不占满另一渠道，等待空闲包含后来领取的收件人', async () => {
  const app = deliveryFixture(Array.from({ length: 9 }, (_, n) => String(n)), ['owner'])
  let resumeFirst!: (response: Response) => void
  let resumeLast!: (response: Response) => void
  const slow = new Promise<Response>(resolve => { resumeFirst = resolve })
  const last = new Promise<Response>(resolve => { resumeLast = resolve })
  const started: string[] = []
  app.send.mockImplementation(async (url, init) => {
    if (String(url).includes('open-apis')) return Response.json({ code: 0 })
    const id = JSON.parse(String(init?.body)).chat_id
    started.push(id)
    if (id === '8') return last
    if (Number(id) < 4) return (await slow).clone()
    return ack()
  })
  const delivery = app.deliver()
  let idle = false
  const waiting = app.channels.waitForIdle().then(() => { idle = true })
  try {
    await expect.poll(() => app.rows().at(-1)).toMatchObject({ channel: 'feishu', state: 'sent' })
    expect(started).toHaveLength(4)
    expect(idle).toBe(false)
    resumeFirst(ack())
    await expect.poll(() => started.length).toBe(9)
    expect(idle).toBe(false)
  } finally {
    resumeFirst(ack())
    resumeLast(ack())
    await Promise.all([delivery, waiting])
  }
  expect(app.rows()).toMatchObject(Array(10).fill({ state: 'sent' }))
})

test('多收件人附件同时中止保留各自回执和次数，重启后只续发附件', async () => {
  const app = deliveryFixture(['a', 'b'])
  const { ref } = app.artifacts.createText({ title: '文档', kind: 'markdown', content: '摘要' })
  app.send.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/sendMessage')) return ack()
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
  })
  const sending = app.deliver({ artifacts: [ref] })
  const receipts = () => app.db.prepare("SELECT receipts_json AS receiptsJson FROM outbox WHERE surface!='web'").pluck().all()
  try {
    await expect.poll(() => app.send.mock.calls.length).toBe(4)
    expect(receipts()).toEqual(['["text:0"]', '["text:0"]'])
  } finally {
    await app.channels.shutdown(10)
    await sending
  }
  expect(app.rows()).toMatchObject(Array(2).fill({ state: 'retry', attempts: 0 }))
  expect(receipts()).toEqual(['["text:0"]', '["text:0"]'])
  app.send.mockClear().mockImplementation(async () => ack())
  await app.restart()
  expect(app.send.mock.calls.map(([, init]) => (init?.body as FormData).get('chat_id')).sort()).toEqual(['a', 'b'])
  expect(app.rows()).toMatchObject(Array(2).fill({ state: 'sent', attempts: 0 }))
})

test('等待空闲包含后来独立唤醒的收件人，启动恢复不抢占在途领取', async () => {
  const app = deliveryFixture(['a', 'b'])
  const event = { turnId: randomUUID(), delegationId: randomUUID(), question: '', answer: '提醒', artifacts: [], onTime: true }
  app.db.transaction(() => app.hooks.enqueue(event))()
  app.db.exec("UPDATE outbox SET deliver_at=deliver_at+100 WHERE recipient_id='b'")
  let finishA!: (response: Response) => void
  let finishB!: (response: Response) => void
  app.send.mockReturnValueOnce(new Promise(resolve => { finishA = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { finishB = resolve }))
  const first = app.channels.flushDeferred()
  await expect.poll(() => app.send.mock.calls.length).toBe(1)
  let idle = false
  const waiting = app.channels.waitForIdle().then(() => { idle = true })
  app.clock.now += 100
  const second = app.channels.flushDeferred()
  try {
    await expect.poll(() => app.send.mock.calls.length).toBe(2)
    await app.channels.startup()
    expect(app.rows()).toMatchObject([{ state: 'sending' }, { state: 'sending' }])
    finishA(ack())
    await first
    await new Promise(resolve => setImmediate(resolve))
    expect(idle).toBe(false)
    expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sending' }])
  } finally {
    finishA(ack())
    finishB(ack())
    await Promise.all([first, second, waiting])
  }
  expect(app.send).toHaveBeenCalledTimes(2)
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }])
})

test('解除免打扰后重算未尝试的普通消息，按时提醒不再等到次日，重试仍按原退避', async () => {
  const app = deliveryFixture()
  app.clock.now = morning - 8 * 3_600_000
  await app.deliver({ answer: '普通' })
  expect(app.rows()).toMatchObject([{ state: 'pending', deliverAt: morning }])
  app.clock.now += 300_000
  app.db.exec('UPDATE notification_preferences SET dndEnd=dndStart')
  await app.deliver({ recurring: false, answer: '到点' })
  expect(app.send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text.slice(-2))).toEqual(['普通', '到点'])
  expect(app.rows()).toMatchObject([{ state: 'sent', deliverAt: morning - 8 * 3_600_000 }, { state: 'sent' }])
  expect(app.db.prepare("SELECT sent_at FROM outbox WHERE surface='telegram' ORDER BY rowid").pluck().all())
    .toEqual([app.clock.now, app.clock.now])
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
  await app.deliver({ answer: '重试' })
  await app.deliver({ recurring: false, answer: '后来' })
  expect(app.rows().slice(2)).toMatchObject([
    { state: 'retry', attempts: 1, deliverAt: app.clock.now + 30_000 }, { state: 'pending' },
  ])
  app.clock.now += 30_000
  expect(await app.channels.flushDeferred()).toBe(2)
})

test.each([
  ['sent', "RAISE(ABORT,'busy')"], ['retry', "RAISE(ABORT,'busy')"],
  ['sent', 'RAISE(IGNORE)'], ['retry', 'RAISE(IGNORE)'],
])('结算 %s 暂时写入失败（%s），下次唤醒补写且不重发已确认分片', async (state, failure) => {
  const app = deliveryFixture()
  const { ref } = app.artifacts.createText({ title: '速递', content: '新内容', kind: 'markdown' })
  app.db.exec(`CREATE TRIGGER busy_outbox BEFORE UPDATE OF state ON outbox
    WHEN OLD.state='sending' AND NEW.state='${state}' BEGIN SELECT ${failure}; END`)
  if (state === 'retry') app.send.mockResolvedValueOnce(ack()).mockResolvedValueOnce(new Response('', { status: 503 }))
  await app.deliver({ artifacts: [ref] })
  expect(app.rows()).toMatchObject([{ state: 'sending' }])
  expect(app.db.prepare("SELECT receipts_json AS receiptsJson FROM outbox WHERE surface!='web'").pluck().get()).toContain('text:0')
  app.db.exec('DROP TRIGGER busy_outbox')
  await app.deliver({ answer: '后续' })
  if (state === 'retry') {
    expect(app.rows()).toMatchObject([{ state: 'retry', attempts: 1, deliverAt: app.clock.now + 30_000 }, { state: 'pending' }])
    app.clock.now += 30_000
    await app.channels.flushDeferred()
  }
  expect(app.rows()).toMatchObject([{ state: 'sent', attempts: Number(state === 'retry') }, { state: 'sent' }])
  expect(app.send.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'sendMessage', 'sendDocument', ...(state === 'retry' ? ['sendDocument'] : []), 'sendMessage',
  ])
})

test('同收件人等待队首退避或遗留领取恢复，其他收件人照常送达', async () => {
  const app = deliveryFixture(['a', 'b'])
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
  await app.deliver({ answer: '先发' })
  await app.deliver({ answer: '后发' })
  expect(app.rows()).toMatchObject([
    { state: 'retry' }, { state: 'sent' }, { state: 'pending' }, { state: 'sent' },
  ])
  app.db.exec("UPDATE outbox SET state='sending',claim_token='crash' WHERE state='retry' AND surface!='web'")
  app.clock.now += 30_000
  expect(await app.channels.flushDeferred()).toBe(0)
  await app.restart()
  expect(app.rows()).toMatchObject(Array(4).fill({ state: 'sent' }))
  expect(app.send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    .filter(body => body.chat_id === 'a').map(body => body.text.slice(-2))).toEqual(['先发', '先发', '后发'])
})

test('发件箱免打扰期间按时发送一次性提醒，失败重启仍按时补发，巡检和立即开始的任务继续等待', async () => {
  const app = deliveryFixture()
  app.clock.now = morning - 8 * 3_600_000
  await app.deliver()
  await app.deliver({ recurring: false, onTime: false })
  app.send.mockResolvedValueOnce(new Response('', { status: 502 }))
  await app.deliver({ recurring: false, answer: '定时提醒' })
  expect(app.send).toHaveBeenCalledOnce()
  expect(app.rows()).toMatchObject([
    { state: 'pending', deliverAt: morning }, { state: 'pending', deliverAt: morning },
    { state: 'retry', deliverAt: app.clock.now + 30_000 },
  ])
  app.clock.now += 30_000
  await app.restart()
  expect(app.send).toHaveBeenCalledTimes(2)
  expect(String(app.send.mock.calls.at(-1)![1]?.body)).toContain('定时提醒')
  expect(app.rows()).toMatchObject([{ state: 'pending' }, { state: 'pending' }, { state: 'sent' }])
})

test('发件箱恢复后未配置凭据时保留待发与重试，重新配置只发给仍获授权者', async () => {
  const app = deliveryFixture(['owner', 'old'])
  app.send.mockImplementation(async () => new Response('', { status: 503 }))
  await app.deliver()
  app.clock.now += 17 * 3_600_000
  await app.deliver()
  await app.channels.shutdown()
  rmSync(join(app.home, 'channels.secret'))
  app.clock.now += 7 * 3_600_000
  await app.restart()
  expect(app.send).toHaveBeenCalledTimes(2)
  expect(app.rows()).toMatchObject([
    { state: 'retry', attempts: 1 }, { state: 'retry', attempts: 1 },
    { state: 'pending', attempts: 0 }, { state: 'pending', attempts: 0 },
  ])
  app.send.mockImplementation(async () => ack())
  expect((await app.channels.configureTelegram({
    enabled: true, botToken: 'new-bot-token', allowedChatIds: ['owner'],
  })).status).toBe(200)
  await app.channels.flushDeferred()
  expect(app.rows()).toMatchObject([
    { state: 'sent' }, { state: 'failed' }, { state: 'sent' }, { state: 'failed' },
  ])
  expect(app.send.mock.calls.slice(2).map(([, init]) => JSON.parse(String(init?.body)).chat_id)).toEqual(['owner', 'owner'])
})

test('发件箱幂等迁移旧游标，启动恢复中断领取，失败重试仍遵守免打扰', async () => {
  const app = deliveryFixture()
  app.clock.now = morning - 3_600_000
  const old = [{ id: randomUUID(), deliverAt: morning, text: '待发', artifacts: [] }]
  app.db.prepare("INSERT INTO channel_cursors VALUES('outbox:deferred',?,?)").run(JSON.stringify(old), app.clock.now)
  await app.restart()
  expect(app.db.prepare("SELECT 1 FROM channel_cursors WHERE channel='outbox:deferred'").get()).toBeUndefined()
  expect(app.rows()).toMatchObject([{ recipientId: 'owner', state: 'pending' }])
  app.db.exec("UPDATE outbox SET state='sending',claim_token='crash' WHERE surface!='web'")
  await app.restart()
  expect(app.send).not.toHaveBeenCalled()
  expect(app.rows()).toMatchObject([{ state: 'retry', deliverAt: app.clock.now }])
  app.clock.now = morning
  expect(await app.channels.flushDeferred()).toBe(1)
  expect(app.send).toHaveBeenCalledOnce()
  expect(app.rows()).toMatchObject([{ state: 'sent' }])
})

test('发件箱网络错误和限流按指数退避至第六次，永久拒绝不重试，诊断不保存上游正文', async () => {
  const app = deliveryFixture()
  app.send.mockRejectedValueOnce(new TypeError('connection lost'))
    .mockImplementation(async () => Response.json({ ok: false, description: 'test-token' }, { status: 429 }))
  await app.deliver()
  for (const [index, delay] of [30, 60, 120, 240, 300].entries()) {
    expect(app.rows()).toMatchObject([{ state: 'retry', attempts: index + 1, deliverAt: app.clock.now + delay * 1000 }])
    app.clock.now += delay * 1000 - 1
    await app.channels.flushDeferred()
    expect(app.send).toHaveBeenCalledTimes(index + 1)
    app.clock.now++
    await app.channels.flushDeferred()
  }
  app.send.mockResolvedValueOnce(Response.json({ ok: false, description: 'test-token' }, { status: 403 }))
  await app.deliver()
  expect(app.rows()).toMatchObject([{ state: 'failed', attempts: 6 }, { state: 'failed', attempts: 1 }])
  expect(JSON.stringify(app.rows())).not.toContain('test-token')
})

test('发件箱对双端分别确认，失败附件重试时跳过已确认的正文', async () => {
  const app = deliveryFixture(['owner'], ['ou_owner'])
  const { ref } = app.artifacts.createText({ title: '速递', content: '新内容', kind: 'markdown' })
  let fail = true
  app.send.mockImplementation(async url => {
    if (String(url).endsWith('/sendDocument') && fail) {
      fail = false
      return new Response('', { status: 502 })
    }
    if (String(url).includes('open-apis')) return Response.json({ code: 0, data: { file_key: 'doc' } })
    return ack()
  })
  await app.deliver({ artifacts: [ref] })
  expect(app.rows()).toMatchObject([{ channel: 'telegram', state: 'retry' }, { channel: 'feishu', state: 'sent' }])
  const parts = app.send.mock.calls.map(([url]) => new URL(String(url)).pathname.split('/').pop())
  expect(parts.filter(part => part?.startsWith('send'))).toEqual(['sendMessage', 'sendDocument'])
  expect(parts.filter(part => !part?.startsWith('send'))).toEqual(['messages', 'files', 'messages'])
  app.send.mockClear()
  app.clock.now += 30_000
  await app.channels.flushDeferred()
  expect(app.send.mock.calls.map(([url]) => new URL(String(url)).pathname.split('/').pop()))
    .toEqual(['sendDocument'])
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }])
})

test('发件箱重启接着发未确认附件，解除配对后不再向旧收件人重试', async () => {
  const app = deliveryFixture()
  const { ref } = app.artifacts.createText({ title: '速递', content: '新内容', kind: 'markdown' })
  app.send.mockResolvedValueOnce(ack()).mockResolvedValueOnce(new Response('', { status: 503 }))
  await app.deliver({ artifacts: [ref] })
  expect(JSON.parse(String(app.db.prepare("SELECT receipts_json AS receiptsJson FROM outbox WHERE surface!='web'").pluck().get()))).toEqual(['text:0'])
  app.db.exec("UPDATE outbox SET state='sending',claim_token='crash' WHERE surface!='web'")
  await app.restart()
  expect(app.send.mock.calls.map(([url]) => String(url).split('/').pop()))
    .toEqual(['sendMessage', 'sendDocument', 'sendDocument'])
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
  await app.deliver()
  await app.channels.removeTelegram()
  app.clock.now += 30_000
  await app.channels.flushDeferred()
  expect(app.send).toHaveBeenCalledTimes(4)
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'failed' }])
})

test('收件箱飞书按发送者核对授权，解除配对后不再补发', async () => {
  vi.useFakeTimers()
  try {
    const app = deliveryFixture([], ['ou_owner'])
    const turn = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,'请求','done','回复')").run(turn)
    app.db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,turn_id,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'feishu','message','ou_owner','oc_private',?,?,?,'human','feishu:message',0,'feishu:message',1)`)
      .run(randomUUID(), JSON.stringify({ text: '请求', media: [] }), turn, app.clock.now)
    app.send.mockResolvedValueOnce(Response.json({ code: 230020 }, { status: 400 }))
    const pending = app.channels.drainInbox()
    await vi.advanceTimersByTimeAsync(0)
    expect(JSON.parse(String(app.send.mock.calls[0]![1]?.body)).receive_id).toBe('ou_owner')
    expect(app.db.prepare(`SELECT state FROM event_inbox WHERE source IN ('telegram','feishu')`).pluck().get()).toBe('pending')
    await app.channels.removeFeishu()
    await vi.advanceTimersByTimeAsync(150)
    await pending
    expect(app.send).toHaveBeenCalledOnce()
    expect(app.db.prepare(`SELECT state FROM event_inbox WHERE source IN ('telegram','feishu')`).pluck().get()).toBe('failed')
  } finally {
    vi.useRealTimers()
  }
})

test('发件箱飞书只接受 HTTP 200 成功回执，网络和上游故障可恢复', async () => {
  const app = deliveryFixture([], ['ou_owner'])
  app.send.mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockRejectedValueOnce(Error('disconnected'))
    .mockResolvedValueOnce(new Response('{"code":'))
    .mockResolvedValueOnce(Response.json({ code: 0 }))
    .mockResolvedValueOnce(Response.json({ code: 0 }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ code: 230001, msg: 'rejected' }))
  await app.deliver()
  for (const delay of [30_000, 60_000, 120_000]) {
    expect(app.rows()).toMatchObject([{ state: 'retry', deliverAt: app.clock.now + delay }])
    app.clock.now += delay
    await app.channels.flushDeferred()
  }
  await app.deliver()
  await app.deliver()
  expect(app.rows()).toMatchObject([{ state: 'sent', attempts: 3 }, { state: 'failed' }, { state: 'failed' }])
})

test.each([230020, 99991400])('发件箱飞书 HTTP 400 限流码 %i 仍按退避时间重试', async code => {
  const app = deliveryFixture([], ['ou_owner'])
  app.send.mockResolvedValueOnce(Response.json({ code, msg: 'rate limited' }, { status: 400 }))
  await app.deliver()
  expect(app.rows()).toMatchObject([{ state: 'retry', deliverAt: app.clock.now + 30_000 }])
  app.clock.now += 30_000
  await app.channels.flushDeferred()
  expect(app.rows()).toMatchObject([{ state: 'sent', attempts: 1 }])
})

test('发件箱 Telegram 非数字 error_code 不进入诊断', async () => {
  const app = deliveryFixture()
  app.send.mockResolvedValueOnce(Response.json({ ok: false, error_code: 'test-token' }))
  await app.deliver()
  expect(JSON.stringify([app.rows(), app.channels.overview()])).not.toContain('test-token')
  expect(app.rows()).toMatchObject([{ state: 'retry' }])
})

test.each(['telegram', 'feishu'])('发件箱 %s 部分确认后附件消失，只补发新警告', async channel => {
  const telegram = channel === 'telegram'
  const app = telegram ? deliveryFixture() : deliveryFixture([], ['ou_owner'])
  const a = app.artifacts.createText({ title: '甲', content: '甲', kind: 'markdown' }).ref
  const b = app.artifacts.createText({ title: '乙', content: '乙', kind: 'markdown' }).ref
  let uploads = 0
  app.send.mockImplementation(async url => {
    if (/\/(sendDocument|files)$/.test(String(url)) && ++uploads === 2)
      return new Response('', { status: 503 })
    return telegram ? ack() : Response.json({ code: 0, data: { file_key: 'doc' } })
  })
  await app.deliver({ answer: '原消息'.repeat(4_000), artifacts: [a, b] })
  expect(app.rows()).toMatchObject([{ state: 'retry' }])
  expect(uploads).toBe(2)
  app.artifacts.remove(b.id)
  app.send.mockClear()
  app.clock.now += 30_000
  await app.channels.flushDeferred()
  expect(app.send).toHaveBeenCalledOnce()
  expect(String(app.send.mock.calls[0]![1]?.body)).toContain('本地工作台')
  expect(String(app.send.mock.calls[0]![1]?.body)).not.toContain('原消息')
  expect(uploads).toBe(2)
  expect(app.rows()).toMatchObject([{ state: 'sent' }])
})

test('发件箱两端遇到同尺寸内容篡改时提示单份不可用，其余附件继续发送', async () => {
  const app = deliveryFixture(['owner'], ['ou_owner'])
  const a = app.artifacts.createText({ title: '甲', content: '甲', kind: 'markdown' })
  const b = app.artifacts.createText({ title: '乙', content: '乙', kind: 'markdown' })
  writeFileSync(join(app.home, 'artifacts', a.version.id), '丙')
  app.send.mockImplementation(async url => String(url).includes('open-apis')
    ? Response.json({ code: 0, data: { file_key: 'doc' } }) : ack())
  await app.deliver({ artifacts: [a.ref, b.ref] })
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }])
  const bodies = app.send.mock.calls.map(([, init]) => init?.body)
  expect(bodies.filter(body => String(body).includes('不可用'))).toHaveLength(2)
  const forms = bodies.filter((body): body is FormData => body instanceof FormData)
  expect(forms).toHaveLength(2)
  for (const form of forms) expect(await ((form.get('document') ?? form.get('file')) as File).text()).toBe('乙')
})

test('发件箱两端按各自限额预检磁盘尺寸，超限只发正文和工作台提示', async () => {
  const app = deliveryFixture(['owner'], ['ou_owner'])
  const { ref, version } = app.artifacts.createText({ title: '汇总', content: '小文件', kind: 'markdown' })
  truncateSync(join(app.home, 'artifacts', version.id), 50 * 1024 * 1024 + 1)
  const download = vi.spyOn(app.artifacts, 'download')
  await app.deliver({ artifacts: [ref] })
  expect(download).not.toHaveBeenCalled()
  expect(app.send).toHaveBeenCalledTimes(2)
  for (const [, init] of app.send.mock.calls) expect(String(init?.body)).toMatch(/发现更新.*工作台/)
  expect(String(app.send.mock.calls[0]![1]?.body)).toContain('50 MiB')
  expect(String(app.send.mock.calls[1]![1]?.body)).toContain('30 MiB')
  expect(app.rows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }])
})

test('发件箱延后期间删除的文件只提示工作台核对，同批其他文件继续投递', async () => {
  const app = deliveryFixture()
  const first = app.artifacts.createText({ title: '第一份', content: '第一份内容', kind: 'markdown' })
  const second = app.artifacts.createText({ title: '第二份', content: '第二份内容', kind: 'markdown' })
  app.clock.now = morning - 60_000
  await app.deliver({ artifacts: [first.ref, second.ref] })
  app.artifacts.remove(first.ref.id)
  app.clock.now = morning
  await app.channels.flushDeferred()
  expect(app.send).toHaveBeenCalledTimes(2)
  expect(String(app.send.mock.calls[0]![1]?.body)).toContain('本地工作台核对')
  expect(String(app.send.mock.calls[1]![0])).toMatch(/sendDocument$/)
  expect(app.rows()).toMatchObject([{ state: 'sent' }])
})

test.skipIf(process.platform !== 'darwin')('Chromium 包缺少框架或框架目录为空时直接回退系统浏览器', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-chrome-'))
  const contents = join(root, 'Chromium.app/Contents')
  const binary = join(contents, 'MacOS/Chromium')
  const bundled = vi.spyOn(chromium, 'executablePath').mockReturnValue(binary)
  try {
    const fallback = resolveChromeBinary()
    expect(fallback).not.toBe(binary)
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    writeFileSync(binary, '')
    expect(resolveChromeBinary()).toBe(fallback)
    mkdirSync(join(contents, 'Frameworks'))
    expect(resolveChromeBinary()).toBe(fallback)
    writeFileSync(join(contents, 'Frameworks/Chromium.framework'), '')
    expect(resolveChromeBinary()).toBe(binary)
  } finally {
    bundled.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Telegram 和飞书逐字投递澄清卡，长卡分片后仍保留价格区间和标点', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-im-clarification-'))
  const db = openDatabase(home)
  const tg = await startMockTelegramServer()
  const feishu = await startMockFeishuServer()
  const intro = '按 *预算* _范围_ 选择 `代码` [A]'
  const options = Array.from({ length: 6 }, (_, i) => ({
    label: `${(i + 1) * 100}~${(i + 2) * 100}元`,
    description: '含税及配送费用'.repeat(28),
  }))
  const questions = ['餐费', '交通', '住宿'].map(name => ({
    question: name + '预算？' + '按人均金额计算。'.repeat(16), options,
  }))
  const model = await startScriptedSseModel(() => ({ tool: 'ask_user', args: { intro, questions } }))
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.origin + '/v1', model: 'sample', key: 'sk-test' }))
  const attachments = openAttachments(db, home)
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { home, attachments })
  const channels = openChannels(db, home, chat, { attachments, telegramPollTimeoutSeconds: 0 })
  try {
    await channels.configureTelegram({
      enabled: true, apiBase: tg.origin, botToken: tg.validToken, allowedChatIds: ['701'],
    })
    await channels.configureFeishu({
      enabled: true, apiBase: feishu.origin, appId: feishu.validAppId, appSecret: feishu.validAppSecret,
      allowedOpenIds: ['ou_1'],
    })
    for (const [channel, chatId] of [['telegram', '701'], ['feishu', 'ou_1']] as const) {
      channels.enqueueInbound(channel, {
        externalMessageId: randomUUID(), senderId: chatId, chatId, payload: { text: '安排周末出行', media: [] },
      })
      await channels.waitForIdle()
    }
    const prompt = formatClarificationForChannel(chat.timeline().at(-1)!.clarification!)
    expect(prompt).toContain(intro)
    expect(prompt).toContain('A. 100~200元')
    expect(prompt).toContain('B. 200~300元')
    expect(tg.sentMessages.length).toBeGreaterThan(1)
    for (const part of tg.sentMessages) {
      expect(part.entities).toBeUndefined()
      expect(part.parseMode).toBeUndefined()
      expect(part.text.length).toBeLessThanOrEqual(4096)
    }
    expect(tg.sentMessages.map(m => m.text).join('')).toBe(prompt)
    expect(feishu.sentMessages.length).toBeGreaterThan(1)
    for (const part of feishu.sentMessages) expect(part.msgType).toBe('text')
    expect(feishu.sentMessages.map(m => m.content.text).join('')).toBe(prompt)
  } finally {
    await channels.shutdown()
    await model.close()
    await tg.close()
    await feishu.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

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

    const chat = openChat(db, account.model, delegations, undefined, () => null, {
      home,
      clock: () => clock.now,
      attachments,
      artifacts,
      notify: (input) => notifications.enqueue(input, clock.now),
      configureSchedule: (d, p) => scheduler.configure(d, p),
    })
    scheduler.register('agent', chat.runDelegation, { onClaim: chat.claimScheduledRun })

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
        .poll(() => feishu.sentMessages.filter((m) => m.msgType === 'interactive').length, {
          timeout: 6_000,
        })
        .toBe(1)
      await expect
        .poll(() => feishu.sentMessages.filter((m) => m.msgType === 'file').length, {
          timeout: 6_000,
        })
        .toBe(1)

      expect(tg.sentMessages[0]!.text).toContain('周六交响乐新加场开票')
      expect(feishu.sentMessages[0]?.content).toMatchObject({
        schema: '2.0',
        config: { wide_screen_mode: true, width_mode: 'fill' },
        body: { elements: [{ tag: 'markdown', content: expect.stringContaining('周六交响乐新加场开票') }] },
      })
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
      expect(feishu.sentMessages.filter((m) => m.msgType === 'interactive')).toHaveLength(2)
      expect(feishu.sentMessages.filter((m) => m.msgType === 'text')).toHaveLength(1)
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

  const baseChat = openChat(db, account.model, delegations, undefined, undefined, {
    home,
    attachments,
    artifacts,
  })
  const hooks = deliveryHooks(db, baseChat)
  const channels = openChannels(db, home, hooks.chat, {
    attachments,
    artifacts,
    notifications,
    clock: () => morning,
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
    await hooks.deliver({
      turnId: randomUUID(),
      question: '后台沙盒任务（python）',
      answer: '长耗时脚本执行完毕，已输出《后台沙盒汇总.csv》。',
      artifacts: [ref],
      backgroundJobId: 'bg-job-01',
      sourceChannel: 'telegram',
      at: morning,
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

test('关停中止第六次发送时保留部分回执和尝试次数，恢复只补未确认分片', async () => {
  const app = deliveryFixture()
  const text = '正文'.repeat(2500)
  app.send.mockResolvedValueOnce(ack()).mockImplementationOnce(async (_, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })))
  const event = { turnId: randomUUID(), delegationId: randomUUID(), question: '', answer: text, artifacts: [] }
  app.db.transaction(() => app.hooks.enqueue(event))()
  app.db.exec("UPDATE outbox SET attempts=5,state='retry' WHERE surface!='web'")
  const sending = app.channels.flushDeferred()
  await expect.poll(() => app.send.mock.calls.length).toBe(2)
  const receipts = () => app.db.prepare("SELECT receipts_json AS receiptsJson FROM outbox WHERE surface!='web'").pluck().get()
  const partial = receipts()
  expect(partial).not.toBe('[]')
  await app.channels.shutdown(10)
  await sending
  expect(app.rows()).toMatchObject([{ attempts: 5, state: 'retry' }])
  expect(receipts()).toBe(partial)
  await app.restart()
  expect(app.send).toHaveBeenCalledTimes(3)
  expect(app.send.mock.calls[2]![1]?.body).toBe(app.send.mock.calls[1]![1]?.body)
  expect(app.rows()).toMatchObject([{ attempts: 5, state: 'sent' }])
})

test('中断的 IM 保留已完成产物并明确报告中断', async () => {
  const app = deliveryFixture()
  const { ref } = app.artifacts.createText({ title: '已完成附件', content: '结果', kind: 'markdown' })
  const turnId = randomUUID()
  vi.spyOn(app.hooks.chat, 'askAndWait').mockImplementationOnce(async (_input, opts) => {
    app.db.prepare("INSERT INTO turns(id,question,state,artifacts) VALUES(?,'任务','interrupted',?)").run(turnId, JSON.stringify([ref]))
    opts?.onTurnInserted?.(turnId)
    return { status: 200, turn: app.hooks.chat.get(turnId) }
  })
  app.channels.enqueueInbound('telegram', { externalMessageId: 'partial', senderId: 'owner', chatId: 'owner',
    payload: { text: '任务', media: [] } })
  await app.channels.waitForIdle()
  const text = JSON.parse(String(app.send.mock.calls[0]![1]?.body)).text
  expect(text).toContain('中断')
  expect(text).toContain('已完成附件')
  expect(app.send.mock.calls[1]?.[1]?.body).toBeInstanceOf(FormData)
})
