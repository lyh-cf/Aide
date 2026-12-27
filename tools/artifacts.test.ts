import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChat, recentContext } from '../apps/server/src/modules/chat/index.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { openWorkTools } from '../apps/server/src/modules/chat/tools.js'
import { openActionTools } from '../apps/server/src/modules/chat/action-tools.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { beginArtifactAttempt } from '../apps/server/src/modules/chat/artifact-attempt.js'
import { guardTools } from '../apps/server/src/modules/chat/tool-guardrails.js'
import { artifactRoutes } from '../apps/server/src/routes/artifacts.js'
import { deliverTelegramContent } from '../apps/server/src/modules/channels/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openSandbox } from '../apps/server/src/modules/sandbox/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

function artifactSession() {
  const home = mkdtempSync(join(tmpdir(), 'aide-living-artifact-'))
  const db = openDatabase(home)
  onTestFinished(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const attachments = openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { attachments })
  const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { artifacts })
  const work = openWorkTools(runtime, openResponder(runtime))
  const { chatTools } = openActionTools(runtime, work)
  const turn = (topic = 1, privateTurn = false) => {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,answer,state,topic,memoryDisabled) VALUES(?,'整理','完成','done',?,?)")
      .run(id, topic, Number(privateTurn))
    return id
  }
  const call = (origin: string, name: string, args: Record<string, unknown>, attempt?: ReturnType<typeof beginArtifactAttempt>) => {
    const tools = attempt ? work(1, [], { attempt, turnId: origin }) : chatTools(() => 204, origin, false)
    return tools.find(tool => tool.name === name)!.execute(args, new AbortController().signal)
  }
  return { home, db, attachments, artifacts, turn, call, work }
}

test('产物回放合并版本、主记录和轮次引用，归档后可按标题与摘要找回，删除后移除指针', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  const first = turn()
  const second = turn()
  const { artifact: { id } } = artifacts.createText({ turnId: first, title: '出行', content: '草案' })
  const { ref } = artifacts.updateText({ id, turnId: second, title: '海岸路线', summary: '码头集合', content: '修订' })!
  db.exec("UPDATE turns SET artifacts='[]'")
  db.prepare('UPDATE artifact_versions SET turnId=NULL WHERE artifactId=? AND version=1').run(id)
  db.prepare("UPDATE turns SET artifacts=? WHERE id=?").run(JSON.stringify([ref, ref]), turn())
  const answers = () => recentContext(db, 1).filter(m => m.role === 'assistant').map(m => m.content)
  expect(answers()).toHaveLength(3)
  for (const answer of answers()) {
    expect(answer.split('artifact_id=' + id)).toHaveLength(2)
    expect(answer).toContain('海岸路线')
    expect(answer).toMatch(/v2.*file_read.*update_artifact/)
  }
  db.exec("UPDATE turns SET compacted=1; INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','其他',0,0)")
  const other = artifacts.createText({ turnId: turn(2), title: '海岸路线二', content: '另一版' }).artifact.id
  const hidden = artifacts.createText({ turnId: turn(1, true), title: '海岸路线三', content: '无痕' }).artifact.id
  const privateRef = artifacts.createText({ title: '海岸路线四', content: '无痕关联' }).ref
  const standalone = artifacts.createText({ title: '海岸路线五', content: '独立产物' }).ref
  db.prepare('UPDATE turns SET artifacts=? WHERE id=?').run(JSON.stringify([privateRef]), turn(1, true))
  const origin = turn()
  const future = artifacts.createText({ turnId: turn(), title: '海岸路线六', content: '后续轮次' }).ref
  const search = (query: string, scope = 'topic') => call(origin, 'session_search', { query, scope })
  expect(await search('码头集合')).toContain('artifact_id=' + id)
  expect(await search('海岸路线')).not.toContain(other)
  const all = await search('海岸路线', 'all')
  expect(all).toContain('[产物] 海岸路线 (artifact_id=' + id + ', v2)')
  expect(all).toContain(other)
  expect(all).not.toContain(hidden)
  expect(all).not.toContain(privateRef.id)
  expect(all).not.toContain(future.id)
  expect(all).toContain(standalone.id)
  artifacts.remove(id)
  db.prepare('UPDATE turns SET artifacts=? WHERE id=?').run(JSON.stringify([ref]), second)
  expect(answers().join('')).not.toContain(id)
  expect(await search('码头集合')).not.toContain(id)
})

test('产物回放与直接读写统一隔离跨话题无痕来源，后台不能凭编号访问无痕产物', async () => {
  const { db, artifacts, turn, call, work } = artifactSession()
  db.exec("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','其他',0,0)")
  const hidden = turn(2, true)
  const { id } = artifacts.createText({ turnId: hidden, title: '私有行程', content: '不可透露' }).artifact
  const local = artifacts.createText({ turnId: turn(1, true), title: '本地行程', content: '同话题私有' }).artifact
  const unbound = artifacts.createText({ title: '私有卡片', content: '不可透露' }).ref
  db.prepare('UPDATE turns SET artifacts=? WHERE id=?').run(JSON.stringify([unbound]), turn(2, true))
  const origin = turn()
  const bg = work(1, [], { turnId: randomUUID(), delegationId: randomUUID(), attempt: beginArtifactAttempt(artifacts) })
  const signal = new AbortController().signal
  const backgroundRead = bg.find(t => t.name === 'file_read')!
  const backgroundUpdate = bg.find(t => t.name === 'update_artifact')!
  for (const target of [id, unbound.id]) {
    for (const attachment_id of [target, 'artifact:' + target]) {
      expect(await call(origin, 'file_read', { attachment_id })).not.toContain('不可透露')
      expect(await backgroundRead.execute({ attachment_id }, signal)).not.toContain('不可透露')
    }
    for (const change of [{ content: '覆盖' }, { old_text: '不可', new_text: '允许' }]) {
      const patch = { id: target, ...change }
      expect(await backgroundUpdate.acceptsDelivery!(patch)).toBe(false)
      await expect(backgroundUpdate.execute(patch, signal)).rejects.toThrow()
      await expect(call(origin, 'update_artifact', patch)).rejects.toThrow()
    }
    expect(artifacts.current(target)?.currentVersion).toBe(1)
  }
  expect(await backgroundRead.execute({ attachment_id: local.id }, signal)).not.toContain('同话题私有')
  expect(await call(origin, 'file_read', { attachment_id: local.id })).toContain('同话题私有')
  expect(recentContext(db, 1).map(m => m.content).join('')).not.toContain('私有行程')
})

