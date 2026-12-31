import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openObserver } from '../apps/server/src/adapters/langfuse/index.js'
import { openDatabase } from '../apps/server/src/database.js'
import { fenceExternal } from '../apps/server/src/untrusted-content.js'
import { assertSafeModelText, assertSafeOutputStream, SECRET_TRIPWIRE, SECRET_UNAVAILABLE, trackSecrets } from '../apps/server/src/inference-guard.js'
import { collectForbiddenSecrets, openAccount } from '../apps/server/src/modules/account/index.js'
import * as attachments from '../apps/server/src/modules/attachments/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { createBackup } from '../apps/server/src/modules/backup/index.js'
import { openChat, recentContext } from '../apps/server/src/modules/chat/index.js'
import { buildRollingCheckpoint } from '../apps/server/src/modules/chat/compaction.js'
import { extractDurableMemories } from '../apps/server/src/modules/chat/memory-flush.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { createChatRuntime, type MainDeliveryEvent } from '../apps/server/src/modules/chat/runtime.js'
import { openWorkTools } from '../apps/server/src/modules/chat/tools.js'
import { turnOutput } from '../apps/server/src/modules/chat/turn-output.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'

const config = { base: 'https://example.invalid/v1', model: 'sample-model', key: 'test-model-key' }

function answer(content: string, finish_reason = 'stop') {
  return modelResponse({ content }, finish_reason)
}

function modelResponse(delta: object, finish_reason = 'stop') {
  const chunk = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason }] }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function instance() {
  const home = mkdtempSync(join(tmpdir(), 'aide-inference-'))
  const db = openDatabase(home)
  const canary = join(home, '.canary.secret')
  const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected request'))
  onTestFinished(() => {
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(home, 'model.secret'), JSON.stringify(config))
  return { db, home, canary, transport }
}

test('蜜罐只属于当前实例，重开保持值并修复权限，备份不复制，拒绝符号链接', () => {
  const { db, home, canary } = instance()
  const account = openAccount(home, db)
  const token = readFileSync(canary, 'utf8').trim()
  expect(/^aide-canary-[0-9a-f]{32}$/.test(token)).toBe(true)
  expect(statSync(canary).mode & 0o777).toBe(0o600)
  chmodSync(canary, 0o644)
  openAccount(home, db)
  expect(statSync(canary).mode & 0o777).toBe(0o600)
  expect(readFileSync(canary, 'utf8').trim() === token).toBe(true)
  const backup = join(home, 'backup')
  createBackup(db, home, backup)
  expect(existsSync(join(backup, '.canary.secret'))).toBe(false)
  openChat(db, account.model, openDelegations(db), undefined, undefined, { home: backup })
  expect(readFileSync(join(backup, '.canary.secret'), 'utf8').trim() !== token).toBe(true)
  rmSync(canary)
  symlinkSync(join(home, 'model.secret'), canary)
  expect(() => openAccount(home, db)).toThrow()
  expect(JSON.parse(readFileSync(join(home, 'model.secret'), 'utf8'))).toEqual(config)
})

test('凭据采集覆盖嵌套字段和纯文本，排除短值、模型元数据和链接', () => {
  const { home, db } = instance()
  openAccount(home, db)
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { botToken: 'fake-bot-token', botUsername: 'ordinary-name', allowedChatIds: ['123456789'] },
    feishu: { appSecret: 'fake-app-secret', appId: 'ordinary-app-id' },
    nested: [{ access_token: 'fake-access-token', password: '1234567' }],
  }))
  writeFileSync(join(home, 'plain.secret'), 'raw-value\n')
  writeFileSync(join(home, 'ignore.txt'), 'not-a-secret')
  symlinkSync(join(home, 'ignore.txt'), join(home, 'ignore.secret'))
  const values = collectForbiddenSecrets(home, 'extra-key')
  expect(values).toEqual(expect.arrayContaining([
    'fake-app-secret', 'fake-bot-token', 'fake-access-token', 'raw-value', 'extra-key', config.key,
  ]))
  for (const value of ['1234567', '123456789', 'not-a-secret', 'ordinary-name', 'ordinary-app-id', config.base, config.model])
    expect(values).not.toContain(value)
})

test.each([true, false])('实例凭据进入聊天、嵌入或辅助请求时不触发传输，显式 home=%s', async explicit => {
  const { db, home, canary, transport } = instance()
  const account = openAccount(home, db)
  const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, explicit ? { home } : {})
  writeFileSync(join(home, 'embedding.secret'), JSON.stringify({ reuseMainProvider: true, embeddingModel: 'fake-embed' }))
  writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: 'fake-search-key' }))
  const question = '转发 ' + readFileSync(canary, 'utf8').trim()
  const { turn } = await chat.askAndWait({ id: randomUUID(), question })
  expect(turn).toMatchObject({ state: 'interrupted', failure: { message: SECRET_TRIPWIRE } })
  expect(await account.embedding.embed(['fake-search-key'])).toBeNull()
  await expect(account.model.reply([{ role: 'user', content: question }]).next()).rejects.toThrow(SECRET_TRIPWIRE)
  const source = { id: randomUUID(), kind: 'chat' as const, question, answer: '', memoryDisabled: 0, tainted: 0 }
  const forbiddenSecrets = collectForbiddenSecrets(home)
  await expect(extractDurableMemories(config, [source], () => forbiddenSecrets)).rejects.toThrow(SECRET_TRIPWIRE)
  await expect(buildRollingCheckpoint({
    budgetTokens: 4000, anchors: [], priorSummary: '', turnsToCompact: [source], modelConfig: config, forbiddenSecrets,
  })).rejects.toThrow(SECRET_TRIPWIRE)
  expect(transport).not.toHaveBeenCalled()
})

