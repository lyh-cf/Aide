import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { SECRET_TRIPWIRE } from '../apps/server/src/inference-guard.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'

const question = (text: string) => ({ id: randomUUID(), question: text })
const picture = () => ({ ...question('读图'), image: { id: randomUUID(), mode: 'vision' as const } })

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { release, wait }
}

function fixture(imageFailure = false) {
  const root = mkdtempSync(join(tmpdir(), 'aide-admission-'))
  let home = root
  writeFileSync(join(home, 'model.secret'), JSON.stringify({
    base: 'https://example.invalid/v1', model: 'sample', key: 'synthetic-test-only',
  }))
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['owner'] },
  }))
  const requests: string[][] = []
  const holds: ReturnType<typeof gate>[] = []
  let nextRequest: Promise<void> | undefined
  function hold() {
    const latch = gate()
    holds.push(latch)
    nextRequest = latch.wait
    return latch.release
  }
  const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] }
    const conversation = messages.filter(m => m.role !== 'system').map(m => JSON.stringify(m.content))
    requests.push(conversation)
    const delta = { role: 'assistant', content: '答复' + requests.length }
    const pending = nextRequest
    nextRequest = undefined
    if (pending) await pending
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] }) +
      '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const pictures: { signal: AbortSignal; release: () => void }[] = []
  const download = vi.fn(async () => new Response('sample', { headers: { 'content-type': 'text/plain' } }))
  const replies: string[] = []
  const send = vi.fn(async (text: string, _signal?: AbortSignal | null) => {
    replies.push(text)
    return Response.json({ ok: true, result: { message_id: replies.length } })
  })
  let db = openDatabase(home)
  const open = () => openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    home, clock: () => 1000,
    picture: async (_, _mode, signal) => {
      if (imageFailure) return '图片已删除或不可用，请重新选择。'
      const { release, wait } = gate()
      pictures.push({ signal, release })
      await wait
      return { mode: 'text', text: '合成图', truncated: false }
    },
  })
  let chat = open()
  const connect = () => openChannels(db, home, chat, {
    attachments: openAttachments(db, home), imDebounceMs: 0,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 1, username: 'bot' } })
      if (String(url).endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/a.txt' } })
      if (String(url).includes('/file/bot')) return download()
      if (String(url).endsWith('/getUpdates')) return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
      return send(JSON.parse(String(init?.body)).text, init?.signal)
    },
  })
  let channels = connect()
  const inbound = (text: string, file = false) => channels.enqueueInbound('telegram', {
    externalMessageId: text, senderId: 'owner', chatId: 'owner', payload: { text, media: file ? [{
      kind: 'telegram_file', fileId: 'synthetic', fileName: 'a.txt', mimeHint: 'text/plain', asVisionImage: false,
    }] : [] },
  })
  function reopen(target = home) {
    // Simulate losing the process while the provider is stuck. No chat shutdown or database cleanup.
    db.close()
    void channels.shutdown(0)
    home = target
    db = openDatabase(home)
    chat = open()
    channels = connect()
  }
  onTestFinished(async () => {
    await Promise.all([channels.shutdown(0), chat.shutdown(0)])
    for (const p of [...pictures, ...holds]) p.release()
    model.mockRestore()
    if (db.open) db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { get home() { return home }, get db() { return db }, get chat() { return chat }, get channels() { return channels },
    requests, replies, send, pictures, reopen, inbound, hold, download, model,
    phases: () => db.prepare('SELECT state,runPhase,stopped FROM turns ORDER BY rowid').all() }
}

test('Web A → IM B → Web C 立即按准入顺序可见，C 的实际请求包含 A 和 B 的回答', async () => {
  const { chat, requests } = fixture()
  const [a, b, c] = [question('桌面甲'), question('手机乙'), question('桌面丙')] as const
  expect(chat.ask(a)).toBe(202)
  const second = chat.askAndWait(b, { sourceChannel: 'feishu' })
  expect(chat.ask(c)).toBe(202)
  expect.soft(chat.timeline().map(t => [t.question, t.state])).toEqual([
    ['桌面甲', 'writing'], ['手机乙', 'writing'], ['桌面丙', 'writing'],
  ])
  expect((await second).turn).toMatchObject({ id: b.id, sourceChannel: 'feishu', state: 'done' })
  await expect.poll(() => chat.get(c.id)?.state).toBe('done')
  expect(requests.map(r => r.at(-1))).toEqual([a, b, c].map(q => expect.stringContaining(q.question)))
  expect(requests[2]?.join(' ')).toMatch(/桌面甲.*答复1.*手机乙.*答复2.*桌面丙/)
})

test('真实收件箱接收文字后紧随的 Web 提问不能插队', async () => {
  const { chat, channels, inbound, requests, replies } = fixture()
  expect(chat.ask(question('桌面甲'))).toBe(202)
  expect(inbound('手机乙')).toBe(true)
  const c = question('桌面丙')
  expect(chat.ask(c)).toBe(202)
  await channels.waitForIdle()
  await expect.poll(() => chat.get(c.id)?.state).toBe('done')
  expect(requests[2]?.join(' ')).toMatch(/桌面甲.*答复1.*手机乙.*答复2.*桌面丙/)
  expect(replies).toEqual(['答复2'])
})

test('排队及执行中重发只订阅原轮，冲突、话题失效、绑定回滚均不占队或留下孤行', async () => {
  const app = fixture()
  const { chat, db } = app
  const a = question('甲')
  const b = question('乙')
  const release = app.hold()
  const first = chat.askAndWait(a)
  expect(chat.ask(a)).toBe(204)
  const again = chat.askAndWait(a)
  const second = chat.askAndWait(b, { sourceChannel: 'telegram' })
  const duplicate = chat.askAndWait(b, { sourceChannel: 'telegram' })
  expect(chat.ask(b)).toBe(204)
  expect(await chat.askAndWait({ ...b, question: '冲突' })).toEqual({ status: 409, turn: undefined })
  expect((await chat.askAndWait({ ...question('无效'), topic: 999 })).status).toBe(404)
  await expect(chat.askAndWait(question('绑定失败'), {
    onTurnInserted() { throw Error('模拟绑定回滚') },
  })).rejects.toThrow('模拟绑定回滚')
  expect(db.prepare('SELECT COUNT(*) FROM turn_output').pluck().get()).toBe(2)
  expect(app.phases()).toEqual([
    { state: 'writing', runPhase: 'running', stopped: 0 }, { state: 'writing', runPhase: 'queued', stopped: 0 },
  ])
  release()
  const results = await Promise.all([first, again, second, duplicate])
  expect(results.map(r => r.status)).toEqual([200, 204, 200, 204])
  expect(results.map(r => r.turn?.answer)).toEqual(['答复1', '答复1', '答复2', '答复2'])
  expect(app.requests).toHaveLength(2)
  expect((await chat.askAndWait(b)).status).toBe(204)
})

test('未配置模型时拒绝新消息且不占用编号，已经完成的同编号请求仍幂等', async () => {
  const app = fixture()
  const original = question('已完成')
  const next = question('等配置')
  await app.chat.askAndWait(original)
  rmSync(join(app.home, 'model.secret'))
  app.reopen()
  expect(app.chat.ask(next)).toBe(422)
  expect(await app.chat.askAndWait(next)).toEqual({ status: 422, turn: undefined })
  expect(await app.chat.askAndWait(original)).toMatchObject({ status: 204, turn: { answer: '答复1' } })
  expect(app.chat.timeline()).toHaveLength(1)
  expect(app.db.prepare('SELECT COUNT(*) FROM turn_output').pluck().get()).toBe(1)
  expect(app.requests).toHaveLength(1)
})

test('停止排队轮及时唤醒等待者，后继仍等待首轮，重启只接续从未启动的轮次', async () => {
  const app = fixture()
  const { chat, requests } = app
  const a = question('首轮')
  const b = question('取消')
  const c = question('下一轮')
  const d = question('末轮')
  app.hold()
  expect(chat.ask(a)).toBe(202)
  const pending = chat.askAndWait(b)
  expect(chat.ask(c)).toBe(202)
  expect(chat.stop(b.id)).toBe(202)
  expect((await pending).turn).toMatchObject({ state: 'interrupted', stopped: true })
  expect(chat.ask(d)).toBe(202)
  await expect.poll(() => requests.length).toBe(1)
  expect(app.phases()[1]).toEqual({ state: 'interrupted', runPhase: 'settled', stopped: 1 })
  app.reopen()
  expect(app.chat.ask(c)).toBe(204)
  expect(app.chat.ask(d)).toBe(204)
  expect(app.chat.get(a.id)).toMatchObject({ state: 'interrupted', stopped: false })
  await expect.poll(() => app.chat.get(d.id)?.state).toBe('done')
  expect(app.chat.get(b.id)).toMatchObject({ state: 'interrupted', stopped: true })
  expect(requests.map(r => r.at(-1))).toEqual([a, c, d].map(q => expect.stringContaining(q.question)))
  expect(requests[2]?.join(' ')).toContain('答复2')
  app.reopen()
  await app.chat.shutdown()
  expect(requests).toHaveLength(3)
  expect(app.phases().every(row => (row as { runPhase: string }).runPhase === 'settled')).toBe(true)
})

test('重试和编辑在原位换代，重启仍按新准入序号排队，独立话题互不阻塞', async () => {
  const app = fixture()
  const { chat, requests } = app
  const early = question('重试旧轮')
  const edit = question('原题')
  await chat.askAndWait(early)
  await chat.askAndWait(edit)
  app.hold()
  chat.ask(question('挂起'))
  const next = question('先到')
  chat.ask(next)
  expect(chat.edit(edit.id, '新版')).toBe(202)
  expect(chat.retry(early.id)).toBe(202)
  expect(chat.retry(early.id)).toBe(409)
  const page = chat.page({})!.entries.map(e => e.turn)
  expect(page.map(t => t.question)).toEqual(['重试旧轮', '新版', '挂起', '先到'])
  expect(page.map(t => t.admissionSeq)).toEqual([6, 5, 3, 4])
  await expect.poll(() => requests.length).toBe(3)
  const topic = chat.createTopic()
  const other = { ...question('独立题'), topic: topic.id, memoryDisabled: true }
  expect((await chat.askAndWait(other)).turn).toMatchObject({ state: 'done', topic: topic.id })
  expect(requests[3]?.join(' ')).not.toContain('先到')
  app.reopen()
  await app.chat.shutdown()
  expect(requests.slice(4).map(r => r.at(-1))).toEqual(['先到', '新版', '重试旧轮'].map(q => expect.stringContaining(q)))
  expect(app.chat.get(early.id)).toMatchObject({ state: 'done', generation: 1 })
  expect(app.chat.get(edit.id)).toMatchObject({ question: '新版', generation: 1 })
})

test('运行中的 IM 重启沿用原轮重试，后续已排队的 IM 只执行一次，按序回信', async () => {
  const app = fixture()
  app.hold()
  app.inbound('恢复首问')
  app.inbound('排队追问')
  const before = app.chat.timeline().map(turn => turn.id)
  await expect.poll(() => app.requests.length).toBe(1)
  const release = app.hold()
  app.reopen()
  const retry = vi.spyOn(app.chat, 'retryAndWait')
  const startup = app.channels.startup()
  await expect.poll(() => app.requests.length).toBe(2)
  expect(app.inbound('排队追问')).toBe(false)
  release()
  await startup
  await app.channels.startup()
  expect(retry).toHaveBeenCalledExactlyOnceWith(before[0])
  expect(app.chat.timeline().map(t => [t.id, t.generation])).toEqual([[before[0], 1], [before[1], 0]])
  expect(app.requests[1]?.at(-1)).toContain('恢复首问')
  expect(app.requests[2]?.join(' ')).toMatch(/恢复首问.*答复2.*排队追问/)
  expect(app.replies).toEqual(['答复2', '答复3'])
  expect(app.db.prepare("SELECT count(*) FROM event_inbox WHERE source IN ('telegram','feishu') AND state='done'").pluck().get()).toBe(2)
})

test('手动停止的 IM 重启后只发送停止说明', async () => {
  const app = fixture()
  app.hold()
  app.inbound('停止这轮')
  await expect.poll(() => app.requests.length).toBe(1)
  const id = app.chat.timeline()[0]!.id
  expect(app.chat.stop(id)).toBe(202)
  app.reopen()
  await app.channels.startup()
  expect(app.chat.get(id)).toMatchObject({ generation: 0, stopped: true })
  expect(app.replies).toEqual(['本轮回答已在工作台手动停止。'])
  expect(app.requests).toHaveLength(1)
})

test('第一条 IM 的网络投递阻塞时，第二条的原回答在结算事务内固定，Web 编辑不能替换回信', async () => {
  const app = fixture()
  const blocked = gate()
  app.send.mockImplementationOnce(async text => {
    await blocked.wait
    app.replies.push(text)
    return Response.json({ ok: true, result: { message_id: 1 } })
  })
  try {
    app.inbound('首问')
    app.inbound('第二问')
    const id = app.chat.timeline().at(-1)!.id
    await app.chat.waitForTurn(id)
    expect.soft(app.db.prepare(`SELECT text FROM outbox WHERE surface!='web' AND delivery_id=?`).pluck().get(`im_reply:${id}:0`))
      .toContain('答复2')
    expect(app.chat.edit(id, '网页编辑')).toBe(202)
    expect((await app.chat.waitForTurn(id))?.answer).toBe('答复3')
  } finally {
    blocked.release()
  }
  await app.channels.waitForIdle()
  expect(app.replies).toEqual(['答复1', '答复2'])
})

test('关停拒绝两条 HTTP 路径和通道准入，已接受的队列仍在限时内完成并回信', async () => {
  const app = fixture()
  const { chat, channels } = app
  const routes = chatRoutes(chat, () => true)
  const release = app.hold()
  const a = question('正常完成')
  expect(chat.ask(a)).toBe(202)
  app.inbound('关停前')
  const done = Promise.all([channels.shutdown(1000), chat.shutdown(1000)])
  expect(app.inbound('关停后')).toBe(false)
  const late = question('新消息')
  expect(chat.ask(late)).toBe(503)
  expect(await chat.askAndWait(late)).toEqual({ status: 503, turn: undefined })
  for (const path of ['/', '/turns']) {
    const response = await routes.request(path, {
      method: 'POST', body: JSON.stringify(late), headers: { 'content-type': 'application/json' },
    })
    expect(response.status).toBe(503)
  }
  expect(chat.retry(a.id)).toBe(503)
  expect(chat.edit(a.id, '改题')).toBe(503)
  expect(chat.submitClarification(a.id, { id: late.id, cardId: randomUUID(), action: 'skip', answers: [] })).toBe(503)
  release()
  await done
  expect(chat.timeline().map(t => t.state)).toEqual(['done', 'done'])
  expect(app.replies).toEqual(['答复2'])
})

test('关停限时到达后中断不响应取消的读图，未启动的 IM 保留到下一次启动', async () => {
  const app = fixture()
  const a = picture()
  const first = app.chat.askAndWait(a)
  expect(app.pictures).toHaveLength(1)
  app.inbound('延后处理')
  const id = app.chat.timeline().at(-1)!.id
  const start = performance.now()
  await Promise.all([app.chat.shutdown(20), app.channels.shutdown(20)])
  expect(performance.now() - start).toBeLessThan(500)
  expect(app.pictures[0]?.signal.aborted).toBe(true)
  expect((await first).turn).toMatchObject({ state: 'interrupted', stopped: false })
  expect(app.phases()).toMatchObject([{ runPhase: 'settled' }, { runPhase: 'queued' }])
  expect(app.requests).toHaveLength(0)
  expect(app.replies).toEqual([])
  app.pictures[0]!.release()
  app.reopen()
  const resumed = app.channels.startup()
  // The new turn may read the interrupted turn's image as history.
  await expect.poll(() => app.pictures.length).toBe(2)
  app.pictures[1]!.release()
  await resumed
  expect(app.chat.get(id)).toMatchObject({ state: 'done', generation: 0 })
  expect(app.requests).toHaveLength(1)
  expect(app.replies).toEqual(['答复1'])
})

test('重启接续无痕澄清卡及附件，脱敏熔断随队列持久化并保留话题边界', async () => {
  const app = fixture()
  const { chat, db } = app
  const topic = chat.createTopic('临时').id
  const parent = randomUUID()
  const card = randomUUID()
  app.hold()
  chat.ask({ ...question('暂缓'), topic })
  await expect.poll(() => app.requests.length).toBe(1)
  db.prepare("INSERT INTO turns(id,topic,question,state,memoryDisabled) VALUES(?,?,'路线','done',1)").run(parent, topic)
  db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,created,updated)
    VALUES(?,?,?,'pending',?,1,1)`).run(card, topic, parent,
    JSON.stringify([{ id: 'q', question: '交通', options: [{ id: 'a', label: '步行' }, { id: 'b', label: '地铁' }] }]))
  const reply = { id: randomUUID(), cardId: card, action: 'answer' as const, answers: [{ questionId: 'q', optionIds: ['b'] }] }
  expect(chat.submitClarification(parent, reply)).toBe(202)
  expect(chat.submitClarification(parent, reply)).toBe(204)
  const files = [{ id: randomUUID(), name: '合成.txt', size: 10, mime: 'text/plain' as const }]
  const follow = { ...question('查看附件'), topic, files }
  chat.ask(follow)
  const blocked = { ...question('检查 synthetic-test-only'), topic }
  chat.ask(blocked)
  expect(chat.get(blocked.id)?.question).not.toContain('synthetic-test-only')
  app.reopen()
  await app.chat.shutdown()
  expect(app.chat.get(reply.id)).toMatchObject({ state: 'done', memoryDisabled: true, topic })
  expect(app.chat.get(parent)?.clarification).toMatchObject({ status: 'answered', replyTurnId: reply.id })
  expect(app.requests[1]?.at(-1)).toContain('地铁')
  expect(app.requests[2]?.at(-1)).toContain(files[0]!.id)
  expect(app.chat.get(follow.id)).toMatchObject({ state: 'done', files })
  expect(app.chat.get(blocked.id)).toMatchObject({ state: 'interrupted', failure: { message: SECRET_TRIPWIRE } })
  expect(app.requests).toHaveLength(3)
})

test('在备份自己的目录恢复，缺少模型凭据时保留队列，配置后按原序接续', async () => {
  const app = fixture()
  const { chat, db, home } = app
  app.hold()
  const active = question('进行中')
  const waiting = question('排队中')
  chat.ask(active)
  chat.ask(waiting)
  chat.ask(question('排队末轮'))
  await expect.poll(() => app.requests.length).toBe(1)
  const backup = join(home, 'backup')
  const copy = join(home, 'copy')
  createBackup(db, home, backup)
  expect(restoreBackup(backup, copy)).toEqual(verifyHome(copy))
  expect(app.phases()).toMatchObject([{ runPhase: 'running' }, { runPhase: 'queued' }, { runPhase: 'queued' }])
  const restored = openDatabase(copy)
  try {
    expect(restored.prepare('SELECT state,runPhase FROM turns ORDER BY rowid').all()).toEqual([
      { state: 'interrupted', runPhase: 'settled' }, { state: 'writing', runPhase: 'queued' },
      { state: 'writing', runPhase: 'queued' },
    ])
    const account = openAccount(copy, restored)
    const reopened = openChat(restored, account.model, openDelegations(restored))
    expect(account.model.info().model).toBeNull()
    expect(reopened.ask(waiting)).toBe(204)
    await new Promise(resolve => setImmediate(resolve))
    expect(restored.prepare("SELECT count(*) FROM turns WHERE state='writing' AND runPhase='queued'").pluck().get()).toBe(2)
    expect(app.requests).toHaveLength(1)
    writeFileSync(join(copy, 'model.secret'), JSON.stringify({
      base: 'https://example.invalid/v1', model: 'restored', key: 'synthetic-restored',
    }))
    expect(openAccount(copy, restored).model.info().model).toBe('restored')
    reopened.resumeQueued()
    reopened.resumeQueued()
    await reopened.shutdown()
    expect(reopened.get(waiting.id)?.state).toBe('done')
    expect(app.requests.slice(1).map(r => r.at(-1))).toEqual([expect.stringContaining('排队中'), expect.stringContaining('排队末轮')])
  } finally {
    restored.close()
  }
})

test('v3 writing 无法证明未执行，重复重开后保留行序并结算为中断', async () => {
  const app = fixture()
  const id = randomUUID()
  app.db.prepare("INSERT INTO turns(rowid,id,state,question,answer) VALUES(42,?,'writing','旧轮','片段')").run(id)
  app.reopen()
  app.reopen()
  expect(app.chat.get(id)).toMatchObject({ state: 'interrupted', answer: '片段' })
  expect(app.db.prepare('SELECT rowid,runPhase FROM turns WHERE id=?').get(id)).toEqual({ rowid: 42, runPhase: 'settled' })
  expect(app.requests).toEqual([])
})

test('前一条 IM 正在等待模型时，新的手机文字也先于后来的 Web 消息准入，回信按入站顺序发送', async () => {
  const app = fixture()
  const release = app.hold()
  app.inbound('手机第一条')
  app.inbound('手机第二条')
  const c = question('桌面第三条')
  app.chat.ask(c)
  expect.soft(app.chat.timeline().map(t => t.question)).toEqual(['手机第一条', '手机第二条', '桌面第三条'])
  release()
  await app.channels.waitForIdle()
  await app.chat.waitForTurn(c.id)
  expect(app.requests[2]?.join(' ')).toMatch(/手机第一条.*答复1.*手机第二条.*答复2.*桌面第三条/)
  expect(app.replies).toEqual(['答复1', '答复2'])
})

test('停止排队的 IM 只回停止说明，重试取得新队位，旧任务不能抢先执行', async () => {
  const app = fixture()
  const release = app.hold()
  app.chat.ask(question('锁住队首'))
  app.inbound('手机取消')
  const id = app.chat.timeline().at(-1)!.id
  const c = question('桌面第二轮')
  app.chat.ask(c)
  expect(app.chat.stop(id)).toBe(202)
  await app.channels.waitForIdle()
  expect(app.replies).toEqual(['本轮回答已在工作台手动停止。'])
  expect(app.chat.retry(id)).toBe(202)
  release()
  expect(await app.chat.waitForTurn(id)).toMatchObject({ state: 'done', generation: 1 })
  expect(app.requests.map(r => r.at(-1))).toEqual(['锁住队首', '桌面第二轮', '手机取消'].map(q => expect.stringContaining(q)))
  expect(app.replies).toHaveLength(1)
})

test('停止后同步重试，原来的两位等待者只看到停止的代次', async () => {
  const app = fixture()
  const release = app.hold()
  app.chat.ask(question('队首'))
  const follow = question('待重试')
  const first = app.chat.askAndWait(follow)
  const same = app.chat.askAndWait(follow)
  expect(app.chat.stop(follow.id)).toBe(202)
  expect(app.chat.retry(follow.id)).toBe(202)
  for (const result of await Promise.all([first, same])) {
    expect(result.turn).toMatchObject({ state: 'interrupted', stopped: true, generation: 0 })
  }
  release()
  expect(await app.chat.waitForTurn(follow.id)).toMatchObject({ state: 'done', generation: 1 })
  expect(app.requests).toHaveLength(2)
})

test('关停时继续投递已绑定的多条 IM，按序回信后才关闭', async () => {
  const app = fixture()
  const release = app.hold()
  app.inbound('已入队甲')
  app.inbound('已入队乙')
  const drained = Promise.all([app.channels.shutdown(1000), app.chat.shutdown(1000)])
  release()
  await drained
  expect(app.chat.timeline().map(t => t.state)).toEqual(['done', 'done'])
  expect(app.replies).toEqual(['答复1', '答复2'])
  expect(app.db.prepare("SELECT count(*) FROM event_inbox WHERE source IN ('telegram','feishu') AND state='done'").pluck().get()).toBe(2)
})

test('关停期限内回信被阻塞时中止传输，重启只补发已保存的回答', async () => {
  const app = fixture()
  app.send.mockImplementationOnce((_, signal) => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  app.inbound('需要回信')
  await expect.poll(() => app.send.mock.calls.length).toBe(1)
  await Promise.all([app.channels.shutdown(15), app.chat.shutdown(15)])
  expect(app.send.mock.calls[0]?.[1]?.aborted).toBe(true)
  expect(app.db.prepare(`SELECT state,text FROM outbox WHERE surface!='web' AND kind='im_reply'`).get())
    .toMatchObject({ state: 'retry', text: expect.stringContaining('答复1') })
  expect(app.db.prepare(`SELECT state FROM event_inbox WHERE source IN ('telegram','feishu')`).pluck().get()).toBe('done')
  app.reopen()
  await app.channels.startup()
  expect(app.requests).toHaveLength(1)
  expect(app.replies).toEqual(['答复1'])
})

test('显式排队行缺少输出记录时恢复默认代次，停止标记优先于排队标记', async () => {
  const app = fixture()
  const queued = question('待接续')
  const cancelled = question('已停止')
  const insert = app.db.prepare(`INSERT INTO turns(id,question,state,runPhase,stopped)
    VALUES(?,?,'writing','queued',?)`)
  insert.run(queued.id, queued.question, 0)
  insert.run(cancelled.id, cancelled.question, 1)
  app.reopen()
  await app.chat.shutdown()
  expect(app.chat.get(queued.id)).toMatchObject({ state: 'done', answer: '答复1', generation: 0 })
  expect(app.chat.get(cancelled.id)).toMatchObject({ state: 'interrupted', stopped: true })
  expect(app.requests).toHaveLength(1)
})

test('IM 简码与无痕选择及收件箱绑定一起提交，恢复不再次消费卡片或创建新轮', async () => {
  const app = fixture()
  const { chat, db } = app
  const parent = randomUUID()
  const card = randomUUID()
  app.hold()
  chat.ask(question('暂缓首轮'))
  await expect.poll(() => app.requests.length).toBe(1)
  db.prepare("INSERT INTO turns(id,question,state,memoryDisabled) VALUES(?,'路线','done',1)").run(parent)
  db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,created,updated)
    VALUES(?,1,?,'pending',?,1,1)`).run(card, parent,
    JSON.stringify([{ id: 'q', question: '交通', options: [{ id: 'a', label: '步行' }, { id: 'b', label: '地铁' }] }]))
  await expect(chat.askAndWait(question('1B'), {
    sourceChannel: 'telegram', onTurnInserted() { throw Error('绑定撤销') },
  })).rejects.toThrow('绑定撤销')
  expect(chat.get(parent)?.clarification?.status).toBe('pending')
  app.inbound('1B')
  const reply = chat.timeline().at(-1)!
  expect(reply).toMatchObject({ state: 'writing', memoryDisabled: true, sourceChannel: 'telegram' })
  expect(chat.ask({ id: reply.id, question: '1B' }, { sourceChannel: 'telegram' })).toBe(204)
  expect(chat.get(parent)?.clarification).toMatchObject({ status: 'answered', replyTurnId: reply.id })
  app.reopen()
  await app.channels.startup()
  expect(app.requests).toHaveLength(2)
  expect(app.requests[1]?.at(-1)).toContain('地铁')
  expect(app.replies).toEqual(['答复2'])
  expect(app.chat.get(reply.id)).toMatchObject({ state: 'done', generation: 0, memoryDisabled: true })
  expect(app.chat.timeline()).toHaveLength(3)
})

