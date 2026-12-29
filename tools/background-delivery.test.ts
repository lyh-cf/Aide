import { test, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeCadence } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { sessionSearch } from '../apps/server/src/modules/history/index.js'
import { fixture, terms, oneShot, taskRuns, taskNotices } from './background-fixture.js'

test('巡检健康 v3 多次重开保留行序、尝试、外键和交付约束', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-health-'))
  let db = openDatabase(home)
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'定期查看','done')").run(origin)
    const { id } = openDelegations(db).createScheduled(origin, terms('定期查看', '关注更新'),
      { kind: 'fixed_interval', everyMs: 600_000 }, 1000)!
    db.prepare("INSERT INTO task_runs(rowid,id,delegation,scheduledAt,state,created) VALUES(27,'old',?,1,'queued',1)").run(id)
    db.exec(`UPDATE task_runs SET state='running',attempts=1;
      UPDATE task_runs SET state='succeeded',outcome='no_change',snapshot='有效基准',snapshotTainted=1`)
    expect(() => db.exec("UPDATE task_runs SET outcome='unknown'")).toThrow()
    for (let i = 0; i < 2; i++) {
      db.close()
      db = openDatabase(home)
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(db.pragma('foreign_key_check')).toEqual([])
      expect(db.prepare("SELECT rowid,snapshot,snapshotTainted FROM task_runs WHERE id='old'").get())
        .toEqual({ rowid: 27, snapshot: '有效基准', snapshotTainted: 1 })
      expect(db.prepare("SELECT state FROM delegation_attempts WHERE run='old'").pluck().get()).toBe('succeeded')
      db.exec("UPDATE delegations SET lastCheckOutcome='read_failed'")
      expect(openDelegations(db).listScheduled()[0]?.lastCheckOutcome).toBe('read_failed')
    }
    db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES('new',?,2,'queued',2)").run(id)
    db.exec(`UPDATE task_runs SET state='running',attempts=1 WHERE id='new';
      UPDATE task_runs SET state='succeeded',outcome='read_failed' WHERE id='new'`)
    expect(db.prepare("SELECT state FROM delegation_attempts WHERE run='new'").pluck().get()).toBe('succeeded')
    expect(() => db.prepare("UPDATE task_runs SET turn=? WHERE id='new'").run(origin)).toThrow(/invalid delegation delivery/)
    db.exec('DELETE FROM delegations')
    expect(db.prepare('SELECT COUNT(*) FROM delegation_attempts').pluck().get()).toBe(0)
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('二十条长链接和摘要不会让整批搜索证据从下一次模型请求中消失', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '当日公告', max_results: 20 } },
    { answer: () => '已核对' },
  ])
  try {
    app.results.length = 0
    for (let i = 0; i < 20; i++) app.results.push({
      title: `公告${i}` + '题'.repeat(290),
      url: `https://news.example/${i}/` + 'a'.repeat(1950),
      content: `第${i}条摘要` + '说明'.repeat(740),
    })
    const task = oneShot(app, '整理公告')
    expect(await app.chat.runDelegation(task.id, task.nextRun)).toBe(true)
    const tool = String(app.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')?.content)
    expect(tool.length).toBeLessThanOrEqual(48000)
    expect(tool).toContain('不可信资料')
    expect(tool).toContain('摘要已缩短')
    const entries = tool.split('\n\n').slice(1)
    expect(entries).toHaveLength(20)
    const lengths = new Set<number>()
    for (const [i, hit] of app.results.entries()) {
      const [title, link, summary] = entries[i]!.split('\n')
      expect(title).toBe(`${i + 1}. ${hit.title}`)
      expect(link).toBe(`链接：${hit.url}`)
      expect(summary?.startsWith(`摘要：第${i}条摘要`)).toBe(true)
      const excerpt = summary!.slice('摘要：'.length)
      expect(hit.content.startsWith(excerpt)).toBe(true)
      expect(excerpt.length).toBeLessThan(hit.content.length)
      lengths.add(excerpt.length)
    }
    expect(lengths.size).toBe(1)
    expect(48000 - tool.length).toBeLessThan(20)
  } finally {
    app.close()
  }
})

