import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { chromium, expect, type Browser } from '@playwright/test'
import { setup, start } from '../../e2e/fixture.js'
import { scriptedServer } from '../../e2e/model-fixture.js'

const count = 12000
function seed(db: Database.Database, id: string) {
  const source = randomUUID()
  const first = randomUUID()
  const last = randomUUID()
  db.transaction(() => {
    db.prepare(`INSERT INTO observation_sources(id,delegation,kind,url,label,config,nextAttempt,created)
      VALUES(?,?,'releases','https://example.test/releases','样本',?,?,?)`)
      .run(source, id, JSON.stringify({ notifyPolicy: 'manual' }), Date.now() + 3600000, Date.now())
    db.prepare(`INSERT INTO report_tracks(delegation,id,reportDelegation,reportVersion,conclusion,keywords,created)
      VALUES(?,?,?,?,?,?,?)`).run(id, randomUUID(), id, randomUUID(), '合成结论', '["重要公告"]', Date.now())
    const insert = db.prepare(`INSERT INTO observation_changes
      (id,source,objectId,kind,fields,value,fingerprint,created,dedupeKey) VALUES(?,?,?,'updated','[]',?,?,1000,?)`)
    const summary = 'TypeScript'.padEnd(4000, ' ')
    for (let n = 0; n < count; n++) {
      const key = String(n)
      const value = JSON.stringify({ id: key, title: `普通公告 ${key}`, summary })
      insert.run(n === 0 ? first : n === count - 1 ? last : randomUUID(), source, key, value, key, source + ':' + key)
    }
  }).immediate()
  const state = db.prepare('SELECT analysisState FROM observation_changes WHERE id=?').pluck()
  return () => ({ first: state.get(first), last: state.get(last) })
}

async function trial(browser: Browser) {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '前台已收到'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base, AIDE_CALL_MAX_USD: '0.20' })
  const page = await browser.newPage()
  const db = new Database(join(server.dir, 'aide.sqlite'))
  const api = server.address + '/api/private'
  const headers = { origin: server.address }
  const post = (path: string, data: object) => page.request.post(api + path, { headers, data })
  async function task(name: string) {
    const origin = randomUUID()
    assert.equal((await post('/chat', { id: origin, question: `请研究项目 ${name} 的源码` })).status(), 202)
    const tasks = await (await page.request.get(api + '/delegations')).json()
    const draft = tasks.find((row: { origin: string }) => row.origin === origin)
    assert.equal((await post(`/delegations/${draft.id}/confirm`, { ...draft.terms, source: `${name}@1` })).status(), 204)
    return draft.id as string
  }
  async function probe(id: string, pause: boolean, progress?: ReturnType<typeof seed>) {
    const turn = randomUUID()
    const started = performance.now()
    const elapsed = () => Math.round((performance.now() - started) * 100) / 100
    const [readMs, sendMs, pauseMs] = await Promise.all([
      page.request.get(api + '/chat').then(async (res) => {
        const ms = elapsed()
        assert.equal(res.status(), 200)
        assert.ok((await res.json()).length)
        return ms
      }),
      post('/chat', { id: turn, question: '说一句问候' }).then((res) => {
        assert.equal(res.status(), 202)
        return elapsed()
      }),
      pause ? post(`/delegations/${id}/control`, { action: 'pause' }).then((res) => {
        assert.equal(res.status(), 202)
        return elapsed()
      }) : null,
    ])
    const lastAtResponse = progress?.().last
    await expect.poll(() => db.prepare("SELECT answer FROM turns WHERE id=? AND state='done'").pluck().get(turn),
      { timeout: 8000 }).toBe(mock.answer)
    if (pause) await expect.poll(() => db.prepare('SELECT state FROM delegations WHERE id=?').pluck().get(id),
      { timeout: 8000 }).toBe('Paused')
    return { readMs, sendMs, pauseMs, lastAtResponse }
  }
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    const idle = await probe(await task('idle'), true)
    async function load(pause: boolean) {
      const id = await task(pause ? 'interrupt' : 'pending')
      const progress = seed(db, id)
      const scheduled = await page.request.put(api + '/schedules/' + id, {
        headers, data: { plan: { purpose: 'track', kind: 'at', at: Date.now() + 200, timezone: 'Asia/Shanghai' } },
      })
      assert.equal(scheduled.status(), 204)
      await expect.poll(() => progress().first, { intervals: [10], timeout: 8000 }).toBe('analyzed')
      const overlap = progress()
      assert.deepEqual(overlap, { first: 'analyzed', last: 'pending' })
      const result = await probe(id, pause, progress)
      if (!pause) await expect.poll(() => progress().last, { timeout: 8000 }).toBe('analyzed')
      const pending = db.prepare(`SELECT COUNT(*) FROM observation_changes c JOIN observation_sources s ON s.id=c.source
        WHERE s.delegation=? AND c.analysisState='pending'`).pluck()
      const remaining = Number(pending.get(id))
      if (pause && remaining > 0) {
        assert.equal((await post(`/delegations/${id}/control`, { action: 'resume' })).status(), 202)
        await expect.poll(() => db.prepare('SELECT state FROM delegations WHERE id=?').pluck().get(id),
          { timeout: 8000 }).toBe('Active')
        const checked = await post(`/observations/${id}/check`, {})
        assert.equal(checked.status(), 200)
        assert.equal((await checked.json()).sources[0].pending, 0)
      }
      const finalPending = Number(pending.get(id))
      assert.equal(finalPending, 0)
      assert.equal(progress().last, 'analyzed')
      return { ...result, overlap, remaining, finalPending }
    }
    const uninterrupted = await load(false)
    const interrupted = await load(true)
    return { idle, uninterrupted, interrupted }
  } finally {
    db.close()
    await page.close()
    await server.stop()
    mock.close()
  }
}

const browser = await chromium.launch()
try {
  for (let i = 0; i < 5; i++) console.log(JSON.stringify(await trial(browser)))
} finally {
  await browser.close()
}