test('产物回放、搜索和读取一致停在历史截止版本，不得覆盖将来版本或凭编号打开后来产物', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  const first = turn()
  const { id } = artifacts.createText({ title: '旧标题', content: '旧正文', turnId: first }).artifact
  const cutoff = turn()
  const future = turn()
  artifacts.updateText({ id, title: '新标题', content: '新正文', turnId: future })
  const later = artifacts.createText({ title: '后来产物', content: '未来正文', turnId: future }).artifact
  db.exec("UPDATE turns SET artifacts='[]'")
  const history = recentContext(db, 1, cutoff).map(m => m.content).join('')
  expect(history).toContain('旧标题 (artifact_id=' + id + ', v1')
  expect(history).not.toMatch(/新标题|后来产物/)
  expect(await call(cutoff, 'file_read', { attachment_id: id })).toContain('旧正文')
  expect(await call(cutoff, 'file_read', { attachment_id: later.id })).not.toContain('未来正文')
  expect(await call(cutoff, 'session_search', { query: '旧标题' })).toContain(id)
  expect(await call(cutoff, 'session_search', { query: '新标题' })).not.toContain(id)
  for (const target of [later.id, id])
    await expect(call(cutoff, 'update_artifact', { id: target, content: '不应写入' })).rejects.toThrow()
  expect(artifacts.current(id)).toMatchObject({ currentVersion: 2, content: '新正文' })
  expect(await call(turn(), 'file_read', { attachment_id: id })).toContain('新正文')
})

test('产物回放始终追加可信版本信息，助手原文已有裸编号或旧版本也不能屏蔽新指针', () => {
  const { db, artifacts, turn } = artifactSession()
  const first = turn()
  const { id } = artifacts.createText({ title: '初稿', content: '初版', turnId: first }).artifact
  db.prepare('UPDATE turns SET answer=? WHERE id=?').run('初稿 artifact_id=' + id + ', v1', first)
  artifacts.updateText({ id, title: '终稿', content: '第二版', turnId: turn() })
  const refreshed = recentContext(db, 1)[1]!.content
  expect(refreshed).toContain('终稿 (artifact_id=' + id + ', v2')
  db.prepare('UPDATE turns SET answer=? WHERE id=?').run(refreshed, first)
  expect(recentContext(db, 1)[1]!.content).toBe(refreshed)
})

test('产物回放按轮次顺序隔离工作台独立创建和改稿，下一轮可见', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  const original = artifacts.createText({ title: '起草', content: '早期版本', turnId: turn() }).artifact
  const cutoff = turn()
  artifacts.updateText({ id: original.id, title: '独立改稿', content: '来自工作台的新版本' })
  const separate = artifacts.createText({ title: '独立新稿', content: '来自工作台的新稿' }).artifact
  expect(recentContext(db, 1, cutoff)[1]?.content).toContain('起草 (artifact_id=' + original.id + ', v1')
  expect(await call(cutoff, 'file_read', { attachment_id: original.id })).toContain('早期版本')
  expect(await call(cutoff, 'file_read', { attachment_id: separate.id })).not.toContain('来自工作台')
  expect(await call(cutoff, 'session_search', { query: '独立' })).not.toContain('artifact_id=')
  await expect(call(cutoff, 'update_artifact', { id: original.id, content: '错误覆盖' })).rejects.toThrow()
  const later = turn()
  const hits = await call(later, 'session_search', { query: '独立' })
  for (const { id } of [original, separate]) {
    expect(hits).toContain(id)
    expect(await call(later, 'file_read', { attachment_id: id })).toContain('来自工作台')
  }
})

test('产物回放与读取识别只保留轮次卡片的修订来源，跨话题不泄漏无痕标题', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  const { id } = artifacts.createText({ title: '公开标题', content: '公开稿', turnId: turn() }).artifact
  db.exec("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','其他',0,0)")
  const privateSource = turn(2, true)
  artifacts.updateText({ id, title: '私有改名', content: '私有改稿', turnId: privateSource })
  db.prepare('UPDATE artifact_versions SET turnId=NULL WHERE artifactId=? AND version=2').run(id)
  const origin = turn()
  expect(recentContext(db, 1, origin)[1]?.content).toContain('公开标题 (artifact_id=' + id + ', v1')
  expect(await call(origin, 'file_read', { attachment_id: id })).toContain('公开稿')
  expect(await call(origin, 'session_search', { query: '私有改名' })).not.toContain(id)
})

test.each(['编辑', '删除'])('产物回放在%s无痕消息后仍隔离只靠原卡片关联的旧版', async action => {
  const { db, artifacts, turn, call } = artifactSession()
  db.exec("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','其他',0,0)")
  const source = turn(2, true)
  const ref = artifacts.createText({ title: '无痕提纲', content: '不应解封的原文' }).ref
  db.prepare('UPDATE turns SET artifacts=? WHERE id=?').run(JSON.stringify([ref]), source)
  const origin = turn()
  const read = () => call(origin, 'file_read', { attachment_id: ref.id })
  expect(await read()).not.toContain('不应解封')
  if (action === '删除') db.prepare('DELETE FROM turns WHERE id=?').run(source)
  else {
    db.prepare("UPDATE turns SET artifacts='[]',question='新问题' WHERE id=?").run(source)
    db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,1)').run(source)
  }
  expect(await read()).not.toContain('不应解封')
  expect(await call(origin, 'session_search', { query: '无痕提纲' })).not.toContain(ref.id)
})

test('产物回放排除旧轮次代次的创建和修订，同一编号的新代次仍能正常关联', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  const earlier = artifacts.createText({ title: '有效标题', content: '早先正文', turnId: turn() }).artifact
  const replaced = turn()
  const old = artifacts.createText({ title: '作废标题', content: '丢弃的旧稿', turnId: replaced }).artifact
  artifacts.updateText({ id: earlier.id, title: '作废修订', content: '旧修订', turnId: replaced })
  db.prepare("UPDATE turns SET artifacts='[]',question='另一件事' WHERE id=?").run(replaced)
  db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,1)').run(replaced)
  const fresh = artifacts.createText({ title: '新代次', content: '新问题', turnId: replaced }).artifact
  const answers = recentContext(db, 1).filter(m => m.role === 'assistant').map(m => m.content)
  expect(answers[0]).toContain('有效标题')
  expect(answers[1]).toContain(fresh.id)
  expect(answers.join('')).not.toContain('作废')
  expect(answers[1]).not.toContain(earlier.id)
  const origin = turn()
  expect(await call(origin, 'session_search', { query: '作废' })).not.toContain('artifact_id=')
  expect(await call(origin, 'file_read', { attachment_id: old.id })).not.toContain('丢弃的旧稿')
})

