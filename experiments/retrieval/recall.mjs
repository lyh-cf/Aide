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

const home = mkdtempSync(join(tmpdir(), 'aide-recall-cases-'))
const db = openDatabase(home)
try {
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const materials = openMaterials(db, home)
  const memory = openMemory(db, materials.isAvailable)
  const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
  const history = openHistory(db, { delegations, materials, research, memory })
  const names = new Map()
  const add = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created,memoryDisabled,history)
    VALUES(?,?,?,'done','chat',?,?,?)`)
  const at = Date.parse('2026-01-11T16:00:00Z')
  function message(name, question, answer, time = at, disabled = 0, derived = null) {
    const id = randomUUID()
    names.set(id, name)
    add.run(id, question, answer, time, disabled, derived)
    return id
  }
  const chosen = message('决定', '分区迁移', '沿用方案甲')
  const decision = db.prepare(`INSERT INTO history_decisions(id,subjectKind,subjectId,decision,note,created)
    VALUES(?,'message',?,?,?,?)`)
  decision.run(randomUUID(), chosen, 'accepted', '初步通过', at)
  decision.run(randomUUID(), chosen, 'rejected', '容量不足', at)
  message('标点', '银杏，路线', '周日开放', at + 1)
  message('词边界', 'SQLite WAL', '检查点')
  message('长词', 'SQLite WALLET', '钱包')
  message('日期', '蓝鲸展览', '闭馆日', at - 1)
  message('单字', '茶', '清香')
  message('同义', '我的通勤工具是自行车', '已记录')
  message('临时', '雪山代号', '临时内容', at, 1)
  message('派生', '珊瑚代号', '派生内容', at, 0, '{}')
  for (let n = 0; n < 9; n++) message(`记录${n}`, '合成周报', `第${n}期`, at + n)
  const input = { name: '旧资料', source: '粘贴', purpose: '回放', allowModel: true }
  const material = materials.create({ ...input, text: '森林图谱' })
  const v1 = materials.list()[0].current.id
  const v2 = materials.update(material, { ...input, text: '森林图谱与湖泊图谱' })
  names.set(material, '图谱')
  const preference = memory.consider({ text: '晚间偏好爵士乐', quote: '我爱爵士乐', scope: 'global', source: 'user' }).memory
  names.set(preference.id, '有效记忆')
  const cases = [
    ['分区迁移决定', '决定'], ['容量不足', '决定'], ['银杏路线', '标点'], ['wal', '词边界'],
    ['SQLite WAL', '词边界'], ['茶', '单字'], ['合成周报', '记录8'], ['森林图谱与湖泊', '图谱'],
    ['晚间爵士乐', '有效记忆'], ['上班怎么走比较合适', '同义'], ['那一天', '日期', '2026-01-11'],
    ['雪山代号', null], ['珊瑚代号', null], ['不存在的罕见编号', null],
  ]
  for (const [question, expected, day] of cases) {
    const result = history.ask({ question, day, auto: true })
    const hits = result.evidence.map((item) => ({
      source: names.get(item.objectId), decision: item.decision, snippet: item.snippet,
      version: item.version === v1 ? 1 : item.version === v2 ? 2 : null,
    }))
    assert.ok(hits.every((h) => h.source && !['临时', '派生'].includes(h.source)))
    assert.ok(new Set(hits.map((h) => h.source)).size === hits.length)
    if (question === '分区迁移决定') assert.equal(hits[0].decision, 'rejected')
    if (question === '合成周报') assert.deepEqual(hits.map((h) => h.source), ['记录8', '记录7', '记录6', '记录5', '记录4'])
    if (question === '森林图谱与湖泊') assert.equal(hits[0].version, 2)
    console.log(JSON.stringify({ question, expected, status: result.status, hits }))
  }
} finally {
  db.close()
  rmSync(home, { recursive: true, force: true })
}
