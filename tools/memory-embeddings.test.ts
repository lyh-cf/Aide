import { randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openChat, recallEpisodicContext } from '../apps/server/src/modules/chat/index.js'
import {
  clearQueryEmbeddingCache, deserializeEmbedding, LOCAL_MODEL_KEY, openMemory,
  type CloudEmbedService, type ParsedEmbedding,
} from '../apps/server/src/modules/memory/index.js'
import * as embedder from '../apps/server/src/modules/memory/embedder.js'
import * as native from '../apps/server/src/modules/memory/native-embed-client.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean()
  vi.restoreAllMocks()
  clearQueryEmbeddingCache()
})

function vector(text: string) {
  const dense = new Float32Array(8)
  dense[text.includes('yellow') ? 1 : 0] = 1
  return dense
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-vector-'))
  const db = openDatabase(home)
  cleanups.push(() => {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const base = 'https://fixture.invalid'
  const config = { model: 'first', enabled: true }
  const key = () => `cloud:${base}|${config.model}`
  const batches: string[][] = []
  const embed: CloudEmbedService['embed'] = async texts => {
    batches.push(texts)
    return { modelKey: key(), vectors: texts.map(vector) }
  }
  const cloud: CloudEmbedService = {
    connection: () => config.enabled ? { ...config, base, key: 'fixture' } : null,
    embed,
  }
  function delay(match: (texts: string[]) => boolean) {
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    cloud.embed = async texts => {
      const result = await embed(texts)
      if (match(texts)) await waiting // Deliberately ignore abort to simulate a late transport.
      return result
    }
    return release
  }
  const memory = openMemory(db, { embedding: cloud })
  const add = (text: string) => memory.consider({ text, quote: text, source: 'user' }).memory!
  function stored(id: string) {
    const row = db.prepare<[string], { embedding: Buffer | null; embeddingModel: string | null }>(
      'SELECT embedding, embeddingModel FROM memories WHERE id=?').get(id)
    return row && deserializeEmbedding(row.embedding, row.embeddingModel)
  }
  function seed(count: number) {
    const insert = db.prepare(`INSERT INTO memories(id,scope,text,quote,source,validFrom,created,tier,origin)
      VALUES(?, 'global', ?, '', 'user', 1, 1, 'episodic', 'owner')`)
    return db.transaction(() => Array.from({ length: count }, (_, i) => {
      const id = randomUUID()
      insert.run(id, 'sample' + i)
      return id
    }))()
  }
  return { home, db, memory, add, seed, stored, config, cloud, key, batches, delay }
}

test('完整 v3 库，触发词编辑、提升和重开保留单调版本且不暴露内部字段', async () => {
  const { home, db, seed } = fixture()
  const [id] = seed(1)
  db.close()
  const upgraded = openDatabase(home)
  const revision = (store: typeof db) => store.prepare('SELECT contentRevision FROM memories').pluck().get()
  try {
    const memory = openMemory(upgraded)
    expect(revision(upgraded)).toBe(1)
    expect(memory.updateInline(id!, { text: 'sample0', triggers: ['yellow'] })).not.toHaveProperty('contentRevision')
    expect(revision(upgraded)).toBe(2)
    memory.promote(id!, { text: 'promoted' })
    expect(revision(upgraded)).toBe(3)
  } finally {
    upgraded.close()
  }
  const reopened = openDatabase(home)
  try { expect(revision(reopened)).toBe(3) } finally { reopened.close() }
})

test('violet 迟于 yellow 返回时 SQLite、已读缓存与下一次召回均为 yellow', async () => {
  const { db, memory, add, stored, key, batches, delay } = fixture()
  const original = add('blue')
  await memory.syncEmbeddings()
  const release = delay(texts => texts.includes('violet'))
  memory.updateInline(original.id, { text: 'violet' })
  await tick()
  expect(batches).toContainEqual(['violet'])
  const yellow = memory.updateInline(original.id, { text: 'yellow' })!
  await tick()
  expect(stored(original.id)?.dense).toEqual(vector('yellow'))
  expect(memory.resolveDocumentEmbedding(yellow, key())?.dense).toEqual(vector('yellow'))
  release()
  await tick()
  await memory.syncEmbeddings()
  expect(stored(original.id)?.dense).toEqual(vector('yellow'))
  expect(memory.resolveDocumentEmbedding(yellow, key())?.dense).toEqual(vector('yellow'))
  expect(db.prepare('SELECT contentRevision FROM memories').pluck().get()).toBe(3)
  await memory.prepareQueryEmbedding('yellow query')
  expect(memory.recall({ query: 'yellow query', at: yellow.validFrom }).items[0]?.vectorScore).toBe(1)
  await memory.syncEmbeddings()
})

test.each(['forget', 'removeOne', 'remove', 'supersede', 'switch', 'disable'] as const)(
  '云端在途时执行 %s，迟到向量不写入或复活旧缓存', async action => {
    const { memory, add, stored, key, delay, config, batches } = fixture()
    const release = delay(texts => texts.includes('violet'))
    const item = add('violet')
    const before = stored(item.id)
    const oldKey = key()
    await tick()
    expect(batches).toContainEqual(['violet'])
    if (action === 'forget') memory.forget(item.id)
    if (action === 'removeOne') memory.removeOne(item.id)
    if (action === 'remove') memory.remove({ scope: 'global' }, true)
    if (action === 'supersede') memory.supersede(item.id, 'yellow', 'yellow')
    if (action === 'switch') config.model = 'second'
    if (action === 'disable') config.enabled = false
    release()
    await tick()
    await memory.syncEmbeddings()
    expect(stored(item.id)).toEqual(action.startsWith('remove') ? undefined : before)
    expect(memory.resolveDocumentEmbedding(item, oldKey)?.modelKey).not.toBe(oldKey)
    if (action === 'supersede') expect(stored(memory.list()[0]!.id)?.dense).toEqual(vector('yellow'))
  },
)

test('批次写回逐行比较版本、正文、原始触发词和状态，换回相同内容也不能复用旧请求', async () => {
  const { db, memory, seed, stored, delay, key } = fixture()
  const ids = seed(5)
  const release = delay(texts => texts.length > 1)
  await memory.prepareQueryEmbedding('lookup')
  await tick()
  db.prepare('UPDATE memories SET contentRevision=contentRevision+2 WHERE id=?').run(ids[0])
  db.prepare("UPDATE memories SET text='changed' WHERE id=?").run(ids[1])
  db.prepare(`UPDATE memories SET triggers='["changed"]' WHERE id=?`).run(ids[2])
  db.prepare("UPDATE memories SET status='forgotten' WHERE id=?").run(ids[3])
  release()
  await memory.syncEmbeddings()
  expect(ids.map(id => stored(id)?.modelKey)).toEqual([undefined, undefined, undefined, undefined, key()])
  for (const item of memory.list().slice(1)) expect(memory.resolveDocumentEmbedding(item, key())).toBeNull()
})

test('本机异步批次期间的编辑和云端切换都能拦住旧向量', async () => {
  const { db, config, seed, stored, memory } = fixture()
  config.enabled = false
  const ids = seed(3)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const local = (text: string): ParsedEmbedding => ({
    kind: 'colbert_local', dim: 8, dense: vector(text), modelKey: LOCAL_MODEL_KEY, tokens: [],
  })
  vi.spyOn(embedder, 'embedLocalTextAsync').mockImplementation(async text => local(text))
  vi.spyOn(embedder, 'embedLocalBatchAsync').mockImplementation(async texts => {
    await gate
    return texts.map(local)
  })
  await memory.prepareQueryEmbedding('offline')
  await tick()
  db.prepare('UPDATE memories SET contentRevision=contentRevision+1 WHERE id=?').run(ids[0])
  memory.forget(ids[1]!)
  release()
  await memory.syncEmbeddings()
  expect(ids.map(id => stored(id)?.modelKey)).toEqual([undefined, undefined, LOCAL_MODEL_KEY])
  vi.spyOn(embedder, 'embedLocalBatchAsync').mockImplementation(async texts => {
    config.enabled = true
    return texts.map(local)
  })
  await memory.prepareQueryEmbedding('another')
  await memory.syncEmbeddings()
  expect(stored(ids[0]!)).toBeNull()
})

test.each([300, 512])('%i 条冷记忆合并查询，聊天和召回不等待文档、不触发同步本机推理', async count => {
  const { memory, batches, seed, delay, stored } = fixture()
  const ids = seed(count)
  const sync = vi.spyOn(embedder, 'embedLocalTextSync').mockImplementation(text => ({
    kind: 'colbert_local', dim: 8, dense: vector(text), modelKey: LOCAL_MODEL_KEY, tokens: [],
  }))
  const release = delay(texts => texts.length > 1)
  const query = 'sample279'
  await Promise.all(Array.from({ length: 5 }, () => memory.prepareQueryEmbedding(query)))
  expect(memory.recall({ query, limit: 1 }).items[0]?.id).toBe(ids[279])
  expect(recallEpisodicContext(() => memory.modelCandidates(), query, Date.now(), memory).allEntries[0]?.id).toBe(ids[279])
  await tick()
  await memory.prepareQueryEmbedding(query)
  expect(sync).not.toHaveBeenCalled()
  expect(batches.map(batch => batch.length)).toEqual([1, 64])
  release()
  await memory.syncEmbeddings()
  expect(ids.filter(id => stored(id))).toHaveLength(64)
  expect(batches).toHaveLength(2)
})

test('写入合批、失败不自旋，后续单条编辑与提升仍能完成', async () => {
  const { memory, cloud, batches, stored, add, key } = fixture()
  const original = cloud.embed
  cloud.embed = async () => { throw Error('offline') }
  const item = add('violet')
  await memory.syncEmbeddings()
  expect(stored(item.id)).toBeNull()
  cloud.embed = original
  memory.updateInline(item.id, { text: 'violet', triggers: ['yellow'] })
  const second = add('blue')
  await memory.syncEmbeddings()
  expect(batches).toEqual([['violet\nyellow', 'blue']])
  expect(stored(item.id)?.dense).toEqual(vector('yellow'))
  memory.promote(second.id, { text: 'yellow' })
  await memory.syncEmbeddings()
  expect(stored(second.id)?.modelKey).toBe(key())
  expect(stored(second.id)?.dense).toEqual(vector('yellow'))
})

test('关库后丢弃迟到的批次，不再消费等待中的写入', async () => {
  const { memory, db, batches, add, delay } = fixture()
  const release = delay(() => true)
  add('violet')
  await tick()
  add('yellow')
  db.close()
  release()
  await memory.syncEmbeddings()
  await tick()
  expect(batches).toEqual([['violet']])
})

test('快速返回的云端也只补一批，下一轮再推进剩余记录', async () => {
  const { memory, batches, seed, stored } = fixture()
  const ids = seed(300)
  const sync = vi.spyOn(embedder, 'embedLocalTextSync').mockImplementation(text => ({
    kind: 'colbert_local', dim: 8, dense: vector(text), modelKey: LOCAL_MODEL_KEY, tokens: [],
  }))
  await memory.prepareQueryEmbedding('sample93')
  memory.recall({ query: 'sample93', limit: 3 })
  await memory.syncEmbeddings()
  expect.soft(batches.length).toBe(2)
  expect.soft(sync.mock.calls.length).toBe(0)
  expect(ids.filter(id => stored(id))).toHaveLength(64)
  memory.recall({ query: 'sample93', limit: 3 })
  await memory.syncEmbeddings()
  expect(batches.map(batch => batch.length)).toEqual([1, 64, 64])
  expect(ids.filter(id => stored(id))).toHaveLength(128)
})

test('关库立即取消仍在等待的批次，即使传输忽略取消也能结束同步', async () => {
  const { memory, db, cloud, add } = fixture()
  let signal: AbortSignal | undefined
  cloud.embed = (_, active) => {
    signal = active
    return new Promise(() => {})
  }
  add('slow')
  await tick()
  const waiting = memory.syncEmbeddings()
  db.close()
  expect(signal?.aborted).toBe(true)
  await waiting
})

test('批次最后一行写入失败导致回滚，下一轮可重试且没有未提交的缓存', async () => {
  const { memory, db, stored, seed, key } = fixture()
  const ids = seed(2)
  db.exec(`CREATE TRIGGER deny_embedding BEFORE UPDATE OF embedding ON memories WHEN OLD.rowid=2
    BEGIN SELECT RAISE(ABORT,'offline'); END`)
  await memory.prepareQueryEmbedding('sample')
  await memory.syncEmbeddings()
  expect(ids.map(stored)).toEqual([null, null])
  expect(memory.list().map(item => memory.resolveDocumentEmbedding(item, key()))).toEqual([null, null])
  db.exec('DROP TRIGGER deny_embedding')
  await memory.prepareQueryEmbedding('sample')
  await memory.syncEmbeddings()
  expect(ids.map(id => stored(id)?.modelKey)).toEqual([key(), key()])
})

test('切回本机模型后分批替换原云端向量，缓存只用于当前正文和触发词', async () => {
  const { memory, config, add, stored } = fixture()
  const first = add('violet')
  await memory.syncEmbeddings()
  config.enabled = false
  const local = (text: string): ParsedEmbedding => ({
    kind: 'colbert_local', dim: 8, dense: vector(text), modelKey: LOCAL_MODEL_KEY, tokens: [],
  })
  vi.spyOn(embedder, 'embedLocalTextAsync').mockImplementation(async text => local(text))
  vi.spyOn(embedder, 'embedLocalBatchAsync').mockImplementation(async texts => texts.map(local))
  await memory.prepareQueryEmbedding('offline')
  await memory.syncEmbeddings()
  expect(stored(first.id)?.modelKey).toBe(LOCAL_MODEL_KEY)
  config.enabled = true
  await memory.prepareQueryEmbedding('online')
  await memory.syncEmbeddings()
  expect(memory.resolveDocumentEmbedding(first, LOCAL_MODEL_KEY)?.dense).toEqual(vector('violet'))
  memory.updateInline(first.id, { text: 'yellow' })
  await memory.syncEmbeddings()
  expect(memory.resolveDocumentEmbedding(first, LOCAL_MODEL_KEY)).toBeNull()
})

test('相同维度的不同云端模型不能直接计算相似度', () => {
  const first: ParsedEmbedding = { kind: 'cloud_dense', modelKey: 'cloud:a', dense: vector('blue'), dim: 8, tokens: [] }
  const second = { ...first, modelKey: 'cloud:b' }
  expect(embedder.scoreVectorSimilarity(first, second)).toBe(0)
  expect(embedder.scorePairwiseSimilarity(new Set(), first, new Set(), second)).toBe(0)
})

test('同一前台轮只准备一次查询，文档批次未返回时也能提交回答，无痕轮不查记忆', async () => {
  const { home, db, memory, batches, seed, delay } = fixture()
  seed(300)
  const release = delay(texts => texts.length > 1)
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://fixture.invalid/v1', model: 'sample', key: 'fixture' }))
  const query = vi.spyOn(memory, 'prepareQueryEmbedding')
  const requests: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    requests.push(String(init?.body))
    const delta = requests.length === 2 ? {
      role: 'assistant', tool_calls: [{
        index: 0, id: 'lookup', type: 'function',
        function: { name: 'memory_search', arguments: JSON.stringify({ query: 'sample279' }) }
      }]
    } : { role: 'assistant', content: '完成' }
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: requests.length === 2 ? 'tool_calls' : 'stop' }] }) +
      '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), memory)
  try {
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: 'sample279' })
    expect(turn).toMatchObject({ state: 'done', answer: '完成' })
    expect(requests[0]).not.toContain('情景与近期记忆')
    expect(query).not.toHaveBeenCalled()
    await chat.askAndWait({ id: randomUUID(), question: '查询资料' })
    expect(requests[2]).toContain('sample279')
    await chat.askAndWait({ id: randomUUID(), question: 'sample227', memoryDisabled: true })
    await tick()
    expect(requests[3]).not.toContain('memory_search')
    expect(query).toHaveBeenCalledOnce()
    expect(batches.map(batch => batch.length)).toEqual([1, 64])
  } finally {
    release()
    await memory.syncEmbeddings()
    await chat.shutdown(0)
  }
})

