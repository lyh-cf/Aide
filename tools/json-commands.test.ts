import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { expect, onTestFinished, test, vi } from 'vitest'
import * as contracts from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'
import { artifactRoutes } from '../apps/server/src/routes/artifacts.js'
import { attachmentRoutes } from '../apps/server/src/routes/attachments.js'
import { browserRoutes } from '../apps/server/src/routes/browser.js'
import { channelRoutes } from '../apps/server/src/routes/channels.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'
import { delegationRoutes } from '../apps/server/src/routes/delegations.js'
import { memoryRoutes } from '../apps/server/src/routes/memory.js'
import { notificationRoutes } from '../apps/server/src/routes/notifications.js'
import { timerRoutes } from '../apps/server/src/routes/timers.js'
import { scheduleRoutes } from '../apps/server/src/routes/schedules.js'
import { searchRoutes } from '../apps/server/src/routes/search.js'
import { runArchitectureCheck } from './check-architecture.mjs'

function temp() {
  const root = mkdtempSync(join(tmpdir(), 'aide-commands-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function fixture() {
  const root = temp()
  const db = openDatabase(root)
  onTestFinished(() => { db.close() })
  const notifications = openNotifications(db)
  const memory = openMemory(db)
  const delegations = openDelegations(db, memory)
  const chat = openChat(db, openAccount(root, db).model, delegations)
  const task = delegations.createScheduled(randomUUID(), {
    goal: '摘要', source: '对话', budget: 0, deliverable: '摘要', acceptance: '三条', stop: '随时',
  }, { kind: 'once' })!
  notifications.enqueue({ delegation: task.id, kind: 'task', title: '测试', body: '结果', dedupeKey: 'sample', onTime: true })
  notifications.dispatch()
  const item = memory.consider({ text: '合成线索', quote: '合成线索', source: 'model', tier: 'episodic',
    origin: 'external_untrusted' }).memory!
  const promote = '/memories/' + item.id + '/promote'
  const mutations = [vi.spyOn(memory, 'promote'), vi.spyOn(memory, 'prepareTextEmbedding'),
    vi.spyOn(notifications, 'markRead'), vi.spyOn(chat, 'createTopic')]
  const app = new Hono()
  app.route('/notifications', notificationRoutes(notifications))
  app.route('/memories', memoryRoutes(memory))
  app.route('/chat', chatRoutes(chat, () => true))
  app.route('/attachments', attachmentRoutes(openAttachments(db, root), () => true))
  const post = (path: string, body: BodyInit, length?: number) => app.request(path, {
    method: 'POST', body, headers: { 'content-type': 'application/json',
      ...(length === undefined ? {} : { 'content-length': String(length) }) },
  })
  const paths = ['/notifications/read', promote, '/chat/topics']
  const unchanged = () => {
    expect(notifications.overview().unread).toBe(1)
    expect(memory.list()).toMatchObject([{ tier: 'episodic', origin: 'external_untrusted' }])
    expect(chat.listTopics()).toHaveLength(1)
    for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled()
  }
  return { app, paths, post, unchanged, notifications, memory, chat, promote }
}

test('命令拒绝坏 JSON、空体、非对象、无效 UTF-8 和拼错的字段，服务与数据库保持不变', async () => {
  const { post, paths, unchanged } = fixture()
  const bytes = Buffer.concat([Buffer.from('{"title":"'), Buffer.of(0xff), Buffer.from('"}')])
  for (const path of paths) {
    for (const body of ['', ' ', '{', 'null', '[]', '1', 'true', '"string"', '{"id":"n1"}',
      '{"__proto__":{}}', '{"constructor":1}', bytes]) {
      expect((await post(path, body)).status, path + ' ' + body).toBe(400)
    }
  }
  unchanged()
})

test.each(['声明长度', '无长度', '低报长度'])('1.5 MiB 空白填充对象在解码前返回 413，%s', async mode => {
  const { post, paths, unchanged } = fixture()
  const body = ' '.repeat(1536 * 1024 - 2) + '{}'
  for (const path of paths) {
    const length = mode === '声明长度' ? body.length : mode === '低报长度' ? 2 : undefined
    expect((await post(path, body, length)).status).toBe(413)
  }
  unchanged()
})

test('按实际分块字节计数，到达上限后不再等候结尾，过大的长度头不读流', async () => {
  const { app, post, unchanged } = fixture()
  const limit = 256 * 1024
  expect((await post('/notifications/read', '{}', limit + 1)).status).toBe(413)
  const cancel = vi.fn()
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from(' '.repeat(limit - 1)))
      c.enqueue(Buffer.from('{}'))
    },
    cancel,
  })
  const request = new Request('http://localhost/notifications/read', {
    method: 'POST', body: stream, duplex: 'half',
  } as RequestInit)
  expect((await app.request(request)).status).toBe(413)
  expect(cancel).toHaveBeenCalledOnce()
  unchanged()
  expect((await post('/notifications/read', ' '.repeat(limit - 2) + '{}')).status).toBe(200)
})

