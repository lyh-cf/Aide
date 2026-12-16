import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'

test('记忆区分交流、委托与长期范围，只接受可核验用户事实并保留时间与取代关系', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-memory-'))
  const db = openDatabase(home)
  const memory = openMemory(db)
  const delegationA = randomUUID()
  const delegationB = randomUUID()
  try {
    for (const source of ['click', 'other-resume', 'model'] as const)
      expect(memory.consider({ text: '我喜欢上海', quote: '我喜欢上海', source })).toMatchObject({
        status: 'rejected',
        memory: null,
      })
    expect(memory.list()).toHaveLength(0)

    const rejectedJob = memory.consider({
      text: '不考虑这个岗位',
      quote: '这个我不感兴趣',
      source: 'user',
      exchange: 'job-1',
    })
    expect(rejectedJob).toMatchObject({
      status: 'stored',
      memory: { scope: 'exchange', scopeRef: 'job-1' },
    })
    expect(memory.resolve({ exchange: 'job-1' }).memories).toHaveLength(1)
    expect(memory.resolve({ exchange: 'job-2' }).memories).toHaveLength(0)

    expect(
      memory.consider({ text: '不考虑外包', quote: '不要推荐外包', source: 'user' }),
    ).toMatchObject({ status: 'clarify', memory: null })
    expect(
      memory.consider({
        text: '不考虑外包',
        quote: '这个不感兴趣',
        source: 'user',
        scope: 'global',
      }),
    ).toMatchObject({ status: 'clarify', memory: null })

    const turn = randomUUID()
    db.prepare(
      "INSERT INTO turns(id,question,answer,state,kind,topic) VALUES(?,?,?,'done','chat',1)",
    ).run(turn, '以后我只找上海的 Agent 岗位', '好的')
    const global = memory.consider({
      text: '偏好上海的 Agent 岗位',
      quote: '以后我只找上海的 Agent 岗位',
      source: 'user',
      sourceTurn: turn,
    })
    expect(global).toMatchObject({
      status: 'stored',
      memory: { scope: 'global', sourceTurn: turn },
    })
    expect(
      memory.consider({
        text: '伪造长期偏好',
        quote: '用户原话里没有这句',
        source: 'user',
        sourceTurn: turn,
      }),
    ).toMatchObject({ status: 'rejected', memory: null })

    const delegationMemory = memory.consider({
      text: '这个委托只看上海岗位',
      quote: '这个委托只看上海岗位',
      source: 'user',
      scope: 'delegation',
      delegation: delegationA,
    })
    expect(delegationMemory).toMatchObject({
      status: 'stored',
      memory: { scope: 'delegation', scopeRef: delegationA },
    })
    expect(memory.resolve({ delegation: delegationA }).memories).toHaveLength(2)
    expect(memory.resolve({ delegation: delegationB }).memories).toHaveLength(1)
    const ordered = memory.resolve({ delegation: delegationA, exchange: 'job-1' })
    expect(ordered.memories.map((item) => item.scope)).toEqual([
      'exchange',
      'delegation',
      'global',
    ])

    const oldId = global.memory!.id
    const replacement = memory.supersede(
      oldId,
      '只考虑上海岗位',
      '以后我只考虑上海岗位',
    )!
    expect(replacement.supersedes).toBe(oldId)
    const historical = memory.resolve({ at: global.memory!.validFrom }).memories
    expect(historical.map((item) => item.id)).toContain(oldId)
    expect(historical.map((item) => item.id)).not.toContain(replacement.id)
    const current = memory.resolve().memories
    expect(current.map((item) => item.id)).toContain(replacement.id)
    expect(current.map((item) => item.id)).not.toContain(oldId)
    expect(memory.list().find((item) => item.id === oldId)).toMatchObject({
      status: 'superseded',
      validUntil: expect.any(Number),
    })

    expect(memory.forget(replacement.id)).toBe(true)
    expect(memory.resolve().memories.map((item) => item.id)).not.toContain(
      replacement.id,
    )
    expect(memory.list().find((item) => item.id === replacement.id)?.status).toBe(
      'forgotten',
    )
    const beforeStale = memory.list().length
    expect(
      memory.supersede(oldId, '从已取代版本迟到恢复', '以后恢复旧偏好'),
    ).toBeNull()
    expect(
      memory.supersede(replacement.id, '从已遗忘版本迟到恢复', '以后恢复遗忘偏好'),
    ).toBeNull()
    expect(memory.list()).toHaveLength(beforeStale)

    const expiring = memory.consider({
      text: '本次只考虑远程岗位',
      quote: '本次只考虑远程岗位',
      source: 'user',
      scope: 'global',
      validUntil: Date.now() + 20,
    })
    expect(expiring.status).toBe('stored')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})


test('删除按范围清除原始记忆和取代链，说明引用与备份影响并阻止迟到重建', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-memory-delete-'))
  const db = openDatabase(home)
  const memory = openMemory(db)
  const delegation = randomUUID()
  const turn = randomUUID()
  try {
    db.prepare(
      "INSERT INTO turns(id,question,answer,state,kind,topic) VALUES(?,?,?,'done','chat',1)",
    ).run(turn, '以后我只找上海岗位', '好的')
    const first = memory.consider({
      text: '长期偏好：只看上海岗位',
      quote: '以后我只找上海岗位',
      source: 'user',
      scope: 'global',
      sourceTurn: turn,
    }).memory!
    const replacement = memory.supersede(
      first.id,
      '长期偏好：只考虑上海岗位',
      '以后我只考虑上海岗位',
    )!
    memory.consider({
      text: '这个委托只看远程',
      quote: '这个委托只看远程',
      source: 'user',
      scope: 'delegation',
      delegation,
    })
    memory.consider({
      text: '当前交流不考虑外包',
      quote: '这个不感兴趣',
      source: 'user',
      exchange: 'job-1',
    })

    const impact = memory.impact({ scope: 'global', scopeRef: null })!
    expect(impact).toMatchObject({
      scope: 'global',
      scopeRef: null,
      canDelete: true,
      memories: 2,
      active: 1,
      superseded: 1,
      sourceTurns: 1,
      materials: 0,
    })
    const effects = impact.effects.join('\n')
    expect(effects).toContain('永久删除 2 条长期记忆')
    expect(effects).toContain('原话')
    expect(effects).toContain('索引')
    expect(effects).toContain('备份')
    expect(effects).toContain('对话')
    expect(memory.remove({ scope: 'global', scopeRef: null }, false)).toBe(400)
    expect(memory.remove({ scope: 'global', scopeRef: null }, true)).toBe(204)

    expect(memory.list().map((item) => item.id)).not.toContain(first.id)
    expect(memory.list().map((item) => item.id)).not.toContain(replacement.id)
    expect(memory.impact({ scope: 'global', scopeRef: null })).toMatchObject({
      canDelete: false,
      memories: 0,
    })
    expect(
      memory.consider({
        text: replacement.text,
        quote: replacement.quote,
        source: 'user',
        scope: 'global',
      }),
    ).toMatchObject({ status: 'rejected', memory: null })
    expect(memory.rebuild().memories).toEqual([])
    expect(
      memory.rebuild({ delegation }).memories.map((item) => item.scope),
    ).toEqual(['delegation'])
    expect(
      memory.rebuild({ exchange: 'job-1' }).memories.map((item) => item.scope),
    ).toEqual(['exchange'])
    expect(memory.remove({ scope: 'delegation', scopeRef: delegation }, true)).toBe(204)
    expect(memory.resolve({ exchange: 'job-1' }).memories).toHaveLength(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
