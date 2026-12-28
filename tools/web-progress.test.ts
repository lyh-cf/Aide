import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { TimelinePage, Turn, type ProgressSnapshot } from '@aide/contracts'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase, readProgressSnapshot } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'
import { subscribeProgress } from '../apps/web/src/useDelegations.js'
import { createTimeline } from '../apps/web/src/useTimeline.js'

const baseline: ProgressSnapshot = {
  version: 10, chat: 1, delegations: 2, artifacts: 3, memories: 1, notifications: 1, channels: 1, browser: 1,
}

function progressFixture() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const opened: string[] = []
  const close = vi.fn()
  let stream!: EventSource
  vi.stubGlobal('EventSource', class {
    constructor(url: string) {
      opened.push(url)
      stream = this as unknown as EventSource
    }
    close = close
  })
  const release = subscribeProgress(client)
  onTestFinished(() => {
    release()
    client.clear()
    vi.unstubAllGlobals()
  })
  function send(snapshot: Partial<ProgressSnapshot>) {
    stream.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ ...baseline, ...snapshot }) }))
  }
  function reconnect() {
    stream.onerror?.(new Event('error'))
    stream.onopen?.(new Event('open'))
  }
  return { client, send, reconnect, opened, close, malformed: () => {
    stream.onmessage?.(new MessageEvent('message', { data: '{' }))
    stream.onmessage?.(new MessageEvent('message', { data: '{"version":999}' }))
  } }
}

test('共享 SSE 首帧、保活及未变化重连零失效，断线期间只补变更领域的精确查询', async () => {
  const { client, send, reconnect, opened, close, malformed } = progressFixture()
  const other = subscribeProgress(client)
  expect(opened).toEqual(['/api/private/progress'])
  other()
  expect(close).not.toHaveBeenCalled()
  const reads: string[] = []
  const keys = [
    ['chat', 1], ['chat-topics'], ['timeline-search', '问', 0], ['notifications'], ['delegations'], ['timers'],
    ['memories-all'], ['memories'], ['memory-turn-times', ['id']], ['artifacts'], ['artifact', 'id'],
    ['attachments'], ['browser-sites'], ['channels'], ['diagnostics'], ['status'], ['model'], ['session'],
  ]
  const stop = keys.map(queryKey => new QueryObserver(client, {
    queryKey, initialData: 0, staleTime: Infinity,
    queryFn: async () => reads.push(String(queryKey[0])),
  }).subscribe(() => {}))
  onTestFinished(() => stop.forEach(unsubscribe => unsubscribe()))
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const cancel = vi.spyOn(client, 'cancelQueries')
  send({})
  send({})
  reconnect()
  send({})
  send({ version: 11 })
  malformed()
  expect(invalidate).not.toHaveBeenCalled()
  expect(reads).toEqual([])

  reconnect()
  send({ version: 12, chat: 2 })
  await expect.poll(() => client.isFetching()).toBe(0)
  expect(reads.splice(0).sort()).toEqual(['chat', 'chat-topics', 'memory-turn-times', 'timeline-search'])
  invalidate.mockClear()
  reconnect()
  send({ version: 12, chat: 2 })
  expect(invalidate).not.toHaveBeenCalled()
  reconnect()
  send({ version: 14, chat: 2, notifications: 3 })
  await expect.poll(() => client.isFetching()).toBe(0)
  expect(reads.splice(0)).toEqual(['notifications'])
  send({ version: 23, chat: 2, notifications: 3, memories: 2, artifacts: 4, delegations: 3, channels: 2, browser: 2 })
  await expect.poll(() => client.isFetching()).toBe(0)
  expect(reads.sort()).toEqual([
    'artifact', 'artifacts', 'attachments', 'browser-sites', 'channels',
    'delegations', 'memories', 'memories-all', 'memory-turn-times', 'timers',
  ])
  expect(cancel).not.toHaveBeenCalled()
})

