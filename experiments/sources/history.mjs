import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openDelegations } from '../../apps/server/dist/modules/delegation/index.js'
import { openObservations } from '../../apps/server/dist/modules/observations/index.js'

const current = { id: 'current', title: '当前对象', summary: '当前摘要' }
const dense = process.argv.includes('--dense')
const upgrade = process.argv.includes('--upgrade')
const items = dense ? Array.from({ length: 5000 }, (_, n) => ({ ...current, id: `item-${n}` })) : [current]
const snapshot = (state) => async () => ({ state, items })

async function seed(home, count) {
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const origin = randomUUID()
    tasks.propose({ id: origin, question: '请研究项目 history 的源码' })
    const draft = tasks.list().find((task) => task.origin === origin)
    tasks.confirm(draft.id, { ...draft.terms, source: 'history@1' })
    const service = openObservations(db)
    const source = service.configure({
      delegation: draft.id, kind: 'jobs', label: '合成来源', url: 'https://example.test/jobs',
      firstBehavior: 'baseline', notifyPolicy: 'generic',
    }, 1000)
    assert.ok(source)
    await service.checkDelegation(draft.id, 2000, snapshot('complete'))
    const insert = db.prepare(`INSERT INTO observation_objects
      (source,objectId,payload,fingerprint,lifecycle,missingCount,firstSeen,lastSeen,lastChanged)
      VALUES(?,?,?,'sample','removed',2,1,2,3)`)
    const summary = 'a'.repeat(4000)
    db.transaction(() => {
      for (let n = 0; n < count; n++) {
        const id = `old-${n}`
        insert.run(source, id, JSON.stringify({ id, title: '已移除', summary }))
      }
    }).immediate()
    if (upgrade) db.exec('ALTER TABLE turns DROP COLUMN image; DROP INDEX turns_topic_window; DROP INDEX turns_topic_time; DROP INDEX observation_live; PRAGMA user_version=40;')
    return draft.id
  } finally {
    db.close()
  }
}

async function measure(home, id, count, state) {
  const opening = performance.now()
  const db = openDatabase(home)
  const openMs = performance.now() - opening
  try {
    if (upgrade) assert.equal(db.pragma('user_version', { simple: true }), 43)
    const service = openObservations(db)
    const beforeKiB = process.resourceUsage().maxRSS
    const start = performance.now()
    const ran = await service.checkDelegation(id, 3000, snapshot(state))
    const elapsedMs = performance.now() - start
    const afterKiB = process.resourceUsage().maxRSS
    assert.equal(ran, true)
    const { sources, changes } = service.overview(id)
    assert.equal(sources.length, 1)
    assert.equal(sources[0].coverage, state)
    assert.equal(sources[0].lastSuccess, 3000)
    assert.equal(sources[0].objects, items.length)
    assert.equal(sources[0].lastUnchanged, state === 'complete' ? items.length : null)
    assert.equal(changes.length, 0)
    assert.equal(db.prepare("SELECT COUNT(*) FROM observation_objects WHERE lifecycle='removed'").pluck().get(), count)
    console.log(JSON.stringify({ count, state, active: items.length, openMs, beforeKiB, afterKiB, elapsedMs }))
  } finally {
    db.close()
  }
}

if (process.argv[2] === 'measure') {
  const [, , , home, id, count, state] = process.argv
  await measure(home, id, Number(count), state)
} else {
  for (let trial = 0; trial < 5; trial++) {
    for (const count of dense ? [0] : upgrade ? [25000] : [0, 25000]) {
      const home = mkdtempSync(join(tmpdir(), 'aide-observation-history-'))
      try {
        const id = await seed(home, count)
        for (const state of dense ? ['complete'] : ['complete', 'partial']) {
          const args = [process.argv[1], 'measure', home, id, String(count), state, ...process.argv.slice(2)]
          const child = spawnSync(process.execPath, args, { encoding: 'utf8' })
          assert.equal(child.status, 0, child.stderr)
          process.stdout.write(child.stdout)
        }
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  }
}