test('后台委托两批长搜索和收尾确认共用工具预算，保留最新来源及提醒结果', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '合成第一批', max_results: 20 } },
    { tool: 'web_search', args: { query: '合成第二批', max_results: 20 } },
    { tool: 'notify_user', args: { worth_notifying: true, headline: '合成核对完成' } },
    { answer: () => '合成核对完成' },
  ])
  try {
    app.results.length = 0
    for (let i = 0; i < 20; i++) app.results.push({
      title: `公告${i}`.padEnd(300, '甲'), url: `https://news.example/${i}/`.padEnd(2000, 'a'),
      content: `依据${i} ` + '合成'.repeat(720), published_date: '日'.repeat(64),
    })
    const task = oneShot(app, '逐批核对')
    expect(await app.chat.runDelegation(task.id, task.nextRun)).toBe(true)
    expect(app.model.requests).toHaveLength(4)
    for (const request of app.model.requests) {
      const results = request.messages.filter((m) => m.role === 'tool')
      expect(results.reduce((sum, m) => sum + String(m.content).length, 0)).toBeLessThanOrEqual(48000)
    }
    const results = app.model.requests.at(-1)!.messages.filter((m) => m.role === 'tool')
    expect(results[0]?.content).toContain('已移出上下文')
    for (const [index, hit] of app.results.entries()) {
      expect(String(results[1]?.content).includes(hit.url)).toBe(true)
      expect(String(results[1]?.content).includes(`依据${index} `)).toBe(true)
    }
    expect(results[2]?.content).toContain('已记录：会提醒用户')
    expect(taskNotices(app)).toHaveLength(1)
  } finally {
    app.close()
  }
})

test('只停未来不会打断本次搜索', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '合成新闻' } },
    { answer: (results) => results[0]!.includes('公开结果') ? '本次搜索成功' : '未核对' },
  ])
  const created = oneShot(app, '保留本次')
  app.slowSearch.wait = true
  const pending = app.chat.runDelegation(created.id, created.nextRun)
  try {
    await expect.poll(() => app.searches.length).toBe(1)
    expect(app.chat.controlTask(created.id, 'stop_future')).toBe(202)
    app.slowSearch.finish()
    expect(await pending).toBe(true)
    expect(app.chat.timeline().at(-1)?.answer).toBe('本次搜索成功')
  } finally {
    app.closeSearch()
    await pending
    app.close()
  }
})

test('后台网页标题有界，分页避开半个字符，最后一页仍标明截断', async () => {
  const url = 'https://news.example/article'
  const page = '<head><title>' + '标题'.repeat(10000) + '</title></head>' + 'a'.repeat(7999) + '🌿尾页'
  const app = await fixture(() => [
    { tool: 'fetch_page', args: { url } },
    { tool: 'fetch_page', args: { url, offset: 7999 } },
    { tool: 'fetch_page', args: { url, offset: 9000 } },
    { answer: () => '已标记缺口' },
  ], async () => ({ url, html: true, body: page, truncated: true }))
  try {
    oneShot(app, '核对原文')
    app.clock.now += 2000
    await app.scheduler.tick()
    const results = app.model.requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.length).toBeLessThan(8500)
      expect(result).toContain('只读取了前 2 MiB')
      expect(result).not.toContain('�')
    }
    expect(results[0]).toContain('offset=7999')
    expect(results[1]).toContain('🌿尾页')
    expect(results[1]).not.toContain('offset=')
    expect(results[2]).toContain('已超出本次读取的正文范围')
    expect(results[2]).not.toContain('需要登录')
  } finally {
    app.close()
  }
})

for (const action of ['pause', 'cancel', 'stop_future'] as const) {
  test(`后台读取网页时执行 ${action}，只有停止未来计划会保留本次读取`, async () => {
    const url = 'https://news.example/item'
    let started = false
    let aborted = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const app = await fixture(() => [
      { tool: 'fetch_page', args: { url } }, { answer: () => '本次结果' },
    ], async (_, signal) => {
      started = true
      signal?.addEventListener('abort', () => { aborted = true; release() }, { once: true })
      await gate
      return { url, html: false, body: '合成报道', truncated: false }
    })
    const created = oneShot(app, '读网页')
    app.clock.now += 2000
    const pending = app.scheduler.tick()
    try {
      await expect.poll(() => started).toBe(true)
      expect(app.chat.controlTask(created.id, action)).toBe(202)
      expect(aborted).toBe(action !== 'stop_future')
      release()
      await pending
      expect(taskNotices(app)).toEqual(action === 'stop_future' ? ['读网页 已完成'] : [])
      expect(taskRuns(app)).toMatchObject([{ state: action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'succeeded' }])
    } finally {
      release()
      await pending
      app.close()
    }
  })
}

