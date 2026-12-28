import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { createBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { reconcileTurnSearchIndex, sessionSearch } from '../apps/server/src/modules/history/index.js'
import { openMemory, reconcileMemorySearchIndex } from '../apps/server/src/modules/memory/index.js'

const damage = {
  '缺行和旧正文': `
    DELETE FROM turns_fts WHERE rowid=1;
    UPDATE turns_fts SET answer='旧答案' WHERE rowid=2;
    DELETE FROM memories_fts WHERE rowid=1;
    UPDATE memories_fts SET text='旧记忆' WHERE rowid=2;`,
  '等量篡改': `
    UPDATE turns_fts SET question='错误' WHERE rowid=1;
    UPDATE turns_fts SET answer='错误' WHERE rowid=2;
    UPDATE memories_fts SET text='错误' WHERE rowid=1;
    UPDATE memories_fts SET triggers_text='错误' WHERE rowid=2;`,
  '等量孤行和错位编号': `
    UPDATE turns_fts SET rowid=4 WHERE rowid=1;
    UPDATE turns_fts SET turn_id='wrong' WHERE rowid=2;
    UPDATE memories_fts SET rowid=42 WHERE rowid=1;
    UPDATE memories_fts SET memory_id='wrong' WHERE rowid=2;`,
  '多余行': `
    INSERT INTO turns_fts(rowid,turn_id,question,answer,bigrams) VALUES(99,'orphan','错题','','错题');
    INSERT INTO memories_fts(rowid,memory_id,text,triggers_text,bigrams) VALUES(99,'orphan','错题','','错题');`,
  '仅双字被改': "UPDATE turns_fts SET bigrams=''; UPDATE memories_fts SET bigrams='';",
}

function indexes(db: Database.Database) {
  return ['turns_fts', 'memories_fts'].map(table => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all())
}

test.each(Object.entries(damage))('物理检查正常时，开库和恢复校验均修复两张索引的%s', (label, sql) => {
  const home = mkdtempSync(join(tmpdir(), 'aide-reconcile-'))
  let db = openDatabase(home)
  try {
    const memory = openMemory(db)
    const keys = ['海棠', '芙蓉', '茉莉']
    const ids = keys.map((key, i) => {
      const id = randomUUID()
      db.prepare('INSERT INTO turns(id,question,answer,state) VALUES(?,?,?,?)')
        .run(id, key + '问题', '方案' + key, i === 2 ? 'interrupted' : 'done')
      return memory.consider({ text: '花期' + key, triggers: [key + '花园', '生长'], quote: key, source: 'user' }).memory!
    })
    db.exec("INSERT INTO turns(id,question,state,memoryDisabled) VALUES('private','隐私','done',1)")
    const expected = indexes(db)
    db.exec(sql)
    expect(db.pragma('quick_check', { simple: true })).toBe('ok')
    for (const table of ['turns_fts', 'memories_fts'])
      db.exec(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`)
    db.close()
    db = openDatabase(home)
    const reopened = openMemory(db)
    expect(keys.map(key => sessionSearch(db, { query: key }).hits.length)).toEqual([1, 1, 1])
    expect(keys.map((key, i) => reopened.ftsBoostMap(key, ids).has(ids[i]!.id))).toEqual([true, true, true])
    expect(indexes(db), label).toEqual(expected)
    expect(sessionSearch(db, { query: '隐私' }).hits).toHaveLength(0)
    db.exec(sql)
    db.close()
    verifyHome(home)
    db = new Database(join(home, 'aide.sqlite'), { readonly: true })
    expect(indexes(db)).toEqual(expected)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('干净的 2,000 轮重开保留原索引，重复对账不写行', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-reconcile-clean-'))
  let db = openDatabase(home)
  try {
    const insert = db.prepare('INSERT INTO turns(id,question,answer,state) VALUES(?,?,?,?)')
    db.transaction(() => {
      for (let i = 0; i < 2000; i++)
        insert.run(String(i), '周末行程 ' + i, '步道开放，带上雨具 ' + i, i % 10 ? 'done' : 'interrupted')
    })()
    openMemory(db).consider({ text: '海边', quote: '海边', source: 'user' })
    const segments = () => ['turns_fts', 'memories_fts'].map(table =>
      db.prepare(`SELECT id,length(block) AS bytes FROM ${table}_data ORDER BY id`).all())
    const before = segments()
    const durations: number[] = []
    for (let i = 0; i < 5; i++) {
      db.close()
      const start = performance.now()
      db = openDatabase(home)
      durations.push(performance.now() - start)
    }
    console.info('2,000 轮开库耗时（ms）', durations.map(ms => ms.toFixed(2)), 'SQLite', db.prepare('SELECT sqlite_version()').pluck().get())
    expect(segments()).toEqual(before)
    const changes = db.prepare('SELECT total_changes()').pluck()
    const start = changes.get()
    expect(reconcileTurnSearchIndex(db)).toBe(false)
    expect(reconcileMemorySearchIndex(db)).toBe(false)
    expect(changes.get()).toBe(start)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('2,000 轮各 990 字长回答，干净开库不中断、等长篡改也能修复', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-reconcile-long-'))
  let db = openDatabase(home)
  try {
    const insert = db.prepare("INSERT INTO turns(id,question,answer,state) VALUES(?,?,?,'done')")
    const answer = (i: number) => '沿江绿道骑行规划示例'.repeat(98) + '河畔路线' + String(i).padStart(6, '0')
    expect(answer(0)).toHaveLength(990)
    db.transaction(() => {
      for (let i = 0; i < 2000; i++) insert.run(String(i), '周末行程 ' + i, answer(i))
    })()
    const last = () => db.prepare("SELECT answer,bigrams FROM turns_fts WHERE rowid=2000").get()
    const expected = last()
    const durations: number[] = []
    for (let i = 0; i < 5; i++) {
      db.close()
      const start = performance.now()
      db = openDatabase(home)
      durations.push(performance.now() - start)
    }
    console.info('2,000 × 990 字开库耗时（ms）', durations.map(ms => ms.toFixed(2)))
    expect(reconcileTurnSearchIndex(db)).toBe(false)
    for (const sql of [
      "UPDATE turns_fts SET answer='篡改'||substr(answer,3) WHERE rowid=2000",
      "UPDATE turns_fts SET bigrams='篡改'||substr(bigrams,3) WHERE rowid=2000",
      "UPDATE turns_fts SET bigrams='' WHERE rowid=2000",
    ]) {
      db.exec(sql)
      db.close()
      db = openDatabase(home)
      expect(last()).toEqual(expected)
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each(['{}', '[null]', '[{"id":"x","options":{}}]', '{invalid'])('异常澄清卡 %s 回放保留原问答，重开与备份可用', json => {
  const home = mkdtempSync(join(tmpdir(), 'aide-replay-malformed-'))
  let db = openDatabase(home)
  try {
    db.exec(`INSERT INTO turns(id,question,answer,state) VALUES('p','原问题','原回答','done'),('r','1A','继续','done')`)
    db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,reply_turn_id,created,updated)
      VALUES('card',1,'p','answered',?,'r',1,1)`).run(json)
    db.exec('DELETE FROM turns_fts')
    db.close()
    db = openDatabase(home)
    expect(db.prepare('SELECT question,answer FROM turns_fts ORDER BY rowid').all()).toEqual([
      { question: '原问题', answer: '原回答' }, { question: '1A', answer: '继续' },
    ])
    const target = join(home, 'backup')
    createBackup(db, home, target)
    expect(verifyHome(target).turns).toBe(2)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('完整 v3 库重新生成丢失的双字投影，后续对账不分词，改为无痕时清除副本', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-projection-'))
  let db = openDatabase(home)
  try {
    db.exec(`INSERT INTO turns(id,question,answer,state) VALUES('first','海岸','骑行','done');
      DELETE FROM turn_search_bigrams`)
    db.close()
    db = openDatabase(home)
    const projection = () => db.prepare("SELECT bigrams FROM turn_search_bigrams WHERE turn_id='first'").pluck().get()
    expect(projection()).toBe('海岸 骑行')
    db.exec("UPDATE turns SET answer='徒步' WHERE id='first'")
    expect(projection()).toBe('海岸 徒步')
    db.function('cjk_bigrams', () => { throw Error('干净对账不应重新分词') })
    expect(reconcileTurnSearchIndex(db)).toBe(false)
    db.exec("UPDATE turns SET memoryDisabled=1 WHERE id='first'")
    expect(projection()).toBeUndefined()
    expect(reconcileTurnSearchIndex(db)).toBe(false)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
