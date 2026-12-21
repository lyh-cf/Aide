import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'

test('个人资料更新创建不可变新版本，动态与固定引用按 Run 冻结且撤权或缺失不回退', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-materials-'))
  const db = openDatabase(home)
  const tasks = openDelegations(db)
  const delegations: string[] = []
  for (const source of ['job-a@1', 'job-b@1', 'job-c@1']) {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究源码', Date.now())
    tasks.draft(origin, 'research', '请研究源码', '')
    const item = tasks.list().find((v) => !delegations.includes(v.id))!
    tasks.confirm(item.id, { ...item.terms, source })
    delegations.push(item.id)
  }
  const materials = openMaterials(db, home)
  try {
    const input = {
      name: '简历',
      text: '脱敏简历 v1：做过 Agent Runtime',
      source: '粘贴',
      purpose: '求职匹配',
      allowModel: true,
    }
    const material = materials.create(input)
    const v1 = materials.list()[0]!.current!
    const file = join(home, 'materials', v1.id)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, 'utf8')).toBe(input.text)
    expect(v1.digest).toBe(createHash('sha256').update(input.text).digest('hex'))
    expect(v1).toMatchObject({
      version: 1,
      source: '粘贴',
      purpose: '求职匹配',
      allowModel: true,
      revoked: false,
    })

    const dynamic = materials.addReference({
      delegation: delegations[0]!,
      material,
      mode: 'dynamic',
    })!
    const fixed = materials.addReference({
      delegation: delegations[1]!,
      material,
      mode: 'fixed',
      version: v1.id,
    })!
    expect(materials.resolve(dynamic, 'run-a-1', { forModel: true })).toMatchObject({
      version: v1.id,
      text: input.text,
    })
    expect(materials.resolve(fixed, 'run-b-1', { forModel: true })).toMatchObject({
      version: v1.id,
      text: input.text,
    })

    const v2id = materials.update(material, {
      ...input,
      text: '脱敏简历 v2：补充开源项目',
      source: '上传 resume-v2.txt',
    })!
    expect(readFileSync(file, 'utf8')).toBe(input.text)
    expect(materials.resolve(dynamic, 'run-a-1')?.version).toBe(v1.id)
    expect(materials.resolve(dynamic, 'run-a-2', { forModel: true })).toMatchObject({
      version: v2id,
      text: '脱敏简历 v2：补充开源项目',
    })
    expect(materials.resolve(fixed, 'run-b-2')?.version).toBe(v1.id)
    expect(materials.history('run-a-1')).toEqual([
      expect.objectContaining({ reference: dynamic, version: v1.id, number: 1 }),
    ])
    expect(materials.history('run-a-2')).toEqual([
      expect.objectContaining({ reference: dynamic, version: v2id, number: 2 }),
    ])

    expect(materials.revoke(v2id)).toBe(true)
    expect(materials.resolve(dynamic, 'run-a-3')).toBeNull()
    expect(materials.resolve(fixed, 'run-b-3')?.version).toBe(v1.id)
    expect(materials.revoke(v1.id)).toBe(true)
    expect(materials.resolve(fixed, 'run-b-4')).toBeNull()

    const v3id = materials.update(material, {
      ...input,
      text: '脱敏简历 v3：将被损坏',
    })!
    unlinkSync(join(home, 'materials', v3id))
    expect(materials.resolve(dynamic, 'run-a-4')).toBeNull()

    const local = materials.create({
      ...input,
      name: '仅本地笔记',
      text: '不得发给模型',
      allowModel: false,
    })
    const localRef = materials.addReference({
      delegation: delegations[0]!,
      material: local,
      mode: 'dynamic',
    })!
    expect(materials.resolve(localRef, 'run-local', { forModel: true })).toBeNull()
    expect(materials.resolve(localRef, 'run-local')?.text).toBe('不得发给模型')
    expect(materials.list().map((item) => item.name)).toEqual([
      '仅本地笔记',
      '简历',
    ])

    const policyMaterial = materials.create({
      ...input,
      name: '策略变更资料',
      text: '策略 v1：允许模型',
      allowModel: true,
    })
    const policyRef = materials.addReference({
      delegation: delegations[0]!,
      material: policyMaterial,
      mode: 'dynamic',
    })!
    expect(
      materials.resolve(policyRef, 'run-policy-1', { forModel: true })?.text,
    ).toBe('策略 v1：允许模型')
    materials.update(policyMaterial, {
      ...input,
      name: '策略变更资料',
      text: '策略 v2：仅本地',
      allowModel: false,
    })
    expect(materials.resolve(policyRef, 'run-policy-2', { forModel: true })).toBeNull()
    expect(materials.resolve(policyRef, 'run-policy-2')?.text).toBe(
      '策略 v2：仅本地',
    )
    expect(
      materials.resolve(policyRef, 'run-policy-1', { forModel: true })?.text,
    ).toBe('策略 v1：允许模型')

    expect(
      materials.addReference({
        delegation: randomUUID(),
        material,
        mode: 'dynamic',
      }),
    ).toBeNull()

    const cancelMaterial = materials.create({
      ...input,
      name: '取消测试资料',
      text: '取消后不应继续读取',
    })
    const cancelRef = materials.addReference({
      delegation: delegations[2]!,
      material: cancelMaterial,
      mode: 'dynamic',
    })!
    expect(
      materials.resolve(cancelRef, 'run-cancel-1', { forModel: true }),
    ).toMatchObject({
      text: '取消后不应继续读取',
    })
    db.prepare("UPDATE delegations SET state='Cancelled' WHERE id=?").run(
      delegations[2]!,
    )
    expect(
      materials.resolve(cancelRef, 'run-cancel-2', { forModel: true }),
    ).toBeNull()
    expect(
      materials.addReference({
        delegation: delegations[2]!,
        material: cancelMaterial,
        mode: 'dynamic',
      }),
    ).toBeNull()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('切换是否允许模型处理：沿用当前版本的正文、来源和用途生成新版本，旧版本不变；已撤权或状态没变时不生成', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-materials-'))
  const db = openDatabase(home)
  const materials = openMaterials(db, home)
  try {
    const id = materials.create({ name: '简历', text: '八年后端经验', source: '手动粘贴', purpose: '了解我的工作经历', allowModel: false })
    const v1 = materials.list()[0]!.current!
    expect(materials.forModel()).toEqual([])
    const v2 = materials.setModelAccess(id, true)
    expect(v2).toBeTruthy()
    const item = materials.list()[0]!
    expect(item.current).toMatchObject({ id: v2, version: 2, allowModel: true, source: '手动粘贴', purpose: '了解我的工作经历', digest: v1.digest })
    expect(item.versions.find((v) => v.id === v1.id)).toMatchObject({ version: 1, allowModel: false })
    expect(materials.readForModel(v2!)?.text).toBe('八年后端经验')
    expect(materials.setModelAccess(id, true)).toBeNull()
    const v3 = materials.setModelAccess(id, false)
    expect(materials.list()[0]!.current).toMatchObject({ id: v3, version: 3, allowModel: false })
    expect(materials.forModel()).toEqual([])
    expect(materials.revoke(v3!)).toBe(true)
    expect(materials.setModelAccess(id, true)).toBeNull()
    expect(materials.setModelAccess(randomUUID(), true)).toBeNull()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