test('大量字面命中按默认预算参与去重，不展开逐条向量请求', async () => {
  const { memory, seed, batches } = fixture()
  seed(512)
  await memory.prepareQueryEmbedding('sample')
  const start = performance.now()
  const { items } = memory.recall({ query: 'sample' })
  console.info('512 条字面命中，前台召回耗时（ms）', (performance.now() - start).toFixed(2))
  expect(items.length).toBeGreaterThan(300)
  expect(new Set(items.map(item => item.id)).size).toBe(items.length)
  await memory.syncEmbeddings()
  expect(batches.map(batch => batch.length)).toEqual([1, 64])
})

test('云端批次返回错误模型键时整批丢弃，换模型重新准备同一查询', async () => {
  const { memory, config, cloud, seed, stored, key, batches } = fixture()
  const ids = seed(2)
  const original = cloud.embed
  cloud.embed = async (texts, signal) => {
    const result = await original(texts, signal)
    return result && texts.length > 1 ? { ...result, modelKey: 'cloud:wrong' } : result
  }
  await memory.prepareQueryEmbedding('duplicate')
  await memory.syncEmbeddings()
  expect(ids.map(stored)).toEqual([null, null])
  config.model = 'new'
  cloud.embed = original
  await memory.prepareQueryEmbedding('duplicate')
  await memory.syncEmbeddings()
  expect(memory.resolveQueryEmbeddingSync('duplicate').modelKey).toBe(key())
  expect(ids.map(id => stored(id)?.modelKey)).toEqual([key(), key()])
  expect(batches.map(batch => batch.length)).toEqual([1, 2, 1, 2])
})