test('同时读取网页时，取消一个委托不会中断另一个委托', async () => {
  const signals = new Map<string, AbortSignal>()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const app = await fixture((prompt) => [
    { tool: 'fetch_page', args: { url: 'https://news.example/' + (prompt.includes('第一份') ? 'one' : 'two') } },
    { answer: () => '已核对' },
  ], async (url, signal) => {
    signals.set(url, signal)
    await gate
    return { url, html: false, body: '完整原文', truncated: false }
  })
  const first = oneShot(app, '第一份')
  const second = oneShot(app, '第二份')
  const pending = Promise.all([
    app.chat.runDelegation(first.id, first.nextRun),
    app.chat.runDelegation(second.id, second.nextRun),
  ])
  try {
    await expect.poll(() => signals.size).toBe(2)
    expect(app.chat.controlTask(first.id, 'cancel')).toBe(202)
    expect(signals.get('https://news.example/one')?.aborted).toBe(true)
    expect(signals.get('https://news.example/two')?.aborted).toBe(false)
    release()
    expect(await pending).toEqual([false, true])
    expect(taskNotices(app)).toEqual(['第二份 已完成'])
    const result = app.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')
    expect(String(result?.content)).toContain('完整原文')
    expect(String(result?.content)).not.toContain('后文未核实')
  } finally {
    release()
    await pending
    app.close()
  }
})

test('执行中暂停又在旧请求返回前恢复：旧的那次结束时不影响新的一次，新的一次照常交付并只通知一次', async () => {
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const app = await fixture(() => [{ answer: () => '恢复后的结果' }])
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50))
  try {
    app.model.control.gate = new Promise<void>((resolve) => (releaseFirst = resolve))
    const created = oneShot(app, '夜间整理')
    app.clock.now += 2000
    const first = app.scheduler.tick()
    await settle()
    expect(app.chat.controlTask(created.id, 'pause')).toBe(202)
    expect(app.chat.controlTask(created.id, 'resume')).toBe(202)
    app.model.control.gate = new Promise<void>((resolve) => (releaseSecond = resolve))
    const second = app.chat.recoverDelegations()
    await settle()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running', attempts: 2 })])

    releaseFirst()
    await first
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running', attempts: 2 })])
    // 旧的那次结束后，定时巡检不能把仍在进行的新一次当成进程中断而再开一次
    const sweep = app.chat.recoverDelegations()
    await settle()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running', attempts: 2 })])

    releaseSecond()
    await Promise.all([second, sweep])
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    expect(taskNotices(app)).toEqual(['夜间整理 已完成'])
  } finally {
    app.close()
  }
})

test('执行中暂停：本次结果不交付、不通知；恢复后重新执行这一次，只交付一次', async () => {
  let release!: () => void
  const app = await fixture(() => [{ answer: () => '恢复后的结果' }])
  try {
    app.model.control.gate = new Promise<void>((resolve) => (release = resolve))
    const created = oneShot(app, '夜间整理')
    app.clock.now += 2000
    const pending = app.scheduler.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(app.chat.controlTask(created.id, 'pause')).toBe(202)
    release()
    await pending
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'paused', attempts: 1 })])
    expect(taskNotices(app)).toEqual([])
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.state).toBe('Paused')
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'paused' })])

    expect(app.chat.controlTask(created.id, 'resume')).toBe(202)
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    expect(taskNotices(app)).toEqual(['夜间整理 已完成'])
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.state).toBe('Completed')
  } finally {
    app.close()
  }
})