test('产物回放旧库两次升级只从对应版本卡片还原标题，缺失的早期标题不借用未来版本', () => {
  const { home, db, artifacts, turn } = artifactSession()
  const first = turn()
  db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,2)').run(first)
  const id = artifacts.createText({ title: '可追溯的原标题', content: '初稿', turnId: first }).artifact.id
  const unknown = turn()
  const other = artifacts.createText({ title: '已丢失卡片', content: '另一份初稿', turnId: unknown }).artifact.id
  db.prepare("UPDATE turns SET artifacts='[]' WHERE id=?").run(unknown)
  const cutoff = turn()
  const last = turn()
  for (const target of [id, other]) artifacts.updateText({ id: target, title: '未来标题', content: '修订稿', turnId: last })
  for (const column of ['title', 'turnGeneration', 'priorTurnRowid'])
    db.exec('ALTER TABLE artifact_versions DROP COLUMN ' + column)
  for (let i = 0; i < 2; i++) {
    const upgraded = openDatabase(home)
    try {
      const text = recentContext(upgraded, 1, cutoff).map(m => m.content).join('')
      expect(text).toContain('可追溯的原标题 (artifact_id=' + id + ', v1')
      expect(text).toContain('历史产物 (artifact_id=' + other + ', v1')
      expect(text).not.toContain('未来标题')
      expect(recentContext(upgraded, 1).at(-1)!.content).toContain('未来标题')
    } finally {
      upgraded.close()
    }
  }
})

test('产物文件的原件编号也不能绕开历史截止位置、旧代次和无痕来源', async () => {
  const { home, db, artifacts, attachments, turn } = artifactSession()
  const cutoff = turn()
  const source = join(home, 'secret-note.md')
  writeFileSync(source, '原件私密内容')
  const file = (await attachments.saveFromPath(source, 'secret-note.md'))!
  const original = turn(1, true)
  const delegationId = randomUUID()
  const { id } = artifacts.registerAttachment({ attachmentId: file.id, turnId: original, delegationId })!.artifact
  const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    attachments, artifacts,
  })
  const work = openWorkTools(runtime, openResponder(runtime))
  function read(context: Parameters<typeof work>[2], attachment_id = file.id) {
    return work(1, [], context).find(t => t.name === 'file_read')!.execute({ attachment_id }, new AbortController().signal)
  }
  const turnId = turn()
  expect(await read({ turnId })).toContain('原件私密内容')
  for (const attachment of [id, file.id]) {
    expect(await read({ turnId, cutoffTurnId: cutoff }, attachment)).not.toContain('原件私密内容')
    expect(await read({ delegationId }, attachment)).not.toContain('原件私密内容')
  }
  db.prepare("UPDATE turns SET artifacts='[]',question='编辑' WHERE id=?").run(original)
  db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,1)').run(original)
  expect(await read({ turnId })).not.toContain('原件私密内容')
})

test('产物回放检索将原文和产物合并后再截断，优先当前话题', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  db.exec("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','其他',0,0)")
  const first = turn()
  db.prepare("UPDATE turns SET answer='橙色火车' WHERE id=?").run(first)
  const local = artifacts.createText({ title: '橙色火车', content: '本地', turnId: turn() }).artifact
  const other = artifacts.createText({ title: '橙色火车', content: '外部', turnId: turn(2) }).artifact
  const origin = turn()
  const result = String(await call(origin, 'session_search', { query: '橙色火车', limit: 2 }))
  expect(result).toContain(local.id)
  expect(result).toContain('turn_id=' + first)
  expect(result).not.toContain(other.id)
  const single = String(await call(origin, 'session_search', { query: '橙色火车', limit: 1 }))
  expect(single.match(/(?:artifact_id|turn_id)=[a-f0-9-]{36}/g)).toHaveLength(1)
  expect(single).not.toContain(other.id)
})

test('产物回放检索只继承实际返回的产物污点', async () => {
  const { db, artifacts, turn, call } = artifactSession()
  const clean = artifacts.createText({ title: '自写提纲', content: '自写', turnId: turn() }).artifact
  const source = turn()
  db.prepare('UPDATE turns SET history_tainted=1 WHERE id=?').run(source)
  const tainted = artifacts.createText({ title: '网页提纲', content: '摘录', turnId: source }).artifact
  const origin = turn()
  const status = () => db.prepare('SELECT tainted FROM turns WHERE id=?').pluck().get(origin)
  expect(await call(origin, 'session_search', { query: clean.title })).toContain(clean.id)
  expect(status()).toBe(0)
  expect(await call(origin, 'session_search', { query: tainted.title })).toContain(tainted.id)
  expect(status()).toBe(1)
})

test('产物纠错提示给出可用的查找、分页与逐字修订步骤，不透露不可见内容', async () => {
  const { artifacts, turn, call, work } = artifactSession()
  const { id } = artifacts.createText({ title: '计划', content: '第一段 旧值\n第二段 旧值', turnId: turn() }).artifact
  const origin = turn()
  const missing = randomUUID()
  await expect(call(origin, 'update_artifact', { id: missing, content: '修订' })).rejects
    .toThrow(/找不到该 artifact_id.*session_search.*file_read/)
  const unavailable = await call(origin, 'file_read', { attachment_id: 'artifact:' + missing })
  expect(unavailable).toMatch(/未找到该文件.*artifact_id/)
  expect(unavailable).not.toMatch(/list_artifacts|list_library/)
  const background = work(1, [], { delegationId: randomUUID() }).find(tool => tool.name === 'file_read')!
  const hint = await background.execute({ attachment_id: missing }, new AbortController().signal)
  expect(hint).toMatch(/生成回执.*artifact_id/)
  expect(hint).not.toContain('session_search')
  for (const args of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 12001 }])
    await expect(call(origin, 'file_read', { attachment_id: id, ...args })).rejects.toThrow(/file_read 参数无效.*offset.*0.*limit.*12000/)
  expect(await call(origin, 'file_read', { attachment_id: id, offset: 80 })).toMatch(/已到正文末尾.*offset=0/)
  for (const old_text of ['旧值', '找不到的原文']) {
    await expect(call(origin, 'update_artifact', { id, old_text, new_text: '新值' })).rejects
      .toThrow(/old_text.*唯一匹配.*file_read.*attachment_id.*上下文/)
  }
  expect(artifacts.current(id)?.currentVersion).toBe(1)
  expect(await call(origin, 'update_artifact', { id, old_text: '第二段 旧值', new_text: '第二段 新值' })).toContain('v2')
})

test('产物文件分页读取最新版本，局部修订逐字保留锚点，拒绝重复、重叠和缺失匹配', async () => {
  const { artifacts, turn, call } = artifactSession()
  const content = '# 行程\r\n  旧值\r\n\r\n[来源](https://example.invalid/a)  \n🙂aaa'
  const { artifact: { id } } = artifacts.createText({ turnId: turn(), title: '行程', content })
  const origin = turn()
  const read = (attachment_id: string, offset = 0, limit = 8000) => call(origin, 'file_read', { attachment_id, offset, limit })
  const update = (args: Record<string, unknown>) => call(origin, 'update_artifact', { id, ...args })
  expect(await read(id, 0, 4)).toContain('offset=4')
  expect(await read('artifact:' + id, 4, 8)).toContain(content.slice(4, 12))
  for (const old_text of ['a', 'aa', '不存在', ''])
    await expect(update({ old_text, new_text: '错误' })).rejects.toThrow()
  await expect(update({ old_text: '旧值' })).rejects.toThrow()
  expect(artifacts.get(id)?.currentVersion).toBe(1)
  const replacement = '$&$1🙂'
  await update({ old_text: '旧值', new_text: replacement })
  const latest = content.replace('旧值', () => replacement)
  expect(artifacts.get(id)?.versions.map(v => v.content)).toEqual([content, latest])
  expect(await read(id)).toContain(latest)
  await update({ old_text: replacement, new_text: '' })
  expect(await read(id)).toContain(content.replace('旧值', ''))
  await update({ content: '完整替换' })
  expect(await read('artifact:' + id)).toContain('完整替换')
})