test('同一批次有多次更新时只取最新版本，大量独立写入按 64 条排队', async () => {
  const { memory, batches, seed, stored, key } = fixture()
  const ids = seed(133)
  for (const id of ids) memory.promote(id, { text: id })
  memory.updateInline(ids[0]!, { text: 'violet' })
  memory.updateInline(ids[0]!, { text: 'yellow' })
  await memory.syncEmbeddings()
  expect(batches.map(batch => batch.length)).toEqual([64, 64, 5])
  expect(batches.flat()).not.toContain('violet')
  expect(stored(ids[0]!)?.dense).toEqual(vector('yellow'))
  expect(ids.every(id => stored(id)?.modelKey === key())).toBe(true)
})

test('排队期间换模型，旧查询的扫描和旧编辑均不发给新服务', async () => {
  const { memory, add, seed, batches, config } = fixture()
  seed(5)
  add('violet')
  await memory.prepareQueryEmbedding('first query')
  config.model = 'second'
  await memory.syncEmbeddings()
  expect(batches).toEqual([['first query']])
  await memory.prepareQueryEmbedding('next query')
  await memory.syncEmbeddings()
  expect(batches.map(items => items.length)).toEqual([1, 1, 6])
})

function localVector(text: string): ParsedEmbedding {
  return { kind: 'colbert_local', dim: 8, dense: vector(text), modelKey: LOCAL_MODEL_KEY, tokens: [] }
}

