import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'

test('遗忘阻止迟到重建，撤权资料和临时交流不进入后续模型输入', async () => {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '普通聊天回答'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  const home = mkdtempSync(join(tmpdir(), 'aide-forget-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const materials = openMaterials(db, home)
  const memory = openMemory(db, (version) => materials.isAvailable(version))
  const chat = openChat(db, account.model, tasks, memory)
  try {
    await account.model.verify({ key: 'sample', model: 'test' }, () => true)
    const old = memory.consider({
      text: '长期偏好：只看上海岗位',
      quote: '以后我只看上海岗位',
      source: 'user',
      scope: 'global',
    }).memory!
    const normalId = randomUUID()
    chat.ask({ id: normalId, question: '推荐一个岗位' })
    await expect.poll(() => chat.get(normalId)?.state).toBe('done')
    expect(mock.requests[0]).toContain('长期偏好：只看上海岗位')

    const correction = memory.supersede(
      old.id,
      '长期偏好：只看上海和杭州岗位',
      '以后我只看上海和杭州岗位',
    )!
    expect(
      memory.consider({
        text: old.text,
        quote: old.quote,
        source: 'user',
        scope: 'global',
      }),
    ).toMatchObject({ status: 'rejected', memory: null })
    const correctedContext = memory.rebuild().memories
    expect(correctedContext.map((item) => item.id)).toContain(correction.id)
    expect(correctedContext.map((item) => item.id)).not.toContain(old.id)

    expect(memory.forget(correction.id)).toBe(true)
    expect(
      memory.consider({
        text: correction.text,
        quote: correction.quote,
        source: 'user',
        scope: 'global',
      }),
    ).toMatchObject({ status: 'rejected', memory: null })
    expect(memory.rebuild().memories).toEqual([])
    const afterForgetId = randomUUID()
    chat.ask({ id: afterForgetId, question: '再推荐一个岗位' })
    await expect.poll(() => chat.get(afterForgetId)?.state).toBe('done')
    expect(mock.requests.at(-1)).not.toContain(correction.text)
    expect(mock.requests.at(-1)).not.toContain(old.text)

    const tempId = randomUUID()
    chat.ask({
      id: tempId,
      question: '以后我只找外包岗位，这是临时交流',
      memoryDisabled: true,
    })
    await expect.poll(() => chat.get(tempId)?.state).toBe('done')
    expect(
      memory.consider({
        text: '只找外包岗位',
        quote: '以后我只找外包岗位，这是临时交流',
        source: 'user',
        scope: 'global',
        sourceTurn: tempId,
      }),
    ).toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('临时交流禁止写入'),
    })
    expect(memory.list().map((item) => item.text)).not.toContain('只找外包岗位')
    expect(
      memory.consider({
        text: '只找外包岗位',
        quote: '以后我只找外包岗位，这是临时交流',
        source: 'user',
        scope: 'global',
        exchange: tempId,
      }),
    ).toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('临时交流禁止写入'),
    })
    expect(memory.list().map((item) => item.text)).not.toContain('只找外包岗位')

    const material = materials.create({
      name: '简历版本',
      text: '脱敏简历：专长 Agent 工具',
      source: '粘贴',
      purpose: '求职',
      allowModel: true,
    })
    const version = materials.list().find((item) => item.id === material)!.current!
    const derived = memory.consider({
      text: '长期偏好：Agent 工具岗位',
      quote: '以后我只看 Agent 工具岗位',
      source: 'user',
      scope: 'global',
      materialVersion: version.id,
    }).memory!
    expect(memory.contextForModel().memories.map((item) => item.id)).toContain(
      derived.id,
    )
    expect(materials.revoke(version.id)).toBe(true)
    expect(memory.contextForModel().memories.map((item) => item.id)).not.toContain(
      derived.id,
    )
    expect(memory.rebuild().memories.map((item) => item.id)).not.toContain(
      derived.id,
    )
    expect(
      memory.consider({
        text: '长期偏好：Agent 工具岗位（迟到摘要）',
        quote: '以后我只看 Agent 工具岗位',
        source: 'user',
        scope: 'global',
        materialVersion: version.id,
      }),
    ).toMatchObject({
      status: 'rejected',
      memory: null,
      reason: expect.stringContaining('资料版本已撤权或不可用'),
    })
    expect(memory.rebuild().memories.map((item) => item.id)).not.toContain(
      derived.id,
    )
    const afterRevokeId = randomUUID()
    chat.ask({ id: afterRevokeId, question: '撤权后再推荐一个岗位' })
    await expect.poll(() => chat.get(afterRevokeId)?.state).toBe('done')
    expect(mock.requests.at(-1)).not.toContain(derived.text)
    const active = memory.consider({
      text: '长期偏好：偏好上海',
      quote: '以后我只考虑上海',
      source: 'user',
      scope: 'global',
    }).memory!
    const tempKnownId = randomUUID()
    chat.ask({
      id: tempKnownId,
      question: '临时问一个敏感问题',
      memoryDisabled: true,
    })
    await expect.poll(() => chat.get(tempKnownId)?.state).toBe('done')
    expect(mock.requests.at(-1)).not.toContain(active.text)
    expect(mock.requests.at(-1)).not.toContain(derived.text)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})
