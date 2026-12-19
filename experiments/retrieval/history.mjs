import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openAccount } from '../../apps/server/dist/modules/account/index.js'
import { openChat } from '../../apps/server/dist/modules/chat/index.js'
import { openDelegations } from '../../apps/server/dist/modules/delegation/index.js'
import { openHistory } from '../../apps/server/dist/modules/history/index.js'
import { openMaterials } from '../../apps/server/dist/modules/materials/index.js'
import { openMemory } from '../../apps/server/dist/modules/memory/index.js'
import { openResearch } from '../../apps/server/dist/modules/research/index.js'
import { openResources } from '../../apps/server/dist/modules/resources/index.js'

const count = 27000
const query = '松林公告'
const target = randomUUID()
function seed(home) {
  const db = openDatabase(home)
  try {
    const add = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created,memoryDisabled)
      VALUES(?,?,?,'done','chat',?,?)`)
    db.transaction(() => {
      for (let n = 0; n < count; n++) {
        const hit = n === 0 || n === count - 1
        const answer = 'a'.repeat(hit ? 4084 : 4096) + (hit ? query : '')
        assert.equal(Buffer.byteLength(answer), 4096)
        add.run(n === 0 ? target : randomUUID(), `合成记录 ${n}`, answer, 1700000000000 + n, n === count - 1 ? 1 : 0)
      }
    }).immediate()
  } finally {
    db.close()
  }
}

function measure(home, mode, first) {
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const materials = openMaterials(db, home)
    const memory = openMemory(db, materials.isAvailable)
    const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
    const history = openHistory(db, { delegations, materials, research, memory })
    const chat = openChat(db, account.model, delegations, memory, history)
    const beforeKiB = process.resourceUsage().maxRSS
    const start = performance.now()
    const result = mode === 'web' ? chat.searchTimeline({ term: query, skip: 0 })
      : history.ask({ question: mode === 'common' ? '合成记录' : query, auto: true })
    const elapsedMs = performance.now() - start
    const afterKiB = process.resourceUsage().maxRSS
    if (mode === 'web') {
      assert.equal(result.total, 2)
      assert.equal(result.items[1].id, first)
      assert.ok(result.items.every((r) => r.answer.endsWith(query)))
    } else if (mode === 'common') {
      assert.deepEqual(result.evidence.map((e) => e.at), Array.from({ length: 5 }, (_, i) => 1700000000000 + count - 2 - i))
    } else {
      assert.equal(result.evidence.length, 1)
      assert.equal(result.evidence[0].objectId, first)
      assert.ok(result.evidence[0].snippet.endsWith(query))
    }
    console.log(JSON.stringify({ mode, count, elapsedMs, beforeKiB, afterKiB, hits: result.total ?? result.evidence.length }))
  } finally {
    db.close()
  }
}

if (process.argv[2] === 'measure') measure(...process.argv.slice(3))
else {
  const home = mkdtempSync(join(tmpdir(), 'aide-search-history-'))
  try {
    seed(home)
    for (let n = 0; n < 5; n++) {
      for (const mode of ['web', 'rare', 'common']) {
        const child = spawnSync(process.execPath, [process.argv[1], 'measure', home, mode, target], { encoding: 'utf8' })
        assert.equal(child.status, 0, child.stderr.slice(0, 800))
        process.stdout.write(child.stdout)
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
