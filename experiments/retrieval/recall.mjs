import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionSearch } from '../../apps/server/dist/modules/history/index.js'
import { openDatabase } from '../../apps/server/dist/database.js'

const home = mkdtempSync(join(tmpdir(), 'aide-recall-cases-'))
const db = openDatabase(home)
try {
  const names = new Map()
  const add = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created,memoryDisabled)
    VALUES(?,?,?,'done','chat',?,?)`)
  const at = Date.parse('2026-01-11T16:00:00Z')
  function message(name, question, answer, time = at, disabled = 0) {
    const id = randomUUID()
    names.set(id, name)
    add.run(id, question, answer, time, disabled)
    return id
  }
  message('决定', '分区迁移', '沿用方案甲')
  message('标点', '银杏，路线', '周日开放', at + 1)
  message('词边界', 'SQLite WAL', '检查点')
  message('长词', 'SQLite WALLET', '钱包')
  message('日期', '蓝鲸展览', '闭馆日', at - 1)
  message('单字', '茶', '清香')
  message('同义', '我的通勤工具是自行车', '已记录')
  message('临时', '雪山代号', '临时内容', at, 1)
  for (let n = 0; n < 9; n++) message(`记录${n}`, '合成周报', `第${n}期`, at + n)
  const cases = [
    ['分区迁移', '决定'], ['银杏路线', '标点'], ['SQLite WAL', '词边界'],
    ['茶', '单字'], ['合成周报', '记录8'], ['蓝鲸展览', '日期'],
    ['雪山代号', null], ['不存在的罕见编号', null],
  ]
  for (const [question, expected] of cases) {
    const result = sessionSearch(db, { query: question, limit: 5 })
    const hits = result.hits.map(item => names.get(item.turnId))
    assert.ok(hits.every(source => source && source !== '临时'))
    assert.equal(new Set(hits).size, hits.length)
    assert.equal(hits[0] ?? null, expected)
    if (question === '合成周报') assert.deepEqual(hits, ['记录8', '记录7', '记录6', '记录5', '记录4'])
    console.log(JSON.stringify({ question, expected, hits }))
  }
} finally {
  db.close()
  rmSync(home, { recursive: true, force: true })
}
