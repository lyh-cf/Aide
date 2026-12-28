import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts, visibleArtifact } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'

const original = { title: '行程', content: '第一站到北门' }
const create = (input: object = original) => ({ name: 'create_artifact', input })
const update = (input: object) => ({ name: 'update_artifact', input })
function reply(...calls: ReturnType<typeof create>[]) {
  const delta = calls.length ? { tool_calls: calls.map(({ name, input }, index) => ({
    index, id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(input) },
  })) } : { content: '完成' }
  const choices = [{ index: 0, delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }]
  return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aide-turn-effects-'))
  function open(home: string) {
    const db = openDatabase(home)
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://model.invalid/v1', model: 'test', key: 'test' }))
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { attachments })
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { home, artifacts })
    return { db, artifacts, chat, attachments, home }
  }
  let app = open(root)
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply())
  const request = (question = '请整理行程') => ({ id: randomUUID(), question })
  const exhaustRetries = () => {
    for (let i = 0; i < 3; i++) transport.mockResolvedValueOnce(new Response('busy', {
      status: 503, headers: { 'retry-after': '0' },
    }))
  }
  const interrupt = (...calls: ReturnType<typeof create>[]) => {
    transport.mockResolvedValueOnce(reply(...calls))
    exhaustRetries()
  }
  function reopen(home = root) {
    app.db.close()
    app = open(home)
    return app
  }
  onTestFinished(async () => {
    await app.chat.shutdown(0)
    transport.mockRestore()
    if (app.db.open) app.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...app, request, transport, interrupt, exhaustRetries, reopen }
}

test.each(['Web', '备份还原'])('%s 重试在同一轮找回首次生成的版本、卡片与可见性', async mode => {
  const f = fixture()
  f.interrupt(create({ ...original, title: ' 行程 ' }))
  const first = (await f.chat.askAndWait(f.request())).turn!
  expect(first.state).toBe('interrupted')
  const artifact = f.artifacts.list()[0]!
  let app = f
  if (mode === '备份还原') {
    const snapshot = join(f.home, 'snapshot')
    const restored = join(f.home, 'restored')
    createBackup(f.db, f.home, snapshot)
    expect(restoreBackup(snapshot, restored)).toMatchObject({ artifacts: 1, missingArtifacts: [] })
    app = { ...f, ...f.reopen(restored) }
  }
  f.transport.mockResolvedValueOnce(reply(create({ ...original, kind: 'markdown', mimeType: 'text/markdown' })))
  expect(app.chat.retry(first.id)).toBe(202)
  const turn = await app.chat.waitForTurn(first.id)
  expect(turn).toMatchObject({ state: 'done', generation: 1, artifacts: first.artifacts })
  expect(app.artifacts.list()).toEqual([artifact])
  expect(visibleArtifact(app.db, artifact.id, 1)).toMatchObject({ currentVersion: 1 })
  expect(app.db.prepare('SELECT generation,occurrence,artifactId,versionId FROM turn_effect_receipts').all())
    .toEqual([{ generation: 1, occurrence: 0, artifactId: artifact.id, versionId: artifact.versions[0]!.id }])
})

test('同代两次相同创建分别记录，重试按次序复用，不跨轮合并', async () => {
  const f = fixture()
  f.interrupt(create(), create())
  const first = (await f.chat.askAndWait(f.request())).turn!
  expect(new Set(first.artifacts.map(a => a.id)).size).toBe(2)
  f.transport.mockResolvedValueOnce(reply(create(), create()))
  expect((await f.chat.retryAndWait(first.id)).turn?.artifacts).toEqual(first.artifacts)
  expect(f.artifacts.list()).toHaveLength(2)
  f.transport.mockResolvedValueOnce(reply(create()))
  const another = (await f.chat.askAndWait(f.request())).turn!
  expect(first.artifacts.map(a => a.id)).not.toContain(another.artifacts[0]!.id)
  expect(f.artifacts.list()).toHaveLength(3)
})

