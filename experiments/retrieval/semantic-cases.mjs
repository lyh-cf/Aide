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

export function runCases(cases, evaluate) {
  const home = mkdtempSync(join(tmpdir(), 'aide-semantic-cases-'))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const materials = openMaterials(db, home)
    const memory = openMemory(db, materials.isAvailable)
    const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
    const history = openHistory(db, { delegations, materials, research, memory })
    const recall = (question) => history.ask({ question, auto: true, forModel: true }).evidence
    function store(text, options = {}) {
      const result = memory.consider({ text, quote: text, source: 'user', scope: 'global', ...options })
      assert.equal(result.status, 'stored')
      return result.memory.id
    }
    const old = store('合成旧版甲')
    const forgotten = store('合成遗忘乙')
    const expiry = store('合成到期丙', { validUntil: Date.now() + 60000 })
    const delegation = randomUUID()
    const other = randomUUID()
    const scoped = store('合成范围丁', { scope: 'delegation', delegation })
    const material = materials.create({ name: '合成来源', text: '合成版本戊', purpose: '回放', source: '样本', allowModel: true })
    const linked = store('合成关联戊', { materialVersion: materials.list()[0].current.id })
    const turn = randomUUID()
    db.prepare(`INSERT INTO turns(id,question,answer,kind,state,created,memoryDisabled)
      VALUES(?,'合成临时己','','chat','done',?,1)`).run(turn, Date.now())
    const blocked = memory.consider({ text: '合成临时己', quote: '合成临时己', scope: 'global', source: 'user', sourceTurn: turn })
    assert.equal(blocked.status, 'rejected')
    const eligible = (input = {}) => [...memory.modelCandidates(input)]
    assert.deepEqual(eligible().map((item) => item.id).sort(), [old, forgotten, expiry, linked].sort())
    assert.ok(eligible({ delegation }).some((item) => item.id === scoped))
    assert.ok(!eligible({ delegation: other }).some((item) => item.id === scoped))
    const fixed = memory.supersede(old, cases[0][1], cases[0][1])
    assert.ok(fixed)
    assert.ok(memory.forget(forgotten))
    const now = Date.now()
    db.prepare('UPDATE memories SET validUntil=?,expiresAt=? WHERE id=?').run(now, now, expiry)
    assert.ok(materials.setModelAccess(material, false))
    const names = new Map([[fixed.id, cases[0][0]]])
    for (const [name, text] of cases.slice(1)) names.set(store(text), name)
    const allowed = eligible()
    assert.deepEqual(allowed.map((item) => item.id).sort(), [...names.keys()].sort())
    const denied = ['合成旧版甲', '合成遗忘乙', '合成到期丙', '合成范围丁', '合成关联戊', '合成临时己']
    for (const question of denied) {
      const hits = recall(question)
      assert.ok(hits.every((item) => names.has(item.objectId) && !item.snippet.includes(question)))
    }
    function baseline(question) {
      const hits = recall(question)
      assert.ok(hits.every((item) => item.kind === 'memory' && names.has(item.objectId)))
      return hits.map((item) => names.get(item.objectId))
    }
    const documents = () => eligible().map((item) => ({ name: names.get(item.id), text: item.text }))
    const docs = documents()
    assert.deepEqual(docs.map((d) => d.text), cases.map((c) => c[1]).reverse())
    const result = evaluate(docs, baseline)
    assert.equal(memory.remove({ scope: 'global' }, true), 204)
    const afterDelete = documents()
    assert.deepEqual(afterDelete, [])
    assert.deepEqual(eligible({ delegation }).map((item) => item.id), [scoped])
    assert.deepEqual(eligible({ delegation: other }), [])
    for (const [, text] of cases) assert.deepEqual(recall(text), [])
    const rebuilt = evaluate(afterDelete, baseline)
    assert.ok(rebuilt.rows.every((r) => !r.keyword.length && !r.semantic.length))
    return { ...result, guards: {
      excluded: denied.length, encoded: docs.length, encodedAfterDelete: afterDelete.length,
      emptyQueriesAfterDelete: rebuilt.rows.length, otherScopeKept: true, unrelatedScopeExcluded: true,
    } }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}
