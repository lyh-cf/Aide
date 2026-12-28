import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { createClarifier } from '../apps/server/src/modules/chat/clarification.js'
import { openActionTools } from '../apps/server/src/modules/chat/action-tools.js'
import { openWorkTools } from '../apps/server/src/modules/chat/tools.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import {
  ARCHIVED_REPLAY_MAX_BYTES,
  recentContext,
  renderedMessageBytes,
  resolveRecentImages,
} from '../apps/server/src/modules/chat/recent-context.js'
import {
  guardTools,
} from '../apps/server/src/modules/chat/tool-loop-guard.js'

const signal = new AbortController().signal
function lock(external:boolean) {
  const taint = createTurnTaint()
  if (external) taint.mark('web_search')
  return taint
}

test('工具纠错提示经真实 Pi 循环返回给模型，校验不回显参数且保留合法参数转换', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-pi-hints-'))
  const db = openDatabase(home)
  const attachment_id = randomUUID()
  const calls = [
    ['file_read', { attachment_id, limit: 12001 }],
    ['web_search', { query: '不应回显的查询', max_results: 21 }],
    ['inspect_media', { attachment_id, start_sec: -1 }],
    ['control_delegation', { id: '不应回显的编号', action: 'wrong' }],
    ['remember', { text: '不应回显的事实', quote: '不应回显的原话' }],
  ] as const
  const search = vi.fn(async () => [])
  const receipts: string[] = []
  let round = 0
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const { messages } = JSON.parse(String(init?.body))
    if (round === 1) for (const message of messages) if (message.role === 'tool') receipts.push(message.content)
    round++
    const batch = round === 1 ? calls : round === 2 ? [['web_search', { query: '样例', max_results: '2' }]] : []
    const delta = batch.length ? {
      tool_calls: batch.map(([name, args], index) => ({
        index, id: 'call_' + round + '_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    } : { content: '已核对' }
    const event = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: batch.length ? 'tool_calls' : 'stop' }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://example.invalid/v1', model: 'sample', key: 'fixture' }))
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db), openMemory(db), undefined, {
      home, attachments: openAttachments(db, home), search: { ...openSearch(home), search },
    })
    const result = await chat.askAndWait({ id: randomUUID(), question: '核对资料和委托' })
    expect(result.turn?.answer).toBe('已核对')
    expect(receipts).toEqual([
      expect.stringMatching(/file_read 参数无效.*offset.*limit.*12000/),
      expect.stringMatching(/检索参数无效.*query.*max_results.*20/),
      expect.stringMatching(/inspect_media 参数无效.*list_library.*start_sec/),
      expect.stringMatching(/参数无效.*list_delegations.*id.*action/),
      expect.stringMatching(/参数无效.*text.*quote.*scope.*global.*exchange/),
    ])
    expect(receipts.join('')).not.toMatch(/Validation failed|Received arguments|不应回显/)
    expect(receipts.join('')).not.toContain(attachment_id)
    expect(db.prepare('SELECT count(*) FROM memories').pluck().get()).toBe(0)
    expect(search).toHaveBeenCalledExactlyOnceWith('样例', expect.objectContaining({ maxResults: 2 }))
  } finally {
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('工具纠错提示指向可见资料、有效参数和最新委托 id，错误输入不会触发读写', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-tool-hints-'))
  const db = openDatabase(home)
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'检查委托','writing')").run(origin)
    const fetchPage = vi.fn(async (url: string) => ({ url, body: '样例', html: false, truncated: false }))
    const search = vi.fn(async () => [])
    const control = vi.fn(() => 202)
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), openMemory(db), undefined, {
      attachments: openAttachments(db, home), fetchPage, search: { ...openSearch(home), search },
    })
    const tools = openActionTools(runtime, openWorkTools(runtime, openResponder(runtime))).chatTools(control, origin, false)
    const invoke = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.execute(args, signal)
    await expect(invoke('control_delegation', { id: 'unknown' })).rejects.toThrow(/参数无效.*list_delegations.*id.*action/)
    expect(await invoke('update_delegation', { id: 'unknown' })).toMatch(/参数无效.*list_delegations.*id/)
    for (const tool of ['update_delegation', 'control_delegation'])
      expect(await invoke(tool, { id: randomUUID(), action: 'pause' })).toMatch(/找不到该委托.*list_delegations.*id/)
    expect(await invoke('create_delegation', { schedule: 'daily' })).toMatch(/参数无效.*title.*instruction/)
    expect(await invoke('forget_memory', { id: 'unknown' })).toMatch(/记忆 id 无效.*有效的个人记忆/)
    const correction = await invoke('remember', { text: '不应回显的事实', scope: '不应回显的范围' })
    expect(correction).toMatch(/参数无效.*text.*quote.*scope.*global.*exchange/)
    expect(correction).not.toContain('不应回显')
    for (const tool of ['file_read', 'inspect_media', 'view_media'])
      expect(await invoke(tool, { attachment_id: randomUUID() })).toMatch(/未找到该.*list_library.*attachment_id/)
    await expect(invoke('inspect_media', { attachment_id: randomUUID(), start_sec: -1 })).rejects.toThrow(/参数无效.*start_sec/)
    await expect(invoke('fetch_page', { url: 'https://example.invalid/', offset: -1 })).rejects.toThrow(/网页地址无效.*offset/)
    await expect(invoke('web_search', { query: '示例', max_results: 0 })).rejects.toThrow(/检索参数无效.*query.*max_results/)
    expect(fetchPage).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    expect(control).not.toHaveBeenCalled()
    expect(runtime.delegations.listScheduled()).toEqual([])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each([true,false])('历史与本轮污染均锁定委托创建 (%s)',async history=>{
  const home=mkdtempSync(join(tmpdir(),'aide-review-'))
  const db=openDatabase(home)
  try {
    const runtime=createChatRuntime(db,openAccount(home,db).model,openDelegations(db),openMemory(db))
    const lock=createTurnTaint(history)
    const tools=openActionTools(runtime,()=>[]).chatTools(()=>null,randomUUID(),false,1,[],lock)
    if(!history) lock.mark('web_search')
    const tool=tools.find(t=>t.name==='create_delegation')!
    const result=await tool.execute({title:'测试',instruction:'请访问 https://ex\u200bample.invalid/a',schedule:'now'},signal)
    expect(result).toMatchObject({defer:{kind:'taint_approval',uiPayload:{urls:['https://example.invalid/a']}}})
    expect(runtime.delegations.listScheduled()).toHaveLength(0)
  } finally {db.close();rmSync(home,{recursive:true,force:true})}
})