test('重复改稿中断后按调用次序找回 v2、v3，重试途中再次中断也从首个回执开始', async () => {
  const f = fixture()
  const { id } = f.artifacts.createText(original).artifact
  const call = update({ id, content: '第一站到东门' })
  f.interrupt(call, call)
  const first = (await f.chat.askAndWait(f.request())).turn!
  expect(first).toMatchObject({ state: 'interrupted', artifacts: [{ id, version: 3 }] })
  const previous = f.artifacts.get(id)!
  const { chat, db, artifacts } = f.reopen()
  const receipts = () => db.prepare('SELECT occurrence,versionId,generation FROM turn_effect_receipts ORDER BY occurrence').all()
  f.interrupt(call)
  const partial = (await chat.retryAndWait(first.id)).turn!
  expect(partial).toMatchObject({ state: 'interrupted', artifacts: [{ id, version: 2 }] })
  expect(receipts()).toEqual([
    { occurrence: 0, versionId: previous.versions[1]!.id, generation: 1 },
    { occurrence: 1, versionId: previous.versions[2]!.id, generation: 0 },
  ])
  f.transport.mockResolvedValueOnce(reply(call, call))
  const retried = (await chat.retryAndWait(first.id)).turn!
  expect(retried).toMatchObject({ state: 'done', generation: 2, artifacts: first.artifacts })
  const body = String(f.transport.mock.calls.at(-1)?.[1]?.body)
  expect(body).toMatch(/更新至 v2.*更新至 v3/)
  expect(receipts()).toEqual([
    { occurrence: 0, versionId: previous.versions[1]!.id, generation: 2 },
    { occurrence: 1, versionId: previous.versions[2]!.id, generation: 2 },
  ])
  expect(artifacts.get(id)).toEqual(previous)
  expect(visibleArtifact(db, id, 1)).toMatchObject({ currentVersion: 3, head: 3 })
})

test.each(['缺失', '摘要不符'])('后续版本的同题回执%s时不能越过断点恢复旧改稿', async damage => {
  const f = fixture()
  const { id } = f.artifacts.createText(original).artifact
  const call = update({ id, content: '第一站到东门' })
  f.interrupt(call, call)
  const first = (await f.chat.askAndWait(f.request())).turn!
  const previous = f.artifacts.get(id)
  const change = damage === '缺失' ? 'DELETE FROM turn_effect_receipts' : "UPDATE turn_effect_receipts SET digest='mismatch'"
  expect(f.db.prepare(change + ' WHERE occurrence=1').run().changes).toBe(1)
  f.transport.mockResolvedValueOnce(reply(call))
  expect((await f.chat.retryAndWait(first.id)).turn?.artifacts).toEqual([])
  expect(f.artifacts.get(id)).toEqual(previous)
})

test('先恢复更新再重放创建，创建回执仍返回 v1，卡片和可见版本保持 v2', async () => {
  const f = fixture()
  const revise = () => update({ id: f.artifacts.list()[0]!.id, title: '新行程', old_text: '北门', new_text: '东门' })
  f.transport.mockResolvedValueOnce(reply(create())).mockImplementationOnce(async () => reply(revise()))
  f.exhaustRetries()
  const first = (await f.chat.askAndWait(f.request())).turn!
  const previous = f.artifacts.list()
  expect(first).toMatchObject({ state: 'interrupted', artifacts: [{ title: '新行程', version: 2 }] })
  f.transport.mockResolvedValueOnce(reply(revise(), create()))
  const retried = (await f.chat.retryAndWait(first.id)).turn!
  expect(retried).toMatchObject({ state: 'done', generation: 1, artifacts: first.artifacts })
  expect(f.transport.mock.calls.at(-1)?.[1]?.body).toMatch(/更新至 v2.*已生成《行程》.*版本 v1/)
  expect(f.artifacts.list()).toEqual(previous)
  expect(visibleArtifact(f.db, previous[0]!.id, 1)).toMatchObject({ currentVersion: 2, head: 2 })
  expect(f.db.prepare('SELECT generation FROM turn_effect_receipts').pluck().all()).toEqual([1, 1])
})

