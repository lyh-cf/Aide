import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { openObserver } from '../apps/server/src/adapters/langfuse/index.js'
import { requestUsage } from '../apps/server/src/adapters/pi/prompt-cache.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openChat, recentContext } from '../apps/server/src/modules/chat/index.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { openSandboxTool } from '../apps/server/src/modules/chat/sandbox-tool.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { sessionSearch } from '../apps/server/src/modules/history/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'

function session(exporter?: InMemorySpanExporter) {
  const home = mkdtempSync(join(tmpdir(), 'aide-context-'))
  const db = openDatabase(home)
  const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected request'))
  if (exporter) writeFileSync(join(home, 'langfuse.secret'), JSON.stringify({
    publicKey: 'test-public', secretKey: 'test-private', baseUrl: 'https://tracing.invalid',
  }))
  const observer = openObserver(home, { exporter })
  onTestFinished(async () => {
    await observer.shutdown()
    transport.mockRestore()
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://model.invalid/v1', model: 'sample', key: 'test' }))
  const memory = openMemory(db)
  const delegations = openDelegations(db, memory)
  const chat = openChat(db, openAccount(home, db).model, delegations, memory, undefined, {
    home, observer, picture: async () => ({ mode: 'vision', jpeg: 'AA==', mimeType: 'image/jpeg' }),
  })
  const ask = (question: string) => chat.askAndWait({ id: randomUUID(), question })
  const patrol = () => delegations.createScheduled(randomUUID(), {
    goal: '检查库存', deliverable: '报告变化', acceptance: '仅变化时提醒', source: '已有资料', budget: 0, stop: '取消时停止',
  }, { kind: 'fixed_interval', everyMs: 600_000, firstBehavior: 'notify' })!
  return { home, db, transport, memory, delegations, chat, ask, observer, patrol }
}

function reply(content: string | { name: string; args: object }, usage?: object) {
  const delta = typeof content === 'string' ? { content } : { tool_calls: [{
    index: 0, id: 'call', type: 'function', function: { name: content.name, arguments: JSON.stringify(content.args) },
  }] }
  const choices = [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'content' in delta ? 'stop' : 'tool_calls' }]
  return new Response('data: ' + JSON.stringify({ choices, usage }) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('SSE 全零尾帧即使换用高优先级别名也不抹去本次请求的用量', () => {
  const meter = requestUsage()
  meter.observe({ usage: { input_tokens: 32, output_tokens: 4,
    prompt_tokens_details: { cached_tokens: 60, cache_creation_tokens: 8 } } })
  meter.observe({ usage: { prompt_tokens: 0, completion_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
  expect(meter.finish({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toMatchObject({
    input: 32, output: 4, cacheRead: 60, cacheWrite: 8, promptTokens: 100, totalTokens: 104,
  })
})

test('前台按轮累计净输入、输出和缓存读写，后台运行、追踪与交付记录分账一致', async () => {
  const exporter = new InMemorySpanExporter()
  const { home, db, chat, ask, transport, delegations, observer } = session(exporter)
  const usage = { prompt_tokens: 2000, completion_tokens: 40, cache_read_input_tokens: 1400, cache_creation_input_tokens: 200,
    prompt_tokens_details: { cached_tokens: 1400, cache_creation_tokens: 200 } }
  transport.mockResolvedValueOnce(reply({ name: 'session_search', args: { query: '记录' } }, usage))
    .mockResolvedValueOnce(reply('查过了', { prompt_tokens: 1200, completion_tokens: 30, prompt_cache_hit_tokens: 500 }))
    .mockResolvedValueOnce(reply('委托交付', usage))
  const { turn } = await ask('查找记录')
  expect(turn?.answer).toBe('查过了')
  expect(chat.topicStatus()?.anchorPromptTokens).toBe(2000)
  const now = Date.now()
  const task = delegations.createScheduled(turn!.id, {
    goal: '后台整理', deliverable: '输出摘要', acceptance: '条理清晰', source: '已有资料', budget: 0, stop: '取消时停止',
  }, { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: now + 1000, firstBehavior: 'notify' }, now)!
  expect(await chat.runDelegation(task.id, task.nextRun)).toBe(true)
  await observer.flush()
  const spans = exporter.getFinishedSpans().filter(span => span.name === 'call-model')
  const split = { input: 400, output: 40, input_cached_tokens: 1400, input_cache_creation: 200 }
  expect(spans.map(span => JSON.parse(String(span.attributes['langfuse.observation.usage_details']))))
    .toEqual([split, { input: 700, output: 30, input_cached_tokens: 500 }, split])
  db.close()
  const reopened = openDatabase(home)
  try {
    expect(reopened.prepare(`SELECT kind,prompt_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens
      FROM turns ORDER BY rowid`).all()).toEqual([
      { kind: 'chat', prompt_tokens: 1200, input_tokens: 1100, output_tokens: 70, cache_read_tokens: 1900, cache_write_tokens: 200, total_tokens: 3270 },
      { kind: 'task', prompt_tokens: 2000, input_tokens: 400, output_tokens: 40, cache_read_tokens: 1400, cache_write_tokens: 200, total_tokens: 2040 },
    ])
    expect(reopened.prepare('SELECT inputTokens,outputTokens,cacheTokens,cacheReadTokens,cacheWriteTokens FROM task_runs').get())
      .toEqual({ inputTokens: 400, outputTokens: 40, cacheTokens: 1400, cacheReadTokens: 1400, cacheWriteTokens: 200 })
  } finally {
    reopened.close()
  }
})

test('已有 v2 库重复打开只增补缺失列，历史合计不推断命中或写入', () => {
  const { db, home, patrol } = session()
  db.prepare("INSERT INTO turns(id,question,state,prompt_tokens) VALUES(?,'旧对话','done',250)").run(randomUUID())
  const task = patrol()
  db.exec(`DROP TRIGGER attempt_usage;
    ALTER TABLE turns DROP COLUMN input_tokens;
    ALTER TABLE turns DROP COLUMN output_tokens;
    ALTER TABLE turns DROP COLUMN cache_read_tokens;
    ALTER TABLE turns DROP COLUMN cache_write_tokens;
    ALTER TABLE task_runs DROP COLUMN cacheReadTokens;
    ALTER TABLE task_runs DROP COLUMN cacheWriteTokens;
    ALTER TABLE delegation_attempts DROP COLUMN cacheReadTokens;
    ALTER TABLE delegation_attempts DROP COLUMN cacheWriteTokens;
    CREATE TRIGGER attempt_usage AFTER UPDATE OF calls ON task_runs BEGIN
      UPDATE delegation_attempts SET cacheTokens=cacheTokens+NEW.cacheTokens-OLD.cacheTokens
        WHERE run=NEW.id AND attempt=NEW.attempts;
    END;`)
  db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES('old',?,1,'queued',1)").run(task.id)
  db.exec(`UPDATE task_runs SET attempts=1,state='running';
    UPDATE task_runs SET calls=1,cacheTokens=50;`)
  db.close()
  for (let i = 0; i < 2; i++) {
    const restored = openDatabase(home)
    try {
      expect(restored.prepare('SELECT prompt_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens FROM turns').get())
        .toEqual({ prompt_tokens: 250, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 })
      for (const table of ['task_runs', 'delegation_attempts']) {
        expect(restored.prepare(`SELECT cacheTokens,cacheReadTokens,cacheWriteTokens FROM ${table}`).get())
          .toEqual({ cacheTokens: 50 + i * 10, cacheReadTokens: i * 10, cacheWriteTokens: i * 20 })
      }
      if (!i) restored.exec('UPDATE task_runs SET calls=2,cacheTokens=60,cacheReadTokens=10,cacheWriteTokens=20')
    } finally {
      restored.close()
    }
  }
})

test('中途网关故障保留已完成调用的用量，同一轮重新生成不混入前一代账目', async () => {
  const { db, ask, chat, transport } = session()
  transport.mockResolvedValueOnce(reply({ name: 'session_search', args: { query: '旧记录' } }, {
    prompt_tokens: 500, completion_tokens: 30, cache_read_input_tokens: 200, cache_creation_input_tokens: 50,
  })).mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
  const { turn } = await ask('核对旧记录')
  expect(turn?.state).toBe('interrupted')
  const read = () => db.prepare('SELECT input_tokens,output_tokens,cache_read_tokens,cache_write_tokens FROM turns').get()
  expect(read()).toEqual({ input_tokens: 250, output_tokens: 30, cache_read_tokens: 200, cache_write_tokens: 50 })
  transport.mockResolvedValueOnce(reply('重试成功'))
  expect((await chat.retryAndWait(turn!.id)).turn?.answer).toBe('重试成功')
  expect(read()).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 })
})

test('仅有缓存分项时保留已知用量，水位沿用上次完整提示测量', async () => {
  const { db, chat, transport, ask } = session()
  transport.mockResolvedValueOnce(reply('已有水位', { prompt_tokens: 81000, completion_tokens: 20 }))
    .mockResolvedValueOnce(reply('继续', { cache_read_input_tokens: 1500, cache_creation_input_tokens: 400, completion_tokens: 15 }))
  const prior = await ask('开始')
  const { turn } = await ask('下一步')
  expect(db.prepare('SELECT prompt_tokens,cache_read_tokens,cache_write_tokens,total_tokens FROM turns WHERE id=?').get(turn!.id))
    .toEqual({ prompt_tokens: 0, cache_read_tokens: 1500, cache_write_tokens: 400, total_tokens: 1915 })
  expect(chat.topicStatus()).toMatchObject({ anchorTurnId: prior.turn!.id, anchorPromptTokens: 81000 })
  expect(chat.topicStatus()!.estimatedTokens).toBeGreaterThan(81020)
  transport.mockResolvedValueOnce(reply('完全命中', { input_tokens: 0, cache_read_input_tokens: 82000, output_tokens: 5 }))
  const next = await ask('再下一步')
  expect(chat.topicStatus()).toMatchObject({ anchorTurnId: next.turn!.id, anchorPromptTokens: 82000 })
})

test('静默巡检没有交付轮次也保留分开的缓存读写', async () => {
  const { db, chat, transport, patrol } = session()
  transport.mockResolvedValueOnce(reply('NO_REPLY', {
    prompt_tokens: 500, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 50 },
  }))
  const task = patrol()
  await chat.runDelegation(task.id, task.nextRun)
  expect(db.prepare('SELECT turn,outcome,cacheReadTokens,cacheWriteTokens FROM task_runs').get())
    .toEqual({ turn: null, outcome: 'no_change', cacheReadTokens: 200, cacheWriteTokens: 50 })
})

test('委托首次调用后遇到 503，重试与原尝试分别记录缓存增量', async () => {
  const { db, chat, transport, patrol } = session()
  const task = patrol()
  transport.mockResolvedValueOnce(reply({ name: 'notify_user', args: { should_notify: true } }, {
    prompt_tokens: 500, completion_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 80,
  })).mockResolvedValueOnce(new Response('unavailable', { status: 503 })).mockResolvedValueOnce(reply('检查完成', {
    prompt_tokens: 600, completion_tokens: 30, cache_read_input_tokens: 200, cache_creation_input_tokens: 40,
  }))
  expect(await chat.runDelegation(task.id, task.nextRun)).toBe(false)
  expect(db.prepare("UPDATE task_runs SET retryAt=0 WHERE state='retry'").run().changes).toBe(1)
  await chat.recoverDelegations()
  expect(db.prepare('SELECT attempt,state,cacheReadTokens,cacheWriteTokens FROM delegation_attempts ORDER BY attempt').all())
    .toEqual([
      { attempt: 1, state: 'retry', cacheReadTokens: 100, cacheWriteTokens: 80 },
      { attempt: 2, state: 'succeeded', cacheReadTokens: 200, cacheWriteTokens: 40 },
    ])
  expect(db.prepare('SELECT calls,cacheReadTokens,cacheWriteTokens FROM task_runs').get())
    .toEqual({ calls: 2, cacheReadTokens: 300, cacheWriteTokens: 120 })
})

test('后台沙盒汇报把净输入、输出、缓存读写与完整提示长度写入交付轮次', async () => {
  const { db, home, transport, delegations } = session()
  const runtime = createChatRuntime(db, openAccount(home, db).model, delegations)
  const completed = { ok: true, timedOut: false, exitCode: 0, stdout: '执行完成', stderr: '', outputs: [] }
  const tool = openSandboxTool(runtime, openResponder(runtime))({
    exec: async () => ({ ...completed, degraded: false, backgrounded: true, completion: Promise.resolve(completed) }),
    status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
  }, 1)
  transport.mockResolvedValueOnce(reply('后台汇报', {
    prompt_tokens: 800, completion_tokens: 50, cache_read_input_tokens: 500, cache_creation_input_tokens: 60,
  }))
  await tool.execute({ language: 'sh', code: 'true', background: true }, new AbortController().signal)
  const row = db.prepare(`SELECT answer,prompt_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens
    FROM turns WHERE kind='task' AND state='done'`)
  await expect.poll(() => row.get()).toBeDefined()
  expect(row.get()).toEqual({ answer: '后台汇报', prompt_tokens: 800, input_tokens: 240, output_tokens: 50,
    cache_read_tokens: 500, cache_write_tokens: 60, total_tokens: 850 })
})

test('上百轮压缩时两批记忆与摘要贴近归档末尾，首轮锚点与原文仍可回查', async () => {
  const { db, chat, transport } = session()
  const insert = db.prepare("INSERT INTO turns(id,question,answer,state) VALUES(?,?,?,'done')")
  const first = '原件 https://archive.invalid/first'
  const ids = Array.from({ length: 130 }, (_, i) => {
    const id = randomUUID()
    insert.run(id, i ? '合成记录 ' + i : first, '资料'.repeat(500))
    return id
  })
  transport.mockResolvedValueOnce(reply('{"memories":[]}')).mockResolvedValueOnce(reply('{"memories":[]}'))
    .mockResolvedValueOnce(reply('## 1. 当前目标与待办\n- 整理记录\n## 2. 已确认结论与约束\n- 保留原件'))
  const checkpoint = await chat.compactTopic()
  expect(checkpoint?.compactedTurns).toBeGreaterThan(64)
  const archived = ids.slice(0, checkpoint!.compactedTurns)
  const prompts = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages[1].content)
  expect(prompts.slice(0, 2).map(body => JSON.parse(body).map((row: { turnId: string }) => row.turnId)))
    .toEqual([archived.slice(-64, -32), archived.slice(-32)])
  expect(prompts[2]).toContain(archived.at(-1))
  expect(prompts[2]).not.toContain(ids[0])
  expect(checkpoint?.checkpointSummary).toContain('https://archive.invalid/first')
  expect(sessionSearch(db, { aroundTurnId: ids[0] }).windowTurns[0]).toMatchObject({ question: first, compacted: true })
  expect(chat.searchTimeline({ term: '原件', skip: 0 }).items[0]?.id).toBe(ids[0])
})

test.each([0.78, 0.86])('水位 %d 下前台只在硬上限等待静默提取，跨压缩代次不采纳旧窗口的锚点', async ratio => {
  const { chat, db, transport, ask } = session()
  const insert = db.prepare("INSERT INTO turns(id,question,answer,state) VALUES(?,?,?,'done')")
  for (let i = 0; i < 24; i++) insert.run(randomUUID(), '工作记录 ' + i, '资料'.repeat(600))
  const prompt_tokens = Math.floor(chat.topicStatus()!.budgetTokens * ratio)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const foreground = vi.fn()
  transport.mockResolvedValueOnce(reply('开始准备', { prompt_tokens, completion_tokens: 10 }))
    .mockImplementationOnce(async () => {
      await pending
      return reply('{"memories":[]}')
    }).mockImplementation(async (_, init) => {
      const body = String(init?.body)
      if (body.includes('会话检查点压缩器')) return reply('## 1. 当前目标与待办\n- 合并\n## 2. 已确认结论与约束\n- 归档')
      foreground(body)
      await chat.waitForCompaction()
      return reply('本轮已答', { prompt_tokens: 5000, completion_tokens: 12 })
    })
  await ask('开始准备')
  await expect.poll(() => transport.mock.calls.length).toBe(2)
  expect(String(transport.mock.calls[1]?.[1]?.body)).toContain('静默记忆提取器')
  const next = ask('继续')
  try {
    if (ratio < 0.85) await expect.poll(() => foreground.mock.calls.length).toBe(1)
    else {
      await new Promise(resolve => setImmediate(resolve))
      expect(foreground).not.toHaveBeenCalled()
    }
  } finally {
    release()
    await next
    await chat.waitForCompaction()
  }
  const { turn } = await next
  expect(turn?.answer).toBe('本轮已答')
  expect(foreground.mock.calls[0]?.[0].includes('历史对话压缩检查点')).toBe(ratio >= 0.85)
  expect(chat.topicStatus()).toMatchObject({ compactionCount: 1, anchorTurnId: ratio < 0.85 ? null : turn!.id })
})

test('情景增删改、恢复与回滚保留前缀，核心晋升、降级与删除立即撤销', async () => {
  const { chat, memory, ask, transport } = session()
  transport.mockImplementation(async () => reply('已读'))
  const core = memory.consider({ text: '我喜欢茶', quote: '我喜欢茶', source: 'user' }).memory!
  await ask('开始')
  const frozen = memory.revocationVersion()
  expect(chat.prefixCacheSize()).toBe(1)
  const clue = memory.consider({ text: '展会日期', quote: '展会日期', source: 'user', tier: 'episodic' }, { fresh: true }).memory!
  expect(memory.updateInline(clue.id, { text: '展会日期有变' })).toBeTruthy()
  const replacement = memory.supersede(clue.id, '展会延后', '展会延后')!
  expect(memory.forget(replacement.id)).toBe(true)
  expect(memory.restore(replacement.id)).toBeTruthy()
  expect(memory.removeOne(replacement.id)).toBe(true)
  const run = randomUUID()
  expect(memory.consider({ text: '临时线索', quote: '临时线索', source: 'model', sourceTurn: run,
    tier: 'episodic', origin: 'external_untrusted' }).status).toBe('stored')
  expect(memory.rollbackTurnMemories(run)).toBe(1)
  expect(memory.revocationVersion()).toBe(frozen)
  expect(chat.prefixCacheSize()).toBe(1)
  expect(memory.forget(core.id)).toBe(true)
  expect(chat.prefixCacheSize()).toBe(0)
  await ask('继续')
  expect(memory.restore(core.id)).toBeTruthy()
  expect(chat.prefixCacheSize()).toBe(0)
  await ask('接着说')
  expect(memory.updateInline(core.id, { text: core.text, validUntil: Date.now() + 86_400_000 })?.tier).toBe('episodic')
  expect(chat.prefixCacheSize()).toBe(0)
  await ask('回顾')
  expect(memory.promote(core.id)?.tier).toBe('core')
  expect(chat.prefixCacheSize()).toBe(0)
})

test('轮间新增核心记忆只注入动态消息，含核心条目的整轮回滚撤销前缀', async () => {
  const { chat, memory, ask, transport } = session()
  transport.mockImplementation(async () => reply('收到'))
  const quote = '我以后长期住在上海'
  const { turn } = await ask(quote)
  const before = memory.revocationVersion()
  const source = { sourceTurn: turn!.id, source: 'user' as const, quote, text: '我住在上海' }
  expect(memory.consider({ ...source, tier: 'episodic' }).status).toBe('stored')
  const added = memory.consider(source).memory!
  expect(added.tier).toBe('core')
  expect(memory.revocationVersion()).toBe(before)
  expect(chat.prefixCacheSize()).toBe(1)
  await ask('你还记得我住哪吗')
  const [first, second] = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages)
  expect(second[0].content).toBe(first[0].content)
  expect(second.at(-1).content).toContain('id=' + added.id)
  expect(memory.rollbackTurnMemories(turn!.id)).toBe(2)
  expect(chat.prefixCacheSize()).toBe(0)
})

test('轮间更正只保留原话所在话题的前缀，设置页更正立即撤销所有旧画像', async () => {
  const { chat, memory, ask, transport } = session()
  const old = memory.consider({ text: '我住在杭州', quote: '我住在杭州', source: 'user' }).memory!
  transport.mockImplementation(async () => reply('收到'))
  const topic = chat.createTopic('另一个话题').id
  const askSide = () => chat.askAndWait({ id: randomUUID(), question: '看看周边', topic })
  await askSide()
  const quote = '我以后长期住在上海'
  const { turn } = await ask(quote)
  expect(chat.prefixCacheSize()).toBe(2)
  const current = memory.consider({ text: '我住在上海', quote, source: 'user', sourceTurn: turn!.id, supersedes: old.id }).memory!
  expect(chat.prefixCacheSize()).toBe(1)
  await ask('目前住在哪里')
  await askSide()
  const [, first, followup, other] = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages)
  expect(followup[0].content).toBe(first[0].content)
  expect(followup.at(-1).content).toContain('id=' + current.id)
  expect(other[0].content).toContain(current.text)
  expect(other[0].content).not.toContain(old.text)
  expect(memory.supersede(current.id, '我住在北京', '我住在北京')).toBeTruthy()
  expect(chat.prefixCacheSize()).toBe(0)
})

test.each(['forget', 'removeOne'] as const)('本话题 remember 保持系统字节稳定，%s 已取代的核心条目立即清除旧画像', async operation => {
  const { chat, memory, ask, transport } = session()
  const old = memory.consider({ text: '我住在杭州', quote: '我住在杭州', source: 'user', topicKey: 'residence' }).memory!
  const args = { text: '我搬到上海定居了', quote: '记住，我搬到上海定居了！', scope: 'global', tier: 'core', topic_key: 'residence' }
  transport.mockResolvedValueOnce(reply({ name: 'remember', args })).mockImplementation(async () => reply('已读'))
  await ask('记住：我搬到上海定居了！')
  await ask('周末去哪儿')
  const messages = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages)
  expect(messages[0][0].content).toContain(old.text)
  expect(messages.at(-1)[0].content).toEqual(messages[0][0].content)
  expect(messages.at(-1).at(-1).content).toContain(old.id)
  expect(messages.at(-1).at(-1).content).toContain(args.text)
  const side = chat.createTopic('独立话题')
  await chat.askAndWait({ id: randomUUID(), question: '在哪座城市', topic: side.id })
  const system = JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body)).messages[0].content
  expect(system).toContain(args.text)
  expect(system).not.toContain(old.text)
  expect(memory.list().find(m => m.id === old.id)?.status).toBe('superseded')
  expect(memory[operation](old.id)).toBe(true)
  expect(chat.prefixCacheSize()).toBe(0)
  await ask('继续')
  const next = String(transport.mock.calls.at(-1)?.[1]?.body)
  expect(next).not.toContain(old.text)
  expect(next).toContain(args.text)
})

