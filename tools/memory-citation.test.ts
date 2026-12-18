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
    await expect.poll(() => f.chat.get(id)?.answer).toContain('猫粮')
    expect(f.chat.get(id)).toMatchObject({ state: 'writing', answer: '团子可以吃猫粮。\n' })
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