test('产物文件修订在预检和执行阶段均拒绝混用完整正文与局部参数', async () => {
  const { artifacts, work } = artifactSession()
  const { id } = artifacts.createText({ title: '正文', content: '保留原文' }).artifact
  const update = work().find(t => t.name === 'update_artifact')!
  for (const extra of [{ old_text: '原文' }, { new_text: '新稿' }, { old_text: '原文', new_text: '新稿' }]) {
    const mixed = { id, content: '错写', ...extra }
    expect(await update.acceptsDelivery!(mixed)).toBe(false)
    await expect(update.execute(mixed, new AbortController().signal)).rejects.toThrow(/参数无效/)
  }
  expect(artifacts.current(id)).toMatchObject({ currentVersion: 1, content: '保留原文' })
})

test('产物文件拒绝有损解码，草稿和已发布版本均不可局部改写非 UTF-8 文件', async () => {
  const { artifacts, attachments, home, turn, call } = artifactSession()
  const source = join(home, 'latin.csv')
  writeFileSync(source, Buffer.from('café,10\r\n', 'latin1'))
  const file = (await attachments.saveFromPath(source, 'latin.csv'))!
  const attempt = beginArtifactAttempt(artifacts)
  const origin = turn()
  const id = attempt.registerAttachment({ attachmentId: file.id, turnId: origin }).artifact.id
  for (const draft of [attempt, undefined]) {
    const result = await call(origin, 'file_read', { attachment_id: id }, draft)
    expect(result).toContain('UTF-8')
    expect(result).not.toContain('�')
    await expect(call(origin, 'update_artifact', { id, old_text: '10', new_text: '20' }, draft)).rejects.toThrow(/UTF-8/)
    draft?.publish()
  }
  expect(artifacts.get(id)?.versions.map(v => v.content)).toEqual([null])
  expect(artifacts.list()[0]?.summary).not.toContain('�')
})

test('产物草稿可在发布前读取和修订 UTF-8 CSV，保留 BOM 与换行并复核版本和原件', async () => {
  const { artifacts, attachments, home, turn, call } = artifactSession()
  const source = join(home, 'report.csv')
  const text = '\uFEFF价格,10\r\n'
  writeFileSync(source, text)
  const file = (await attachments.saveFromPath(source, 'report.csv'))!
  const origin = turn()
  const attempt = beginArtifactAttempt(artifacts)
  const id = attempt.registerAttachment({ attachmentId: file.id, turnId: origin }).artifact.id
  expect(await call(origin, 'file_read', { attachment_id: 'artifact:' + id }, attempt)).toContain(text)
  expect(await call(origin, 'file_read', { attachment_id: id })).not.toContain(text)
  await call(origin, 'update_artifact', { id, old_text: '10', new_text: '20' }, attempt)
  expect(await call(origin, 'file_read', { attachment_id: id }, attempt)).toContain(text.replace('10', '20'))
  expect(attempt.publish()).toMatchObject([{ id, version: 2 }])
  expect(artifacts.get(id)?.versions.map(v => v.content)).toEqual([text, text.replace('10', '20')])
  const competing = beginArtifactAttempt(artifacts)
  await call(origin, 'update_artifact', { id, content: '排队中的修改' }, competing)
  artifacts.updateText({ id, content: '其他修订' })
  expect(() => competing.publish()).toThrow('重新读取')
  competing.discard()
  const path = attachments.verifiedPath(file.id)!.path
  for (const change of [() => writeFileSync(path, text.replace('10', '91')), () => rmSync(path)]) {
    change()
    const next = beginArtifactAttempt(artifacts)
    await expect(call(origin, 'update_artifact', { id, content: '无法发布' }, next)).rejects.toThrow()
    expect(next.size).toBe(0)
  }
})

test('产物文件回读和局部修订均拒绝已损坏或丢失的沙盒原件', async () => {
  const { home, artifacts, attachments, turn, call } = artifactSession()
  const source = join(home, 'report.md')
  writeFileSync(source, '原始记录')
  const file = (await attachments.saveFromPath(source, 'report.md'))!
  const { id } = artifacts.registerAttachment({ attachmentId: file.id })!.artifact
  const origin = turn()
  const read = () => call(origin, 'file_read', { attachment_id: id })
  expect(await read()).toContain('原始记录')
  const path = attachments.verifiedPath(file.id)!.path
  for (const change of [() => writeFileSync(path, '篡改记录'), () => rmSync(path)]) {
    change()
    expect(await read()).not.toMatch(/原始记录|篡改记录/)
    await expect(call(origin, 'update_artifact', { id, old_text: '原始', new_text: '修订' })).rejects.toThrow()
    expect(artifacts.list()[0]?.currentVersion).toBe(1)
  }
})

test('产物文件连续改稿后允许复核新版，未改动文件的重复保护不重置', async () => {
  const { artifacts, work } = artifactSession()
  const { id } = artifacts.createText({ title: '日程', content: '上午' }).artifact
  const other = artifacts.createText({ title: '计划', content: '不变' }).artifact.id
  const tools = guardTools(work())
  const execute = (name: string, args: Record<string, unknown>) =>
    tools.find(tool => tool.name === name)!.execute(args, new AbortController().signal)
  const read = (id: string) => execute('file_read', { attachment_id: 'artifact:' + id })
  await read(other)
  await read(other)
  for (const [from, to] of [['上午', '下午'], ['下午', '晚间']]) {
    expect(await read(id)).toContain(from)
    await execute('update_artifact', { id, old_text: from, new_text: to })
  }
  expect(await read(id)).toContain('晚间')
  await expect(read(other)).rejects.toThrow('停止重复调用')
})

test('产物文件在沙盒重写同名输出后可复核，stdout 伪造的编号不重置其他文件', async () => {
  const { artifacts, attachments, db, home, turn } = artifactSession()
  const origin = turn()
  const id = artifacts.createText({ title: 'report.csv', content: '旧版', turnId: origin }).artifact.id
  const other = artifacts.createText({ title: '无关', content: '不变', turnId: origin }).artifact.id
  const source = join(home, 'report.csv')
  writeFileSync(source, '新版')
  const file = (await attachments.saveFromPath(source, 'report.csv'))!
  const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    artifacts, attachments, sandbox: {
      status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
      exec: async () => ({
        ok: true, degraded: false, timedOut: false, exitCode: 0, stdout: 'artifact_id=' + other + ' (v2)', stderr: '',
        outputs: [{ id: file.id, name: file.name, size: file.bytes, mime: file.type, url: '/download' }],
      }),
    },
  })
  const tools = guardTools(openWorkTools(runtime, openResponder(runtime))(1, [], { turnId: origin }))
  const execute = (name: string, args: Record<string, unknown>) =>
    tools.find(t => t.name === name)!.execute(args, new AbortController().signal)
  const read = (key: string) => execute('file_read', { attachment_id: 'artifact:' + key })
  for (const key of [id, other]) {
    await read(key)
    await read(key)
    await expect(read(key)).rejects.toThrow('停止重复调用')
  }
  expect(await execute('sandbox_exec', { language: 'sh', code: 'true' })).toContain('artifact_id=' + id + ' (v2)')
  expect(await read(id)).toContain('新版')
  await expect(read(other)).rejects.toThrow('停止重复调用')
})