test('记忆先于交付轮出现，聊天或记忆进度均补读来源时间，同一帧只读一次', async () => {
  const { client, send } = progressFixture()
  const read = vi.fn(async () => 123)
  const observer = new QueryObserver(client, {
    queryKey: ['memory-turn-times', ['source']], queryFn: read, initialData: 0, staleTime: Infinity,
  })
  onTestFinished(observer.subscribe(() => {}))
  send({})
  send({ version: 11, chat: 2 })
  await expect.poll(() => observer.getCurrentResult().data).toBe(123)
  send({ version: 13, chat: 3, memories: 2 })
  await expect.poll(() => client.isFetching()).toBe(0)
  expect(read).toHaveBeenCalledTimes(2)
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  onTestFinished(() => release())
  return { promise, release }
}

test.each([true, false])('导航期间的失效在旧请求完成后保留，结束前重新订阅 %s', async rejoin => {
  const { client, send } = progressFixture()
  const slow = gate()
  let value = 1
  const read = vi.fn(async () => {
    const snapshot = value
    await slow.promise
    return snapshot
  })
  const observer = new QueryObserver(client, {
    queryKey: ['notifications'], queryFn: read, staleTime: Infinity,
  })
  send({})
  observer.subscribe(() => {})()
  value = 2
  send({ version: 11, notifications: 2 })
  if (rejoin) onTestFinished(observer.subscribe(() => {}))
  slow.release()
  await new Promise(resolve => setImmediate(resolve))
  if (!rejoin) {
    expect(read).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(['notifications'])?.isInvalidated).toBe(true)
    onTestFinished(observer.subscribe(() => {}))
  }
  await expect.poll(() => observer.getCurrentResult().data).toBe(2)
  expect(read).toHaveBeenCalledTimes(2)
})

function entry(index: number, topic = 1) {
  return {
    index, topicStart: index === 0,
    turn: Turn.parse({
      id: randomUUID(), topic, kind: 'chat', question: '问题' + index, answer: '答复' + index, state: 'done',
    }),
  }
}

function timelineFixture(count: number) {
  const { client, send } = progressFixture()
  const rows = Array.from({ length: count }, (_, i) => entry(i))
  const head: AbortSignal[] = []
  const earlier: AbortSignal[] = []
  const controls: { head?: Promise<void>; earlier?: Promise<void>; fail?: boolean; failHead?: boolean; pin?: number } = {}
  const page = (start: number, limit = 60): typeof TimelinePage._output => ({
    topic: 1, total: rows.length, entries: rows.slice(start, start + limit),
  })
  const fetchPage: typeof fetch = async (url, init) => {
    const params = new URL(String(url), 'https://fixture.invalid').searchParams
    const old = params.has('start') || params.has('around')
    const requests = old ? earlier : head
    requests.push(init!.signal!)
    const start = old ? Number(params.get('start')) : Math.max(0, rows.length - 60)
    const result = page(start, Number(params.get('limit') ?? 60))
    if (!old) result.entries.unshift(...rows.slice(0, start).filter(row => row.turn.state === 'writing' || row.index === controls.pin))
    const response = (old ? controls.fail : controls.failHead) ? new Response(null, { status: 503 }) : Response.json(result)
    await (old ? controls.earlier : controls.head)
    return response
  }
  vi.stubGlobal('fetch', fetchPage)
  const timeline = createTimeline(client, 1)
  const observer = new QueryObserver(client, timeline.options)
  const stop = observer.subscribe(() => {})
  const current = () => client.getQueryData(timeline.options.queryKey)
  const expand = (start: number) => client.setQueryData(timeline.options.queryKey, structuredClone(page(start)))
  const dispose = () => { stop(); timeline.dispose() }
  onTestFinished(dispose)
  send({})
  return { client, send, timeline, rows, head, earlier, controls, current, expand, dispose }
}

