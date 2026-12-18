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

test('写入记忆的复查天数只接受 7 到 180 的整数', () => {
  const base = { text: '我最近最关心：年后跳槽', quote: '年后跳槽', source: 'user', scope: 'global' }
  for (const reviewDays of [7, 30, 180]) expect(MemoryInput.safeParse({ ...base, reviewDays }).success).toBe(true)
  for (const reviewDays of [0, 6, 181, 7.5, '30']) expect(MemoryInput.safeParse({ ...base, reviewDays }).success).toBe(false)
  expect(MemoryInput.safeParse(base).success).toBe(true)
})