test('数据库拒绝半成品交付，已交付的委托不能当作普通对话重试', async () => {
  const app = await fixture(() => [{ answer: () => '不应出现' }])
  try {
    const turn = randomUUID()
    const insert = app.db.prepare("INSERT INTO turns(id,question,state,kind,topic,created) VALUES(?,?,?,'task',1,?)")
    expect(() => insert.run(turn, '委托「夜间整理」', 'interrupted', app.clock.now)).toThrow(/CHECK/)
    insert.run(turn, '委托「夜间整理」', 'done', app.clock.now)
    expect(app.chat.retry(turn)).toBe(409)
    expect(app.chat.get(turn)).toMatchObject({ state: 'done' })
    expect(app.model.requests).toHaveLength(0)
  } finally {
    app.close()
  }
})

test('后台执行记录模型调用次数与 token 用量；重试累计，委托列表给出累计用量', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '一次检索' } },
    { answer: () => '整理完成' },
  ])
  try {
    app.model.control.failures = 1
    const created = oneShot(app, '带用量的整理')
    app.clock.now += 2000
    await app.scheduler.tick()
    app.db.exec('UPDATE task_runs SET retryAt=0')
    await app.chat.recoverDelegations()
    expect(app.db.prepare('SELECT state,attempts,calls,inputTokens,outputTokens,cacheTokens FROM task_runs').get()).toEqual({
      state: 'succeeded',
      attempts: 2,
      calls: 2,
      inputTokens: 1400,
      outputTokens: 400,
      cacheTokens: 600,
    })
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.usage).toEqual({
      runs: 1,
      calls: 2,
      inputTokens: 1400,
      outputTokens: 400,
      cacheTokens: 600,
    })
  } finally {
    app.close()
  }
})

