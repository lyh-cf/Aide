import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { basename, join } from 'node:path'
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { localEngine } from './engine.mjs'

const ledger = (home) => join(home, 'owner.sqlite')

export function supervise(home) {
  const engine = localEngine(home, basename(home))
  const db = new Database(ledger(home), { timeout: 0 })
  try {
    db.exec(`CREATE TABLE job(slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL,
      retired INTEGER NOT NULL CHECK(retired IN (0,1)))`)
    db.prepare('INSERT INTO job VALUES (1,?,0)').run(engine.owner)
    db.exec('BEGIN IMMEDIATE')
    assert.ok(db.prepare('SELECT 1 FROM job WHERE owner=? AND retired=0').get(engine.owner))
    return {
      engine,
      record: (id) => writeFileSync(join(home, 'container.id'), id, { flag: 'wx', mode: 0o600, flush: true }),
      release: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export function recoverAll(root) {
  const outcomes = {}
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue
    const home = join(root, entry.name)
    try {
      if (!lstatSync(ledger(home)).isFile()) throw Error('无有效登记')
      outcomes[entry.name] = recover(home)
    } catch {
      outcomes[entry.name] = { status: 'unconfirmed' }
    }
  }
  return outcomes
}

export function recover(home, afterRemoval) {
  const db = new Database(ledger(home), { fileMustExist: true, timeout: 0 })
  try {
    try {
      db.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if (error.code === 'SQLITE_BUSY') return { status: 'busy', removed: 0 }
      throw error
    }
    const row = db.prepare('SELECT owner,retired FROM job WHERE slot=1').get()
    if (!row || row.owner !== basename(home)) throw Error('任务登记不匹配')
    const engine = localEngine(home, row.owner)
    const ids = engine.owned()
    if (ids.length > 1) throw Error('单任务容器归属不明确')
    for (const id of ids) {
      const path = join(home, 'container.id')
      const saved = lstatSync(path, { throwIfNoEntry: false })
      if (saved) {
        if (!saved.isFile() || saved.size !== 64 || readFileSync(path, 'utf8') !== id)
          throw Error('容器编号与登记不符')
      } else if (engine.state(id) !== 'created 0') {
        throw Error('容器已离开创建状态，缺少可核对的编号')
      }
      engine.remove(id, 'hold')
      afterRemoval?.()
    }
    assert.deepEqual(engine.owned(), [])
    db.exec('UPDATE job SET retired=1 WHERE slot=1; COMMIT')
    return { status: 'retired', removed: ids.length, previouslyRetired: Boolean(row.retired) }
  } finally {
    db.close()
  }
}