test('低于语义阈值的冷记忆按相关度填充，过长条目不挡住后续短偏好', () => {
  const candidate = (id: string, inputOrder: number, finalScore: number, renderedLength: number) => ({
    id, item: id, inputOrder, finalScore, renderedLength, lexicalScore: finalScore, hybridRelevance: finalScore,
    embedding: null, features: new Set<string>(), vectorScore: 0, triggerScore: 0, recencyDecay: 1, importanceFactor: 1,
  })
  const { selected, omitted } = embedder.mmrSelectWithBudget([
    candidate('best', 2, 0.0413, 10), candidate('long', 0, 0.0247, 19), candidate('short', 1, 0.01, 6),
  ], { budgetChars: 19 })
  expect(selected.map(item => item.id)).toEqual(['best', 'short'])
  expect(omitted).toBe(true)
})

test('同一模型标记下的无效二进制与错误向量类型会重算，正常行跳过', async () => {
  const { memory, db, seed, key, stored, batches } = fixture()
  const ids = seed(4)
  const put = db.prepare('UPDATE memories SET embedding=?,embeddingModel=? WHERE id=?')
  put.run(Buffer.from([1, 2]), key(), ids[0])
  put.run(embedder.serializeEmbedding(localVector('test')), key(), ids[1])
  put.run(embedder.serializeEmbedding({ ...localVector('test'), kind: 'cloud_dense', modelKey: key() }), key(), ids[2])
  put.run('damaged sqlite blob', key(), ids[3])
  await memory.prepareQueryEmbedding('check')
  await memory.syncEmbeddings()
  expect(batches[1]).toEqual(['sample0', 'sample1', 'sample3'])
  expect(ids.every(id => stored(id)?.kind === 'cloud_dense')).toBe(true)
})