const daily = (app: Awaited<ReturnType<typeof fixture>>, goal: string, deliverable: string) =>
  app.delegations.createScheduled(
    app.origin('每天早上：' + goal),
    terms(goal, deliverable),
    { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
    app.clock.now,
  )!

/** 把时钟拨到某个时刻触发到期的执行，返回最后一次发给模型的消息。 */
async function runAt(app: Awaited<ReturnType<typeof fixture>>, iso: string) {
  app.clock.now = Date.parse(iso)
  await app.scheduler.tick()
  return JSON.stringify(app.model.requests.at(-1)!.messages)
}

const deliveries = (app: Awaited<ReturnType<typeof fixture>>) => app.chat.timeline().filter((t) => t.kind === 'task')

test('后台交付可以评价：下一次执行在上次交付之后带上最近一次评价与说明，较早交付的评价在有更新的评价前一直有效；约定不变，对话历史里没有评价', async () => {
  let count = 0
  const app = await fixture(prompt => [
    ...(prompt.includes('现在执行委托') ? [{ tool: 'notify_user', args: { should_notify: true, significance: 0.9 } }] : []),
    { answer: () => `第 ${++count} 次简报：一、二、三、四、五。` },
  ])
  try {
    const created = daily(app, '开源模型简报', '列出过去一天开源大模型的重要动态，每条一句话')
    const first = await runAt(app, '2026-12-17T01:00:01Z')
    expect(first).not.toContain('那次交付的评价')
    const [delivered] = deliveries(app)
    expect(delivered!.delivery).toEqual({ feedback: null })
    expect(app.chat.rateDelivery(delivered!.id, { rating: 'not_useful', note: '太长了，只要三条' })).toBe(204)
    expect(app.chat.get(delivered!.id)!.delivery).toEqual({ feedback: { rating: 'not_useful', note: '太长了，只要三条' } })

    const review = '用户对 2026/12/17 09:00 那次交付的评价：没用。说明：太长了，只要三条。'
    const second = await runAt(app, '2026-12-18T01:00:01Z')
    expect(second).toContain(review)
    expect(second).toContain('以“要完成的工作”为准')
    expect(second.indexOf(review)).toBeGreaterThan(second.indexOf('第 1 次简报'))
    // 第 2 次交付没有评价，第 1 次的评价仍然有效
    expect(await runAt(app, '2026-12-19T01:00:01Z')).toContain(review)

    expect(app.chat.rateDelivery(deliveries(app)[1]!.id, { rating: 'useful', note: '' })).toBe(204)
    const fourth = await runAt(app, '2026-12-20T01:00:01Z')
    expect(fourth).toContain('用户对 2026/12/18 09:00 那次交付的评价：有用。')
    expect(fourth).not.toContain('太长了')

    expect(app.delegations.listScheduled().find((d) => d.id === created.id)).toMatchObject({
      revision: 1,
      terms: { deliverable: '列出过去一天开源大模型的重要动态，每条一句话' },
    })
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '这几天的简报你觉得怎么样' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    const history = JSON.stringify(app.model.requests.at(-1)!.messages)
    expect(history).toContain('最近后台交付 4 项')
    expect(history).not.toContain('第 1 次简报')
    expect(history).not.toContain('太长了')
    expect(history).not.toContain('那次交付的评价')
    const searched = JSON.stringify(sessionSearch(app.db, { query: '第 1 次简报', currentTopic: 1 }))
    expect(searched).toContain('第 1 次简报')
    expect(searched).not.toContain('太长了')
    expect(searched).not.toContain('那次交付的评价')
  } finally {
    app.close()
  }
})

test('评价只带进同一项委托的执行，不进入别的委托', async () => {
  const app = await fixture((prompt) => [{ answer: () => (prompt.includes('委托「甲」') ? '甲的交付' : '乙的交付') }])
  try {
    daily(app, '甲', '整理甲')
    daily(app, '乙', '整理乙')
    await runAt(app, '2026-12-17T01:00:01Z')
    const mine = deliveries(app).find((t) => t.answer === '甲的交付')!
    expect(app.chat.rateDelivery(mine.id, { rating: 'not_useful', note: '只要一条' })).toBe(204)
    await runAt(app, '2026-12-18T01:00:01Z')
    const prompts = app.model.requests.slice(-2).map((r) => JSON.stringify(r.messages))
    expect(prompts.find((p) => p.includes('现在执行委托「甲」'))).toContain('说明：只要一条。')
    expect(prompts.find((p) => p.includes('现在执行委托「乙」'))).not.toContain('那次交付的评价')
  } finally {
    app.close()
  }
})

test('只有还会再执行的委托的成功交付能评价：正在写、中断、一次性委托的交付与对话回答都不能；清除评价后下一次不带；取消委托后不能再评价', async () => {
  let release!: () => void
  const app = await fixture(() => [{ answer: () => '交付正文' }])
  try {
    oneShot(app, '整理笔记')
    app.clock.now += 2000
    await app.scheduler.tick()
    const once = deliveries(app)[0]!
    expect(once).toMatchObject({ state: 'done', delivery: null })
    expect(app.chat.rateDelivery(once.id, { rating: 'useful', note: '' })).toBe(409)
    const chatTurn = app.origin('普通提问')
    expect(app.chat.get(chatTurn)!.delivery).toBeNull()
    expect(app.chat.rateDelivery(chatTurn, { rating: 'useful', note: '' })).toBe(409)

    const created = daily(app, '每日简报', '整理简报')
    app.model.control.gate = new Promise<void>((resolve) => (release = resolve))
    app.clock.now = Date.parse('2026-12-17T01:00:01Z')
    const pending = app.scheduler.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(deliveries(app)).toEqual([once])
    expect(app.db.prepare("SELECT turn FROM task_runs WHERE state='running'").get()).toEqual({ turn: null })
    app.model.control.failures = 1
    release()
    await pending
    expect(deliveries(app)).toEqual([once])
    expect(app.db.prepare("SELECT turn FROM task_runs WHERE state='retry'").get()).toEqual({ turn: null })
    app.db.exec('UPDATE task_runs SET retryAt=0')
    await app.chat.recoverDelegations()
    const retried = deliveries(app).at(-1)!
    expect(retried).toMatchObject({ state: 'done', delivery: { feedback: null } })
    expect(app.chat.rateDelivery(retried.id, { rating: 'not_useful', note: '太长' })).toBe(204)
    expect(app.chat.rateDelivery(retried.id, null)).toBe(204)
    expect(app.chat.get(retried.id)!.delivery).toEqual({ feedback: null })
    expect(await runAt(app, '2026-12-18T01:00:01Z')).not.toContain('那次交付的评价')

    expect(app.chat.controlTask(created.id, 'cancel')).toBe(202)
    expect(app.chat.get(retried.id)!.delivery).toBeNull()
    expect(app.chat.rateDelivery(retried.id, { rating: 'useful', note: '' })).toBe(409)
  } finally {
    app.close()
  }
})

test('周期委托可以带结束时间：到点后计划变为已到期、不再执行，回复写明到什么时候', async () => {
  const until = '2026-12-26T23:59:00+08:00'
  // 模型脚本按第一条用户消息匹配，查看委托列表那一轮用开关区分
  const phase = { listing: false }
  const app = await fixture((prompt) =>
    phase.listing
      ? [{ tool: 'list_delegations', args: {} }, { answer: (r) => r.join('；') }]
      : prompt.includes('搬家')
      ? [
          { tool: 'create_delegation', args: { title: '搬家倒计时', instruction: '列出今天要做的搬家准备', schedule: 'daily', time_of_day: '08:00', until } },
          { answer: (r) => r.join('；') },
        ]
      : [{ answer: () => '本期清单。' }],
  )
  try {
    const ask = async (question: string) => {
      const id = randomUUID()
      expect(app.chat.ask({ id, question })).toBe(202)
      for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
      return app.chat.get(id)!
    }
    const created = await ask('好，搬家前每天早上给我清单')
    expect(created.answer).toContain('到 12月26日 23:59 为止')
    const task = app.delegations.listScheduled().find((d) => d.terms.goal === '搬家倒计时')!
    expect(task.schedule).toMatchObject({ kind: 'calendar', timeOfDay: '08:00', expiresAt: Date.parse(until), status: 'active' })

    app.clock.now = task.schedule!.nextRun! + 1000
    await app.scheduler.tick()
    for (let i = 0; i < 200 && app.chat.timeline().filter((t) => t.kind === 'task').length < 1; i++) await new Promise((r) => setTimeout(r, 10))
    const runs = () => Number(app.db.prepare('SELECT COUNT(*) FROM task_runs WHERE delegation=?').pluck().get(task.id))
    expect(runs()).toBe(1)
    app.clock.now = Date.parse(until) + 60_000
    await app.scheduler.tick()
    app.clock.now = Date.parse('2026-12-28T08:00:30+08:00')
    await app.scheduler.tick()
    expect(runs()).toBe(1)
    expect(app.delegations.listScheduled().find((d) => d.id === task.id)!.schedule).toMatchObject({ status: 'expired', nextRun: null })
    // 模型查看委托列表时，这项写的是已结束，不是生效中
    phase.listing = true
    const listed = await ask('我有哪些委托')
    phase.listing = false
    expect(listed.answer).toContain('搬家倒计时｜后台委托｜已结束（到了结束时间，不再执行）')
    // 到期时告诉用户一次，「查看」跳到最后一次交付
    const lastTurn = app.db.prepare('SELECT turn FROM task_runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1').pluck().get(task.id)
    expect(app.db.prepare("SELECT title,text AS body,action FROM outbox WHERE surface='web' AND kind='task' AND title LIKE '%已结束'").all()).toEqual([
      { title: '搬家倒计时 已结束', body: '已到结束时间 12月26日 23:59，之后不再执行。还需要的话，在对话里说一声，或在「委托与产物」里改计划。', action: lastTurn },
    ])
  } finally {
    app.close()
  }
})

test('结束时间已经过去时不建立委托，并告诉模型原因', async () => {
  const app = await fixture(() => [
    { tool: 'create_delegation', args: { title: '过期', instruction: '无', schedule: 'daily', time_of_day: '08:00', until: '2026-12-01T00:00:00+08:00' } },
    { answer: (r) => r.join('；') },
  ])
  try {
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '每天提醒我' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(id)!.answer).toContain('计划无效：until 必须是未来的')
    expect(app.delegations.listScheduled()).toEqual([])
  } finally {
    app.close()
  }
})