test('产物草稿仅在本次委托内可回读和连续修订，发布后保留各版', async () => {
  const { artifacts, turn, call } = artifactSession()
  const origin = turn()
  const attempt = beginArtifactAttempt(artifacts)
  const id = attempt.createText({ title: '方案', content: 'A B C' }).artifact.id
  await call(origin, 'update_artifact', { id, old_text: 'B', new_text: 'D' }, attempt)
  expect(await call(origin, 'file_read', { attachment_id: id }, attempt)).toContain('A D C')
  expect(artifacts.has(id)).toBe(false)
  await call(origin, 'update_artifact', { id, old_text: 'D', new_text: 'E' }, attempt)
  attempt.publish()
  expect(artifacts.get(id)?.versions.map(v => v.content)).toEqual(['A B C', 'A D C', 'A E C'])
})

test('产物 SVG 原件在 Telegram 按文档发送，支持的栅格图仍按照片发送', async () => {
  const { artifacts: artifactService } = artifactSession()
  const send = vi.fn<typeof fetch>(async () => Response.json({ ok: true, result: { message_id: 1 } }))
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'
  const artifacts = ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'].map(mimeType =>
    artifactService.createText({ title: '图表', content: svg, mimeType }).ref)
  await deliverTelegramContent({
    apiBase: 'https://telegram.invalid', chatId: 'owner', botToken: 'fixture', text: '图表', artifacts, artifactService, fetchImpl: send,
  })
  const uploads = send.mock.calls.filter(([, init]) => init?.body instanceof FormData)
  expect(uploads.map(([url]) => String(url).split('/').at(-1))).toEqual([
    'sendDocument', 'sendPhoto', 'sendPhoto', 'sendPhoto', 'sendPhoto',
  ])
  const file = (uploads[0]![1]!.body as FormData).get('document') as File
  expect(file.type).toBe('image/svg+xml')
  expect(await file.text()).toBe(svg)
})

test('产物 SVG 上传保留文档指针，兼容旧客户端图片字段且不走视觉解码', async () => {
  const { home, attachments, db } = artifactSession()
  const path = join(home, 'chart.svg')
  writeFileSync(path, '<svg><text>周报折线</text></svg>')
  const file = (await attachments.saveFromPath(path, 'chart.svg'))!
  const picture = vi.fn(async () => '不应调用')
  const prompts: string[] = []
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://example.invalid/v1', model: 'sample', key: 'test' }))
  const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    prompts.push(String(init?.body))
    const delta = prompts.length === 1 ? { tool_calls: [{
      index: 0, id: 'read', type: 'function', function: { name: 'file_read', arguments: JSON.stringify({ attachment_id: file.id }) },
    }] } : { content: '读完' }
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: prompts.length === 1 ? 'tool_calls' : 'stop' }] }
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  onTestFinished(() => model.mockRestore())
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { attachments, picture })
  const { turn } = await chat.askAndWait({ id: randomUUID(), question: '读这份文档', image: { id: file.id, mode: 'vision' } })
  expect(picture).not.toHaveBeenCalled()
  expect(turn).toMatchObject({ state: 'done', files: [{ id: file.id, mime: 'image/svg+xml' }] })
  expect(prompts[0]).toContain('/inputs/chart.svg')
  expect(prompts[1]).toContain('周报折线')
  expect(prompts.join('')).not.toContain('image_url')
  for (let i = 0; i < 3; i++)
    db.prepare("INSERT INTO turns(id,question,state,image) VALUES(?,'图','done',?)")
      .run(randomUUID(), JSON.stringify({ id: randomUUID(), mode: 'vision' }))
  expect(recentContext(db, 1)[0]?.files?.[0]?.id).toBe(file.id)
})

test('产物 SVG 从沙盒文件登记到鉴权预览均保留 MIME，脚本与外部资源受限，二进制回读给出下载提示', async () => {
  const { home, attachments, artifacts, call, turn } = artifactSession()
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="2" height="2"/></svg>'
  const path = join(home, 'chart.svg')
  writeFileSync(path, svg)
  const file = await attachments.saveFromPath(path, 'chart.svg')
  const { id, kind } = artifacts.registerAttachment({ attachmentId: file!.id })!.artifact
  expect(kind).toBe('image')
  const routes = artifactRoutes(artifacts, token => token === 'ok')
  expect((await routes.request('/' + id + '/preview')).status).toBe(401)
  const headers = { cookie: 'aide=ok' }
  const res = await routes.request('/' + id + '/preview', { headers })
  expect(res.headers.get('content-type')).toBe('image/svg+xml')
  expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:")
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  expect(await res.text()).toBe(svg)
  const download = await routes.request('/' + id + '/download', { headers })
  expect(download.headers.get('content-disposition')).toContain('attachment')
  expect(await download.text()).toBe(svg)
  expect(await call(turn(), 'file_read', { attachment_id: id })).toContain('下载')
  const html = artifacts.createText({ title: '网页', content: '<script></script>', mimeType: 'text/html' })
  const other = await routes.request('/' + html.artifact.id + '/preview', { headers })
  expect(other.headers.get('content-type')).toContain('text/plain')
})

async function waitForTurnDone(chat: ReturnType<typeof openChat>, id: string) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const turn = chat.get(id)
    if (turn && turn.state !== 'writing') return turn
    await new Promise((r) => setTimeout(r, 20))
  }
  throw Error(`等待轮次 ${id} 超时`)
}