test('本机原生模型可用后替换降级向量，并修复同键截断内容', async () => {
  const { memory, db, seed, stored, config } = fixture()
  config.enabled = false
  const ids = seed(3)
  const fallback = { ...localVector('test'), modelKey: embedder.FALLBACK_MODEL_KEY, kind: 'ngram_fallback' as const }
  const put = db.prepare('UPDATE memories SET embedding=?,embeddingModel=? WHERE id=?')
  put.run(embedder.serializeEmbedding(fallback), fallback.modelKey, ids[0])
  put.run(Buffer.from('bad'), LOCAL_MODEL_KEY, ids[1])
  put.run(embedder.serializeEmbedding(localVector('test')), LOCAL_MODEL_KEY, ids[2])
  vi.spyOn(embedder, 'embedLocalTextAsync').mockImplementation(async text => localVector(text))
  const batch = vi.spyOn(embedder, 'embedLocalBatchAsync').mockImplementation(async texts => texts.map(localVector))
  await memory.prepareQueryEmbedding('native')
  await memory.syncEmbeddings()
  expect(batch.mock.calls.map(call => call[0])).toEqual([['sample0', 'sample1']])
  expect(ids.every(id => stored(id)?.kind === 'colbert_local')).toBe(true)
})

test.each(['throw', 'null'])('服务商超过 32 条时 %s，每轮至多一批，自动缩小并绕开坏记录', async failure => {
  const { memory, seed, cloud, stored } = fixture()
  const ids = seed(300)
  const calls: string[][] = []
  const embed = cloud.embed
  cloud.embed = async texts => {
    if (texts.length > 1) calls.push(texts)
    if (texts.length > 32 || texts.includes('sample0')) {
      if (failure === 'throw') throw Error('limit')
      return null
    }
    return embed(texts)
  }
  for (let i = 0; i < 5; i++) {
    await memory.prepareQueryEmbedding('bounded')
    memory.recall({ query: 'bounded', limit: 1 })
    await memory.syncEmbeddings()
  }
  expect(calls.length).toBeLessThanOrEqual(5)
  expect(calls[0]).toHaveLength(64)
  expect(calls[1]).toHaveLength(32)
  expect(calls[1]).not.toContain('sample0')
  expect(ids.filter(id => stored(id)).length).toBeGreaterThanOrEqual(64)
  expect(stored(ids[0]!)).toBeNull()
})