test('混合历史只有图像消耗三轮视觉额度，升级前归档的音视频仍有路径，隔离项不回放', async () => {
  const { db, transport, ask } = session()
  const insert = db.prepare("INSERT INTO turns(id,question,answer,state,image,files) VALUES(?,'查看','收到','done',?,?)")
  const files = [['video/mp4', 'demo.mp4'], ['audio/mpeg', 'talk.mp3'], ['audio/ogg', 'blocked.ogg']].map(
    ([mime, name]) => ({ id: randomUUID(), name, mime, size: 100 }))
  const owner = randomUUID()
  insert.run(owner, null, JSON.stringify(files))
  db.prepare('UPDATE chat_topics SET retired_media_ids=? WHERE id=1').run(JSON.stringify([
    owner + ':' + files[0]!.id, owner + ':' + files[1]!.id, 'quarantine:' + files[2]!.id,
  ]))
  for (let i = 0; i < 4; i++) {
    insert.run(randomUUID(), JSON.stringify({ id: randomUUID(), mode: 'vision' }), '[]')
    insert.run(randomUUID(), null, JSON.stringify([{ ...files[0], id: randomUUID(), name: 'clip' + i + '.mp4' }]))
  }
  const history = recentContext(db, 1)
  expect(history.filter(m => m.image)).toHaveLength(3)
  expect(history[0]?.files).toEqual(files.slice(0, 2))
  transport.mockResolvedValueOnce(reply('收到'))
  expect((await ask('继续查看')).turn?.state).toBe('done')
  const body = String(transport.mock.calls[0]?.[1]?.body)
  expect(body).toContain('/inputs/demo.mp4')
  expect(body).toContain('/inputs/talk.mp3')
  expect(body).not.toContain('blocked.ogg')
  expect(body.match(/"type":"image_url"/gu)).toHaveLength(3)
})