test('展开 600 轮后旧页悬停，第 601 轮立即可见，连续进度只合并一次尾随读取', async () => {
  const { client, rows, head, earlier, send, current, controls, expand } = timelineFixture(600)
  await expect.poll(() => current()?.entries.length).toBe(60)
  for (let start = 480; start >= 0; start -= 60) expand(start)
  expect(current()?.entries).toHaveLength(600)
  const old = gate()
  controls.earlier = old.promise
  rows.push(entry(600))
  send({ version: 11, chat: 2 })
  await expect.poll(() => earlier.length).toBe(1)
  expect(current()?.entries.at(-1)?.turn.id).toBe(rows[600]!.turn.id)
  expect(current()?.entries).toHaveLength(601)
  expect(client.isFetching()).toBe(0)

  const next = gate()
  controls.head = next.promise
  for (let tick = 1; tick <= 5; tick++) send({ version: 11 + tick, chat: 2 + tick })
  expect(head).toHaveLength(3) // 首屏、追加、突发首读
  rows.push(entry(601))
  next.release()
  await expect.poll(() => current()?.total).toBe(602)
  expect(head).toHaveLength(4)
  expect(earlier).toHaveLength(1)
  expect([...head, ...earlier].some(signal => signal.aborted)).toBe(false)
  rows[0]!.turn.answer = '旧页也已更新'
  old.release()
  await expect.poll(() => current()?.entries[0]?.turn.answer).toBe('旧页也已更新')
  expect(earlier).toHaveLength(12) // 首次 10 页，尾随只补挂起页和刚移出最新页的一轮
  expect(current()?.entries.map(row => row.turn.id)).toEqual(rows.map(row => row.turn.id))
})

test('初次请求进行中出现变更，查询结束后只补一次，不丢最后一次通知', async () => {
  const { client, send } = progressFixture()
  const first = gate()
  let revision = 1
  const fetch = vi.fn(async () => {
    const observed = revision
    await first.promise
    return observed
  })
  const observer = new QueryObserver(client, { queryKey: ['notifications'], queryFn: fetch })
  onTestFinished(observer.subscribe(() => {}))
  send({})
  while (revision < 6) {
    revision++
    send({ version: revision + 10, notifications: revision })
  }
  first.release()
  await expect.poll(() => observer.getCurrentResult().data).toBe(6)
  expect(fetch).toHaveBeenCalledTimes(2)
})

test.each(['已返回', '在途', '无变化'])('首帧与首次读取的聊天游标核对，重连相同进度不补读（初始页%s）', async order => {
  const home = mkdtempSync(join(tmpdir(), 'aide-initial-progress-'))
  const db = openDatabase(home)
  onTestFinished(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { home })
  const route = chatRoutes(chat, () => true)
  const { client, send, reconnect } = progressFixture()
  const delay = gate()
  let reads = 0
  const initial = gate()
  vi.stubGlobal('fetch', async () => {
    reads++
    const response = await route.request('/page')
    initial.release()
    if (order === '在途') await delay.promise
    return response
  })
  const timeline = createTimeline(client, 1)
  const observer = new QueryObserver(client, timeline.options)
  const unsubscribe = observer.subscribe(() => {})
  onTestFinished(() => { unsubscribe(); timeline.dispose() })
  await initial.promise
  if (order !== '在途') await expect.poll(() => observer.getCurrentResult().data?.total).toBe(0)
  if (order !== '无变化')
    db.prepare("INSERT INTO turns(id,question,state,sourceChannel) VALUES(?,'来自手机','done','telegram')").run(randomUUID())
  send(readProgressSnapshot(db))
  delay.release()
  await expect.poll(() => observer.getCurrentResult().data?.total).toBe(order === '无变化' ? 0 : 1)
  expect(reads).toBe(order === '无变化' ? 1 : 2)
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  reconnect()
  send(readProgressSnapshot(db))
  expect(invalidate).not.toHaveBeenCalled()
  expect(reads).toBe(order === '无变化' ? 1 : 2)
})

