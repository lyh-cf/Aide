import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openDelegations } from '../../apps/server/dist/modules/delegation/index.js'
import { openObservations } from '../../apps/server/dist/modules/observations/index.js'
import { openNotifications } from '../../apps/server/dist/modules/notifications/index.js'
import { openMaterials } from '../../apps/server/dist/modules/materials/index.js'
import { openJobs } from '../../apps/server/dist/modules/jobs/index.js'
import { openTracking } from '../../apps/server/dist/modules/tracking/index.js'

const count = 12000
const modes = ['manual', 'generic', 'track', 'jobs']

function seed(home, mode) {
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const origin = randomUUID()
    tasks.propose({ id: origin, question: '请研究项目 pending 的源码' })
    const draft = tasks.list().find((task) => task.origin === origin)
    tasks.confirm(draft.id, { ...draft.terms, source: 'pending@1' })
    const delegation = draft.id
    const observations = openObservations(db)
    const source = observations.configure({
      delegation, kind: mode === 'jobs' ? 'jobs' : 'releases', label: '合成来源', url: 'https://example.test/feed',
      firstBehavior: 'baseline', notifyPolicy: mode === 'generic' ? 'generic' : 'manual',
    })
    assert.ok(source)
    if (mode === 'track') db.prepare(`INSERT INTO report_tracks
      (delegation,id,reportDelegation,reportVersion,conclusion,keywords,created) VALUES(?,?,?,?,?,?,?)`)
      .run(delegation, randomUUID(), delegation, randomUUID(), '旧结论', '["重要公告"]', 1000)
    if (mode === 'jobs') {
      const check = observations.begin(source, 1000)
      observations.complete(source, check.id, check.token, {
        state: 'complete', items: [{ id: '0', title: '重要公告 0', summary: 'TypeScript' }],
      }, 1000)
      const materials = openMaterials(db, home)
      const material = materials.create({ name: '合成资料', text: 'TypeScript', source: '样本', purpose: '匹配', allowModel: true })
      assert.ok(openJobs(db, { observations, materials }).configure({ delegation, source, material, cities: [], directions: [] }))
    }
    const insert = db.prepare(`INSERT INTO observation_changes
      (id,source,objectId,kind,fields,value,fingerprint,created,analysisState,dedupeKey)
      VALUES(?,?,?,?,'[]',?,?,?,'pending',?)`)
    const summary = 'TypeScript'.padEnd(4000, ' ')
    db.transaction(() => {
      for (let n = 0; n < count; n++) {
        const id = String(n)
        const important = n % 1000 === 0
        const item = { id, title: (important ? '重要公告 ' : '其他记录 ') + id, summary }
        insert.run(randomUUID(), source, id, important ? 'new' : 'updated', JSON.stringify(item), id, 2000, id)
      }
    }).immediate()
    return delegation
  } finally {
    db.close()
  }
}

async function measure(home, mode, id) {
  const db = openDatabase(home)
  try {
    const notifications = openNotifications(db)
    const observations = openObservations(db, { notifications })
    const jobs = openJobs(db, { observations, notifications, materials: openMaterials(db, home) })
    const tracking = openTracking(db, { observations, notifications })
    const beforeKiB = process.resourceUsage().maxRSS
    const start = performance.now()
    const handled = mode === 'jobs' ? jobs.evaluate(id, 3000).evaluated
      : mode === 'track' ? await tracking.handlePending(id, 3000) : await observations.analyzePending(id, 3000)
    const elapsedMs = performance.now() - start
    const afterKiB = process.resourceUsage().maxRSS
    const pending = db.prepare("SELECT COUNT(*) FROM observation_changes WHERE analysisState='pending'").pluck().get()
    const queued = db.prepare(`SELECT c.objectId FROM notification_queue q JOIN observation_changes c ON q.changeId=c.id
      ORDER BY q.rowid`).pluck().all()
    const expected = mode === 'manual' ? 0 : mode === 'jobs' ? 1 : count
    assert.equal(handled, expected)
    assert.equal(pending, count - expected)
    assert.deepEqual(queued, Array.from({ length: Math.ceil(expected / 1000) }, (_, n) => String(n * 1000)))
    console.log(JSON.stringify({ mode, count, handled, pending, queued: queued.length, beforeKiB, afterKiB, elapsedMs }))
  } finally {
    db.close()
  }
}

if (process.argv[2] === 'measure') {
  await measure(...process.argv.slice(3))
} else {
  for (let n = 0; n < 5; n++) {
    for (const mode of modes) {
      const home = mkdtempSync(join(tmpdir(), 'aide-pending-bench-'))
      try {
        const id = seed(home, mode)
        const child = spawnSync(process.execPath, [process.argv[1], 'measure', home, mode, id], { encoding: 'utf8' })
        assert.equal(child.status, 0, child.stderr)
        process.stdout.write(child.stdout)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  }
}
