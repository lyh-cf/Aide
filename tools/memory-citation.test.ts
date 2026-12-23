import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'

type Message = { role: string; content: string }

/** 可控模型：把回答拆成几段流式发出，可以停在指定一段之前等测试放行。 */
async function streamingModel() {
  const requests: Message[][] = []
  const control = {
    reply: (_messages: Message[]) => ['好的。'],
    pauseBefore: -1,
    pause: Promise.resolve(),
    base: '',
  }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    requests.push(input.messages)
    const chunks = control.reply(input.messages)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [index, content] of chunks.entries()) {
      if (index === control.pauseBefore) await control.pause
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n')
    }
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  control.base = 'http://127.0.0.1:' + address.port + '/v1'
  return { control, requests, close: () => (server.closeAllConnections(), server.close()) }
}

async function fixture() {
  const model = await streamingModel()
  vi.stubEnv('AIDE_MODEL_BASE', model.control.base)
  const home = mkdtempSync(join(tmpdir(), 'aide-cite-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const memory = openMemory(db)
  const chat = openChat(db, account.model, openDelegations(db), memory)
  await account.model.verify({ key: 'sample', model: 'test' }, () => true)
  const remember = (text: string, extra: object = { scope: 'global' }) =>
    memory.consider({ text, quote: text, source: 'user', ...extra }).memory!
  return {
    ...model,
    chat,
    memory,
    remember,
    db,
    close() {
      model.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
      vi.unstubAllEnvs()
    },
  }
}

test('回答末尾的记忆标注不进正文和下一轮历史，写作中也不露出，只记下这一轮能看到的记忆', async () => {
  const f = await fixture()
  let release = () => {}
  try {
    const cat = f.remember('我养了一只叫团子的猫')
    const job = f.remember('我是后端 Java 工程师')
    const other = f.remember('这项委托只看上海', { scope: 'delegation', delegation: randomUUID() })
    f.control.pause = new Promise<void>((resolve) => (release = resolve))
    f.control.pauseBefore = 2
    f.control.reply = () => [
      '团子可以吃',
      '猫粮。\n⟦记',
      `忆：${cat.id}, ${other.id},${randomUUID()}⟧`,
    ]
    const id = randomUUID()
    expect(f.chat.ask({ id, question: '团子能吃什么？' })).toBe(202)
    await expect.poll(() => f.chat.get(id)?.draft?.text).toContain('猫粮')
    expect(f.chat.get(id)).toMatchObject({ state: 'writing', answer: '', draft: { text: '团子可以吃猫粮。\n' } })
    release()
    await expect.poll(() => f.chat.get(id)?.state).toBe('done')
    expect(f.chat.get(id)).toMatchObject({ answer: '团子可以吃猫粮。', memories: [cat.id] })

    const system = f.requests[0]![0]!.content
    expect(system).toContain(`id=${cat.id}`)
    expect(system).toContain(`id=${job.id}`)
    expect(system).toContain('⟦记忆：id⟧')

    f.control.pauseBefore = -1
    f.control.reply = () => ['1+4 等于 5。']
    const next = randomUUID()
    f.chat.ask({ id: next, question: '1+4 等于几？' })
    await expect.poll(() => f.chat.get(next)?.state).toBe('done')
    expect(f.chat.get(next)).toMatchObject({ answer: '1+4 等于 5。', memories: [] })
    const history = f.requests[1]!.filter((m) => m.role === 'assistant').map((m) => m.content)
    expect(history).toEqual(['团子可以吃猫粮。'])
  } finally {
    release()
    f.close()
  }
})

test('相同预算下比较最近记忆和问题匹配，过期、被纠正和遗忘的内容不参与', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    const cases = [
      ['周末出游倾向坐火车', '按周末出游习惯推荐路线'],
      ['我日常使用 PostgreSQL', 'postgresql 如何备份'],
      ['早餐通常喝豆浆', '帮我准备明天的早餐'],
      ['茶具收纳在第二层', '茶具放哪儿了'],
      ['我在学习手语', '为手语练习安排时间'],
      ['我的通勤工具是自行车', '上班怎么走比较合适'],
    ] as const
    const targets = cases.map(([text]) => f.remember(text))
    const corrected = f.remember('周末出游住旧旅馆')
    const current = f.memory.supersede(corrected.id, '周末出游住民宿', '住民宿')!
    const forgotten = f.remember('周末出游预订旧车次')
    f.memory.forget(forgotten.id)
    const expired = f.remember('周末出游过期折扣', { scope: 'global', validUntil: Date.now() })
    const other = f.remember('周末出游其他委托', { scope: 'delegation', delegation: randomUUID() })
    const fillers = Array.from({ length: 16 }, (_, i) => f.remember(`笔记${i} ${'记录样本'.repeat(150)}`))
    async function recall(question: string) {
      // Compare the initial profile selection for each query at the same fresh session boundary.
      const id = randomUUID()
      expect(f.chat.ask({ id, question, topic: f.chat.createTopic().id })).toBe(202)
      await expect.poll(() => f.chat.get(id)?.state, { timeout: 5000 }).toBe('done')
      const system = f.requests.at(-1)![0]!.content
      const lines = system.split('\n').filter((line) => line.startsWith('- id='))
      expect(lines.join('\n').length).toBeLessThanOrEqual(4096)
      for (const item of [corrected, forgotten, expired, other]) expect(system).not.toContain(item.id)
      return lines.join('\n')
    }
    const recent = await recall('？')
    expect(recent).toContain(fillers.at(-1)!.text)
    expect(targets.filter((item) => recent.includes(item.id))).toHaveLength(0)
    const results = []
    for (const [index, [, question]] of cases.entries()) {
      const list = await recall(question)
      const target = targets[index]!.id
      results.push({ question, recent: recent.includes(target), selected: list.includes(target), chars: list.length })
      if (index === 0) expect(list).toContain(current.id)
    }
    console.table(results)
    expect(results.slice(0, 5).every((row) => row.selected)).toBe(true)
    expect(f.memory.contextForModel().memories).toHaveLength(23)
  } finally {
    f.close()
  }
})