test('SQLite 到 Web 分页缓存，通知不拉聊天，已挂起旧页时新增 IM 轮和连续进度仍收敛', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-web-progress-'))
  const db = openDatabase(home)
  onTestFinished(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { home })
  const route = chatRoutes(chat, () => true)
  const insert = db.prepare("INSERT INTO turns(id,question,answer,state,sourceChannel) VALUES(?,?,?,'done',?)")
  db.transaction(() => {
    for (let i = 1; i <= 600; i++) insert.run(randomUUID(), '问题' + i, '答复' + i, 'web')
  })()
  const { client, send, reconnect } = progressFixture()
  const old = gate()
  let heads = 0
  let earlier = 0
  vi.stubGlobal('fetch', async (url: string) => {
    const path = url.replace('/api/private/chat', '')
    if (path.includes('start=')) {
      earlier++
      await old.promise
    } else heads++
    return route.request(path)
  })
  const timeline = createTimeline(client, 1)
  const observer = new QueryObserver(client, timeline.options)
  const unsubscribe = observer.subscribe(() => {})
  onTestFinished(() => { unsubscribe(); timeline.dispose() })
  const current = () => observer.getCurrentResult().data
  send(readProgressSnapshot(db))
  await expect.poll(() => current()?.total).toBe(600)
  for (let start = 480; start >= 0; start -= 60)
    client.setQueryData(timeline.options.queryKey, TimelinePage.parse(chat.page({ start, limit: 60 })))
  expect(current()?.entries).toHaveLength(600)
  db.exec('UPDATE notification_preferences SET digestMinutes=3')
  reconnect()
  send(readProgressSnapshot(db))
  expect([heads, earlier]).toEqual([1, 0])
  await timeline.refetch()
  expect([heads, earlier]).toEqual([2, 1])

  const id = randomUUID()
  insert.run(id, '手机问题', '手机答复', 'feishu')
  for (let i = 0; i < 5; i++) {
    db.exec('UPDATE chat_topics SET updated=updated+1 WHERE id=1')
    send(readProgressSnapshot(db))
  }
  await expect.poll(() => client.isFetching()).toBe(0)
  expect(current()?.entries).toHaveLength(601)
  expect(current()?.entries.at(-1)?.turn).toMatchObject({ id, sourceChannel: 'feishu', answer: '手机答复' })
  expect([heads, earlier]).toEqual([4, 1])
  old.release()
  await expect.poll(() => earlier).toBe(11)
})

test('旧页失败保留原位置和最新回答，手动重试后恢复旧内容并清除提示', async () => {
  const { rows, timeline, controls, expand, current } = timelineFixture(240)
  await expect.poll(() => current()?.total).toBe(240)
  expand(120)
  controls.fail = true
  rows[120]!.turn.answer = '本次应读到的内容'
  rows.push(entry(240))
  await timeline.refetch()
  await expect.poll(() => current()?.staleEarlier).toBe(true)
  expect(current()?.entries).toHaveLength(121)
  expect(current()?.entries[0]).toMatchObject({ index: 120, turn: { answer: '答复120' } })
  expect(current()?.entries.at(-1)?.turn.id).toBe(rows[240]!.turn.id)
  controls.fail = false
  await timeline.refetch()
  await expect.poll(() => current()?.staleEarlier).toBe(false)
  expect(current()?.entries[0]).toMatchObject({ index: 120, turn: { answer: '本次应读到的内容' } })
  expect(current()?.entries).toHaveLength(121)
})