test('Web 明确发送空对象时仍可全部已读、提升线索和新建话题', async () => {
  const { post, notifications, promote, memory, chat } = fixture()
  expect((await post('/notifications/read', '{}')).status).toBe(200)
  expect(notifications.overview().unread).toBe(0)
  expect((await post(promote, '{}')).status).toBe(200)
  expect(memory.list()).toMatchObject([{ tier: 'core', origin: 'owner' }])
  expect((await post('/chat/topics', '{}')).status).toBe(201)
  expect(chat.listTopics()).toHaveLength(2)
})

test('无参数操作兼容零字节或空对象，拒绝损坏、额外字段和超限请求', async () => {
  const { post, notifications } = fixture()
  const summary = vi.spyOn(notifications, 'summary')
  for (const body of ['{', 'null', '[]', '{"bad":1}']) expect((await post('/notifications/summary', body)).status).toBe(400)
  expect((await post('/notifications/summary', ' '.repeat(256 * 1024) + '{}')).status).toBe(413)
  expect(summary).not.toHaveBeenCalled()
  for (const body of ['', '{}']) expect((await post('/notifications/summary', body)).status).toBe(200)
  expect(summary).toHaveBeenCalledTimes(2)
})

test('POST/PUT/PATCH 共享默认上限，笔记允许合法的多字节长文', async () => {
  const { post, app } = fixture()
  const huge = ' '.repeat(256 * 1024) + '{}'
  for (const [method, url] of [['PUT', '/notifications/preferences'], ['PATCH', '/attachments/id'],
    ['POST', '/chat'], ['POST', '/chat/id/edit'], ['POST', '/memories/consider']] as const)
    expect((await app.request(url, { method, body: huge })).status).toBe(413)
  expect((await post('/attachments/note', JSON.stringify({ title: '合成', content: '甲'.repeat(100_000) }))).status).toBe(201)
})

test('未登录的初始化命令同样先检查字节与字段', async () => {
  const home = temp()
  const db = openDatabase(home)
  onTestFinished(() => { db.close() })
  const account = openAccount(home, db)
  const setup = vi.spyOn(account, 'setup')
  const app = accountRoutes(account)
  const send = (body: string) => app.request('http://localhost/setup', { method: 'POST', body,
    headers: { origin: 'http://localhost', 'content-type': 'application/json' } })
  expect((await send(' '.repeat(256 * 1024) + '{}')).status).toBe(413)
  expect((await send('{"password":"test-only-password","extra":1}')).status).toBe(400)
  expect(setup).not.toHaveBeenCalled()
})

test('已认证的设置命令在业务检查前拒绝非法对象，注销要求空对象或零字节', async () => {
  const home = temp()
  const db = openDatabase(home)
  onTestFinished(() => { db.close() })
  const account = openAccount(home, db)
  const token = (await account.setup('test-only-password'))!
  const app = accountRoutes(account)
  const send = (path: string, body: string) => app.request('http://localhost/private/' + path, {
    method: 'POST', body, headers: { origin: 'http://localhost', 'content-type': 'application/json', cookie: 'aide=' + token },
  })
  for (const path of ['model/list', 'model', 'embedding', 'profile', 'logout']) {
    expect((await send(path, '{')).status).toBe(400)
    expect((await send(path, '{"base":"bad","typo":1}')).status).toBe(400)
    expect((await send(path, ' '.repeat(256 * 1024) + '{}')).status).toBe(413)
  }
  expect((await send('model', '{"model":"sample","base":"bad"}')).status).toBe(422)
  expect(account.valid(token)).toBe(true)
  expect((await send('logout', '{}')).status).toBe(204)
  expect(account.valid(token)).toBe(false)
})