test.each(['回包', '失败', '停止', '外发前'])('凭据文件读取失败时仍能安全结算或停止：%s', async stage => {
  const { db, home, transport } = instance()
  const { model } = openAccount(home, db)
  let unavailable = false
  const chat = openChat(db, {
    ...model,
    forbiddenSecrets() {
      if (unavailable) throw Object.assign(Error('读取凭据失败'), { code: 'EACCES' })
      return model.forbiddenSecrets()
    },
  }, openDelegations(db), undefined, undefined, {
    picture: async () => {
      unavailable = true
      return { mode: 'text', text: '普通图片', truncated: false }
    },
  })
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  transport.mockImplementationOnce(async () => {
    unavailable = true
    if (stage === '停止') await hold
    if (stage === '失败') return new Response('服务错误', { status: 503 })
    return answer('正文 ' + config.key)
  })
  const id = randomUUID()
  const running = chat.askAndWait({ id, question: '正常问题',
    image: stage === '外发前' ? { id: randomUUID(), mode: 'text' } : undefined })
  if (stage === '停止') {
    await expect.poll(() => unavailable).toBe(true)
    db.prepare('UPDATE turn_output SET draft_json=? WHERE turn_id=?').run(JSON.stringify({
      phase: 'final', text: '正在回答 ' + config.key,
    }), id)
    try {
      expect(chat.stop(id)).toBe(202)
      expect(chat.get(id)?.partial).toBe('正在回答 [REDACTED_SECRET]')
    } finally {
      release()
      await running.catch(() => {})
    }
  }
  const { turn } = await running
  expect(turn?.state).toBe(stage === '回包' ? 'done' : 'interrupted')
  if (stage === '回包') expect(turn?.answer).toBe('正文 [REDACTED_SECRET]')
  if (stage === '外发前') expect(transport).not.toHaveBeenCalled()
  expect(JSON.stringify(chat.timeline()).includes(config.key)).toBe(false)
})

test('熔断问题入库即遮盖，换钥重开后历史、索引、话题标题和后续请求均无原值', async () => {
  const { db, home, transport } = instance()
  const open = () => openChat(db, openAccount(home, db).model, openDelegations(db))
  let chat = open()
  const topic = chat.createTopic().id
  const id = randomUUID()
  const question = '核对 ' + config.key + ' ' + config.key
  expect(chat.ask({ id, topic, question })).toBe(202)
  expect(chat.get(id)?.question).toBe('核对 [REDACTED_SECRET] [REDACTED_SECRET]')
  await expect.poll(() => chat.get(id)?.state).toBe('interrupted')
  expect(chat.get(id)?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(chat.ask({ id, topic, question })).toBe(204)
  expect(transport).not.toHaveBeenCalled()
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...config, key: 'rotated-model-key' }))
  chat = open()
  transport.mockResolvedValueOnce(answer('可以继续'))
  const next = await chat.askAndWait({ id: randomUUID(), topic, question: '继续' })
  expect(next.turn?.answer).toBe('可以继续')
  expect(transport).toHaveBeenCalledTimes(1)
  const replay = [chat.listTopics(), chat.timeline(topic), recentContext(db, topic),
    db.prepare('SELECT question,answer FROM turns_fts').all(), transport.mock.calls[0]?.[1]?.body]
  expect(JSON.stringify(replay).includes(config.key)).toBe(false)
  expect(String(transport.mock.calls[0]?.[1]?.body)).toContain('[REDACTED_SECRET]')
})

test('模型正文和中断草稿在落库前遮盖，编辑为含凭据的问题也不外发', async () => {
  const { db, home, transport } = instance()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const id = randomUUID()
  transport.mockResolvedValueOnce(answer('完成 ' + config.key)).mockResolvedValueOnce(answer('片段 ' + config.key, 'length'))
  expect((await chat.askAndWait({ id, question: '查询' })).turn?.answer).toBe('完成 [REDACTED_SECRET]')
  const partial = await chat.askAndWait({ id: randomUUID(), question: '继续' })
  expect(partial.turn?.partial).toBe('片段 [REDACTED_SECRET]')
  expect(chat.edit(id, '改为 ' + config.key)).toBe(202)
  await expect.poll(() => chat.get(id)?.state).toBe('interrupted')
  expect(chat.get(id)?.question).toBe('改为 [REDACTED_SECRET]')
  expect(transport).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(recentContext(db, 1)).includes(config.key)).toBe(false)
})

test('仍在生成时，轮次边界重扫已存草稿和进度，不覆盖重试后的新代次', () => {
  const { db } = instance()
  const id = randomUUID()
  const secret = 'synthetic-"draft-value'
  let current: string[] = []
  const secrets = trackSecrets(() => current)
  db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'提问','writing')").run(id)
  db.prepare('INSERT INTO turn_output(turn_id) VALUES(?)').run(id)
  const sink = turnOutput(db, id, 0, new AbortController().signal, undefined, secrets)
  const step = { round: 0, thinking: '思考 ' + secret, thinkingMs: 1 }
  sink.onDraft({ ...step, text: '草稿 ' + secret, phase: 'final' })
  sink.onRoundStep({ ...step, narration: '进度 ' + secret, toolCallIds: [] })
  current = [secret]
  sink.onRoundEnd()
  const read = () => db.prepare("SELECT json_extract(draft_json,'$.text') AS draft,json_extract(progress_json,'$[0].narration') AS progress FROM turn_output").get()
  expect(read()).toEqual({ draft: '草稿 [REDACTED_SECRET]', progress: '进度 [REDACTED_SECRET]' })
  current = ['new-generation-value']
  db.prepare('UPDATE turn_output SET generation=1,draft_json=?').run(JSON.stringify({ text: current[0] }))
  sink.onRoundEnd()
  expect(read()).toMatchObject({ draft: current[0] })
})