test.each(['排队中', '重启后'])('IM %s撤销配对时，在执行前拒绝并结算收件箱', async mode => {
  const app = fixture()
  const release = app.hold()
  app.chat.ask(question('占位'))
  app.inbound('撤销授权')
  const id = app.chat.timeline().at(-1)!.id
  await expect.poll(() => app.requests.length).toBe(1)
  if (mode === '重启后') {
    writeFileSync(join(app.home, 'channels.secret'), JSON.stringify({
      telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['different'] },
    }))
    app.reopen()
    await app.channels.startup()
  } else {
    await app.channels.removeTelegram()
    release()
    await app.channels.waitForIdle()
  }
  expect(app.requests).toHaveLength(1)
  expect(app.chat.get(id)?.state).toBe('interrupted')
  expect(app.db.prepare(`SELECT state,last_error AS lastError FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
    .toMatchObject({ state: 'failed', lastError: expect.stringMatching(/授权|认证/) })
  expect(app.replies).toEqual([])
})

test.each(['模型', '通道'])('恢复缺少两份凭据时保留 IM 绑定，先配置%s也只执行与回信一次', async first => {
  const app = fixture()
  app.hold()
  app.inbound('重启时仍在执行')
  app.inbound('需要配置')
  const running = app.chat.timeline()[0]!.id
  const id = app.chat.timeline().at(-1)!.id
  await expect.poll(() => app.requests.length).toBe(1)
  const backup = join(app.home, 'backup')
  const copy = join(app.home, 'restored')
  createBackup(app.db, app.home, backup)
  restoreBackup(backup, copy)
  app.reopen(copy)
  await app.channels.startup()
  const inbox = () => app.db.prepare(`SELECT turn_id AS turnId,state,attempts FROM event_inbox WHERE source IN ('telegram','feishu') ORDER BY seq`).all()
  const pending = [running, id].map(turnId => ({ turnId, state: 'pending', attempts: 0 }))
  expect(inbox()).toEqual(pending)
  const account = openAccount(app.home, app.db, async () =>
    Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
  const routes = accountRoutes({ ...account, valid: () => true }, app.chat.resumeQueued)
  const configureModel = async () => {
    const response = await routes.request('http://localhost/private/model', {
      method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ base: 'https://example.invalid/v1', model: 'new', key: 'synthetic-key' }),
    })
    expect(response.status).toBe(204)
  }
  const configureChannel = async () => {
    expect((await app.channels.configureTelegram({
      botToken: 'synthetic-bot', allowedChatIds: ['owner'], enabled: true,
    })).status).toBe(200)
  }
  await (first === '模型' ? configureModel() : configureChannel())
  await app.channels.waitForIdle()
  expect(app.db.prepare('SELECT runPhase FROM turns WHERE id=?').pluck().get(id)).toBe('queued')
  expect(app.chat.get(running)).toMatchObject({ state: 'interrupted', generation: 0 })
  expect(inbox()).toEqual(pending)
  await (first === '模型' ? configureChannel() : configureModel())
  await app.channels.waitForIdle()
  expect(inbox()).toEqual(pending.map(row => ({ ...row, state: 'done' })))
  expect(app.chat.get(running)).toMatchObject({ state: 'done', generation: 1 })
  expect(app.chat.get(id)).toMatchObject({ state: 'done', generation: 0 })
  expect(app.replies).toEqual(['答复2', '答复3'])
  expect(app.requests).toHaveLength(3)
  expect(app.requests[2]?.join(' ')).toMatch(/重启时仍在执行.*答复2.*需要配置/)
})

test('恢复时停止缺少通道凭据的队首后立即放行后续 Web 轮', async () => {
  const app = fixture()
  app.hold()
  app.chat.ask(question('占位'))
  app.inbound('暂停')
  const im = app.chat.timeline().at(-1)!.id
  const tail = question('后继')
  app.chat.ask(tail)
  await expect.poll(() => app.requests.length).toBe(1)
  rmSync(join(app.home, 'channels.secret'))
  app.reopen()
  await app.channels.startup()
  expect(app.requests).toHaveLength(1)
  expect(app.chat.stop(im)).toBe(202)
  expect(await app.chat.waitForTurn(tail.id)).toMatchObject({ state: 'done' })
  expect(app.requests).toHaveLength(2)
  expect(app.requests[1]?.at(-1)).toContain('后继')
})

test('持续拒绝首次执行时先持久结算中断再运行后继', async () => {
  const app = fixture()
  const first = question('无法开始')
  app.db.exec(`CREATE TEMP TRIGGER never_claim BEFORE UPDATE OF runPhase ON turns
    WHEN NEW.runPhase='running' AND NEW.question='无法开始'
    BEGIN SELECT RAISE(ABORT,'temporary'); END`)
  const a = app.chat.askAndWait(first)
  const b = await app.chat.askAndWait(question('后继'))
  expect((await a).turn).toMatchObject({ state: 'interrupted', stopped: false })
  expect(b.turn?.state).toBe('done')
  expect(app.requests).toHaveLength(1)
  expect(app.requests[0]?.join(' ')).toContain('无法开始')
  expect(app.phases()[0]).toMatchObject({ runPhase: 'settled' })
})

test('前台领取瞬时失败时原位重试，后继不能越过仍在排队的前轮', async () => {
  const app = fixture()
  let failures = 0
  app.db.function('refuse_once', () => Number(failures++ === 0))
  app.db.exec(`CREATE TEMP TRIGGER refuse_claim BEFORE UPDATE OF runPhase ON turns
    WHEN NEW.runPhase='running' AND refuse_once()
    BEGIN SELECT RAISE(ABORT,'temporary'); END`)
  const a = app.chat.askAndWait(question('先执行'))
  const b = await app.chat.askAndWait(question('要求按序'))
  expect((await a).turn?.state).toBe('done')
  expect(b.turn?.state).toBe('done')
  expect(app.requests[1]?.join(' ')).toMatch(/先执行.*答复1.*要求按序/)
})

test('收件箱首次领取失败后无需新消息唤醒，自动完成已接收的消息', async () => {
  const app = fixture()
  let failures = 0
  app.db.function('inbox_refuse_once', () => Number(failures++ === 0))
  app.db.exec(`CREATE TEMP TRIGGER refuse_inbox BEFORE UPDATE OF state ON event_inbox
    WHEN NEW.state='claimed' AND inbox_refuse_once()
    BEGIN SELECT RAISE(ABORT,'临时写入故障'); END`)
  expect(app.inbound('已接收')).toBe(true)
  await expect.poll(() => app.replies.length, { timeout: 1200 }).toBe(1)
  await app.channels.waitForIdle()
  expect(app.requests).toHaveLength(1)
  expect(app.db.prepare(`SELECT state,attempts FROM event_inbox WHERE source IN ('telegram','feishu')`).get()).toEqual({ state: 'done', attempts: 0 })
})

test('对话先耗尽关停时间时，在途 IM 不固化临时中断，重启仍按原轮重试', async () => {
  const app = fixture()
  app.hold()
  app.inbound('等待中断')
  await expect.poll(() => app.requests.length).toBe(1)
  const id = app.chat.timeline()[0]!.id
  await Promise.all([app.chat.shutdown(5), app.channels.shutdown(300)])
  expect(app.replies).toEqual([])
  expect(app.db.prepare(`SELECT turn_id AS turnId,state,attempts FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
    .toEqual({ turnId: id, state: 'pending', attempts: 0 })
  expect(app.db.prepare(`SELECT COUNT(*) FROM outbox WHERE surface!='web'`).pluck().get()).toBe(0)
  app.reopen()
  await app.channels.startup()
  expect(app.chat.get(id)).toMatchObject({ generation: 1, state: 'done' })
  expect(app.requests).toHaveLength(2)
  expect(app.replies).toEqual(['答复2'])
})

test('排队期间凭据丢失时保留队位，重新配置后继续按序执行', async () => {
  const app = fixture()
  const release = app.hold()
  const first = app.chat.askAndWait(question('正在执行'))
  app.inbound('手机等待')
  const last = question('网页等待')
  app.chat.ask(last)
  await expect.poll(() => app.requests.length).toBe(1)
  rmSync(join(app.home, 'model.secret'))
  release()
  await first
  await new Promise(resolve => setImmediate(resolve))
  expect(app.phases().slice(1)).toMatchObject([{ runPhase: 'queued' }, { runPhase: 'queued' }])
  writeFileSync(join(app.home, 'model.secret'), JSON.stringify({
    base: 'https://example.invalid/v1', model: 'restored', key: 'synthetic-restored',
  }))
  app.chat.resumeQueued()
  await app.chat.waitForTurn(last.id)
  await app.channels.waitForIdle()
  expect(app.requests[2]?.join(' ')).toMatch(/手机等待.*答复2.*网页等待/)
  expect(app.replies).toEqual(['答复2'])
})

test('领取及首次中断更新都被 SQLite 忽略时，在中断提交前不能放行后继', async () => {
  const app = fixture()
  let ignored = false
  app.db.function('ignore_settlement', () => {
    if (ignored) return 0
    ignored = true
    return 1
  })
  app.db.exec(`CREATE TEMP TRIGGER ignore_updates BEFORE UPDATE OF runPhase ON turns
    WHEN NEW.question='故障轮' AND
      (NEW.runPhase='running' OR (NEW.runPhase='settled' AND ignore_settlement()))
    BEGIN SELECT RAISE(IGNORE); END`)
  const first = app.chat.askAndWait(question('故障轮'))
  const second = app.chat.askAndWait(question('后继轮'))
  expect((await first).turn?.state).toBe('interrupted')
  expect((await second).turn?.state).toBe('done')
  expect(app.requests[0]?.join(' ')).toContain('故障轮')
})

test('收件箱领取退避遇到关停立即取消，保留消息和尝试次数', async () => {
  const app = fixture()
  let claims = 0
  app.db.function('count_claim', () => ++claims)
  app.db.exec(`CREATE TEMP TRIGGER refuse_inbox BEFORE UPDATE OF state ON event_inbox
    WHEN NEW.state='claimed' BEGIN SELECT count_claim(); SELECT RAISE(ABORT,'临时写入故障'); END`)
  app.inbound('等待领取')
  expect(claims).toBe(1)
  await app.channels.shutdown(100)
  await new Promise(resolve => setTimeout(resolve, 75))
  expect(claims).toBe(1)
  expect(app.db.prepare(`SELECT state,attempts FROM event_inbox WHERE source IN ('telegram','feishu')`).get()).toEqual({ state: 'pending', attempts: 0 })
  app.reopen()
  await app.channels.startup()
  expect(app.replies).toEqual(['答复1'])
})

const telegram = { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['owner'] }

async function pendingRecovery() {
  const app = fixture()
  app.hold()
  app.inbound('原手机问题')
  const id = app.chat.timeline()[0]!.id
  await expect.poll(() => app.requests.length).toBe(1)
  const saved = join(app.home, 'snapshot')
  const restored = join(app.home, 'restored')
  createBackup(app.db, app.home, saved)
  restoreBackup(saved, restored)
  writeFileSync(join(restored, 'model.secret'), JSON.stringify({
    base: 'https://example.invalid/v1', model: 'sample', key: 'synthetic-test-only',
  }))
  app.reopen(restored)
  await app.channels.startup()
  expect(app.chat.get(id)).toMatchObject({ state: 'interrupted', stopped: false, pendingRecovery: true })
  return { app, id }
}

test('待恢复 IM 在重新连接前拒绝 Web 改写，重试只绑定原始问题和恢复代次', async () => {
  const { app, id } = await pendingRecovery()
  expect(app.chat.edit(id, '私有的网页草稿')).toBe(409)
  expect(app.chat.retry(id)).toBe(409)
  expect(app.chat.get(id)).toMatchObject({ question: '原手机问题', generation: 0 })
  await app.channels.configureTelegram(telegram)
  await app.channels.waitForIdle()
  expect(app.requests[1]?.at(-1)).toContain('原手机问题')
  expect(app.chat.get(id)).toMatchObject({ generation: 1, state: 'done' })
  expect(app.db.prepare(`SELECT turn_generation AS turnGeneration,state FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
    .toEqual({ turnGeneration: 1, state: 'done' })
  expect(app.replies).toEqual(['答复2'])
})

test('待恢复 IM 已中断仍可手动停止，放行后继，重连仅发送停止说明', async () => {
  const { app, id } = await pendingRecovery()
  const tail = question('下一问')
  expect(app.chat.ask(tail)).toBe(202)
  expect(app.chat.stop(id)).toBe(202)
  expect(app.chat.stop(id)).toBe(409)
  expect(app.chat.get(id)?.pendingRecovery).toBeFalsy()
  expect(await app.chat.waitForTurn(tail.id)).toMatchObject({ state: 'done' })
  expect(app.chat.get(id)).toMatchObject({ stopped: true, generation: 0 })
  await app.channels.configureTelegram(telegram)
  await app.channels.waitForIdle()
  expect(app.requests.map(r => r.at(-1))).toEqual(['原手机问题', '下一问'].map(s => expect.stringContaining(s)))
  expect(app.replies).toEqual(['本轮回答已在工作台手动停止。'])
})

test.each(['已送达', '已固定'])('IM 回信%s后解除配对，Web 编辑与重试不再需要通道授权', async mode => {
  const app = fixture()
  const blocked = gate()
  if (mode === '已固定') app.send.mockImplementationOnce(async () => {
    await blocked.wait
    return Response.json({ ok: true, result: { message_id: 1 } })
  })
  app.inbound('原问题')
  const id = app.chat.timeline()[0]!.id
  try {
    await expect.poll(() => app.send.mock.calls.length).toBe(1)
    if (mode === '已送达') await app.channels.waitForIdle()
    await app.channels.removeTelegram()
    expect(app.chat.edit(id, '网页新题')).toBe(202)
    expect(await app.chat.waitForTurn(id)).toMatchObject({ question: '网页新题', answer: '答复2', state: 'done' })
    expect(app.chat.retry(id)).toBe(202)
    expect(await app.chat.waitForTurn(id)).toMatchObject({ answer: '答复3', generation: 2, state: 'done' })
    if (mode === '已固定') expect(app.db.prepare(`SELECT text FROM outbox WHERE surface!='web' AND kind='im_reply'`).pluck().get()).toContain('答复1')
  } finally {
    blocked.release()
    await app.channels.waitForIdle()
  }
  expect(app.send).toHaveBeenCalledOnce()
})

test('备份中未绑定的已确认媒体在仅恢复通道时不下载、不计费，模型就绪后自动继续', async () => {
  const app = fixture()
  const blocked = gate()
  app.download.mockImplementationOnce(async () => { await blocked.wait; return new Response('old') })
  app.inbound('查看文件', true)
  await expect.poll(() => app.download.mock.calls.length).toBe(1)
  const backup = join(app.home, 'backup')
  const copy = join(app.home, 'copy')
  createBackup(app.db, app.home, backup)
  restoreBackup(backup, copy)
  await app.channels.shutdown(0)
  blocked.release()
  await app.channels.waitForIdle()
  app.reopen(copy)
  await app.channels.startup()
  await app.channels.configureTelegram(telegram)
  await app.channels.waitForIdle()
  const inbox = () => app.db.prepare(`SELECT state,attempts,turn_id AS turnId FROM event_inbox WHERE source IN ('telegram','feishu')`).get()
  expect(inbox()).toEqual({ state: 'pending', attempts: 0, turnId: null })
  expect(app.download).toHaveBeenCalledTimes(1)
  expect(app.replies).toEqual([])
  writeFileSync(join(copy, 'model.secret'), JSON.stringify({
    base: 'https://example.invalid/v1', model: 'sample', key: 'synthetic-restored',
  }))
  app.chat.resumeQueued()
  await app.channels.waitForIdle()
  expect(inbox()).toEqual({ state: 'done', attempts: 0, turnId: expect.any(String) })
  expect(app.requests).toHaveLength(1)
  expect(app.replies).toEqual(['答复1'])
})

test.each(['ABORT', 'IGNORE'])('IM 恢复换代登记首次遇到 SQLite %s，原位重试并保持队列与回信顺序', async action => {
  const { app, id } = await pendingRecovery()
  const next = question('后继网页问题')
  app.chat.ask(next)
  let attempts = 0
  app.db.function('fail_first_restart', () => Number(++attempts === 1))
  app.db.exec(`CREATE TEMP TRIGGER block_restart BEFORE UPDATE OF state ON turns
    WHEN OLD.state='interrupted' AND NEW.state='writing' AND fail_first_restart()
    BEGIN SELECT RAISE(${action === 'IGNORE' ? 'IGNORE' : "ABORT,'模拟故障'"}); END`)
  await app.channels.configureTelegram(telegram)
  await app.channels.waitForIdle()
  await app.chat.waitForTurn(next.id)
  expect(attempts).toBe(2)
  expect(app.db.prepare(`SELECT turn_generation AS turnGeneration FROM event_inbox WHERE source IN ('telegram','feishu')`).pluck().get()).toBe(1)
  expect(app.chat.get(id)).toMatchObject({ generation: 1, state: 'done' })
  expect(app.requests[2]?.join(' ')).toMatch(/原手机问题.*答复2.*后继网页问题/)
  expect(app.replies).toEqual(['答复2'])
  expect(app.db.prepare(`SELECT state,attempts FROM event_inbox WHERE source IN ('telegram','feishu')`).get()).toEqual({ state: 'done', attempts: 0 })
})

test.each(['图片', '模型'])('执行中%s失败，中断结算先被忽略再抛错，写入成功前不释放队位', async cause => {
  const app = fixture(cause === '图片')
  const first = cause === '图片' ? picture() : question('上游报错')
  if (cause === '模型') app.model.mockResolvedValueOnce(Response.json({ error: { message: 'bad request' } }, { status: 400 }))
  let attempts = 0
  app.db.function('settlement_attempt', () => ++attempts)
  app.db.exec(`CREATE TEMP TRIGGER refuse_interrupt BEFORE UPDATE OF state ON turns
    WHEN OLD.runPhase='running' AND NEW.state='interrupted'
    BEGIN SELECT CASE settlement_attempt() WHEN 1 THEN RAISE(IGNORE) WHEN 2 THEN RAISE(ABORT,'故障') END; END`)
  const pending = app.chat.askAndWait(first)
  const next = app.chat.askAndWait(question('后续'))
  expect((await pending).turn).toMatchObject({ state: 'interrupted', failure: { message: expect.any(String) } })
  expect(attempts).toBe(3)
  expect((await next).turn?.state).toBe('done')
  expect(app.requests.at(-1)?.join(' ')).toContain(first.question)
  expect(app.phases()[0]).toMatchObject({ state: 'interrupted', runPhase: 'settled' })
})

test('媒体绑定时立即准入下载期间积压的连续文字，后到 Web 不能越过它们', async () => {
  const app = fixture()
  const media = gate()
  app.download.mockImplementationOnce(async () => { await media.wait; return new Response('file') })
  const release = app.hold()
  app.inbound('媒体甲', true)
  await expect.poll(() => app.download.mock.calls.length).toBe(1)
  app.inbound('文字乙')
  app.inbound('文字丙')
  expect(app.chat.timeline()).toEqual([])
  media.release()
  await expect.poll(() => app.requests.length).toBe(1)
  const web = question('桌面丁')
  app.chat.ask(web)
  expect(app.chat.timeline().map(t => t.question)).toEqual(['媒体甲', '文字乙', '文字丙', '桌面丁'])
  release()
  await app.channels.waitForIdle()
  await app.chat.waitForTurn(web.id)
  expect(app.requests[3]?.join(' ')).toMatch(/媒体甲.*答复1.*文字乙.*答复2.*文字丙.*答复3.*桌面丁/)
  expect(app.replies).toEqual(['答复1', '答复2', '答复3'])
})

test('恢复登记故障期间停止 IM 会取消退避，后继可执行，迟到的恢复不再启动', async () => {
  const { app, id } = await pendingRecovery()
  const next = question('接续问题')
  app.chat.ask(next)
  app.db.exec(`CREATE TEMP TRIGGER block_generation BEFORE UPDATE OF generation ON turn_output
    BEGIN SELECT RAISE(IGNORE); END`)
  await app.channels.configureTelegram(telegram)
  expect(app.chat.get(id)).toMatchObject({ generation: 0, pendingRecovery: true })
  expect(app.requests).toHaveLength(1)
  expect(app.replies).toEqual([])
  expect(app.chat.stop(id)).toBe(202)
  app.db.exec('DROP TRIGGER block_generation')
  await app.chat.waitForTurn(next.id)
  await app.channels.waitForIdle()
  expect(app.requests).toHaveLength(2)
  expect(app.requests[1]?.at(-1)).toContain('接续问题')
  expect(app.replies).toEqual(['本轮回答已在工作台手动停止。'])
  expect(app.chat.get(id)).toMatchObject({ generation: 0, stopped: true })
})

test('缺少快照的旧 IM 记录不能把不匹配代次的 Web 答复发回通道', async () => {
  const app = fixture()
  const turn = question('已修改')
  app.db.prepare("INSERT INTO turns(id,question,state,answer,sourceChannel) VALUES(?,?,'done','桌面答复','telegram')")
    .run(turn.id, turn.question)
  app.db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,1)').run(turn.id)
  app.db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,turn_id,turn_generation,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'telegram','stale','owner','owner','{"text":"旧题","media":[]}',?,0,0,'human','telegram:stale',0,'telegram:stale',1)`).run(randomUUID(), turn.id)
  await app.channels.startup()
  expect(app.db.prepare(`SELECT state FROM event_inbox WHERE source IN ('telegram','feishu')`).get())
    .toEqual({ state: 'failed' })
  expect(app.db.prepare(`SELECT COUNT(*) FROM outbox WHERE surface!='web'`).pluck().get()).toBe(0)
  expect(app.replies).toEqual([])
  expect(app.requests).toEqual([])
})
