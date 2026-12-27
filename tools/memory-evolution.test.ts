import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'

test('重开后按旧版单向取代关系恢复记忆，解析触发词并隔离作用域与原始向量', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-memory-evolution-'))
  let db = openDatabase(home)
  try {
    const first = randomUUID()
    const second = randomUUID()
    const scopeRef = randomUUID()
    const insert = db.prepare(`INSERT INTO memories
      (id,scope,scopeRef,text,quote,source,status,supersedes,validFrom,validUntil,created,tier,origin,triggers,embedding,embeddingModel)
      VALUES (?, 'delegation', ?, ?, '', 'model', ?, ?, 1, ?, 1, 'episodic', 'external_untrusted', '["路线"]', X'0102', 'fixture')`)
    insert.run(first, scopeRef, '路线甲', 'superseded', null, 2)
    insert.run(second, scopeRef, '路线乙', 'active', first, null)
    db.close()
    db = openDatabase(home)
    const memory = openMemory(db)
    expect(memory.restore(first)).toMatchObject({ status: 'active', origin: 'external_untrusted' })
    const rows = memory.resolve({ delegation: scopeRef }).memories
    expect(rows).toMatchObject([{ id: first, triggers: ['路线'], tier: 'episodic', origin: 'external_untrusted' }])
    expect(rows[0]).not.toHaveProperty('embedding')
    expect(rows[0]).not.toHaveProperty('embeddingModel')
    expect(memory.resolve({ exchange: scopeRef }).memories).toEqual([])
    expect(memory.impact({ scope: 'global' }).memories).toBe(0)
    expect(memory.impact({ scope: 'delegation', scopeRef })).toMatchObject({ active: 1, forgotten: 1 })
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