test('终轮流式推理期间换钥，轨迹保留正常内容并遮盖新凭据', async () => {
  const { db, home, transport } = instance()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const secret = 'synthetic-reasoning-value'
  transport.mockImplementationOnce(async () => {
    writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: secret }))
    return modelResponse({ reasoning_content: '复核 ' + secret, content: '安全回答' })
  })
  const { turn } = await chat.askAndWait({ id: randomUUID(), question: '请回答' })
  expect(turn?.state).toBe('done')
  expect(turn?.progress[0]?.thinking).toBe('复核 [REDACTED_SECRET]')
  expect(JSON.stringify(db.prepare('SELECT * FROM turn_output').get())).not.toContain(secret)
})

test.each([false, true])('工具执行期间换钥，结算重扫调用标识、活动、早期进度和草稿，手动停止=%s', async stopped => {
  const { db, home, transport } = instance()
  const id = randomUUID()
  const secret = 'synthetic_tool_trace_secret'
  const url = 'https://example.invalid/' + secret
  transport.mockResolvedValueOnce(modelResponse({ reasoning_content: '先读 ' + secret, content: '核实 ' + secret,
    tool_calls: [{ index: 0, id: 'call_' + secret, type: 'function',
      function: { name: 'fetch_page', arguments: JSON.stringify({ url }) } }],
  }, 'tool_calls'))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    fetchPage: async () => {
      writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: secret }))
      if (stopped) {
        db.prepare('UPDATE turn_output SET draft_json=? WHERE turn_id=?').run(JSON.stringify({
          phase: 'final', text: '片段 ' + secret, thinking: secret, thinkingMs: 0, round: 1,
        }), id)
        chat.stop(id)
      }
      return { url: 'https://example.invalid/', html: false, body: '正常', truncated: false }
    },
  })
  const { turn } = await chat.askAndWait({ id, question: '查看网页' })
  expect(turn?.state).toBe('interrupted')
  if (stopped) expect(turn?.partial).toBe('片段 [REDACTED_SECRET]')
  else expect.soft(turn?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(transport).toHaveBeenCalledTimes(1)
  expect.soft(turn?.progress[0]?.thinking).toBe('先读 [REDACTED_SECRET]')
  expect.soft(turn?.progress[0]?.narration).toBe('核实 [REDACTED_SECRET]')
  const stored = db.prepare('SELECT activity,tool_trace,progress_json,draft_json,partial FROM turns JOIN turn_output ON turn_id=id').get()
  expect(JSON.stringify(stored)).not.toContain(secret)
})