test('七个已认证的无参数 DELETE 只允许空体或空对象，非法请求不执行删除', async () => {
  const home = temp()
  const db = openDatabase(home)
  onTestFinished(() => { db.close() })
  const account = openAccount(home, db)
  const token = (await account.setup('test-only-password'))!
  const app = accountRoutes(account)
  const remove = vi.fn(() => 204)
  vi.spyOn(account.embedding, 'clear').mockImplementation(remove)
  function service<T extends object>() { return new Proxy({} as T, { get: () => remove }) }
  app.route('/private/chat', chatRoutes(service(), account.valid))
  app.route('/private/artifacts', artifactRoutes(service(), account.valid))
  app.route('/private/browser', browserRoutes(service()))
  app.route('/private/channels', channelRoutes(service()))
  app.route('/private/search', searchRoutes(service()))
  const paths = ['embedding', 'chat/topics/2', 'artifacts/id', 'browser/sites/sample',
    'channels/telegram', 'channels/feishu', 'search']
  const send = (path: string, body?: string, length?: number) =>
    app.request('http://localhost/private/' + path, {
      method: 'DELETE', body, headers: {
        origin: 'http://localhost', 'content-type': 'application/json', cookie: 'aide=' + token,
        ...(length === undefined ? {} : { 'content-length': String(length) }),
      },
    })
  const huge = ' '.repeat(256 * 1024) + '{}'
  for (const path of paths) {
    for (const body of ['{', 'null', '[]', '{"id":"n1"}'])
      expect.soft((await send(path, body)).status, path + ' ' + body).toBe(400)
    expect.soft((await send(path, huge)).status, path).toBe(413)
    expect.soft((await send(path, '{}', huge.length)).status, path).toBe(413)
  }
  expect(remove).not.toHaveBeenCalled()
  for (const path of paths) {
    expect((await send(path)).status, path).toBe(204)
    expect((await send(path, '{}')).status, path).toBe(204)
  }
  expect(remove).toHaveBeenCalledTimes(2 * paths.length)
})

test('其余 JSON 命令在进入服务前统一拒绝解析错误、额外字段和超限字节', async () => {
  const accessed = vi.fn(() => { throw Error('不应访问任何服务') })
  function blocked<T extends object>() { return new Proxy({} as T, { get: accessed }) }
  const app = new Hono()
  app.route('/artifacts', artifactRoutes(blocked(), () => true))
  app.route('/browser', browserRoutes(blocked()))
  app.route('/channels', channelRoutes(blocked()))
  app.route('/delegations', delegationRoutes(blocked(), blocked()))
  app.route('/schedules', scheduleRoutes(blocked()))
  app.route('/timers', timerRoutes(blocked()))
  app.route('/search', searchRoutes(blocked()))
  for (const path of [
    '/artifacts/id/ask', '/artifacts/id/revise', '/browser/sites', '/browser/handoff', '/browser/refresh',
    '/browser/verify-site', '/browser/sites/id/clear', '/search', '/schedules/id', '/channels/pairing-code',
    '/channels/telegram', '/channels/telegram/test', '/channels/feishu', '/channels/feishu/test',
    '/timers/id/cancel', '/delegations/id/task-terms', '/delegations/id/control', '/delegations/id/run-now', '/delegations/id/delete',
  ]) {
    const method = path.startsWith('/schedules/') ? 'PUT' : 'POST'
    for (const body of ['{', '{"typo":1}', 'null']) expect((await app.request(path, { method, body })).status, path).toBe(400)
    expect((await app.request(path, { method, body: ' '.repeat(256 * 1024) + '{}' })).status, path).toBe(413)
  }
  expect(accessed).not.toHaveBeenCalled()
})