test('同一问题先创建再局部改稿，多次中断仍复用两版并只保留最新卡片', async () => {
  const f = fixture()
  const revise = () => {
    const { id } = f.artifacts.list()[0]!
    return reply(update({ id, title: '新行程', old_text: '北门', new_text: '东门' }))
  }
  const generate = () => f.transport.mockResolvedValueOnce(reply(create())).mockImplementationOnce(async () => revise())
  generate()
  f.exhaustRetries()
  const first = (await f.chat.askAndWait(f.request())).turn!
  const initial = f.artifacts.list()
  expect(first.artifacts).toMatchObject([{ title: '新行程', version: 2 }])
  generate()
  f.exhaustRetries()
  expect((await f.chat.retryAndWait(first.id)).turn?.state).toBe('interrupted')
  generate()
  const retry = (await f.chat.retryAndWait(first.id)).turn!
  expect(retry).toMatchObject({ state: 'done', generation: 2, artifacts: first.artifacts })
  expect(f.artifacts.list()).toEqual(initial)
  expect(f.db.prepare('SELECT generation FROM turn_effect_receipts').pluck().all()).toEqual([2, 2])
  expect(visibleArtifact(f.db, retry.artifacts[0]!.id, 1)).toMatchObject({ currentVersion: 2 })
})

test('重试未再次读取外部资料，复用版本仍保留原有污点', async () => {
  const f = fixture()
  const { id } = f.artifacts.createText({ title: '外部资料', content: '合成材料' }).artifact
  f.transport.mockResolvedValueOnce(reply({ name: 'file_read', input: { attachment_id: id } }))
  f.interrupt(create())
  const first = (await f.chat.askAndWait(f.request())).turn!
  expect(f.db.prepare('SELECT tainted FROM turn_effect_receipts').pluck().get()).toBe(1)
  f.transport.mockResolvedValueOnce(reply(create()))
  const retry = (await f.chat.retryAndWait(first.id)).turn!
  expect(retry.artifacts).toEqual(first.artifacts)
  expect(visibleArtifact(f.db, retry.artifacts[0]!.id, 1)).toMatchObject({ tainted: 1 })
})

test('已有 v2 库补建回执，多次重开后随轮次级联清理', async () => {
  const f = fixture()
  f.db.exec('DROP TABLE turn_effect_receipts')
  const app = f.reopen()
  f.interrupt(create())
  const turn = (await app.chat.askAndWait(f.request())).turn!
  const { db } = f.reopen()
  expect(db.prepare('SELECT turnId FROM turn_effect_receipts').pluck().all()).toEqual([turn.id])
  db.prepare('DELETE FROM turns WHERE id=?').run(turn.id)
  expect(db.prepare('SELECT count(*) FROM turn_effect_receipts').pluck().get()).toBe(0)
  expect(db.pragma('foreign_key_check')).toEqual([])
})

test.each(['改题', '删除', '原件损坏', '修改摘要'])('%s 后不误用原回执', async action => {
  const f = fixture()
  f.interrupt(create())
  const first = (await f.chat.askAndWait(f.request())).turn!
  const old = f.artifacts.list()[0]!
  if (action === '删除') expect(f.artifacts.remove(old.id)).toBe(true)
  if (action === '原件损坏') writeFileSync(join(f.home, 'artifacts', old.versions[0]!.id), '第一站到南门')
  f.transport.mockResolvedValueOnce(reply(create(action === '修改摘要' ? { ...original, summary: '新版' } : original)))
  if (action === '改题') {
    expect(f.chat.edit(first.id, '新问题')).toBe(202)
    expect(f.db.prepare('SELECT count(*) FROM turn_effect_receipts').pluck().get()).toBe(0)
  } else expect(f.chat.retry(first.id)).toBe(202)
  const turn = await f.chat.waitForTurn(first.id)
  expect(turn?.artifacts).toHaveLength(1)
  expect(turn!.artifacts[0]!.id).not.toBe(old.id)
  expect(f.artifacts.list()).toHaveLength(action === '删除' ? 1 : 2)
})

test.each([{ content: '第一站到东门' }, { old_text: '北门', new_text: '东门' }])(
  '已提交修订 %j 在重开数据库后复用版本，无需再次匹配旧文', async change => {
    const f = fixture()
    const { id } = f.artifacts.createText(original).artifact
    const call = update({ id, ...change })
    f.interrupt(call)
    const first = (await f.chat.askAndWait(f.request())).turn!
    expect(first.artifacts).toMatchObject([{ id, version: 2 }])
    const previous = f.artifacts.get(id)
    const { chat, db, artifacts } = f.reopen()
    f.transport.mockResolvedValueOnce(reply(call))
    const retried = (await chat.retryAndWait(first.id)).turn!
    expect(retried).toMatchObject({ state: 'done', artifacts: first.artifacts })
    expect(artifacts.get(id)).toEqual(previous)
    expect(visibleArtifact(db, id, 1)).toMatchObject({ currentVersion: 2, head: 2 })
    expect(f.transport.mock.calls.at(-1)?.[1]?.body).toContain('更新至 v2')
  },
)