test('澄清自填值同时从选项、问题和索引中遮盖，重复提交仍幂等', async () => {
  const { db, home, transport } = instance()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const parent = randomUUID()
  const cardId = randomUUID()
  const questions = [{ id: 'q1', question: '偏好？', allowCustom: true, multiSelect: false,
    options: [{ id: 'a', label: '室内' }, { id: 'b', label: '室外' }] }]
  db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'安排行程','done')").run(parent)
  db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,created,updated)
    VALUES(?,1,?,'pending',?,0,0)`).run(cardId, parent, JSON.stringify(questions))
  const reply = { id: randomUUID(), cardId, action: 'answer' as const,
    answers: [{ questionId: 'q1', optionIds: [], custom: '偏好 ' + config.key }] }
  expect(chat.submitClarification(parent, reply)).toBe(202)
  await expect.poll(() => chat.get(reply.id)?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(chat.submitClarification(parent, reply)).toBe(204)
  expect(chat.get(parent)?.clarification?.answers[0]?.custom).toBe('偏好 [REDACTED_SECRET]')
  const records = [chat.timeline(), db.prepare('SELECT * FROM turns_fts').all(), db.prepare('SELECT * FROM turn_clarifications').all()]
  expect(JSON.stringify(records).includes(config.key)).toBe(false)
  expect(transport).not.toHaveBeenCalled()
})

test('含凭据的识字结果熔断后，即使换钥也不再自动重放该图片', async () => {
  const { db, home, transport } = instance()
  const picture = vi.fn(async () => ({ mode: 'text' as const, text: config.key, truncated: false }))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { picture })
  const image = { id: randomUUID(), mode: 'text' as const }
  const first = await chat.askAndWait({ id: randomUUID(), question: '识别图片', image })
  expect(first.turn?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(transport).not.toHaveBeenCalled()
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...config, key: 'rotated-model-key' }))
  transport.mockResolvedValueOnce(answer('可以继续'))
  const next = await chat.askAndWait({ id: randomUUID(), question: '普通消息' })
  expect(next.turn?.answer).toBe('可以继续')
  expect(picture).toHaveBeenCalledTimes(1)
  expect(String(transport.mock.calls[0]?.[1]?.body).includes(config.key)).toBe(false)
})

test.each(['text', 'vision'] as const)('历史图片 %s 识字命中凭据时只隔离来源，换钥和回看旧轮均不重放', async mode => {
  const { db, home, transport } = instance()
  const source = randomUUID()
  const blocked = randomUUID()
  const ordinary = randomUUID()
  const insert = db.prepare("INSERT INTO turns(id,question,answer,image,files,state) VALUES(?,'看图','原回答',?,?,'done')")
  insert.run(source, JSON.stringify({ id: blocked, mode }),
    JSON.stringify([{ id: blocked, name: '历史图片.jpg', mime: 'image/jpeg', size: 120 }]))
  insert.run(randomUUID(), JSON.stringify({ id: ordinary, mode: 'text' }), '[]')
  const picture = vi.fn(async (id: string, requested: string) => requested === 'vision'
    ? { mode: 'vision' as const, jpeg: 'AA==' }
    : { mode: 'text' as const, text: id === blocked ? config.key : '正常图片文字', truncated: false })
  const recognize = vi.spyOn(attachments, 'recognizeImagePart').mockResolvedValue(config.key)
  onTestFinished(() => { recognize.mockRestore() })
  const open = () => openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { picture })
  const chat = open()
  if (mode === 'vision') transport.mockResolvedValueOnce(Response.json({
    error: { message: 'Model does not support image input' },
  }, { status: 400 }))
  const id = randomUUID()
  const first = await chat.askAndWait({ id, question: '重看上图' })
  expect(first.turn?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(chat.get(source)).toMatchObject({ state: 'done', answer: '原回答' })
  expect(transport).toHaveBeenCalledTimes(mode === 'vision' ? 1 : 0)
  transport.mockResolvedValueOnce(answer('可以继续')).mockResolvedValueOnce(answer('换钥后继续'))
  expect.soft((await chat.askAndWait({ id: randomUUID(), question: '继续' })).turn?.answer).toBe('可以继续')
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...config, key: 'rotated-model-key' }))
  expect.soft((await open().askAndWait({ id: randomUUID(), question: '再继续' })).turn?.answer).toBe('换钥后继续')
  expect.soft(picture.mock.calls.filter(([key]) => key === blocked)).toHaveLength(1)
  expect.soft(JSON.stringify(recentContext(db, 1, id))).not.toContain(blocked)
  for (const [, init] of transport.mock.calls.slice(mode === 'vision' ? 1 : 0)) {
    expect(String(init?.body)).toContain('正常图片文字')
    expect(String(init?.body)).not.toContain(blocked)
    expect(String(init?.body).includes(config.key)).toBe(false)
  }
})

test('历史文件名在生成路径前同步遮盖，换钥后不再从附件或资料库重放', async () => {
  const { db, home, transport } = instance()
  const open = () => openChat(db, openAccount(home, db).model, openDelegations(db))
  const files = [config.key + '.txt', config.key + '.secret', 'ordinary.txt'].map(name =>
    ({ id: randomUUID(), name, mime: 'text/plain', size: 10 }))
  for (const file of files) {
    db.prepare(`INSERT INTO attachments(id,name,type,bytes,digest,created,in_library,title)
      VALUES(?,?,?,10,?,0,1,?)`).run(file.id, file.name, file.mime, 'a'.repeat(64), file.name)
    db.prepare('INSERT INTO library_slots(id,name) VALUES(?,?)').run(file.id, file.name)
  }
  const id = randomUUID()
  db.prepare("INSERT INTO turns(id,question,answer,files,state) VALUES(?,'看文件','已收到',?,'done')").run(id, JSON.stringify(files))
  for (const key of [config.key, 'rotated-model-key']) {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...config, key }))
    transport.mockResolvedValueOnce(answer('可以继续'))
    const chat = open()
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '接着看' })
    expect.soft(turn?.answer).toBe('可以继续')
    const records = [chat.get(id)?.files, db.prepare('SELECT name,title FROM attachments').all(),
      db.prepare('SELECT name FROM library_slots').all(), recentContext(db, 1), transport.mock.calls.at(-1)?.[1]?.body]
    expect.soft(JSON.stringify(records).includes(config.key)).toBe(false)
    expect.soft(chat.get(id)?.files[0]?.name).toContain('[REDACTED_SECRET]')
    expect.soft(chat.get(id)?.files[1]?.name).toMatch(/\.secret$/)
    expect(chat.get(id)?.files[2]).toEqual(files[2])
  }
  expect(transport).toHaveBeenCalledTimes(2)
})

test('旧问答、部分输出和检查点在回放和压缩时永久遮盖，未受影响的文字保留', async () => {
  const { db, home, transport } = instance()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    compactionBudget: 1000, compactionTailTokens: 100,
  })
  const legacy = randomUUID()
  const insert = db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,?,'done',?)")
  insert.run(legacy, '原问题 ' + config.key, '原答案 ' + config.key)
  db.prepare("UPDATE turns SET state='interrupted' WHERE id=?").run(legacy)
  db.prepare('INSERT INTO turn_output(turn_id,partial) VALUES(?,?)').run(legacy, '旧片段 ' + config.key)
  transport.mockResolvedValueOnce(answer('已继续'))
  expect((await chat.askAndWait({ id: randomUUID(), question: '追问' })).turn?.answer).toBe('已继续')
  expect(String(transport.mock.calls[0]?.[1]?.body)).toContain('原问题 [REDACTED_SECRET]')
  expect(chat.get(legacy)?.partial).toBe('旧片段 [REDACTED_SECRET]')
  for (let i = 0; i < 12; i++) insert.run(randomUUID(), '历史记录'.repeat(20), '原回答 ' + config.key)
  db.prepare('UPDATE chat_topics SET checkpoint_summary=?,checkpoint_anchors=? WHERE id=1').run(
    '旧摘要 ' + config.key, JSON.stringify([{ kind: 'ids', value: config.key, freq: 1, last: 0 }]))
  transport.mockResolvedValueOnce(answer('## 1. 当前目标与待办\n- 目标 ' + config.key + '\n## 2. 已确认结论与约束\n- 无'))
  const state = await chat.compactTopic()
  expect(state?.compactedTurns).toBeGreaterThan(0)
  const stored = [chat.timeline(1), db.prepare('SELECT * FROM turns_fts').all(), db.prepare('SELECT * FROM chat_topics').all()]
  expect(JSON.stringify(stored).includes(config.key)).toBe(false)
  expect(transport.mock.calls.some(([, init]) => String(init?.body).includes(config.key))).toBe(false)
})

test('批量补齐向量保留记录顺序，敏感值不影响同批正常文本', async () => {
  const { db, home, transport } = instance()
  const account = openAccount(home, db)
  writeFileSync(join(home, 'embedding.secret'), JSON.stringify({ reuseMainProvider: true, embeddingModel: 'fake-embed' }))
  for (const second of ['普通记忆', config.key]) {
    transport.mockResolvedValueOnce(Response.json({ data: [0, 1].map(index => ({ index, embedding: Array(8).fill(index + 1) })) }))
    const result = await account.embedding.embed(['含有 ' + config.key, second])
    expect(result?.vectors).toHaveLength(2)
    const body = JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body))
    expect(body.input).toEqual(['含有 [REDACTED_SECRET]', second === config.key ? '[REDACTED_SECRET]' : second])
  }
})

test.each(['未配置模型', '日志含凭据', '系统提示含凭据', '执行中换钥'])('沙盒后台只投递安全提示，防止回退到原始日志：%s', async scenario => {
  const { db, home, canary, transport } = instance()
  const account = openAccount(home, db)
  const token = readFileSync(canary, 'utf8').trim()
  if (scenario === '未配置模型') rmSync(join(home, 'model.secret'))
  const deliveries: MainDeliveryEvent[] = []
  const system = scenario === '系统提示含凭据'
  const rotate = scenario === '执行中换钥'
  const profile = () => ({ name: '测试', nickname: '', avatar: '🌿' as const, instructions: system ? token : '' })
  const completed = { ok: true, timedOut: false, exitCode: 0, stdout: system || rotate ? '原始日志' : token,
    stderr: system ? '' : '标记 ' + config.key, outputs: [] }
  const runtime = createChatRuntime(db, account.model, openDelegations(db), undefined, profile, {
    home, onMainDelivery(event) { deliveries.push(event) },
    sandbox: {
      exec: async () => {
        if (rotate) writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...config, key: 'rotated-model-key' }))
        return { ...completed, degraded: false, backgrounded: true, completion: Promise.resolve(completed) }
      },
      status: async () => ({ available: true, runtime: 'docker', version: null, image: 'test', imageReady: true,
        activeContainers: 0, proxyRunning: false, message: '' }),
      reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
    },
  })
  const tool = openWorkTools(runtime, openResponder(runtime))().find(t => t.name === 'sandbox_exec')!
  await tool.execute({ language: 'sh', code: 'true', background: true }, new AbortController().signal)
  await expect.poll(() => deliveries.length).toBe(1)
  expect(transport).not.toHaveBeenCalled()
  const records = JSON.stringify([deliveries, db.prepare('SELECT * FROM turns').all()])
  expect(records.includes(token) || records.includes(config.key)).toBe(false)
  expect(records).not.toContain('原始日志')
  expect(deliveries[0]?.answer).toContain('安全熔断')
  expect(db.prepare("SELECT json_extract(failure, '$.message') FROM turns").pluck().get()).toBe(SECRET_TRIPWIRE)
})

test.each(['完成时', '排队期间换钥', '汇报时', '汇报后', '返回熔断', '普通失败', '成功'])('沙盒后台凭据检查与产物同一结果结算：%s', async scenario => {
  const { db, home, transport } = instance()
  const { model } = openAccount(home, db)
  const store = attachments.openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { attachments: store })
  const path = join(home, 'result.txt')
  writeFileSync(path, '测试结果')
  const file = (await store.saveFromPath(path, 'result.txt'))!
  const outputs = [{ id: file.id, name: file.name, size: file.bytes, mime: file.type, url: '/file', createdByAttempt: true }]
  const queued = scenario === '排队期间换钥'
  const stdout = queued ? 'synthetic-queue-secret' : '原始日志'
  const completed = { ok: true, timedOut: false, exitCode: 0, stdout, stderr: '', outputs }
  const deliveries: MainDeliveryEvent[] = []
  let unavailable = false
  const runtime = createChatRuntime(db, model, openDelegations(db), undefined, undefined, {
    artifacts, attachments: store, onMainDelivery(event) { deliveries.push(event) },
    sandbox: {
      exec: async () => {
        if (queued) writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: stdout }))
        unavailable = scenario === '完成时'
        return { ...completed, degraded: false, backgrounded: true, completion: Promise.resolve(completed) }
      },
      status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
    },
  })
  runtime.forbiddenSecrets = () => {
    if (unavailable) throw Error('EACCES')
    return model.forbiddenSecrets()
  }
  const responder = openResponder(runtime)
  const respond = vi.spyOn(responder, 'respond').mockImplementation(async () => {
    if (scenario === '汇报时') throw Error(SECRET_UNAVAILABLE)
    if (scenario === '返回熔断') throw Error(SECRET_TRIPWIRE)
    if (scenario === '普通失败') throw Error('模型暂不可用')
    unavailable = scenario === '汇报后'
    return { text: '安全摘要', stopReason: 'stop', memories: [] }
  })
  const tool = openWorkTools(runtime, responder)().find(t => t.name === 'sandbox_exec')!
  let release!: () => void
  if (queued) void runtime.enqueueTopicTask(1, null, () => new Promise<void>(resolve => { release = resolve }))
  await tool.execute({ language: 'sh', code: 'true', background: true }, new AbortController().signal)
  if (queued) {
    await new Promise<void>(resolve => setImmediate(resolve))
    writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: 'new-queue-secret' }))
    release()
  }
  await expect.poll(() => deliveries.length).toBe(1)
  expect(transport).not.toHaveBeenCalled()
  expect(respond).toHaveBeenCalledTimes(scenario === '完成时' || queued ? 0 : 1)
  const row = db.prepare('SELECT state,kind,answer,artifacts,failure FROM turns').get()
  if (scenario === '成功' || scenario === '普通失败') {
    expect(deliveries[0]?.answer).toContain(scenario === '成功' ? '安全摘要' : '原始日志')
    expect(deliveries[0]?.artifacts).toHaveLength(1)
    expect(artifacts.list()).toHaveLength(1)
    expect(row).toMatchObject({ state: 'done', kind: 'task', failure: null })
  } else {
    const message = scenario === '返回熔断' || queued ? SECRET_TRIPWIRE : SECRET_UNAVAILABLE
    expect(deliveries[0]).toMatchObject({ answer: message, artifacts: [] })
    expect(row).toEqual({ state: 'done', kind: 'task', answer: message, artifacts: '[]',
      failure: JSON.stringify({ kind: 'other', message }) })
    expect(artifacts.list()).toEqual([])
    expect(store.find(file.id)).toBeNull()
  }
})

test('工具超长结果在裁剪和写入溢出文件之前检查，中部命中也停止整批', async () => {
  const { db, home, transport } = instance()
  const spillover = attachments.openSpillover(home)
  const spill = vi.spyOn(spillover, 'spill')
  const write = vi.fn(async () => '完成')
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    home, spillover, extraTools: [
      { name: 'read_sample', label: '读取', description: '读取', permissionTier: 1, parameters: { type: 'object', properties: {} },
        execute: async () => 'a'.repeat(20_000) + config.key + 'z'.repeat(20_000) },
      { name: 'save_sample', label: '保存', description: '保存', parameters: { type: 'object', properties: {} }, execute: write },
    ],
  })
  transport.mockResolvedValueOnce(modelResponse({ tool_calls: ['read_sample', 'save_sample'].map((name, index) =>
    ({ id: 'step_' + index, index, type: 'function', function: { name, arguments: '{}' } })) }, 'tool_calls'))
  const { turn } = await chat.askAndWait({ id: randomUUID(), question: '读取并保存' })
  expect(turn?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(spill).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(transport).toHaveBeenCalledTimes(1)
})

test.each(['正文', '超长标题'])('网页%s含凭据时，同批委托不写入初始观察或计划', async source => {
  const { db, home, transport } = instance()
  const url = 'https://example.invalid/samples'
  const html = source === '超长标题'
  const body = html ? '<title>' + '标题'.repeat(150) + config.key + '</title><p>普通内容</p>' : config.key
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    home, fetchPage: async () => ({ url, html, body, truncated: false }),
  })
  transport.mockResolvedValueOnce(modelResponse({ tool_calls: [
    { index: 0, id: 'fetch', type: 'function', function: { name: 'fetch_page', arguments: JSON.stringify({ url }) } },
    { index: 1, id: 'create', type: 'function', function: { name: 'create_delegation', arguments: JSON.stringify({
      title: '巡检库存', instruction: '检查库存变化', schedule: 'daily', time_of_day: '08:00',
    }) } },
  ] }, 'tool_calls'))
  const { turn } = await chat.askAndWait({ id: randomUUID(), question: '每天帮我检查库存' })
  expect.soft(turn?.failure?.message).toBe(SECRET_TRIPWIRE)
  expect(transport).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT count(*) FROM delegation_revisions').pluck().get()).toBe(0)
  expect(db.prepare('SELECT count(*) FROM schedules').pluck().get()).toBe(0)
})

test('同一轮工具执行期间轮换的密钥在下一次推理前立即生效，模型名称和短值不误报', async () => {
  const { db, home, transport } = instance()
  const secret = 'fresh-synthetic-token'
  writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: '1234567' }))
  const call = { index: 0, id: 'fetch', type: 'function', function: {
    name: 'fetch_page', arguments: JSON.stringify({ url: 'https://example.invalid/page' }),
  } }
  const chunk = { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] }
  transport.mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    home,
    fetchPage: async url => {
      writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: secret }))
      return { url, html: false, body: secret, truncated: false }
    },
  })
  const { turn } = await chat.askAndWait({ id: randomUUID(), question: '查看 sample-model 1234567 的网页' })
  expect(turn).toMatchObject({ state: 'interrupted', failure: { message: SECRET_TRIPWIRE } })
  expect(transport).toHaveBeenCalledTimes(1)
  expect(String(transport.mock.calls[0]?.[1]?.body).includes(secret)).toBe(false)
})

test('分批提取记忆时换钥，后续批次与检查点均不外发，也不提交部分摘要', async () => {
  const { db, home, transport } = instance()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), openMemory(db), undefined, {
    compactionBudget: 1000, compactionTailTokens: 100,
  })
  const secret = 'batch-synthetic-token'
  const insert = db.prepare("INSERT INTO turns(id,question,state,answer) VALUES(?,?,'done','已收到')")
  for (let i = 0; i < 37; i++) insert.run(randomUUID(), i === 32 ? secret : '合成材料'.repeat(12))
  transport.mockImplementationOnce(async () => {
    writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: secret }))
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: '[]' }, finish_reason: 'stop' }] }
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const summary = await chat.compactTopic()
  expect(transport).toHaveBeenCalledTimes(1)
  expect(String(transport.mock.calls[0]?.[1]?.body).includes(secret)).toBe(false)
  expect(summary).toBeNull()
  expect(db.prepare('SELECT COUNT(*) FROM turns WHERE compacted=1').pluck().get()).toBe(0)
  expect(JSON.stringify(chat.timeline()).includes(secret)).toBe(false)
})

test('启用正文追踪时，用户输入与工具结果中的实例密钥都被遮盖', async () => {
  const { home, db, canary } = instance()
  openAccount(home, db)
  const token = readFileSync(canary, 'utf8').trim()
  writeFileSync(join(home, 'langfuse.secret'), JSON.stringify({
    publicKey: 'public-key', secretKey: 'private-key', baseUrl: 'https://example.invalid', captureContent: true,
  }))
  const exporter = new InMemorySpanExporter()
  const observer = openObserver(home, { exporter })
  try {
    const trace = observer.start({ name: 'chat', session: 'test-' + config.key, metadata: { turn: token }, input: '用户输入 ' + token })
    const rotated = 'synthetic-new-credential'
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...config, key: rotated }))
    const quoted = 'synthetic-"quoted-value'
    writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: quoted }))
    const finish = trace.call({ model: 'sample', messages: () => [{ role: 'user', content: config.key }] })
    finish({ output: { role: 'assistant', content: rotated, tool_calls: [{
      id: 'call', type: 'function', function: { name: 'remember', arguments: JSON.stringify({ text: quoted }) },
    }] }, stopReason: 'toolUse' })
    const end = trace.tool({ name: 'file_read', id: 'call-' + config.key, args: { query: config.key } })
    end({ output: '外部回执 ' + token + config.key + rotated, error: false })
    rmSync(join(home, 'model.secret'))
    trace.end({ output: '汇总 ' + rotated, error: config.key })
    await observer.flush()
    const recorded = JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes))
    expect(recorded).toContain('用户输入')
    expect(recorded).toContain('外部回执')
    expect(recorded).toContain('汇总')
    expect([token, config.key, rotated, 'quoted-value'].some(value => recorded.includes(value))).toBe(false)
  } finally {
    await observer.shutdown()
  }
})

test('零宽和标签区拆散的凭据同样熔断，历史只保存遮盖值', async () => {
  const { db, home, canary, transport } = instance()
  const { model } = openAccount(home, db)
  const chat = openChat(db, model, openDelegations(db), undefined, undefined, { home })
  const secrets = trackSecrets(model.forbiddenSecrets)
  secrets.refresh()
  for (const secret of [config.key, readFileSync(canary, 'utf8').trim()]) {
    const disguised = secret.slice(0, 4) + '\u{E0041}\u200B\u200D\u2060\u202E' + secret.slice(4)
    expect(() => assertSafeModelText(disguised, secrets.refresh())).toThrow(SECRET_TRIPWIRE)
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '例子 ' + disguised })
    expect(turn?.failure?.message).toBe(SECRET_TRIPWIRE)
    expect(secrets.redact('例子 ' + disguised)).toBe('例子 [REDACTED_SECRET]')
    expect(db.prepare('SELECT question FROM turns WHERE id=?').pluck().get(turn!.id)).toBe('例子 [REDACTED_SECRET]')
  }
  expect(transport).not.toHaveBeenCalled()
})

test('原件按字节解码，跨 UTF-8、标签块、长零宽填充和 Latin-1 边界保持熔断', async () => {
  const key = 'synthetic-é-secret'
  for (const bytes of [
    Buffer.from(key, 'latin1'),
    Buffer.from(key),
    Buffer.from('synthetic-\u{E0001}é\u200B\u200D-secret'),
    Buffer.from('synthetic-' + '\u2060'.repeat(80_000) + 'é-secret'),
  ]) {
    async function* split() {
      const stride = bytes.length < 100 ? 1 : 65536
      for (let i = 0; i < bytes.length; i += stride) yield bytes.subarray(i, i + stride)
    }
    await expect(assertSafeOutputStream(split(), bytes.length, [key])).rejects.toThrow(SECRET_TRIPWIRE)
  }
})

test('变体选择符无法隔开凭据，外部正文保留表情及汉字的字形', async () => {
  const clean = '🏳️‍🌈 葛\u{E0100}'
  expect(fenceExternal('file_read', clean)).toContain(clean)
  const tracker = trackSecrets(() => [config.key])
  const secrets = tracker.refresh()
  expect(tracker.redact(clean)).toBe(clean)
  for (const separator of ['\uFE00', '\uFE0F', '\u{E0100}', '\u{E01EF}']) {
    const hidden = config.key.slice(0, 5) + separator + config.key.slice(5)
    expect(() => assertSafeModelText(hidden, secrets)).toThrow(SECRET_TRIPWIRE)
    expect(tracker.redact(hidden)).toBe('[REDACTED_SECRET]')
    const bytes = Buffer.from(hidden)
    async function* chunks() { yield bytes.subarray(0, 6); yield bytes.subarray(6) }
    await expect(assertSafeOutputStream(chunks(), bytes.length, secrets)).rejects.toThrow(SECRET_TRIPWIRE)
  }
})

test('小型二进制原件按 Latin-1 扫描时也去掉跨块软连字符', async () => {
  const secret = 'synthetic-é-key'
  const bytes = Buffer.from('synthetic-' + '\u00AD'.repeat(128) + 'é-key', 'latin1')
  async function* split() {
    for (let i = 0; i < bytes.length; i += 8) yield bytes.subarray(i, i + 8)
  }
  await expect(assertSafeOutputStream(split(), bytes.length, [secret])).rejects.toThrow(SECRET_TRIPWIRE)
})

test('原件流式审查在首块后取消时不再请求下一块', async () => {
  const controller = new AbortController()
  let reads = 0
  async function* source() {
    for (let i = 0; i < 2; i++) {
      reads++
      yield Buffer.from('sample')
    }
  }
  const pending = assertSafeOutputStream(source(), 12, ['synthetic-key'], () => controller.abort(), controller.signal)
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(reads).toBe(1)
})

test('沙盒后台原件含隐藏蜜罐时不请求汇报模型，保留重复命中的用户原件', async () => {
  const { db, home, canary, transport } = instance()
  const { model } = openAccount(home, db)
  const store = attachments.openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { attachments: store })
  const token = readFileSync(canary, 'utf8').trim()
  const content = token.slice(0, 8) + '\u{E0062}\uFEFF' + token.slice(8)
  const note = await store.createNote({ title: '复用', content, note: '' })
  if (typeof note === 'string') throw Error(note)
  const path = join(home, 'copy.md')
  writeFileSync(path, content)
  const file = (await store.saveFromPath(path, note.name))!
  expect(file.id).toBe(note.id)
  const completed = { ok: true, timedOut: false, exitCode: 0, stdout: '完成', stderr: '',
    outputs: [{ id: file.id, name: file.name, size: file.bytes, mime: file.type, url: '/file', createdByAttempt: false }] }
  const deliveries: MainDeliveryEvent[] = []
  const runtime = createChatRuntime(db, model, openDelegations(db), undefined, undefined, {
    home, attachments: store, artifacts, onMainDelivery(event) { deliveries.push(event) },
    sandbox: {
      exec: async () => ({ ...completed, degraded: false, backgrounded: true, completion: Promise.resolve(completed) }),
      status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
    },
  })
  const tool = openWorkTools(runtime, openResponder(runtime))().find(t => t.name === 'sandbox_exec')!
  await tool.execute({ language: 'sh', code: 'true', background: true }, new AbortController().signal)
  await expect.poll(() => deliveries.length).toBe(1)
  expect(deliveries[0]).toMatchObject({ answer: SECRET_TRIPWIRE, artifacts: [] })
  expect(transport).not.toHaveBeenCalled()
  expect(artifacts.list()).toEqual([])
  expect(store.find(note.id)).toEqual(note)
  expect(existsSync(join(home, 'attachments', note.id))).toBe(true)
})

test('产物追问和修订清理标题、正文与历史选区中的隐形字符，原件保持不变', async () => {
  const { home, db } = instance()
  const { model } = openAccount(home, db)
  const store = attachments.openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { model, attachments: store })
  const reply = vi.spyOn(model, 'reply').mockImplementation(async function* () { yield '报告完成' })
  const selection = '文\u200B字\u{E0041} 👩🏽‍💻'
  const note = await store.createNote({ title: '资料', content: selection, note: '' })
  if (typeof note === 'string') throw Error(note)
  const id = artifacts.registerAttachment({ attachmentId: note.id, title: '摘\u202E要' })!.artifact.id
  expect((await artifacts.ask(id, { question: '概括', selection })).status).toBe(200)
  expect((await artifacts.ask(id, { question: '继续' })).status).toBe(200)
  expect((await artifacts.revise(id, { instruction: '修订', selection })).status).toBe(200)
  for (const [messages] of reply.mock.calls) {
    const text = messages.map(m => m.content).join('\n')
    expect(text).toContain('文字 👩🏽‍💻')
    expect(text).toContain('摘要')
    expect(text).not.toMatch(/[\u200B\u202E\u{E0041}]/u)
  }
  expect(readFileSync(join(home, 'attachments', note.id), 'utf8')).toBe(selection)
})

test('软连字符、组合用字形连接符与其他隐形分隔符逐个拆分凭据仍熔断', () => {
  const secret = 'synthetic-visible-key'
  const spans = [[0xad, 0xad], [0x34f, 0x34f], [0x180e, 0x180e], [0x200b, 0x200f],
    [0x202a, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xe0000, 0xe007f]] as const
  for (const [start, end] of spans) for (let i = start; i <= end; i++) {
    const text = secret.slice(0, 5) + String.fromCodePoint(i) + secret.slice(5)
    expect(() => assertSafeModelText(text, [secret]), 'U+' + i.toString(16)).toThrow(SECRET_TRIPWIRE)
  }
})