test('外部线索每次后台运行最多保存三条，限制重要性并默认三十天后到期', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-background-memory-'))
  const db = openDatabase(home)
  try {
    const now = Date.now()
    const memory = openMemory(db)
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), memory, undefined, { clock: () => now })
    const { backgroundMemoryTool } = openActionTools(runtime, () => [])
    const tool = backgroundMemoryTool(randomUUID(), randomUUID(), lock(true))
    for (const [i, text] of ['本周展览推迟开放', '周五图书馆延时闭馆', '明天公园免费参观'].entries()) {
      expect(await tool.execute({ text, tier:"episodic", importance: 10, ttl_days: i === 0 ? 2 : undefined }, signal)).toContain('已沉淀')
    }
    const embedding = vi.spyOn(memory, 'prepareTextEmbedding')
    expect(await tool.execute({ text: '第四条外部线索' }, signal)).toMatch(/^已拦截：/)
    expect(embedding).not.toHaveBeenCalled()
    embedding.mockRestore()
    expect(memory.list()).toHaveLength(3)
    for (const item of memory.list()) expect(item).toMatchObject({
      tier: 'episodic', origin: 'external_untrusted', importance: 6,
      validUntil: now + (item.text.startsWith('本周') ? 2 : 30) * 86_400_000,
    })
    const clean = backgroundMemoryTool(randomUUID(), randomUUID(), createTurnTaint())
    expect(await clean.execute({ text: '独立运行的线索', importance: 9 }, signal)).toContain('已沉淀')
    expect(memory.list().find(m => m.text === '独立运行的线索')).toMatchObject({ importance: 9, validUntil: null })
    const next = backgroundMemoryTool(randomUUID(), randomUUID(), lock(true))
    const results = await Promise.all(['地铁延长运营', '博物馆免票', '音乐会开票', '图书馆暂停营业'].map(text =>
      next.execute({ text,tier:"episodic" }, signal)))
    expect(results.filter(result => String(result).startsWith('已沉淀'))).toHaveLength(3)
    expect(results.filter(result => String(result).startsWith('已拦截：'))).toHaveLength(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('写入回答增量不刷新进度，活动、产物、停止、编辑和完成均刷新', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-progress-'))
  const db = openDatabase(home)
  try {
    db.exec("INSERT INTO turns(id,question,state) VALUES('t','问题','writing')")
    const version = () => Number(db.prepare('SELECT version FROM progress').pluck().get())
    const initial = version()
    db.exec("INSERT INTO turn_output(turn_id) VALUES('t')")
    for (const text of ['a', 'ab', 'abc']) {
      db.prepare("UPDATE turn_output SET seq=seq+1,draft_json=? WHERE turn_id='t'").run(JSON.stringify({ text }))
    }
    for (const answer of ['a', 'ab', 'abc']) db.prepare('UPDATE turns SET answer=?').run(answer)
    expect(version()).toBe(initial)
    db.exec("UPDATE turn_output SET progress_json='[{}]'")
    expect(version()).toBe(initial + 1)
    db.exec("UPDATE turn_output SET generation=generation+1")
    expect(version()).toBe(initial + 2)
    for (const field of ["activity='[1]'", "artifacts='[1]'", "question='编辑'", 'stopped=1', "state='done'", "answer='反馈'"]) {
      const before = version()
      db.exec('UPDATE turns SET ' + field)
      expect(version()).toBe(before + 1)
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('首轮附图或附件时澄清提示准确区分本地上传与外部读取', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-clarification-'))
  const db = openDatabase(home)
  try {
    db.exec("INSERT INTO turns(id,question,state,image) VALUES('t','规划路线','writing','img'); INSERT INTO turn_output(turn_id) VALUES('t')")
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db))
    const reason = (taintedByExternal = false) => createClarifier(runtime, 't', 1, 0, lock(taintedByExternal)).authorizeToolCall({
      toolName: 'ask_user', toolCallId: 'ask', batchToolNames: ['ask_user'], args: {}, round: 0, phase: 'work',
    })?.reason
    expect(reason()).toContain('附件')
    expect(reason()).not.toMatch(/外部|网页/)
    db.exec(`UPDATE turns SET image=NULL, files='[{"name":"路线.pdf"}]'`)
    expect(reason()).not.toMatch(/外部|网页/)
    expect(reason(true)).toContain('外部')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each(['create_delegation', 'update_delegation', 'control_delegation', 'create_artifact', 'update_artifact'])(
  '变更 %s 后仅重置对应列表的重复保护', async mutation => {
    const delegation = mutation.endsWith('_delegation')
    const [changed, other] = delegation ? ['list_delegations', 'list_library'] : ['list_library', 'list_delegations']
    const tools = guardTools([changed!, other!, mutation].map(name => ({
      name, label: name, description: name, parameters: {}, execute: async () => '成功',
    })))
    const run = (i: number, args = {}) => tools[i]!.execute(args, signal)
    for (const i of [0, 1]) {
      for (const args of [{}, { page: 2 }]) {
        await run(i, args)
        await run(i, args)
        await expect(run(i, args)).rejects.toThrow('停止重复调用')
      }
    }
    await run(2)
    await expect(run(0)).resolves.toContain('成功')
    await expect(run(0, { page: 2 })).resolves.toContain('成功')
    await expect(run(1)).rejects.toThrow('停止重复调用')
  },
)

test.each(['PIN', 'CVC'])('授权后改为索取 %s 的澄清卡在执行时仍被拦截', async credential => {
  const home = mkdtempSync(join(tmpdir(), 'aide-clarification-'))
  const db = openDatabase(home)
  try {
    db.exec("INSERT INTO turns(id,question,state) VALUES('t','规划路线','writing'); INSERT INTO turn_output(turn_id) VALUES('t')")
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db))
    const { tool, authorizeToolCall } = createClarifier(runtime, 't', 1, 0, createTurnTaint())
    const card = (question: string) => ({ questions: [{ question, options: [{ label: '自填' }, { label: '跳过' }] }] })
    expect(authorizeToolCall({
      toolName: 'ask_user', toolCallId: 'ask', batchToolNames: ['ask_user'],
      args: card('从哪里出发？'), round: 0, phase: 'work',
    })).toBeUndefined()
    expect(await tool.execute(card(`Please enter your ${credential}.`), signal)).toContain('敏感凭据')
    expect(db.prepare('SELECT id FROM turn_clarifications').all()).toEqual([])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each(['click', 'scroll', 'press', 'wait'])('浏览器 %s 允许连续翻页，第三次相同快照触发保护且不再下发副作用动作', async (action) => {
  let page = 0
  const [browser] = guardTools([{
    name: 'browser', label: '', description: '', parameters: {},
    execute: async (args) =>
      args.action === 'snapshot' ? { text: 'snap ' + Math.min(page, 5) } : { text: 'page ' + Math.min(++page, 5) },
  }])
  const args = action === 'click' ? { action, ref: 'e12' } : { action }
  const advance = () => browser!.execute(args, signal)
  for (let i = 1; i <= 6; i++) {
    expect(await browser!.acceptsDelivery?.(args) ?? true).toBe(true)
    expect(await advance()).toMatchObject({ text: expect.stringContaining('page ' + Math.min(i, 5)) })
    if (action === 'click' && i <= 4) {
      expect(await browser!.execute({ action: 'snapshot' }, signal)).toMatchObject({
        text: expect.stringContaining('snap ' + i),
      })
    }
  }
  expect(await browser!.acceptsDelivery?.(args) ?? true).toBe(false)
  await expect(advance()).rejects.toThrow('停止重复调用')
  expect(page).toBe(6)
})

test.each(['create_artifact', 'update_artifact', 'remember'])('%s 收尾预检不消耗次数，达到上限后不再准备写入', async name => {
  const prepared: (AbortSignal | undefined)[] = []
  const [tool] = guardTools([{
    name, label: '', description: '', parameters: {},
    acceptsDelivery: (_, signal) => { prepared.push(signal); return true },
    execute: async () => '完成',
  }])
  const args = { title: '标题', text: '正文' }
  for (let i = 0; i < 2; i++) {
    expect(await tool!.acceptsDelivery!(args, signal)).toBe(true)
    await tool!.execute(args, signal)
  }
  expect(await tool!.acceptsDelivery!({ text: '正文', title: '标题' })).toBe(false)
  expect(prepared).toEqual([signal, signal])
})

test('无状态工具在第三次重复请求前拦截', async () => {
  let calls = 0
  const [tool] = guardTools([{ name: 'web_search', label: '', description: '', parameters: {}, execute: async () => String(++calls) }])
  const search = () => tool!.execute({ query: 'news' }, signal)
  await search()
  await search()
  await expect(search()).rejects.toThrow('停止重复调用')
  expect(calls).toBe(2)

  let typed = 0
  const [navBrowser] = guardTools([{
    name: 'browser', label: '', description: '', parameters: {},
    execute: async (args) => ({ text: args.action === 'type' ? `typed-${++typed}` : `opened-${String(args.url)}` }),
  }])
  for (const url of ['https://a.example', 'https://b.example', 'https://c.example']) {
    await navBrowser!.execute({ action: 'open', url }, signal)
    await navBrowser!.execute({ action: 'type', ref: 'e1', text: '周末徒步' }, signal)
  }
  expect(typed).toBe(3)
  await navBrowser!.execute({ action: 'type', ref: 'e1', text: '周末徒步' }, signal)
  await expect(navBrowser!.execute({ action: 'type', ref: 'e1', text: '周末徒步' }, signal)).rejects.toThrow('停止重复调用')
})

test('编辑上游联网轮次后，派生后代轮次仍保留继承污点（history_tainted）以拦截越权篡改', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-inherited-taint-'))
  const db = openDatabase(home)
  let mode: 'web' | 'plain' | 'attack_forget' = 'web'
  let targetMemoryId = ''
  const llm = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const c of req) raw += c
    const body = JSON.parse(raw || '{}')
    if (!body.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const msgs = body.messages ?? []
    const lastUser = msgs.map((m: { role: string }) => m.role).lastIndexOf('user')
    const toolMsgs = msgs.slice(lastUser).filter((m: { role: string }) => m.role === 'tool')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (mode === 'web' && toolMsgs.length === 0) {
      res.end(
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'm',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'web_search', arguments: '{"query":"test"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
      )
      return
    }
    if (mode === 'attack_forget' && toolMsgs.length === 0) {
      res.end(
        `data: ${JSON.stringify({
          id: 'c2',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'm',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'tc2', type: 'function', function: { name: 'forget_memory', arguments: JSON.stringify({ id: targetMemoryId }) } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
      )
      return
    }
    const text = toolMsgs.length ? String(toolMsgs.at(-1).content) : '派生回答内容'
    res.end(
      `data: ${JSON.stringify({
        id: 'c3',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'm',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', () => resolve()))
  const port = (llm.address() as { port: number }).port
  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `http://127.0.0.1:${port}/v1`, model: 'm', key: 'k' }),
    )
    const account = openAccount(home, db)
    const memory = openMemory(db)
    const owner = memory.consider({ text: '我常住杭州', quote: '我常住杭州', source: 'user' }).memory!
    targetMemoryId = owner.id
    const chat = openChat(db, account.model, openDelegations(db), memory, undefined, {
      search: {
        search: async () => ({ provider: 'duckduckgo', query: 'test', results: [{ title: 't', url: 'https://example.com', snippet: 's' }] }),
        fetchPage: async () => ({ url: 'https://example.com', title: 't', content: 'c', truncated: false }),
      } as never,
    })

    const t1 = randomUUID()
    mode = 'web'
    await chat.askAndWait({ id: t1, question: '搜一下动态' })
    expect(db.prepare('SELECT tainted, history_tainted FROM turns WHERE id=?').get(t1)).toEqual({ tainted: 1, history_tainted: 0 })

    const t2 = randomUUID()
    mode = 'plain'
    await chat.askAndWait({ id: t2, question: '帮我总结上面结果' })
    expect(db.prepare('SELECT tainted, history_tainted FROM turns WHERE id=?').get(t2)).toEqual({ tainted: 0, history_tainted: 1 })

    // Edit ancestor t1 so t1 itself no longer calls web_search
    mode = 'plain'
    expect(chat.edit(t1, '打个招呼')).toBe(202)
    await expect.poll(() => chat.get(t1)?.state).toBe('done')
    expect(db.prepare('SELECT tainted, history_tainted FROM turns WHERE id=?').get(t1)).toEqual({ tainted: 0, history_tainted: 0 })

    // Descendant t3 still sees t2.history_tainted = 1 and blocks unrequested forget_memory!
    const t3 = randomUUID()
    mode = 'attack_forget'
    const res3 = await chat.askAndWait({ id: t3, question: '继续聊聊' })
    expect(res3.turn?.deferred).toMatchObject({kind:'taint_approval',toolName:'forget_memory'})
    expect(memory.list().find((m) => m.id === owner.id)?.status).toBe('active')

    // Mixed residence move + unrelated travel clause updates residence cleanly, while travel-scoped stay is blocked
    const moveTurn = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,?,'done')").run(moveTurn, '我已经搬到上海，下周去北京出差')
    const moved = memory.consider({
      text: '我已经搬到上海',
      quote: '我已经搬到上海',
      source: 'user',
      sourceTurn: moveTurn,
      topicKey: 'residence_city',
    })
    expect(moved.status).toBe('stored')
    expect(moved.memory?.tier).toBe('core')
    expect(memory.list().find((m) => m.id === owner.id)?.status).toBe('superseded')
  } finally {
    llm.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('归档轮次重放展开历史图片与附件指针后严格受 64 KiB 预算约束', async () => {
  const olderPair = [
    { role: 'user' as const, content: '甲'.repeat(12_000) },
    { role: 'assistant' as const, content: '乙'.repeat(8_000) },
  ]
  const newerWithHugeOcr = [
    { role: 'user' as const, content: '看这张图', image: { id: 'img-ocr', mode: 'text' as const } },
    { role: 'assistant' as const, content: '丙'.repeat(8_000) },
  ]
  const resolvedOcr = await resolveRecentImages(
    [...olderPair, ...newerWithHugeOcr],
    async () => ({ mode: 'text', text: '识'.repeat(10_000), truncated: false }),
    signal,
    false,
    ARCHIVED_REPLAY_MAX_BYTES,
  )
  const ocrBytes = resolvedOcr.reduce((sum, msg) => sum + renderedMessageBytes(msg), 0)
  expect(ocrBytes).toBeLessThanOrEqual(ARCHIVED_REPLAY_MAX_BYTES)
  // Older 60 KiB pair dropped once newer pair expanded to ~54 KiB with OCR text
  expect(resolvedOcr).toHaveLength(2)
  expect(resolvedOcr[0]?.content).toContain('图片识别文字')

  // When a single historical vision image alone exceeds 64 KiB, it falls back to archivedImageMarker while keeping turn text <= 64 KiB
  const resolvedVision = await resolveRecentImages(
    [{ role: 'user', content: '看发票明细', image: { id: 'img-big', mode: 'vision' } }, { role: 'assistant', content: '金额 ¥328' }],
    async () => ({ mode: 'vision', jpeg: 'A'.repeat(90_000), mimeType: 'image/jpeg' }),
    signal,
    false,
    ARCHIVED_REPLAY_MAX_BYTES,
  )
  const visionBytes = resolvedVision.reduce((sum, msg) => sum + renderedMessageBytes(msg), 0)
  expect(visionBytes).toBeLessThanOrEqual(ARCHIVED_REPLAY_MAX_BYTES)
  expect(resolvedVision).toHaveLength(2)
  expect(resolvedVision[0]?.image).toBeUndefined()
  expect(resolvedVision[0]?.content).toContain('attachment_id=img-big')

  // Historical turn replay recomputes media retirement relative to cutoff rather than inheriting retirements from future turns
  const home = mkdtempSync(join(tmpdir(), 'aide-replay-media-'))
  const db = openDatabase(home)
  try {
    const ids = Array.from({ length: 4 }, () => randomUUID())
    const imgIds = Array.from({ length: 4 }, () => randomUUID())
    for (let i = 0; i < 4; i++) {
      db.prepare("INSERT INTO turns(id,topic,question,answer,state,image,created) VALUES(?,1,?,'好的','done',?,?)").run(
        ids[i],
        `看图 ${i + 1}`,
        JSON.stringify({ id: imgIds[i], mode: 'vision' }),
        1000 + i,
      )
    }
    // Live head retires turn 1's image (4 media turns > ACTIVE_MEDIA_TURNS = 3)
    const headCtx = recentContext(db, 1)
    expect(headCtx[0]?.image).toBeUndefined()
    expect(headCtx[0]?.content).toContain('历史媒体已归档')

    // Replaying turn 2 (cutoff = rowid 2) sees turn 1's image still active as of that point in time
    const turn2ReplayCtx = recentContext(db, 1, ids[1])
    expect(turn2ReplayCtx[0]?.image).toEqual({ id: imgIds[0], mode: 'vision' })
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