test('云端故障只在内存回填一批本机向量，跳过版本已变和撤销的记录', async () => {
  const { db, memory, cloud, seed, key } = fixture()
  const ids = seed(300)
  const blob = embedder.serializeEmbedding({ ...localVector('first'), kind: 'cloud_dense', modelKey: key() })
  db.prepare('UPDATE memories SET embedding=?, embeddingModel=?').run(blob, key())
  const items = memory.list()
  const get = (i: number) => memory.resolveDocumentEmbedding(items.find(item => item.id === ids[i])!, LOCAL_MODEL_KEY)
  const provider = vi.fn<CloudEmbedService['embed']>().mockResolvedValue(null)
  cloud.embed = provider
  vi.spyOn(embedder, 'embedLocalTextAsync').mockImplementation(async text => localVector(text))
  vi.spyOn(embedder, 'embedLocalTextSync').mockImplementation(localVector)
  const batch = vi.spyOn(embedder, 'embedLocalBatchAsync').mockImplementation(async texts => {
    db.prepare('UPDATE memories SET contentRevision=contentRevision+1 WHERE id=?').run(ids[0])
    memory.forget(ids[1]!)
    return texts.map(localVector)
  })
  await memory.prepareQueryEmbedding('offline')
  memory.recall({ query: 'offline', limit: 1 })
  await memory.syncEmbeddings()
  expect(provider).toHaveBeenCalledOnce()
  expect(batch.mock.calls.map(call => call[0].length)).toEqual([64])
  expect(get(0)).toBeNull()
  expect(get(1)).toBeNull()
  expect(get(2)?.modelKey).toBe(LOCAL_MODEL_KEY)
  expect(get(64)).toBeNull()
  expect(db.prepare('SELECT count(*) FROM memories WHERE embedding=? AND embeddingModel=?').pluck().get(blob, key())).toBe(300)
})