async function startMockModel(
  responder: (body: {
    messages: { role: string; content: unknown; tool_call_id?: string }[]
    tools: string[]
    raw: string
  }) => { tool?: { name: string; args: Record<string, unknown> }; answer?: string },
) {
  const requests: {
    messages: { role: string; content: unknown; tool_call_id?: string }[]
    tools: string[]
    raw: string
  }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) raw += part
    const parsed = JSON.parse(raw)
    if (!parsed.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const tools = (parsed.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
    requests.push({ messages: parsed.messages, tools, raw })
    const step =
      parsed.tool_choice === 'none'
        ? { answer: '工具预算收尾' }
        : responder({ messages: parsed.messages, tools, raw })
    const toolCount = parsed.messages.filter((m: { role: string }) => m.role === 'tool').length
    const delta = step.tool
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${toolCount}`,
              type: 'function',
              function: {
                name: step.tool.name,
                arguments: JSON.stringify(step.tool.args),
              },
            },
          ],
        }
      : { role: 'assistant', content: step.answer ?? '已完成' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({
        id: 'mock',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'sample',
        choices: [{ index: 0, delta, finish_reason: step.tool ? 'tool_calls' : 'stop' }],
      })}\n\ndata: [DONE]\n\n`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('模型端口无效')
  return {
    base: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

test('对话中 create_artifact 与跨轮 update_artifact 生成 v1 -> v2，并关联到对应对话轮次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-chat-'))
  const db = openDatabase(home)
  let capturedArtifactId = ''

  const model = await startMockModel(({ messages, tools }) => {
    expect(tools).toContain('create_artifact')
    expect(tools).toContain('update_artifact')
    const lastUser = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const allHistoryText = messages.map((m) => String(m.content ?? '')).join('\n')
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (lastUser.includes('改成两天一夜')) {
      if (toolMsgs.length === 0) {
        const fromHistory = /artifact_id=([0-9a-f-]{36})/i.exec(allHistoryText)?.[1] ?? ''
        expect(fromHistory).toBe(capturedArtifactId)
        return {
          tool: {
            name: 'update_artifact',
            args: {
              id: fromHistory,
              content:
                '# 莫干山周末露营攻略\n\n## 第一天行程\n\n上午出发前往营地。\n\n## 第二天行程\n\n竹海日出与返程美食。',
              summary: '扩展为两天一夜并增加返程美食',
            },
          },
        }
      }
      return { answer: '已将攻略升级到 v2（两天一夜版）。' }
    }
    if (lastUser.includes('规划周末露营')) {
      if (toolMsgs.length === 0) {
        return {
          tool: {
            name: 'create_artifact',
            args: {
              title: '莫干山周末露营攻略',
              content: '# 莫干山周末露营攻略\n\n## 第一天行程\n\n上午出发前往营地。',
              summary: '莫干山一天一夜轻徒步与露营安排',
            },
          },
        }
      }
      const match = /artifact_id=([0-9a-f-]{36})/i.exec(toolMsgs[0]!)
      capturedArtifactId = match?.[1] ?? ''
      return { answer: '已为你生成《莫干山周末露营攻略》初稿。' }
    }
    return { answer: '好的' }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
      home,
      attachments,
      artifacts,
    })

    const turn1Id = randomUUID()
    expect(chat.ask({ id: turn1Id, question: '帮我规划周末露营攻略' })).toBe(202)
    const turn1 = await waitForTurnDone(chat, turn1Id)
    expect(turn1.state).toBe('done')
    expect(turn1.artifacts).toHaveLength(1)
    expect(turn1.artifacts[0]).toMatchObject({
      id: capturedArtifactId,
      version: 1,
      kind: 'markdown',
      title: '莫干山周末露营攻略',
    })

    const turn2Id = randomUUID()
    expect(chat.ask({ id: turn2Id, question: '把刚才的攻略改成两天一夜' })).toBe(202)
    const turn2 = await waitForTurnDone(chat, turn2Id)
    expect(turn2.state).toBe('done')
    expect(turn2.artifacts).toHaveLength(1)
    expect(turn2.artifacts[0]).toMatchObject({
      id: capturedArtifactId,
      version: 2,
      kind: 'markdown',
      title: '莫干山周末露营攻略',
    })

    const stored = artifacts.get(capturedArtifactId)!
    expect(stored.currentVersion).toBe(2)
    expect(stored.versions).toHaveLength(2)
    expect(stored.versions[0]!.content).not.toContain('第二天行程')
    expect(stored.versions[1]!.content).toContain('第二天行程')
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('后台委托 runDelegation 支持 create_artifact 与跨周期 update_artifact 产出版本化报告', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-delegation-'))
  const db = openDatabase(home)
  let runIndex = 0

  const model = await startMockModel(({ messages, tools }) => {
    expect(tools).toContain('create_artifact')
    expect(tools).toContain('update_artifact')
    const lastUser = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (!lastUser.includes('上次交付（')) {
      if (toolMsgs.length === 0) {
        runIndex++
        return {
          tool: {
            name: 'create_artifact',
            args: {
              title: '每周笔记软件对比简报',
              content: '# 笔记软件对比\n\n| 软件 | 同步 |\n|---|---|\n| Obsidian | 本地优先 |',
            },
          },
        }
      }
      return { answer: '已完成首期简报并附上对比表产物。' }
    }
    if (toolMsgs.length === 0) {
      runIndex++
      const priorId = /上次交付产物: [^\n|]+ \| artifact_id=([0-9a-f-]{36})/i.exec(lastUser)?.[1]
      expect(priorId).toBeTruthy()
      return {
        tool: {
          name: 'update_artifact',
          args: {
            id: priorId,
            content:
              '# 笔记软件对比\n\n| 软件 | 同步 |\n|---|---|\n| Obsidian | 本地优先 |\n| Logseq | 大纲双链 |',
          },
        },
      }
    }
    return { answer: '已更新本周对比简报至 v2。' }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const delegations = openDelegations(db)
    const chat = openChat(db, account.model, delegations, undefined, undefined, {
      home,
      attachments,
      artifacts,
    })

    const originId = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(
      originId,
      '每周整理笔记软件对比',
      1000,
    )
    const created = delegations.createScheduled(
      originId,
      {
        goal: '笔记软件周报',
        source: '公开网页',
        budget: 0,
        deliverable: '生成并更新笔记软件对比表格产物',
        acceptance: '结构化表格',
        stop: '手动停止',
      },
      {
        purpose: 'agent',
        kind: 'calendar',
        timezone: 'Asia/Shanghai',
        timeOfDay: '09:00',
        firstBehavior: 'notify',
      },
      1000,
    )!

    expect(await chat.runDelegation(created.id, 10000)).toBe(true)
    expect(await chat.runDelegation(created.id, 20000)).toBe(true)
    expect(runIndex).toBe(2)

    const listed = artifacts.list({ delegationId: created.id })
    expect(listed).toHaveLength(1)
    expect(listed[0]!.currentVersion).toBe(2)
    const taskTurns = chat.timeline().filter((t) => t.kind === 'task')
    expect(taskTurns).toHaveLength(2)
    expect(taskTurns[0]!.artifacts[0]!.version).toBe(1)
    expect(taskTurns[1]!.artifacts[0]!.version).toBe(2)
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('sandbox_exec /outputs 输出文件自动注册为版本化 Artifact 并挂载到当前轮次', { timeout: 45000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-sandbox-'))
  const stagingRoot = mkdtempSync(join(tmpdir(), 'aide-artifacts-staging-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const sandbox = openSandbox(db, home, attachments, { stagingRoot })
  await attachments.createNote({ title: 'input', content: 'library-source' })
  const chart =
    "assert open('/inputs/input.md').read() == 'library-source'\nimport base64\nopen('/outputs/trend.png','wb').write(base64.b64decode('" +
    TINY_PNG.toString('base64') +
    "'))"
  const table = "open('/outputs/metrics.csv','w').write('月份,销量\\n1月,120\\n2月,185\\n')"

  const model = await startMockModel(({ messages }) => {
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (toolMsgs.length === 0) {
      return { tool: { name: 'sandbox_exec', args: { language: 'python', code: chart + '\n' + table } } }
    }
    if (toolMsgs.length === 1) {
      if (!toolMsgs[0]?.includes('artifact_id=')) return { answer: toolMsgs[0] }
      return {
        tool: {
          name: 'sandbox_exec',
          args: { language: 'python', code: "open('/outputs/metrics.csv','a').write('3月,240\\n')" },
        },
      }
    }
    if (toolMsgs.length === 2) {
      const attachment_id = /metrics\.csv[^\n]+attachment_id=([\w-]+)/.exec(toolMsgs[1]!)?.[1]
      return { tool: { name: 'file_read', args: { attachment_id } } }
    }
    return { answer: '沙盒图表与数据表已生成并更新。' }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), {
      mode: 0o600,
    })
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
      home,
      attachments,
      sandbox,
      artifacts,
    })

    const turnId = randomUUID()
    expect(chat.ask({ id: turnId, question: '用沙盒统计销量并画趋势图' })).toBe(202)
    const done = await waitForTurnDone(chat, turnId)
    expect(done.state).toBe('done')
    expect(done.artifacts, done.answer).toHaveLength(2)
    expect(String(model.requests.at(-1)?.messages.at(-1)?.content)).toContain('3月,240')

    const chartRef = done.artifacts.find((a) => a.title === 'trend.png')!
    const csvRef = done.artifacts.find((a) => a.title === 'metrics.csv')!
    expect(chartRef).toMatchObject({ kind: 'image', version: 1, mimeType: 'image/png' })
    expect(csvRef).toMatchObject({ kind: 'data', version: 2, mimeType: 'text/csv' })

    const csvArtifact = artifacts.get(csvRef.id)!
    expect(csvArtifact.versions).toHaveLength(2)
    expect(csvArtifact.versions[0]!.content).not.toContain('3月,240')
    expect(csvArtifact.versions[1]!.content).toContain('3月,240')
  } finally {
    await sandbox.shutdown()
    await model.close()
    db.close()
    rmSync(stagingRoot, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('无需选区即可自由多轮追问与修订生成 v2（保留 v1），且一致性备份与恢复完整保留产物', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-revise-'))
  const backupDir = mkdtempSync(join(tmpdir(), 'aide-artifacts-backup-'))
  const restoredHome = join(mkdtempSync(join(tmpdir(), 'aide-artifacts-restored-')), 'home')
  const db = openDatabase(home)

  const model = await startMockModel(({ raw }) => {
    if (raw.includes('按用户要求修订并输出完整的新版正文')) {
      return {
        answer:
          '```markdown\n# 杭州徒步指南\n\n## 路线概览\n\n九溪十八涧至龙井村。\n\n## 雨天备选\n\n改走中国茶叶博物馆室内展厅。\n```',
      }
    }
    if (raw.includes('第二轮追问')) {
      expect(raw).toContain('全程约 6.5 公里')
      return { answer: '结合上一轮讨论，雨天备选点距离终点仅 **1.2 公里**。' }
    }
    return { answer: '这条路线全程约 6.5 公里，适合半日轻徒步。' }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), {
      mode: 0o600,
    })
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })

    const created = artifacts.createText({
      title: '杭州徒步指南',
      content: '# 杭州徒步指南\n\n## 路线概览\n\n九溪十八涧至龙井村。',
    })

    const ask1 = await artifacts.ask(created.artifact.id, {
      question: '全程大概多少公里？',
    })
    expect(ask1.status).toBe(200)
    if (ask1.status === 200) {
      expect(ask1.item.selection).toBe('')
      expect(ask1.item.answer).toContain('6.5 公里')
    }

    const ask2 = await artifacts.ask(created.artifact.id, {
      question: '第二轮追问：雨天备选离终点多远？',
    })
    expect(ask2.status).toBe(200)
    if (ask2.status === 200) {
      expect(ask2.item.answer).toContain('**1.2 公里**')
    }

    const revised = await artifacts.revise(created.artifact.id, {
      instruction: '增加一节雨天备选方案',
    })
    expect(revised.status).toBe(200)
    if (revised.status !== 200) throw Error('修订应成功')
    expect(revised.version.version).toBe(2)
    expect(revised.version.content).not.toContain('```markdown')
    expect(revised.version.content).toContain('## 雨天备选')
    expect(revised.artifact.versions).toHaveLength(2)
    expect(revised.artifact.versions[0]!.content).not.toContain('雨天备选')

    async function* pngStream() {
      yield TINY_PNG
    }
    const savedPng = await attachments.save(
      { name: 'elevation.png', type: 'image/png', bytes: TINY_PNG.byteLength },
      pngStream(),
      () => true,
    )
    if (typeof savedPng === 'string') throw Error(savedPng)
    const imgArtifact = artifacts.registerAttachment({
      attachmentId: savedPng.id,
      title: '海拔剖面图.png',
    })!

    const manifest = createBackup(db, home, backupDir)
    expect(manifest.files.some((f) => f.path === `artifacts/${created.version.id}`)).toBe(true)
    expect(manifest.files.some((f) => f.path === `artifacts/${revised.version.id}`)).toBe(true)
    expect(existsSync(join(backupDir, 'model.secret'))).toBe(false)

    const verifySummary = restoreBackup(backupDir, restoredHome)
    expect(verifySummary.missingArtifacts).toEqual([])
    expect(verifySummary.missingArtifacts).toEqual([])
    expect(verifySummary.missingAttachments).toEqual([])

    const restoredDb = openDatabase(restoredHome)
    try {
      const restoredAttachments = openAttachments(restoredDb, restoredHome)
      const restoredArtifacts = openArtifacts(restoredDb, restoredHome, {
        attachments: restoredAttachments,
      })
      const loadedText = restoredArtifacts.get(created.artifact.id)!
      expect(loadedText.currentVersion).toBe(2)
      expect(loadedText.versions).toHaveLength(2)
      expect(loadedText.followups).toHaveLength(2)
      const loadedImg = restoredArtifacts.get(imgArtifact.artifact.id)!
      expect(loadedImg.kind).toBe('image')
    } finally {
      restoredDb.close()
    }

    writeFileSync(join(restoredHome, 'artifacts', revised.version.id), 'tampered')
    expect(verifyHome(restoredHome).missingArtifacts).toEqual([revised.version.id])
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(backupDir, { recursive: true, force: true })
    rmSync(join(restoredHome, '..'), { recursive: true, force: true })
  }
})

test('仅存于资料库的图片支持在独立话题用 view_media 和 file_read 查看，跨话题私有附件被拒绝', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-library-vision-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const source = join(home, 'sample.png')
  writeFileSync(source, TINY_PNG)
  const image = (await attachments.saveFromPath(source, 'sample.png'))!
  attachments.updateLibraryMeta(image.id, { inLibrary: true })
  const hidden = (await attachments.saveFromPath(source, 'hidden.png'))!
  db.prepare("INSERT INTO turns(id,question,state,topic,image) VALUES(?,?,'done',1,?)").run(
    randomUUID(),
    'private',
    JSON.stringify({ id: hidden.id, mode: 'vision' }),
  )
  let target = image.id
  let tool = 'view_media'
  const model = await startMockModel(({ messages, raw }) => {
    if (!messages.some((m) => m.role === 'tool')) return { tool: { name: tool, args: { attachment_id: target } } }
    return { answer: raw.includes('image_url') ? '看到了' : '无画面' }
  })
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'vision', key: 'local' }), {
      mode: 0o600,
    })
    const chat = openChat({ db, account: openAccount(home, db), delegations: openDelegations(db), attachments })
    const topic = chat.createTopic().id
    for (tool of ['view_media', 'file_read']) {
      expect((await chat.ask({ topic, question: '看图库' })).answer).toBe('看到了')
    }
    target = hidden.id
    expect((await chat.ask({ topic, question: '检查未授权图片' })).answer).toBe('无画面')
    expect(model.requests.at(-1)!.raw).toContain('未找到该文件')
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test(
  '真实沙盒回到主话题与支线时保留问题格式；支线委托读取话题输入、资料库与刚生成的文件后仅在主话题交付',
  { timeout: 60000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-wake-'))
    const stagingRoot = mkdtempSync(join(tmpdir(), 'aide-wake-staging-'))
    const db = openDatabase(home)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { attachments })
    const sandbox = openSandbox(db, home, attachments, { stagingRoot })
    const delegations = openDelegations(db)
    const wakeHistory: string[] = []
    const model = await startMockModel(({ messages }) => {
      const last = messages.map((m) => m.role).lastIndexOf('user')
      const question = String(messages[last]?.content)
      const results = messages
        .slice(last)
        .filter((m) => m.role === 'tool')
        .map((m) => String(m.content))
      if (question.includes('之前转为后台继续运行')) {
        const history = JSON.stringify(messages.slice(1, last))
        wakeHistory.push(history)
        return { answer: history.includes('格式甲') ? '甲 42' : history.includes('格式乙') ? '乙 42' : '丢失问题' }
      }
      if (question.includes('现在执行委托')) {
        if (!results.length)
          return {
            tool: {
              name: 'sandbox_exec',
              args: {
                language: 'python',
                code: "a=open('/inputs/topic.txt').read()\nb=open('/inputs/library.md').read()\nopen('/outputs/out.csv','w').write(a+'-'+b)",
              },
            },
          }
        if (results.length === 1)
          return { tool: { name: 'file_read', args: { attachment_id: /attachment_id=([\w-]+)/.exec(results[0]!)?.[1] } } }
        return { answer: results[1] }
      }
      if (!results.length)
        return { tool: { name: 'sandbox_exec', args: { language: 'python', code: 'print(42)', background: true } } }
      return { answer: '已转到后台' }
    })
    try {
      writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'local' }), {
        mode: 0o600,
      })
      const chat = openChat({ db, account: openAccount(home, db), attachments, artifacts, sandbox, delegations })
      await attachments.createNote({ title: 'library', content: 'LIB' })
      const path = join(home, 'topic.txt')
      writeFileSync(path, 'TOPIC')
      const file = (await attachments.saveFromPath(path, 'topic.txt'))!
      const side = chat.createTopic().id
      let origin = ''
      for (const [topic, format] of [
        [1, '甲'],
        [side, '乙'],
      ] as const) {
        const files = topic === side ? [{ id: file.id, name: file.name, size: file.bytes, mime: file.type }] : []
        const launch = await chat.ask({ topic, files, question: '运行脚本，按格式' + format + '回复' })
        origin = launch.id
        expect(launch.answer).toBe('已转到后台')
        await expect
          .poll(() => chat.timeline(topic).find((t) => t.kind === 'task')?.answer, { timeout: 10000 })
          .toBe(format + ' 42')
      }
      expect(wakeHistory).toHaveLength(2)
      expect(wakeHistory[1]).not.toContain('格式甲')
      const created = delegations.createScheduled(
        origin,
        { goal: '合并输入', source: '附件', budget: 0, deliverable: '生成 CSV', acceptance: '核对内容', stop: '手动停止' },
        { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
        1000,
      )!
      expect(await chat.runDelegation(created.id, 10000)).toBe(true)
      const delivery = chat.timeline(1).at(-1)!
      expect(delivery.answer).toContain('TOPIC-LIB')
      expect(delivery.artifacts).toHaveLength(1)
      expect(artifacts.get(delivery.artifacts[0]!.id)?.turnId).toBe(delivery.id)
      expect(chat.listTopics()).toHaveLength(2)
    } finally {
      await sandbox.shutdown()
      await model.close()
      db.close()
      rmSync(stagingRoot, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test.each(['pause', 'cancel', 'delivery_error'] as const)('后台委托在 %s 时不会发布草稿或留下悬空产物', async (action) => {
  const home = mkdtempSync(join(tmpdir(), 'aide-attempt-'))
  const db = openDatabase(home)
  const artifacts = openArtifacts(db, home)
  const delegations = openDelegations(db)
  let beforeDelivery = () => {}
  let unpublished = false
  const model = await startMockModel(({ messages }) => {
    if (!messages.some((m) => m.role === 'tool'))
      return { tool: { name: 'create_artifact', args: { title: '测试草稿', content: '草稿正文' } } }
    unpublished = artifacts.list().length === 0
    beforeDelivery()
    return { answer: '准备交付' }
  })
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'local' }), {
      mode: 0o600,
    })
    const chat = openChat({
      db,
      account: openAccount(home, db),
      artifacts,
      delegations,
      notify: () => {
        if (action === 'delivery_error') throw Error('模拟交付事务失败')
      },
    })
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '生成日报', 1000)
    const created = delegations.createScheduled(
      origin,
      { goal: '生成日报', source: '附件', budget: 0, deliverable: '日报', acceptance: '提供摘要', stop: '手动停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      1000,
    )!
    beforeDelivery = () => {
      if (action !== 'delivery_error') chat.controlTask(created.id, action)
    }
    expect(await chat.runDelegation(created.id, 10000)).toBe(false)
    expect(unpublished).toBe(true)
    expect(artifacts.list()).toHaveLength(0)
    expect(db.prepare('SELECT count(*) FROM artifact_versions').pluck().get()).toBe(0)
    expect(readdirSync(join(home, 'artifacts'))).toEqual([])
    expect(chat.timeline().filter((turn) => turn.kind === 'task')).toHaveLength(0)
    expect(db.prepare('SELECT state FROM task_runs').pluck().get()).toBe(
      { delivery_error: 'retry', pause: 'paused', cancel: 'cancelled' }[action],
    )
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