test('旧回执不能覆盖用户后续修订或冒充当前版本', async () => {
  const f = fixture()
  const { id } = f.artifacts.createText(original).artifact
  const call = update({ id, content: '东门' })
  f.interrupt(call)
  const first = (await f.chat.askAndWait(f.request())).turn!
  f.artifacts.updateText({ id, content: '南门' })
  f.transport.mockResolvedValueOnce(reply(call))
  const retried = (await f.chat.retryAndWait(first.id)).turn!
  expect(retried.artifacts).toEqual([])
  expect(f.artifacts.current(id)).toMatchObject({ content: '南门', currentVersion: 3 })
})

test('只重试最后一次改稿时，同题已有回执的前置版本仍可见', async () => {
  const f = fixture()
  const { id } = f.artifacts.createText(original).artifact
  const final = update({ id, old_text: '东门', new_text: '南门' })
  f.interrupt(update({ id, content: '第一站到东门' }), final)
  const first = (await f.chat.askAndWait(f.request())).turn!
  expect(first.artifacts).toMatchObject([{ id, version: 3 }])
  const previous = f.artifacts.get(id)
  f.transport.mockResolvedValueOnce(reply(final))
  const retried = (await f.chat.retryAndWait(first.id)).turn!
  expect(retried.artifacts).toEqual(first.artifacts)
  expect(f.artifacts.get(id)).toEqual(previous)
  expect(visibleArtifact(f.db, id, 1)).toMatchObject({ currentVersion: 3 })
})

test.each(['INSERT ON turn_effect_receipts', 'UPDATE OF artifacts ON turns'])('前台写入失败时产物、卡片和版本文件一起回滚 %s', async command => {
  const f = fixture()
  f.db.exec('CREATE TRIGGER skip_write BEFORE ' + command + ' BEGIN SELECT RAISE(IGNORE); END')
  f.transport.mockResolvedValueOnce(reply(create()))
  expect((await f.chat.askAndWait(f.request())).turn?.artifacts).toEqual([])
  expect(f.artifacts.list()).toEqual([])
  expect(readdirSync(join(f.home, 'artifacts'))).toEqual([])
})

test('IM 工具已落库、下一次请求未完成就重启，只交付原产物一次', async () => {
  const f = fixture()
  writeFileSync(join(f.home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'test-bot', allowedChatIds: ['owner'] },
  }))
  const sent: string[] = []
  const connect = ({ db, chat, attachments, artifacts }: ReturnType<typeof f.reopen>) =>
    openChannels(db, f.home, chat, {
      attachments, artifacts, fetchImpl: async (url, init) => {
        if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 1, username: 'test' } })
        if (String(url).endsWith('/getUpdates')) return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
        sent.push(String(url).split('/').at(-1)!)
        return Response.json({ ok: true, result: { message_id: sent.length } })
      },
    })
  const before = connect(f)
  let release!: (response: Response) => void
  const blocked = new Promise<Response>(resolve => { release = resolve })
  f.transport.mockResolvedValueOnce(reply(create())).mockReturnValueOnce(blocked).mockResolvedValueOnce(reply(create()))
  before.enqueueInbound('telegram', {
    externalMessageId: 'sample', senderId: 'owner', chatId: 'owner', payload: { text: '整理', media: [] },
  })
  await expect.poll(() => f.transport.mock.calls.length).toBe(2)
  const [first] = f.chat.timeline()
  expect(first?.artifacts).toHaveLength(1)
  const restored = f.reopen()
  await before.shutdown(0)
  const after = connect(restored)
  try {
    await after.startup()
    await after.waitForIdle()
    expect(restored.chat.timeline()).toMatchObject([{ id: first!.id, generation: 1, state: 'done', artifacts: first!.artifacts }])
    expect(restored.artifacts.list()).toHaveLength(1)
    expect(sent.filter(method => method === 'sendDocument')).toHaveLength(1)
  } finally {
    await after.shutdown(0)
    release(reply())
  }
})