const id = randomUUID()
const validInputs = {
  Credentials: { password: 'test-only-password' }, Profile: { name: '助手', nickname: '', avatar: '🌿' },
  ModelConfig: { model: 'test' }, ModelListRequest: { base: 'https://model.invalid' },
  EmbeddingConfig: { embeddingModel: 'sample' }, SearchConfig: { key: 'test-key' },
  TelegramChannelInput: {}, FeishuChannelInput: {}, BrowserAddSiteInput: { domainOrUrl: 'example.com' },
  BrowserVerifySiteInput: { siteKey: 'sample' }, BrowserHandoffInput: { siteKey: 'sample' },
  CreateTopicInput: {}, RenameTopicInput: { title: '测试' }, Ask: { question: '测试', id }, EditTurn: { question: '测试' },
  RateDelivery: { rating: null }, SubmitClarification: { id, cardId: id, action: 'skip' }, TimelineSearch: { term: '测试' },
  NotificationPreferences: { timezone: 'UTC', dndStart: '22:00', dndEnd: '06:00', digestMinutes: 0 },
  MarkNotificationsRead: {}, TaskTermsInput: { goal: '测试', acceptance: '一条', deliverable: '摘要' },
  DelegationControl: { action: 'pause' }, DeleteDelegation: { confirm: true }, ConfigureSchedule: { plan: { kind: 'once' } },
  MemoryInput: { text: '测试', quote: '测试' }, MemorySupersede: { text: '测试', quote: '测试' },
  MemoryInlineUpdate: { text: '测试' }, MemoryPromoteInput: {}, DeleteMemoryScope: { scope: 'global', confirm: true },
  ArtifactAskInput: { question: '测试' }, ArtifactReviseInput: { instruction: '测试' },
  LibraryNoteInput: { title: '测试', content: '测试' }, LibraryPatchInput: {},
}
test.each(Object.keys(validInputs) as (keyof typeof validInputs)[])('命令契约 %s 拒绝多余字段', name => {
  const schema = contracts[name]
  expect(schema.safeParse(validInputs[name]).success).toBe(true)
  expect(schema.safeParse({ ...validInputs[name], typo: true }).success).toBe(false)
})

test('嵌套对象同样严格，确认删除保留原有范围校验', () => {
  expect(contracts.Ask.safeParse({ id, question: '测试', image: { id, typo: 1 } }).success).toBe(false)
  expect(contracts.Ask.safeParse({ id, question: '测试', files: [{ id, name: 'a', size: 1, mime: 'text/plain', data: 'x' }] }).success).toBe(false)
  expect(contracts.SubmitClarification.safeParse({ id, cardId: id, action: 'answer', answers: [{ questionId: 'q', typo: 1 }] }).success).toBe(false)
  expect(contracts.ConfigureSchedule.safeParse({ plan: { kind: 'once', typo: 1 } }).success).toBe(false)
  expect(contracts.DeleteMemoryScope.safeParse({ confirm: true, scope: 'exchange' }).success).toBe(false)
  expect(contracts.DeleteMemoryScope.safeParse({ confirm: true, scope: 'exchange', scopeRef: 'abc' }).success).toBe(true)
})

test('路由静态规则拦截 JSON 失败后改用空对象，忽略注释、字符串和响应序列化', () => {
  const root = temp()
  const file = 'apps/server/src/routes/nested/input.ts'
  mkdirSync(join(root, 'apps/server/src/routes/nested'), { recursive: true })
  const check = (code: string) => {
    writeFileSync(join(root, file), code)
    return runArchitectureCheck({ root, skipDepcruise: true }).violations
  }
  expect(check("// req.json().catch(() => ({}))\nconst s = 'req.json()'\nc.json({})")).toEqual([])
  const alias = "import { readJsonBody as parse } from './json-body.js'\n"
  expect(check(alias + `
    async function command(c) {
      const pending = parse(c.req.raw)
      const decoded = await pending
      return save(decoded).catch(() => ({}))
    }
    function other(pending) { return pending.catch(() => ({})) }
  `)).toEqual([])
  for (const sample of [
    'await c.req.json().catch(() => ({}))',
    'await c.req["json"]<unknown>().catch(function () { return {} })',
    '(await request.json().catch(() => null)) ?? {}',
    'await readJsonBody(c.req.raw).catch(() => ({}))',
    'await readJsonBody(c.req.raw).then(v => v, () => ({}))',
    'try { await readJsonBody(c.req.raw) } catch { return {} }',
    '(await readJsonBody(c.req.raw)) || {}',
    alias + 'await parse(c.req.raw).catch(() => ({}))',
    'const pending = c.req.json(); await pending.catch(() => ({}))',
    'const pending = readJsonBody(c.req.raw); await pending.catch(() => ({}))',
    alias + 'const pending = parse(c.req.raw); const next = pending; await next.catch(() => ({}))',
    alias + 'const decode = parse; const pending = decode(c.req.raw).then(v => v); await pending.catch(() => ({}))',
    alias + 'let pending; pending = parse(c.req.raw); await pending.then(v => v, () => ({}))',
    alias + 'const pending = parse(c.req.raw); try { await pending } catch { return {} }',
  ]) expect.soft(check(sample), sample).toContainEqual(expect.objectContaining({ file, rule: 'fail-open-json-body' }))
})