test('取消首个话题不会中止另一个话题共享的查询', async () => {
  const { memory, cloud, key, batches, delay } = fixture()
  const release = delay(() => true)
  const provider = vi.spyOn(cloud, 'embed')
  const a = new AbortController()
  const b = new AbortController()
  const text = 'shared query'
  let cancelled = false
  const first = memory.prepareQueryEmbedding(text, a.signal).then(() => { cancelled = true })
  const second = memory.prepareQueryEmbedding(text, b.signal)
  a.abort()
  await tick()
  expect.soft(cancelled).toBe(true)
  expect.soft(provider.mock.calls[0]![1]?.aborted).toBe(false)
  release()
  await Promise.all([first, second])
  expect(batches).toEqual([[text]])
  expect(memory.resolveQueryEmbeddingSync(text).modelKey).toBe(key())
  expect(getEventListeners(b.signal, 'abort')).toHaveLength(0)
  await memory.syncEmbeddings()
})

test.each(['cancel', 'close'])('所有等待者撤销或关库时取消上游查询，即使传输忽略信号也能结束 %s', async reason => {
  const { db, memory, cloud, delay, key } = fixture()
  const release = delay(() => true)
  const provider = vi.spyOn(cloud, 'embed')
  const a = new AbortController()
  const b = new AbortController()
  const text = 'cancel pending'
  let done = 0
  const requests = [a, b].map(c => memory.prepareQueryEmbedding(text, c.signal).then(() => { done++ }))
  if (reason === 'close') db.close()
  else {
    b.abort()
    expect(provider.mock.calls[0]![1]?.aborted).toBe(false)
    a.abort()
  }
  await tick()
  expect.soft(done).toBe(2)
  expect.soft(provider.mock.calls[0]![1]?.aborted).toBe(true)
  release()
  await Promise.all(requests)
  await tick()
  expect(embedder.getCachedCloudQueryEmbedding(text, key())).toBeNull()
  expect(getEventListeners(a.signal, 'abort')).toHaveLength(0)
})

