import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openAccount } from '../../apps/server/dist/modules/account/index.js'
import { openDelegations } from '../../apps/server/dist/modules/delegation/index.js'
import { openHistory } from '../../apps/server/dist/modules/history/index.js'
import { openMaterials } from '../../apps/server/dist/modules/materials/index.js'
import { openMemory } from '../../apps/server/dist/modules/memory/index.js'
import { openResearch } from '../../apps/server/dist/modules/research/index.js'
import { openResources } from '../../apps/server/dist/modules/resources/index.js'

const examples = [
  ['展览', '摄影展的开幕时间是周六下午两点。', '摄影展的开幕时间是什么时候？', '摄影展的门票多少钱？'],
  ['咖啡', '我喝咖啡只加燕麦奶。', '我喝咖啡加什么？', '我喝咖啡用哪种杯子？'],
  ['车位', '固定车位在地下二层。', '固定车位在几层？', '固定车位每月租金是多少？'],
  ['行李', '出差的行李箱放在储藏间。', '行李箱放在哪里？', '行李箱的尺寸是多少？'],
  ['游泳', '我去游泳馆习惯带两条毛巾。', '去游泳馆带几条毛巾？', '游泳馆几点关门？'],
  ['打印', '打印讲义时我用双面。', '打印讲义时我用单面还是双面？', '打印讲义的纸张有多厚？'],
  ['排练', '合唱排练在周三晚上。', '合唱排练在什么时候？', '合唱排练的负责人是谁？'],
  ['衣物', '羊毛外套要送去干洗。', '羊毛外套怎么清洗？', '羊毛外套买的哪个品牌？'],
]
const home = mkdtempSync(join(tmpdir(), 'aide-evidence-'))
const db = openDatabase(home)
try {
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const materials = openMaterials(db, home)
  const memory = openMemory(db, materials.isAvailable)
  const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
  const history = openHistory(db, { delegations, materials, research, memory })
  const names = new Map()
  const add = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created) VALUES(?,?,?,'done','chat',?)`)
  for (const [i, [name, fact]] of examples.entries()) {
    const id = randomUUID()
    names.set(id, name)
    add.run(id, `关于${name}`, fact, 1700000000000 + i)
  }
  function run(group, question, target, reference) {
    const result = history.ask({ question, reference, auto: !reference })
    const sources = result.evidence.map((e) => names.get(e.objectId))
    assert.ok(sources.every(Boolean))
    const snippets = result.evidence.map((e) => e.snippet)
    if (target) {
      const [, fact] = examples.find(([name]) => name === target)
      assert.equal(sources[0], target)
      assert.ok(snippets[0].includes(fact))
    }
    console.log(JSON.stringify({ group, question, target, status: result.status, gap: result.gap, sources, snippets }))
  }
  for (const [id, name] of names) {
    const [, , supported, missing] = examples.find((row) => row[0] === name)
    run('direct', supported, name)
    run('topic', missing, null)
    run('reference', '当时的原话是什么？', name, { kind: 'message', id })
  }
  for (const question of ['风筝线轴', '航海气象', '雪场缆车', '古籍修复']) run('empty', question, null)
} finally {
  db.close()
  rmSync(home, { recursive: true, force: true })
}
