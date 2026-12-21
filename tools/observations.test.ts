import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import {
  fetchPublicPage,
  fetchPublicSource,
  openObservations,
  type FetchResult,
} from '../apps/server/src/modules/observations/index.js'

function delegation(db: ReturnType<typeof openDatabase>) {
  const tasks = openDelegations(db)
  const origin = randomUUID()
  db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 observe 的源码', Date.now())
  tasks.draft(origin, 'research', '请研究项目 observe 的源码', '')
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'observe@1' })
  return draft.id
}

const item = (id: string, title: string, city = '上海', summary = '') => ({
  id,
  title,
  company: 'Example',
  city,
  url: 'https://example.test/jobs/' + id,
  summary,
  updatedAt: 1,
})

test('公开来源先静默建基准，区分新增/实质修改/标点变化/暂缺/移除/重现/部分覆盖与失败', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-observations-'))
  const db = openDatabase(home)
  const delegationId = delegation(db)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  let snapshot: FetchResult = {
    state: 'complete',
    items: [item('1', 'Agent Engineer'), item('2', 'Data Analyst'), item('1', 'Agent Engineer')],
  }
  const fetcher = async () => snapshot
  try {
    const source = observations.configure({
      delegation: delegationId,
      kind: 'jobs',
      url: 'https://example.test/jobs',
      label: 'Example 招聘',
      firstBehavior: 'baseline',
      notifyPolicy: 'generic',
    })!
    await observations.checkDelegation(delegationId, 1000, fetcher)
    expect(observations.overview(delegationId)).toMatchObject({
      sources: [{ coverage: 'complete', objects: 2, pending: 0, lastUnchanged: 0, unverifiedSince: null }],
      changes: [],
    })

    snapshot = {
      state: 'complete',
      items: [item('1', 'Agent Engineer'), item('2', 'Data Analyst!')],
    }
    await observations.checkDelegation(delegationId, 2000, fetcher)
    expect(observations.overview(delegationId).changes).toHaveLength(0)
    expect(observations.overview(delegationId).sources[0]?.lastUnchanged).toBe(2)

    snapshot = {
      state: 'complete',
      items: [
        item('1', 'Senior Agent Engineer', '杭州'),
        item('2', 'Data Analyst!'),
        item('3', 'Research Engineer'),
      ],
    }
    await observations.checkDelegation(delegationId, 3000, fetcher)
    let overview = observations.overview(delegationId)
    expect(overview.changes.map((change) => change.kind)).toEqual(['new', 'updated'])
    expect(overview.changes.find((change) => change.kind === 'updated')?.fields).toEqual([
      'title',
      'city',
    ])
    await notifications.dispatch(3000)
    expect(notifications.overview().items).toHaveLength(1)
    expect(notifications.overview().items[0]?.body).toContain('Research Engineer')

    snapshot = {
      state: 'complete',
      items: [item('1', 'Senior Agent Engineer', '杭州'), item('2', 'Data Analyst!')],
    }
    await observations.checkDelegation(delegationId, 4000, fetcher)
    overview = observations.overview(delegationId)
    expect(overview.changes.filter((change) => change.kind === 'missing')).toHaveLength(1)
    expect(overview.sources[0]).toMatchObject({ objects: 2 })
    await observations.checkDelegation(delegationId, 5000, fetcher)
    overview = observations.overview(delegationId)
    expect(overview.changes.filter((change) => change.kind === 'removed')).toHaveLength(1)
    await notifications.dispatch(5000)
    expect(notifications.overview().items).toHaveLength(2)

    snapshot = {
      state: 'complete',
      items: [
        item('1', 'Senior Agent Engineer', '杭州'),
        item('2', 'Data Analyst!'),
        item('3', 'Research Engineer'),
      ],
    }
    await observations.checkDelegation(delegationId, 6000, fetcher)
    overview = observations.overview(delegationId)
    expect(overview.changes.filter((change) => change.kind === 'reappeared')).toHaveLength(1)

    snapshot = { state: 'partial', items: [item('2', 'Data Analyst!')] }
    await observations.checkDelegation(delegationId, 7000, fetcher)
    expect(observations.overview(delegationId).sources[0]).toMatchObject({
      coverage: 'partial',
      objects: 3,
    })

    snapshot = { state: 'failed', error: '503 upstream' }
    await observations.checkDelegation(delegationId, 8000, fetcher)
    await observations.checkDelegation(delegationId, 69000, fetcher)
    const failed = observations.overview(delegationId)
    expect(failed.sources[0]).toMatchObject({
      coverage: 'failed',
      consecutiveFailures: 2,
      objects: 3,
      unverifiedSince: expect.any(Number),
    })
    expect(failed.sources[0]?.lastError).toContain('503')
    await notifications.dispatch(8000)
    const failureNotices = notifications
      .overview()
      .items.filter((notice) => notice.kind === 'source-failed')
    expect(failureNotices).toHaveLength(1)
    expect(source).toBeTruthy()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('迟到 Attempt 不推进基准，失败按退避重试，重启后仍能补分析遗留项且其他来源继续', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-recovery-observe-'))
  const db = openDatabase(home)
  const delegationId = delegation(db)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  try {
    const source = observations.configure({
      delegation: delegationId,
      kind: 'jobs',
      url: 'https://example.test/jobs',
      label: '主来源',
      firstBehavior: 'notify',
      notifyPolicy: 'generic',
    })!
    const old = observations.begin(source, 1000)!
    const newer = observations.begin(source, 2000)!
    expect(
      observations.complete(
        source,
        old.id,
        old.token,
        { state: 'complete', items: [item('old', '旧结果')] },
        3000,
      ),
    ).toEqual({ status: 'stale' })
    expect(
      observations.complete(
        source,
        newer.id,
        newer.token,
        { state: 'complete', items: [item('1', '新结果')] },
        3000,
      ),
    ).toMatchObject({ status: 'complete', inserted: 1 })

    const restarted = openObservations(db, { notifications })
    expect(restarted.pendingChanges(delegationId)).toHaveLength(1)
    expect(await restarted.analyzePending(delegationId, 4000)).toBe(1)
    expect(restarted.pendingChanges(delegationId)).toHaveLength(0)
    expect(restarted.overview(delegationId).changes[0]?.analysisState).toBe('notified')

    const failedSource = restarted.configure({
      delegation: delegationId,
      kind: 'releases',
      url: 'https://example.test/releases',
      label: '辅助来源',
      firstBehavior: 'baseline',
      notifyPolicy: 'generic',
    })!
    const fail: FetchResult = { state: 'failed', error: 'timeout' }
    await restarted.checkDelegation(delegationId, 10000, async (input) =>
      input.id === failedSource ? fail : { state: 'complete', items: [item('r1', 'Release 1')] },
    )
    expect(restarted.overview(delegationId).sources.find((s) => s.id === failedSource)).toMatchObject({
      coverage: 'failed',
      consecutiveFailures: 1,
      nextAttempt: 70000,
    })
    expect(restarted.overview(delegationId).sources.find((s) => s.id === source)?.coverage).toBe('complete')
    await restarted.checkDelegation(delegationId, 20000, async () => ({
      state: 'complete',
      items: [item('r1', 'Release 1')],
    }))
    expect(
      restarted.overview(delegationId).sources.find((s) => s.id === failedSource),
    ).toMatchObject({ coverage: 'failed', consecutiveFailures: 1 })
    await restarted.checkDelegation(delegationId, 70000, async () => ({
      state: 'complete',
      items: [item('r1', 'Release 1')],
    }))
    expect(
      restarted.overview(delegationId).sources.find((s) => s.id === failedSource),
    ).toMatchObject({ coverage: 'complete', consecutiveFailures: 0 })
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('站内通知持久化去重，跨夜免打扰延后并在摘要窗口合并，重启不重复投递', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-notifications-'))
  const db = openDatabase(home)
  const delegationId = delegation(db)
  const notifications = openNotifications(db)
  try {
    notifications.configure({
      timezone: 'Asia/Shanghai',
      dndStart: '22:00',
      dndEnd: '07:00',
      digestMinutes: 30,
    })
    const night = Date.parse('2026-12-16T15:00:00Z')
    expect(
      notifications.enqueue(
        {
          delegation: delegationId,
          kind: 'important',
          title: '重要变化',
          body: '不要立即打扰',
          dedupeKey: 'night:1',
        },
        night,
      ),
    ).toBeTruthy()
    expect(
      notifications.enqueue(
        {
          delegation: delegationId,
          kind: 'important',
          title: '重要变化',
          body: '不要立即打扰',
          dedupeKey: 'night:1',
        },
        night,
      ),
    ).toBeNull()
    expect(notifications.dispatch(night)).toBe(0)
    const morning = Date.parse('2026-12-16T23:00:00Z')
    expect(notifications.dispatch(morning)).toBe(1)
    const restarted = openNotifications(db)
    expect(restarted.dispatch(morning)).toBe(0)
    expect(restarted.overview().items).toHaveLength(1)

    const day = Date.parse('2026-12-17T02:00:00Z')
    for (const [id, title] of [['day:1', '岗位 A'], ['day:2', '岗位 B']] as const)
      restarted.enqueue(
        {
          delegation: delegationId,
          kind: 'important',
          title,
          body: '摘要内容',
          dedupeKey: id,
        },
        day,
      )
    expect(restarted.dispatch(Date.parse('2026-12-17T02:29:00Z'))).toBe(0)
    expect(restarted.dispatch(Date.parse('2026-12-17T02:31:00Z'))).toBe(1)
    const digest = restarted.overview().items[0]!
    expect(digest.title).toContain('2 条更新摘要')
    expect(digest.body).toContain('岗位 A')
    expect(digest.body).toContain('岗位 B')
    expect(restarted.overview().pending).toBe(0)
    restarted.enqueue(
      {
        delegation: delegationId,
        kind: 'important',
        title: '用户要求摘要',
        body: '立即汇总',
        dedupeKey: 'summary:explicit',
      },
      day + 3600000,
    )
    expect(restarted.summary(day + 3600001)).toBe(1)
    expect(restarted.overview().pending).toBe(0)
    expect(restarted.overview().items[0]).toMatchObject({ title: '用户要求摘要', body: '立即汇总', kind: 'important' })
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})


afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

test('网页响应恰好 2 MiB 时保留跨块的完整汉字，越界时只留完整的 UTF-8 前缀', async () => {
  const size = 2 * 1024 * 1024
  const url = 'https://93.184.216.34/news'
  const headers = { 'content-type': 'text/plain' }
  const bytes = Buffer.from('界')
  const exact = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.concat([Buffer.alloc(size - 3, 65), bytes.subarray(0, 1)]))
      controller.enqueue(bytes.subarray(1))
      controller.close()
    },
  })
  let cancelled = false
  let pulls = 0
  const tooLong = new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(pulls === 1 ? Buffer.alloc(size - 2, 65) : Buffer.from('界后文'))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(exact, { headers }))
    .mockResolvedValueOnce(new Response(tooLong, { headers }))
    .mockResolvedValueOnce(new Response('A'.repeat(size + 1), { headers })))
  const full = await fetchPublicPage(url)
  expect(full.body.endsWith('界')).toBe(true)
  expect(Buffer.byteLength(full.body)).toBe(size)
  const partial = await fetchPublicPage(url)
  expect(Buffer.byteLength(partial.body)).toBe(size - 2)
  expect(partial.body.endsWith('A')).toBe(true)
  expect({ cancelled, pulls }).toEqual({ cancelled: true, pulls: 2 })
  expect(full).toMatchObject({ truncated: false })
  expect(partial).toMatchObject({ truncated: true })
  const ascii = await fetchPublicPage(url)
  expect(ascii.body.length).toBe(size)
  expect(ascii.truncated).toBe(true)
})