test('迟到的本机查询不能打断新云端写入', async () => {
  const { memory, config, add, stored, key, delay, cloud } = fixture()
  config.enabled = false
  let finish!: (value: ParsedEmbedding) => void
  vi.spyOn(embedder, 'embedLocalTextAsync').mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const local = memory.prepareQueryEmbedding('old local')
  config.enabled = true
  const release = delay(() => true)
  const provider = vi.spyOn(cloud, 'embed')
  const item = add('fresh')
  await tick()
  finish(localVector('old local'))
  await local
  expect.soft(provider.mock.calls[0]![1]?.aborted).toBe(false)
  release()
  await memory.syncEmbeddings()
  expect(stored(item.id)?.modelKey).toBe(key())
})

test.each(['rollback', 'remove'])('本机文档推理 %s 后未提交文本不进入全局缓存', async mode => {
  const { memory, db, seed, config, stored } = fixture()
  config.enabled = false
  const ids = seed(2)
  vi.spyOn(embedder, 'embedLocalTextAsync').mockImplementation(async text => localVector(text))
  if (mode === 'rollback') db.exec(`CREATE TRIGGER deny_local BEFORE UPDATE OF embedding ON memories WHEN OLD.rowid=2
    BEGIN SELECT RAISE(ABORT,'offline'); END`)
  vi.spyOn(native, 'invokeNativeAsync').mockImplementation(async ({ texts }) => {
    if (mode === 'remove') memory.removeOne(ids[0]!)
    return {
      ok: true, available: true, dim: 8,
      items: texts!.map(text => ({
        dense: Buffer.from(vector(text).buffer).toString('base64'), tokens: [], weights: [], langs: [], vecs: '',
      })),
    }
  })
  await memory.prepareQueryEmbedding('audit')
  await memory.syncEmbeddings()
  expect(stored(ids[0]!)).toBe(mode === 'remove' ? undefined : null)
  expect(embedder.peekCachedLocalEmbedding('sample0')).toBeNull()
  if (mode === 'rollback') expect(embedder.peekCachedLocalEmbedding('sample1')).toBeNull()
  else expect(stored(ids[1]!)?.modelKey).toBe(LOCAL_MODEL_KEY)
})

test('反复成功的文档批次归还取消监听器，数据库关闭信号不积累监听器', async () => {
  const { memory, db, add, cloud } = fixture()
  const close = (db as typeof db & { closeSignal: AbortSignal }).closeSignal
  const signals: AbortSignal[] = []
  const embed = cloud.embed
  cloud.embed = (texts, signal) => {
    signals.push(signal!)
    return embed(texts, signal)
  }
  for (let i = 0; i < 30; i++) {
    add('entry ' + i)
    await memory.syncEmbeddings()
  }
  expect(signals).toHaveLength(30)
  expect(signals.filter(signal => getEventListeners(signal, 'abort').length)).toHaveLength(0)
  expect(getEventListeners(close, 'abort')).toHaveLength(0)
})

test('大量写入遇到持续故障时不退化为逐条云端重试，恢复后单条编辑可继续', async () => {
  const { seed, memory, cloud, stored, key } = fixture()
  const ids = seed(300)
  const original = cloud.embed
  const offline = vi.fn<CloudEmbedService['embed']>().mockResolvedValue(null)
  cloud.embed = offline
  for (const id of ids) memory.promote(id, { text: id })
  await memory.syncEmbeddings()
  expect(offline.mock.calls.length).toBeLessThanOrEqual(8)
  cloud.embed = original
  memory.updateInline(ids[0]!, { text: 'after outage' })
  await memory.syncEmbeddings()
  expect(stored(ids[0]!)?.modelKey).toBe(key())
})

test('单独同步召回仍能安排一批云端文档，已准备的离线查询不会切回云端', async () => {
  const { seed, memory, batches } = fixture()
  seed(300)
  vi.spyOn(embedder, 'embedLocalTextSync').mockImplementation(localVector)
  memory.recall({ query: 'sample11', limit: 1 })
  await memory.syncEmbeddings()
  expect(batches.map(items => items.length)).toEqual([64])
})
