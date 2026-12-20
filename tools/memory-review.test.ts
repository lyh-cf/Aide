import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { MemoryInput } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'

const DAY = 86_400_000

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-memory-review-'))
  const db = openDatabase(home)
  const memory = openMemory(db)
  const remember = (text: string, extra: object = {}) =>
    memory.consider({ text, quote: text, source: 'user', scope: 'global', ...extra }).memory!
  const dueNow = (id: string) => db.prepare('UPDATE memories SET reviewAt=? WHERE id=?').run(Date.now() - DAY, id)
  return {
    db,
    memory,
    remember,
    dueNow,
    close() {
      db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

// 复查时间落在 [调用前 + 天数, 调用后 + 天数] 之间
function expectReviewIn(reviewAt: number | null, before: number, after: number, days: number) {
  expect(reviewAt).not.toBeNull()
  expect(reviewAt!).toBeGreaterThanOrEqual(before + days * DAY)
  expect(reviewAt!).toBeLessThanOrEqual(after + days * DAY)
}

test('长期记忆可以带复查天数，不带的和只用于一次交流的没有复查时间', () => {
  const f = fixture()
  try {
    const before = Date.now()
    const focus = f.remember('我最近最关心：年后跳槽', { reviewDays: 30 })
    const after = Date.now()
    expectReviewIn(focus.reviewAt, before, after, 30)
    expect(f.remember('我是后端 Java 工程师').reviewAt).toBeNull()
    const exchange = f.memory.consider({
      text: '这个岗位先不看',
      quote: '这个岗位先不看',
      source: 'user',
      scope: 'exchange',
      exchange: 'turn-1',
      reviewDays: 30,
    }).memory!
    expect(exchange.reviewAt).toBeNull()
    expect(f.memory.list().find((m) => m.id === focus.id)?.reviewAt).toBe(focus.reviewAt)
  } finally {
    f.close()
  }
})

test('到期的记忆仍然提供给模型；「还是这样」把复查顺延 30 天，没有复查时间或已忘掉的不能复查', () => {
  const f = fixture()
  try {
    const focus = f.remember('我最近最关心：年后跳槽', { reviewDays: 30 })
    const stable = f.remember('我是后端 Java 工程师')
    f.dueNow(focus.id)
    expect(f.memory.contextForModel().memories.map((m) => m.text).sort()).toEqual(
      ['我最近最关心：年后跳槽', '我是后端 Java 工程师'].sort(),
    )

    const before = Date.now()
    const reviewed = f.memory.review(focus.id)
    const after = Date.now()
    expect(reviewed).toMatchObject({ id: focus.id, status: 'active', text: '我最近最关心：年后跳槽' })
    expectReviewIn(reviewed!.reviewAt, before, after, 30)

    expect(f.memory.review(stable.id)).toBeNull()
    expect(f.memory.list().find((m) => m.id === stable.id)?.reviewAt).toBeNull()
    expect(f.memory.review(randomUUID())).toBeNull()
    f.memory.forget(focus.id)
    expect(f.memory.review(focus.id)).toBeNull()
  } finally {
    f.close()
  }
})

test('更正一条带复查时间的记忆，新内容 30 天后再复查；更正没有复查时间的记忆，新内容也没有', () => {
  const f = fixture()
  try {
    const focus = f.remember('我最近最关心：年后跳槽', { reviewDays: 90 })
    const stable = f.remember('我是后端 Java 工程师')
    f.dueNow(focus.id)

    const before = Date.now()
    const updated = f.memory.supersede(focus.id, '我最近最关心：准备 LangGraph 面试', '准备 LangGraph 面试')!
    const after = Date.now()
    expect(updated).toMatchObject({ status: 'active', supersedes: focus.id })
    expectReviewIn(updated.reviewAt, before, after, 30)
    expect(f.memory.supersede(stable.id, '我是后端 Go 工程师', '我是后端 Go 工程师')!.reviewAt).toBeNull()

    // 对话里用 remember 更正时没给天数，沿用 30 天；给了天数就按给的
    const carried = f.memory.consider({
      text: '我最近最关心：拿到 offer',
      quote: '我最近最关心：拿到 offer',
      source: 'user',
      scope: 'global',
      supersedes: updated.id,
    }).memory!
    expect(carried.reviewAt! - carried.validFrom).toBe(30 * DAY)
    const explicit = f.memory.consider({
      text: '我最近最关心：入职准备',
      quote: '我最近最关心：入职准备',
      source: 'user',
      scope: 'global',
      supersedes: carried.id,
      reviewDays: 14,
    }).memory!
    expect(explicit.reviewAt! - explicit.validFrom).toBe(14 * DAY)
  } finally {
    f.close()
  }
})

test('截止时停止使用与复查，保留过去的有效区间，归档也不能延长期限', () => {
  const f = fixture()
  try {
    const until = Date.now() - DAY
    const expired = f.remember('本周在外地', { validUntil: until, reviewDays: 7 })
    f.db.prepare('UPDATE memories SET validFrom=?,reviewAt=? WHERE id=?').run(until - DAY, until - 1, expired.id)
    expect(f.memory.resolve({ at: until - 1 }).memories.map((m) => m.id)).toEqual([expired.id])
    expect(f.memory.resolve({ at: until }).memories).toEqual([])
    expect(f.memory.contextForModel({ at: until }).memories).toEqual([])
    expect(f.memory.list()[0]?.status).toBe('expired')
    expect(f.memory.review(expired.id)).toBeNull()
    expect(f.memory.supersede(expired.id, '在家', '在家')).toBeNull()
    expect(f.memory.consider({ text: '在家', quote: '在家', source: 'user', scope: 'global', supersedes: expired.id }).status).toBe('rejected')
    expect(f.memory.impact({ scope: 'global' })).toMatchObject({ active: 0, expired: 1, memories: 1 })
    expect(f.memory.forget(expired.id)).toBe(true)
    expect(f.memory.restore(expired.id)).toBeNull()
    expect(f.memory.list()[0]).toMatchObject({ status: 'forgotten', validUntil: until })
  } finally {
    f.close()
  }
})

test('纠正、改回、撤销遗忘和对话取代都保留用户设置的截止时间', () => {
  const f = fixture()
  try {
    const until = Date.now() + DAY
    const original = f.remember('在杭州', { validUntil: until })
    const corrected = f.memory.supersede(original.id, '在上海', '在上海')!
    expect(corrected.validUntil).toBe(until)
    expect(f.memory.restore(original.id)?.validUntil).toBe(until)
    expect(f.memory.forget(original.id)).toBe(true)
    expect(f.memory.restore(original.id)?.validUntil).toBe(until)
    const next = f.remember('在北京', { supersedes: original.id, validUntil: until + DAY })
    expect(next.validUntil).toBe(until)
    expect(f.memory.contextForModel({ at: until }).memories).toEqual([])
  } finally {
    f.close()
  }
})

test('下一次复查晚于有效截止时间时，不承诺继续提醒', () => {
  const f = fixture()
  try {
    const until = Date.now() + DAY
    const short = f.remember('明天在家办公', { validUntil: until, reviewDays: 7 })
    expect(short.reviewAt).toBeNull()
    f.db.prepare('UPDATE memories SET reviewAt=expiresAt WHERE id=?').run(short.id)
    expect(f.memory.list()[0]?.reviewAt).toBeNull()
    f.dueNow(short.id)
    expect(f.memory.review(short.id)).toMatchObject({ validUntil: until, reviewAt: null })
    expect(f.memory.list()[0]?.reviewAt).toBeNull()
  } finally {
    f.close()
  }
})

test('升级版本 39 只从活跃记忆迁移期限，旧归档的截止时间仍表示归档时间', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-memory-migrate-'))
  let db = openDatabase(home)
  try {
    const memory = openMemory(db)
    const until = Date.now() + DAY
    const base = { source: 'user', scope: 'global' } as const
    const active = memory.consider({ ...base, text: '短期', quote: '短期', validUntil: until }).memory!
    const archived = memory.consider({ ...base, text: '已归档', quote: '已归档' }).memory!
    memory.forget(archived.id)
    db.exec('ALTER TABLE turns DROP COLUMN image; DROP INDEX turns_topic_window; DROP INDEX turns_topic_time; DROP INDEX observation_live; ALTER TABLE memories DROP COLUMN expiresAt; PRAGMA user_version=39;')
    db.close()
    db = openDatabase(home)
    const migrated = openMemory(db)
    expect(migrated.list().find((m) => m.id === active.id)?.expiresAt).toBe(until)
    expect(migrated.restore(archived.id)).toMatchObject({ status: 'active', validUntil: null, expiresAt: null })
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('写入记忆的复查天数只接受 7 到 180 的整数', () => {
  const base = { text: '我最近最关心：年后跳槽', quote: '年后跳槽', source: 'user', scope: 'global' }
  for (const reviewDays of [7, 30, 180]) expect(MemoryInput.safeParse({ ...base, reviewDays }).success).toBe(true)
  for (const reviewDays of [0, 6, 181, 7.5, '30']) expect(MemoryInput.safeParse({ ...base, reviewDays }).success).toBe(false)
  expect(MemoryInput.safeParse(base).success).toBe(true)
})