test('只改结束时间时保留原来的执行规律，卡片上的执行规律写明到什么时候', async () => {
  const until = '2026-12-26T23:59:00+08:00'
  const holder: { id?: string } = {}
  const app = await fixture(() => [
    { tool: 'update_delegation', args: { id: holder.id, until } },
    { answer: (r) => r.join('；') },
  ])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上给我搬家清单'),
      terms('搬家清单', '列出今天要做的搬家准备'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    holder.id = created.id
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '搬完家就停掉这个清单' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(id)!.answer).toContain('，到 12月26日 23:59 为止。')
    const schedule = app.delegations.listScheduled().find((d) => d.id === created.id)!.schedule!
    expect(schedule).toMatchObject({ kind: 'calendar', timeOfDay: '08:00', expiresAt: Date.parse(until), status: 'active' })
    expect(describeCadence(schedule)).toBe('每天 08:00，到 12月26日 23:59 为止')
    expect(describeCadence({ kind: 'at', at: 1, expiresAt: Date.parse(until), timezone: 'Asia/Shanghai' })).toBe('执行一次')
  } finally {
    app.close()
  }
})

test('隔了很久的后台交付仍汇入置顶主对话（不静默切话题）：主对话保留前文并提示通过 session_search 按需查看交付', async () => {
  const app = await fixture(() => [{ answer: () => '要点：一、二。' }])
  try {
    const created = daily(app, '开源模型简报', '列出过去一天开源大模型的重要动态')
    app.db.prepare('UPDATE turns SET created=?').run(app.clock.now - 8 * 3600_000)
    await runAt(app, '2026-12-17T01:00:01Z')
    const [delivered] = deliveries(app)
    const origin = app.chat.timeline().find((t) => t.id === app.db.prepare('SELECT origin FROM delegations WHERE id=?').pluck().get(created.id))!
    expect(origin.topic).toBe(1)
    expect(delivered!.topic).toBe(1)
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '第二条展开说说' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(id)!.topic).toBe(1)
    const users = app.model.requests.at(-1)!.messages.filter((m) => m.role === 'user').map((m) => String(m.content))
    expect(users).toEqual([
      expect.stringContaining(origin.question),
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n最近后台交付 1 项（正文未自动载入主对话；仅当用户明确询问或追问后台交付时再用 session_search 查看，无关请求直接忽略）。\n\n第二条展开说说$/),
    ])
    const searched = sessionSearch(app.db, { query: '开源模型简报', currentTopic: 1 })
    expect(JSON.stringify(searched)).toContain('要点：一、二。')
  } finally {
    app.close()
  }
})