test('窗口外写作轮完成后留在原位，旧请求不能覆盖新的编辑代次和流序号', async () => {
  const { rows, timeline, controls, earlier, current } = timelineFixture(240)
  await expect.poll(() => current()?.total).toBe(240)
  const row = rows[3]!
  row.turn.state = 'writing'
  await timeline.refetch()
  expect(current()?.entries[0]?.index).toBe(3)
  row.turn.state = 'done'
  row.turn.answer = '窗口外完成'
  await timeline.refetch()
  await expect.poll(() => current()?.entries[0]?.turn.answer).toBe('窗口外完成')
  expect(current()?.entries).toHaveLength(61)

  const stale = gate()
  controls.earlier = stale.promise
  await timeline.refetch()
  expect(earlier).toHaveLength(2)
  const edited = { ...row.turn, generation: 1, seq: 3, question: '编辑问题', answer: '新代次' }
  timeline.update(edited)
  timeline.update({ ...edited, generation: 0, seq: 100, answer: '旧代次' })
  timeline.update({ ...edited, seq: 2, answer: '旧片段' })
  timeline.update({ ...edited, state: 'writing' })
  timeline.update({ ...edited, topic: 2, seq: 4, answer: '另一个话题' })
  stale.release()
  await new Promise(resolve => setImmediate(resolve))
  expect(current()?.entries[0]).toEqual({ ...row, turn: edited })
  expect(current()?.entries).toHaveLength(61)
})

test.each(['手动刷新', 'chat', 'artifacts'])('迟到的定位不能复活同序号已删产物，跨进度时复核新范围（%s）', async source => {
  const { timeline, rows, controls, earlier, current, send, client } = timelineFixture(90)
  await expect.poll(() => current()?.total).toBe(90)
  const card = {
    id: randomUUID(), kind: 'markdown' as const, title: '产物', version: 1,
    mimeType: 'text/plain', size: 1, summary: '', attachmentId: null,
  }
  for (const index of [5, 40]) rows[index]!.turn.artifacts = [card]
  await timeline.refetch()
  const turn = (index: number) => current()?.entries.find(row => row.index === index)?.turn
  expect(turn(40)?.artifacts).toHaveLength(1)
  const slow = gate()
  controls.earlier = slow.promise
  const beforeMerge = vi.fn()
  const locating = timeline.load('?around=' + rows[5]!.turn.id, new AbortController().signal, beforeMerge)
  expect(earlier).toHaveLength(1)
  rows[40]!.turn.artifacts = []
  if (source !== '手动刷新') rows[5]!.turn.artifacts = []
  if (source === 'chat') send({ version: 11, chat: 2 })
  else {
    if (source === 'artifacts') send({ version: 11, artifacts: 4 })
    await timeline.refetch()
  }
  await expect.poll(() => client.isFetching()).toBe(0)
  expect(turn(40)?.artifacts).toEqual([])
  slow.release()
  await locating
  expect(beforeMerge).toHaveBeenCalledTimes(1)
  expect(turn(40)?.artifacts).toEqual([])
  expect(turn(5)?.artifacts).toEqual(source === '手动刷新' ? [card] : [])
  expect(earlier).toHaveLength(source === '手动刷新' ? 1 : 2)
})

test('后台旧页尚未完成时，最新页新增的置顶轮保留最新产物投影', async () => {
  const { timeline, rows, current, expand, controls } = timelineFixture(120)
  await expect.poll(() => current()?.total).toBe(120)
  rows[5]!.turn.artifacts = [{
    id: randomUUID(), kind: 'markdown', title: '产物', version: 1,
    mimeType: 'text/plain', size: 1, summary: '', attachmentId: null,
  }]
  expand(0)
  const slow = gate()
  controls.earlier = slow.promise
  await timeline.refetch()
  controls.pin = 5
  rows[5]!.turn.artifacts = []
  await timeline.refetch()
  expect(current()?.entries[5]?.turn.artifacts).toEqual([])
  slow.release()
  await new Promise(resolve => setImmediate(resolve))
  expect(current()?.entries[5]?.turn.artifacts).toEqual([])
})