test('按完整记忆行计量多行正文和有效期限，优先保留本轮范围且不截断单条', async () => {
  const f = await fixture()
  try {
    const id = randomUUID()
    const local = f.remember('只在本轮有效\n' + '甲'.repeat(1900), { scope: 'exchange', exchange: id })
    const due = f.remember('骑行线路沿江\n末行', { scope: 'exchange', exchange: id, validUntil: Date.now() + 7 * 86400000 })
    const long = f.remember('骑行\n' + '乙'.repeat(1990))
    expect(f.chat.ask({ id, question: '骑行线路怎么选？' })).toBe(202)
    await expect.poll(() => f.chat.get(id)?.state).toBe('done')
    const system = f.requests[0]![0]!.content
    const list = system.slice(system.indexOf('- id='), system.indexOf('\n回答的内容确实依据'))
    expect(list.length).toBeLessThanOrEqual(4096)
    expect(list).toContain(local.text)
    expect(list).toContain(due.text)
    expect(list).toContain("｜有效至 ")
    expect(system).not.toContain(long.id)
    expect(system).not.toContain('乙')
    expect(system).toContain('这里只列出部分记忆')
  } finally {
    f.close()
  }
})

test('较长的相关记忆放不下时，不挤掉已入选且能放下的短记录', async () => {
  const f = await fixture()
  try {
    const id = randomUUID()
    const oversized = f.remember('排练' + '甲'.repeat(1990))
    const short = f.remember('我习惯提前十分钟到')
    const scoped = { scope: 'exchange', exchange: id }
    f.remember('周日' + '乙'.repeat(1800), scoped)
    f.remember('周六' + '丙'.repeat(1500), scoped)
    expect(f.chat.ask({ id, question: '排练怎么安排？' })).toBe(202)
    await expect.poll(() => f.chat.get(id)?.state).toBe('done')
    const system = f.requests[0]![0]!.content
    expect(system.includes(oversized.id)).toBe(false)
    expect(system.includes(short.id)).toBe(true)
  } finally {
    f.close()
  }
})

test('临时交流不要求标注，也不记下任何记忆；模型照写了标注也不进正文', async () => {
  const f = await fixture()
  try {
    const cat = f.remember('我养了一只叫团子的猫')
    f.control.reply = () => [`好的。\n⟦记忆：${cat.id}⟧`]
    const id = randomUUID()
    f.chat.ask({ id, question: '团子能吃什么？', memoryDisabled: true })
    await expect.poll(() => f.chat.get(id)?.state).toBe('done')
    expect(f.chat.get(id)).toMatchObject({ answer: '好的。', memories: [] })
    const system = f.requests[0]![0]!.content
    expect(system).not.toContain(cat.id)
    expect(system).not.toContain('⟦记忆')
  } finally {
    f.close()
  }
})

test('模型漏写结尾括号时，末尾那段标注同样不进正文', async () => {
  const f = await fixture()
  try {
    const cat = f.remember('我养了一只叫团子的猫')
    f.control.reply = () => ['团子可以吃猫粮。', `\n⟦记忆：${cat.id}`]
    const id = randomUUID()
    f.chat.ask({ id, question: '团子能吃什么？' })
    await expect.poll(() => f.chat.get(id)?.state).toBe('done')
    expect(f.chat.get(id)).toMatchObject({ answer: '团子可以吃猫粮。', memories: [cat.id] })
  } finally {
    f.close()
  }
})