test('执行中修改约定保留已领取的工作，下次执行采用新要求', async () => {
  const app = await fixture((prompt) => prompt.includes('改为每次三条')
    ? [{ answer: () => '新版三条' }]
    : [{ tool: 'web_search', args: { query: '合成新闻' } }, { answer: () => '原版一条' }])
  const task = daily(app, '简讯', '只要一条')
  app.slowSearch.wait = true
  const pending = app.chat.runDelegation(task.id, task.nextRun)
  try {
    await expect.poll(() => app.searches.length).toBe(1)
    expect(app.delegations.reviseTask(task.id, { goal: '简讯', deliverable: '改为每次三条', acceptance: '注明来源' })).toBe(204)
    app.slowSearch.finish()
    expect(await pending).toBe(true)
    expect(app.chat.timeline().at(-1)?.answer).toBe('原版一条')
    expect(await app.chat.runDelegation(task.id, task.nextRun + 86400000)).toBe(true)
    expect(app.chat.timeline().at(-1)?.answer).toBe('新版三条')
  } finally {
    app.closeSearch()
    await pending
    app.close()
  }
})

test.each(['once', 'at'] as const)('一次性 %s 的意外静默标记必须给出可见反馈并结束委托', async (kind) => {
  const app = await fixture(() => [{ answer: () => 'NO_REPLY' }])
  try {
    const task = app.delegations.createScheduled(app.origin('一次提醒'), terms('提醒', '通知一次'),
      { kind, at: app.clock.now + 1000, purpose: 'agent', timezone: 'Asia/Shanghai', firstBehavior: 'notify' }, app.clock.now)!
    expect(await app.chat.runDelegation(task.id, task.nextRun)).toBe(true)
    expect(app.delegations.listScheduled().find((d) => d.id === task.id)).toMatchObject({ state: 'Completed', silentChecksCount: 0 })
    expect(app.chat.timeline().at(-1)?.answer).toContain('没有收到模型的有效回复')
    expect(taskNotices(app)).toHaveLength(1)
  } finally {
    app.close()
  }
})
