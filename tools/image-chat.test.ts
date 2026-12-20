import { expect, test } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import type { Picture } from '../apps/server/src/modules/attachments/index.js'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-image-retry-'))
  const db = openDatabase(home)
  const recipient = { model: 'local', base: 'http://127.0.0.1:1/v1' }
  const set = (model: string) => writeFileSync(join(home, 'model.secret'), JSON.stringify({ ...recipient, model, key: 'test-only' }))
  set('local')
  const pending: { signal: AbortSignal; complete: (value: Picture | string) => void }[] = []
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, undefined, {
    picture: (_id, _mode, signal) => new Promise((complete) => { pending.push({ signal, complete }) }),
  })
  const input = { id: randomUUID(), question: '看一下', image: { id: randomUUID(), mode: 'text' as const, ...recipient } }
  return { input, chat, db, pending, set, close() { db.close(); rmSync(home, { recursive: true, force: true }) } }
}

test('识字停止后立即重试，第一次迟到的清理不能覆盖第二次停止', async () => {
  const app = fixture()
  try {
    const { chat, input, pending } = app
    expect(chat.ask(input)).toBe(202)
    expect(chat.stop(input.id)).toBe(202)
    expect(chat.retry(input.id)).toBe(202)
    pending[0]!.complete('旧结果')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.stop(input.id)).toBe(202)
    expect(pending.map((item) => item.signal.aborted)).toEqual([true, true])
    pending[1]!.complete('迟到结果')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.get(input.id)).toMatchObject({ state: 'interrupted', stopped: true, answer: '' })
  } finally {
    app.close()
  }
})

test('页面仍显示原模型时，切换接收方后拒绝附图请求和重试', async () => {
  const app = fixture()
  try {
    const { chat, input } = app
    app.set('changed')
    expect(chat.ask(input)).toBe(412)
    expect(app.pending).toHaveLength(0)
    app.set('local')
    expect(chat.ask(input)).toBe(202)
    app.set('changed')
    app.pending[0]!.complete({ mode: 'text', text: '合成文字', truncated: false })
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.get(input.id)?.state).toBe('interrupted')
    expect(chat.retry(input.id)).toBe(412)
    expect(app.pending).toHaveLength(1)
  } finally {
    app.close()
  }
})

test('重试时原件已删除，保留停止前的片段', async () => {
  const app = fixture()
  try {
    const { chat, input } = app
    app.db.prepare("INSERT INTO turns(id,question,answer,image,state) VALUES(?,?,?,?,'interrupted')")
      .run(input.id, input.question, '保留已读到的部分', JSON.stringify(input.image))
    expect(chat.retry(input.id)).toBe(202)
    app.pending[0]!.complete('图片已删除')
    await new Promise((resolve) => setImmediate(resolve))
    expect(chat.get(input.id)).toMatchObject({ state: 'interrupted', answer: '保留已读到的部分' })
  } finally {
    app.close()
  }
})