test('跨话题定位只填目标话题的空缺或更高代次、序号，取消时不定位也不写缓存', async () => {
  const { timeline, current, client } = timelineFixture(1)
  await expect.poll(() => current()?.total).toBe(1)
  const source = current()
  const entries = Array.from({ length: 4 }, (_, index) => entry(index, 2))
  const key = ['chat', 2]
  client.setQueryData(key, { topic: 2, total: 4, entries: structuredClone(entries.slice(1)) })
  entries[1]!.turn.answer = '同版本的旧投影'
  entries[2]!.turn.seq++
  entries[3]!.turn.generation++
  const slow = gate()
  vi.stubGlobal('fetch', async () => {
    await slow.promise
    return Response.json({ topic: 2, total: 4, entries })
  })
  const query = '?around=' + entries[0]!.turn.id
  const callback = vi.fn()
  const cancelled = new AbortController()
  const reading = timeline.load(query, cancelled.signal, callback)
  cancelled.abort()
  slow.release()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  expect(callback).not.toHaveBeenCalled()
  expect(client.getQueryData<typeof TimelinePage._output>(key)?.entries).toHaveLength(3)
  expect(await timeline.load(query, new AbortController().signal, callback)).toBe(2)
  expect(callback).toHaveBeenCalledTimes(1)
  expect(client.getQueryData<typeof TimelinePage._output>(key)?.entries).toMatchObject([
    entries[0], { turn: { answer: '答复1' } }, entries[2], entries[3],
  ])
  expect(current()).toBe(source)
})

test('最新页耗尽重试后，迟到的旧页和单轮更新不能抹掉失败与重试意图', async () => {
  const { client, timeline, rows, controls, current, expand } = timelineFixture(120)
  await expect.poll(() => current()?.total).toBe(120)
  expand(0)
  const key = timeline.options.queryKey
  const slow = gate()
  controls.earlier = slow.promise
  rows[0]!.turn.answer = '迟到的历史'
  await timeline.refetch()
  rows.push(entry(120))
  controls.failHead = true
  await timeline.refetch()
  const failure = client.getQueryState(key)?.error
  expect(failure).toBeInstanceOf(Error)
  slow.release()
  await expect.poll(() => current()?.entries[0]?.turn.answer).toBe('迟到的历史')
  expect(client.getQueryState(key)).toMatchObject({ status: 'error', isInvalidated: true, error: failure })
  timeline.update({ ...rows[1]!.turn, seq: 2, answer: '单轮' })
  expect(current()?.entries[1]?.turn.answer).toBe('单轮')
  expect(current()?.total).toBe(120)
  expect(client.getQueryState(key)).toMatchObject({ status: 'error', isInvalidated: true, error: failure })
  controls.failHead = false
  await timeline.refetch()
  expect(current()?.entries.at(-1)?.turn.id).toBe(rows[120]!.turn.id)
  expect(client.getQueryState(key)).toMatchObject({ status: 'success', isInvalidated: false, error: null })
})

test('切换话题时终止旧页，迟到结果不写回重建的时间线', async () => {
  const { client, timeline, expand, controls, earlier, current, dispose } = timelineFixture(120)
  await expect.poll(() => current()?.total).toBe(120)
  expand(0)
  const slow = gate()
  controls.earlier = slow.promise
  await timeline.refetch()
  controls.head = slow.promise
  const pending = timeline.refetch()
  dispose()
  expect(earlier[0]?.aborted).toBe(true)
  client.removeQueries({ queryKey: ['chat', 1] })
  const other = createTimeline(client, 2)
  const second = { topic: 2, total: 1, entries: [entry(0, 2)] }
  const replacement = { topic: 1, total: 1, entries: [entry(0)] }
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('?topic=2') ? second : replacement))
  const otherObserver = new QueryObserver(client, other.options)
  onTestFinished(otherObserver.subscribe(() => {}))
  await expect.poll(() => client.getQueryData(other.options.queryKey)).toEqual(second)
  const back = createTimeline(client, 1)
  const backObserver = new QueryObserver(client, back.options)
  onTestFinished(backObserver.subscribe(() => {}))
  await expect.poll(current).toEqual(replacement)
  slow.release()
  await pending
  await new Promise(resolve => setImmediate(resolve))
  expect(current()).toEqual(replacement)
  expect(client.getQueryData(other.options.queryKey)).toEqual(second)
})