test('版本 40 的已移除、暂缺与活跃对象升级后仍能区分重现、移除和未变', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-observation-upgrade-'))
  let db = openDatabase(home)
  try {
    db.exec('ALTER TABLE turns DROP COLUMN image; DROP INDEX turns_topic_window; DROP INDEX turns_topic_time; DROP INDEX observation_live; PRAGMA user_version=40;')
    const id = delegation(db)
    const old = openObservations(db)
    old.configure({
      delegation: id, kind: 'jobs', url: 'https://example.test/jobs', label: '样本',
      firstBehavior: 'baseline', notifyPolicy: 'generic',
    })
    const a = item('a', '甲'), b = item('b', '乙'), c = item('c', '丙')
    await old.checkDelegation(id, 1000, async () => ({ state: 'complete', items: [a, b, c] }))
    await old.checkDelegation(id, 2000, async () => ({ state: 'complete', items: [b, c] }))
    await old.checkDelegation(id, 3000, async () => ({ state: 'complete', items: [c] }))
    db.close()
    db = openDatabase(home)
    expect(db.pragma('user_version', { simple: true })).toBe(51)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='observation_live'").pluck().get()).toBe('observation_live')
    const service = openObservations(db)
    await service.checkDelegation(id, 4000, async () => ({ state: 'complete', items: [a, c] }))
    const overview = service.overview(id)
    expect(overview.sources[0]).toMatchObject({ objects: 2, lastUnchanged: 1 })
    expect(overview.changes.filter((change) => change.created === 4000)).toMatchObject([
      { objectId: 'b', kind: 'removed' }, { objectId: 'a', kind: 'reappeared' },
    ])
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('跨批核对缺失时每项只推进一次，部分检查保留未见项，重现仍能核对旧字段', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-check-'))
  const db = openDatabase(home)
  const notifications = openNotifications(db)
  const service = openObservations(db, { notifications })
  const id = delegation(db)
  try {
    const source = service.configure({
      delegation: id, kind: 'jobs', url: 'https://example.test/list', label: '样本',
      firstBehavior: 'baseline', notifyPolicy: 'generic',
    })!
    const records = Array.from({ length: 521 }, (_, n) => item(`编号-${n}`, `原记录 ${n}`))
    const check = (at: number, items: typeof records, state: 'complete' | 'partial' = 'complete') =>
      service.checkDelegation(id, at, async () => ({ state, items }))
    const counts = () => db.prepare(`SELECT lifecycle, COUNT(*) AS n FROM observation_objects
      WHERE source=? GROUP BY lifecycle ORDER BY lifecycle`).all(source)
    await check(1000, records)
    await check(2000, [records[0]!])
    expect(counts()).toEqual([{ lifecycle: 'active', n: 1 }, { lifecycle: 'missing', n: 520 }])
    await check(3000, [records[1]!], 'partial')
    expect(counts()).toEqual([{ lifecycle: 'active', n: 2 }, { lifecycle: 'missing', n: 519 }])
    await check(4000, [records[0]!])
    expect(counts()).toEqual([{ lifecycle: 'active', n: 1 }, { lifecycle: 'missing', n: 1 }, { lifecycle: 'removed', n: 519 }])
    const returned = item('编号-520', '原记录 520', '杭州')
    await check(5000, [returned], 'partial')
    await check(6000, [returned], 'partial')
    const overview = service.overview(id)
    expect(overview.changes[0]).toMatchObject({ objectId: returned.id, kind: 'reappeared', fields: ['city'] })
    expect(counts()).toEqual([{ lifecycle: 'active', n: 2 }, { lifecycle: 'missing', n: 1 }, { lifecycle: 'removed', n: 518 }])
    expect(db.prepare(`SELECT COUNT(*) FROM notification_queue q JOIN observation_changes c ON c.id=q.changeId
      WHERE c.source=? AND c.objectId=? AND c.kind='reappeared'`).pluck().get(source, returned.id)).toBe(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('连续两次不完整检查只通知确定新增，恢复后两次完整缺失才通知移除', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-source-coverage-'))
  const db = openDatabase(home)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const id = delegation(db)
  const original = { id: 1, title: '原有岗位' }
  const added = { id: 2, title: '新岗位' }
  const json = (jobs: unknown[], total: number) => new Response(JSON.stringify({ jobs, meta: { total } }))
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(json([original], 1))
    .mockResolvedValueOnce(json([added, added], 2))
    .mockResolvedValueOnce(json([added, { id: 1, title: '   ' }], 2))
    .mockResolvedValueOnce(json([added], 1))
    .mockResolvedValueOnce(json([added], 1))
  vi.stubGlobal('fetch', fetchMock)
  try {
    observations.configure({ delegation: id, kind: 'jobs', url: 'https://93.184.216.34/jobs', label: '样本', firstBehavior: 'baseline', notifyPolicy: 'generic' })
    await observations.checkDelegation(id, 1000)
    await observations.checkDelegation(id, 2000)
    await observations.checkDelegation(id, 3000)
    notifications.dispatch(3000)
    const partial = observations.overview(id)
    expect(partial.sources[0]).toMatchObject({
      coverage: 'partial', objects: 2, consecutiveFailures: 0, lastUnchanged: null,
      coverageNote: '1 条记录无法核实，来源标明共 2 条，本次核实 1 条', lastError: null, nextAttempt: null,
    })
    expect(partial.changes.map((change) => change.kind)).toEqual(['new'])
    expect(notifications.overview().items.map((notice) => notice.kind)).toEqual(['observation-new'])
    await observations.checkDelegation(id, 4000)
    expect(observations.overview(id).changes.map((change) => change.kind)).toEqual(['missing', 'new'])
    await observations.checkDelegation(id, 5000)
    notifications.dispatch(5000)
    expect(observations.overview(id).changes.map((change) => change.kind)).toEqual(['removed', 'missing', 'new'])
    expect(notifications.overview().items.filter((notice) => notice.kind === 'observation-removed')).toHaveLength(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('单个来源全部损坏后保留基准并退避，其他来源继续推进，恢复时不重复报新增', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-source-recovery-'))
  const db = openDatabase(home)
  const observations = openObservations(db)
  const id = delegation(db)
  const base = [{ id: 1, tag_name: '首版' }]
  const updated = [...base, { id: 2, tag_name: '次版' }]
  const json = (rows: unknown[]) => new Response(JSON.stringify(rows))
  const get = vi.fn()
    .mockResolvedValueOnce(json(base)).mockResolvedValueOnce(json(base))
    .mockResolvedValueOnce(json([{ id: 1, tag_name: ' ' }])).mockResolvedValueOnce(json(updated))
    .mockResolvedValueOnce(json(updated))
    .mockResolvedValueOnce(json(base)).mockResolvedValueOnce(json(updated))
  vi.stubGlobal('fetch', get)
  try {
    for (const label of ['甲', '乙']) observations.configure({
      delegation: id, kind: 'releases', url: `https://93.184.216.34/${label}`,
      label, firstBehavior: 'baseline', notifyPolicy: 'generic',
    })
    await observations.checkDelegation(id, 1000)
    await observations.checkDelegation(id, 2000)
    const { sources, changes } = observations.overview(id)
    expect(sources[0]).toMatchObject({ coverage: 'unknown', objects: 1, lastSuccess: 1000, nextAttempt: 62000 })
    expect(sources[1]).toMatchObject({ coverage: 'complete', objects: 2, lastSuccess: 2000 })
    expect(changes).toMatchObject([{ source: sources[1]!.id, kind: 'new', title: '次版' }])
    await observations.checkDelegation(id, 61999)
    expect(get).toHaveBeenCalledTimes(5)
    await observations.checkDelegation(id, 62000)
    const recovered = observations.overview(id)
    expect(recovered.sources[0]).toMatchObject({ coverage: 'complete', lastUnchanged: 1, lastError: null, nextAttempt: null })
    expect(recovered.changes).toEqual(changes)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('来源先超字节再超条数，只提醒一次失败，不推进基准或阻塞另一来源', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-source-limits-'))
  const db = openDatabase(home)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const id = delegation(db)
  const base = [{ id: 1, tag_name: '首版' }]
  const updated = [...base, { id: 2, tag_name: '次版' }]
  const json = (rows: unknown[]) => new Response(JSON.stringify(rows))
  const get = vi.fn()
    .mockResolvedValueOnce(json(base)).mockResolvedValueOnce(json(base))
    .mockResolvedValueOnce(new Response('[]' + ' '.repeat(8 * 1024 * 1024))).mockResolvedValueOnce(json(updated))
    .mockResolvedValueOnce(json(Array(5001).fill(updated[1]))).mockResolvedValueOnce(json(updated))
    .mockResolvedValueOnce(json(base)).mockResolvedValueOnce(json(updated))
  vi.stubGlobal('fetch', get)
  try {
    for (const label of ['甲', '乙']) observations.configure({
      delegation: id, kind: 'releases', url: `https://93.184.216.34/${label}`,
      label, firstBehavior: 'baseline', notifyPolicy: 'generic',
    })
    await observations.checkDelegation(id, 1000)
    await observations.checkDelegation(id, 2000)
    expect(observations.overview(id).sources[0]).toMatchObject({
      coverage: 'failed', lastSuccess: 1000, objects: 1, nextAttempt: 62000, lastError: expect.stringContaining('超过 8 MiB'),
    })
    await observations.checkDelegation(id, 62000)
    const { sources, changes } = observations.overview(id)
    expect(sources[0]).toMatchObject({
      coverage: 'failed', lastSuccess: 1000, objects: 1, consecutiveFailures: 2,
      nextAttempt: 182000, lastError: expect.stringContaining('超过 5000 条'),
    })
    expect(sources[1]).toMatchObject({ coverage: 'complete', objects: 2, lastSuccess: 62000 })
    expect(changes).toMatchObject([{ source: sources[1]!.id, kind: 'new', title: '次版' }])
    await observations.checkDelegation(id, 182000)
    const recovered = observations.overview(id)
    expect(recovered.sources[0]).toMatchObject({ coverage: 'complete', lastUnchanged: 1, lastError: null, nextAttempt: null })
    expect(recovered.changes).toEqual(changes)
    notifications.dispatch(182000)
    expect(notifications.overview().items.map((n) => n.kind).sort()).toEqual(['observation-new', 'source-failed'])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

const jobPayload = JSON.stringify({
  jobs: [
    {
      id: 1,
      title: 'Probe Engineer',
      location: { name: '上海' },
      absolute_url: 'https://example.test/jobs/1',
      content: 'TypeScript',
    },
  ],
  meta: { total: 1 },
})

async function localJsonServer() {
  let hits = 0
  const server = createServer((_req, res) => {
    hits += 1
    res.setHeader('content-type', 'application/json')
    res.end(jobPayload)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture listen failed')
  return {
    url: `http://127.0.0.1:${address.port}/jobs`,
    hits: () => hits,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('公开来源约束拒绝回环、内网、保留地址与凭据，且不会发起请求', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  for (const url of [
    'http://127.0.0.1/jobs',
    'http://2130706433/jobs',
    'http://[::1]/jobs',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.8/jobs',
    'http://localhost./jobs',
    'file:///etc/passwd',
    'https://user:pass@example.com/jobs',
  ]) {
    const result = await fetchPublicSource({
      id: 'blocked',
      kind: 'jobs',
      url,
      label: 'blocked',
      config: {},
    })
    expect(result.state, url).toBe('failed')
    expect(fetchMock, url).not.toHaveBeenCalled()
  }

  const home = mkdtempSync(join(tmpdir(), 'aide-observations-private-'))
  const db = openDatabase(home)
  try {
    const delegationId = delegation(db)
    const observations = openObservations(db)
    expect(
      observations.configure({
        delegation: delegationId,
        kind: 'jobs',
        url: 'http://127.0.0.1/jobs',
        label: '本机服务',
        firstBehavior: 'baseline',
        notifyPolicy: 'manual',
      }),
    ).toBeNull()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('公开来源域名解析结果必须全部为公开地址', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const source = { id: 'dns', kind: 'jobs' as const, url: 'https://public.example/jobs', label: 'public', config: {} }
  const privateResult = await fetchPublicSource(source, {
    lookup: async () => [{ address: '10.0.0.9', family: 4 }],
  })
  expect(privateResult.state).toBe('failed')
  expect(privateResult.error).toMatch(/本机、内网或保留地址/)
  expect(fetchMock).not.toHaveBeenCalled()

  const mixedResult = await fetchPublicSource(source, {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.9', family: 4 },
    ],
  })
  expect(mixedResult.state).toBe('failed')
  expect(fetchMock).not.toHaveBeenCalled()

  fetchMock.mockResolvedValueOnce(
    new Response(jobPayload, { status: 200, headers: { 'content-type': 'application/json' } }),
  )
  const publicResult = await fetchPublicSource(source, {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  expect(publicResult).toMatchObject({ state: 'complete', items: [{ id: '1' }] })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

test('公开来源逐跳校验重定向，拒绝跳到内网并限制跳转次数', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const source = {
    id: 'redirect',
    kind: 'jobs' as const,
    url: 'https://93.184.216.34/start',
    label: 'redirect',
    config: {},
  }
  fetchMock.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } }),
  )
  const privateRedirect = await fetchPublicSource(source)
  expect(privateRedirect.state).toBe('failed')
  expect(privateRedirect.error).toMatch(/本机、内网或保留地址/)
  expect(fetchMock).toHaveBeenCalledTimes(1)

  fetchMock.mockReset()
  fetchMock
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://93.184.216.34/final' } }),
    )
    .mockResolvedValueOnce(
      new Response(jobPayload, { status: 200, headers: { 'content-type': 'application/json' } }),
    )
  const publicRedirect = await fetchPublicSource(source)
  expect(publicRedirect).toMatchObject({ state: 'complete', items: [{ id: '1' }] })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://93.184.216.34/final')

  fetchMock.mockReset()
  for (let index = 0; index <= 6; index++) {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: `https://93.184.216.34/hop-${index}` },
      }),
    )
  }
  const tooMany = await fetchPublicSource(source)
  expect(tooMany).toMatchObject({ state: 'failed', error: '来源重定向次数过多' })
  expect(fetchMock).toHaveBeenCalledTimes(6)
})

test('显式测试开关仅用于受控本机 fixture 并保持观察检查可用', async () => {
  const fixture = await localJsonServer()
  const home = mkdtempSync(join(tmpdir(), 'aide-observations-fixture-'))
  const db = openDatabase(home)
  try {
    vi.stubEnv('AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES', '1')
    const observations = openObservations(db)
    const delegationId = delegation(db)
    const source = observations.configure({
      delegation: delegationId,
      kind: 'jobs',
      url: fixture.url,
      label: '本机 fixture',
      firstBehavior: 'baseline',
      notifyPolicy: 'manual',
    })
    expect(source).toBeTruthy()
    await observations.checkDelegation(delegationId)
    expect(observations.overview(delegationId).sources[0]).toMatchObject({
      coverage: 'complete',
      objects: 1,
    })
    expect(fixture.hits()).toBe(1)
  } finally {
    db.close()
    fixture.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('委托取消后不再检查它的来源，暂停时仍可手动检查', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-observations-'))
  const db = openDatabase(home)
  const delegationId = delegation(db)
  const observations = openObservations(db, { notifications: openNotifications(db) })
  const fetcher = vi.fn(async (): Promise<FetchResult> => ({ state: 'complete', items: [item('1', 'Agent Engineer')] }))
  try {
    observations.configure({
      delegation: delegationId,
      kind: 'jobs',
      url: 'https://example.test/jobs',
      label: 'Example 招聘',
      firstBehavior: 'baseline',
      notifyPolicy: 'generic',
    })
    db.prepare("UPDATE delegations SET state='Paused' WHERE id=?").run(delegationId)
    await observations.checkDelegation(delegationId, 1000, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
    db.prepare("UPDATE delegations SET state='Cancelled' WHERE id=?").run(delegationId)
    await observations.checkDelegation(delegationId, 9_000_000_000, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(observations.overview(delegationId).sources[0]?.lastChecked).toBe(1000)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
