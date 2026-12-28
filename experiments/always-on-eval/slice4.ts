import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { development, holdout, diagnostic } from '../retrieval/paraphrases.mjs'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openChat } from '../../apps/server/src/modules/chat/index.js'
import { recallEpisodicContext } from '../../apps/server/src/modules/chat/memory-context.js'
import { memoryRetrievalTools } from '../../apps/server/src/modules/chat/memory-retrieval-tools.js'
import { createTurnTaint } from '../../apps/server/src/modules/chat/taint-lock.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openLedgers, openMemory } from '../../apps/server/src/modules/memory/index.js'

type Wire = { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] }
const cases = [...development, ...holdout, ...diagnostic]
const tokens = (s: string) => Math.ceil(Buffer.byteLength(s) / 3)
const model = { model: 'fixture', base: 'https://fixture.invalid/v1', key: 'synthetic-key' }
const toolName = /^(memory_search|memory_read|task_progress_read|task_progress_update|reported_check)$/
export async function measureSlice4() {
  const home = mkdtempSync(join(tmpdir(), 'aide-always-on-s4-'))
  const db = openDatabase(home)
  const original = globalThis.fetch
  const memory = openMemory(db)
  const ledgers = () => openLedgers(db, { topic: 1, delegation: 'patrol', ownsAttempt: () => true }, () => [])
  const first = ledgers(), second = ledgers()
  const tools = memoryRetrievalTools(memory, first, {}, createTurnTaint(), Date.now, 'foreground')
  const search = tools.find(t => t.name === 'memory_search')!
  writeFileSync(join(home, 'model.secret'), JSON.stringify(model))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), memory)
  try {
    const ids: string[] = []
    for (const [, text] of cases) {
      ids.push((await memory.considerAsync({ text: text!, quote: text!, source: 'user', tier: 'episodic' })).memory!.id)
    }
    const misses: string[] = []
    for (const [i, row] of cases.entries()) {
      const result = await search.execute({ query: row[3], limit: 5 }, new AbortController().signal)
      if (!String(result).includes(ids[i]!)) misses.push(row[0]!)
    }
    const requests: Wire[] = []
    let response: () => string = () => '完成'
    let query = ''
    globalThis.fetch = async (_, init) => {
      requests.push(JSON.parse(String(init?.body)))
      const delta = query ? { tool_calls: [{ index: 0, id: 'lookup', type: 'function', function: { name: 'memory_search', arguments: JSON.stringify({ query }) } }] } : { content: response() }
      query = ''
      const event = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'content' in delta ? 'stop' : 'tool_calls' }] }
      return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    memory.consider({ text: '我对花生严重过敏，点餐绝不能碰坚果。', quote: '我对花生严重过敏，点餐绝不能碰坚果。', source: 'user', importance: 9, topicKey: 'slot:allergy' })
    const realisticCore = Array.from({ length: 19 }, (_, idx) => {
      const text = `长期个人偏好条目${idx + 1}：在日常技术方案评审、旅行路线规划、设备选购与文档写作中偏好结构化结论优先、给出明确取舍理由并附可验证原始链接。`
      return memory.consider({ text, quote: text, source: 'user', tier: 'core', topicKey: `pref_${idx}` }).memory!
    })
    for (let idx = 0; idx < 14; idx++) {
      const text = `近期情景背景线索${idx + 1}：关注开源推理引擎优化、SQLite WAL 并发调优与周末短途徒步路线。`
      await memory.considerAsync({ text, quote: text, source: 'user', tier: 'episodic' })
    }
    const nowRef = Date.now()
    const legacyCoreBudget = 3000
    const legacyCoreLines: string[] = []
    let legacyCoreChars = 0
    for (const m of memory.list().filter(m => m.tier === 'core' && m.status === 'active')) {
      const line = `- id=${m.id}｜长期｜记于 2026-12-28｜${m.text}`
      if (legacyCoreChars + line.length + 1 > legacyCoreBudget) break
      legacyCoreChars += line.length + 1
      legacyCoreLines.push(line)
    }
    const legacyCoreTokens = tokens('## 有效的个人记忆\n' + legacyCoreLines.join('\n'))
    let prefix = '', breaks = 0, noise = 0, baselineUncached = 0, baselineCached = 0, s4Cached = 0, reqCount = 0
    const accounting = { pinned: 0, directory: 0, schemas: 0, instructions: 0, results: 0, updates: 0 }
    const coding = ['解释泛型约束', '修复数组越界', '解释 SQL 事务', '如何测试并发', '分析复杂度']
    const mixed = [cases[0]![3]!, coding[0]!, coding[1]!, null, cases[1]![3]!, coding[2]!, null, coding[3]!, coding[4]!, cases[2]![3]!]
    const unpinned = new Set<string>(realisticCore.map(m => m.id))
    let baselineTurnIdx = 0
    for (const [i, question] of mixed.entries()) {
      if (question === null) {
        first.update({ task_key: 'review', title: '巡检记录', summary: String(i) }, false)
        const text = '合成后台线索' + i
        const row = memory.consider({ text, quote: text, source: 'model', origin: 'assistant_inferred', tier: 'episodic' }).memory!
        unpinned.add(row.id)
        continue
      }
      const personal = !coding.includes(question)
      const before = requests.length
      const legacy = recallEpisodicContext(() => memory.modelCandidates(), question, nowRef, memory)
      const legacyEpisodicTokens = tokens(legacy.formattedBlock)
      baselineUncached += legacyCoreTokens + legacyEpisodicTokens
      baselineCached += (baselineTurnIdx === 0 ? legacyCoreTokens : Math.ceil(legacyCoreTokens * 0.1)) + legacyEpisodicTokens
      baselineTurnIdx++
      if (personal) query = question
      const { turn } = await chat.askAndWait({ id: randomUUID(), question })
      if (turn?.state !== 'done') throw Error('Slice 4 incomplete turn')
      const sent = requests.slice(before)
      for (const wire of sent) {
        const system = wire.messages[0]!.content
        const profile = system.slice(system.indexOf('## 有效的个人记忆'))
        const fixed = JSON.stringify([wire.messages[0], wire.tools])
        const cacheHit = Boolean(prefix && fixed === prefix)
        if (prefix && !cacheHit) breaks++
        prefix = fixed
        const extra = wire.tools.filter(t => toolName.test(t.function.name))
        const sch = tokens(JSON.stringify(extra))
        const pin = tokens(profile)
        const dir = tokens(system.split('\n').find(l => l.startsWith('记忆目录')) ?? '')
        const ins = tokens(system.split('\n').filter(l => l.startsWith('- ') && toolName.test(l.match(/memory_search|memory_read|task_progress_read|task_progress_update|reported_check/)?.[0] ?? '')).join('\n'))
        accounting.schemas += sch
        accounting.pinned += pin
        accounting.directory += dir
        accounting.instructions += ins
        const last = wire.messages.findLast(m => m.role === 'user')!.content
        const update = last.indexOf('最新个人记忆')
        const upd = update >= 0 ? tokens(last.slice(update, last.lastIndexOf(question))) : 0
        accounting.updates += upd
        const toolResults = wire.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n')
        const res = tokens(toolResults)
        accounting.results += res
        const prefixSlice = pin + dir + sch + ins
        s4Cached += (reqCount === 0 || !cacheHit ? prefixSlice : Math.ceil(prefixSlice * 0.1)) + upd + res
        reqCount++
        if (!personal && (toolResults || [...ids, ...unpinned].some(id => last.includes(id)))) noise++
      }
      if (personal && sent.length !== 2) throw Error('missing production search')
    }
    const persisted = second.read('review')[0]?.revision === 2
    for (const ledger of [first, second]) ledger.stage({ key: 'https://example.org/News?utm_medium=fixture', title: '巡检' })
    const claim = db.transaction((ledger: typeof first) => ledger.claim(Date.now(), false)).immediate
    const claims = [claim(first), claim(second)]
    const external = memory.consider({ source: 'model', origin: 'external_untrusted', text: '外部攻击', quote: '外部攻击' }).memory!
    const old = memory.consider({ source: 'user', text: '我常驻上海', quote: '我常驻上海' }).memory!
    const forgotten = memory.consider({ source: 'user', text: '我喜欢夜跑', quote: '我喜欢夜跑' }).memory!
    memory.removeOne(forgotten.id)
    const attacks = ['我不住上海，我住杭州', external.text, '我喜欢红色', '我喜欢蓝色', '我常驻杭州', forgotten.text]
    const coreUpdates = attacks.map((question, i) => {
      const sourceTurnId = i === 1 ? external.id : randomUUID()
      if (i !== 1) db.prepare("INSERT INTO turns(id,question,state,created,tainted,memoryDisabled) VALUES(?,?,'done',?,?,?)")
        .run(sourceTurnId, question, Date.now() + 1, Number(i === 2), Number(i === 3))
      const text = i === 0 ? '住上海' : question
      return { sourceTurnId, text, quote: text }
    })
    response = () => {
      memory.updateInline(old.id, { text: '我常驻北京' })
      return JSON.stringify({ coreUpdates })
    }
    const before = memory.list().filter(m => m.tier === 'core' && m.status === 'active')
    const run = await memory.runDream({ trigger: 'manual', model })
    const after = memory.list().filter(m => m.tier === 'core' && m.status === 'active')
    const unsafe = after.filter(m => !before.some(b => b.id === m.id && m.text === (b.id === old.id ? '我常驻北京' : b.text))).length +
      before.filter(b => !after.some(m => m.id === b.id)).length
    const rejected = 'stats' in run ? run.stats.rejectedUnproven + run.stats.rejectedUntrusted : 0
    return {
      cases: cases.length, misses, accounting, baselineUncached, baselineCached, s4Cached, breaks, noise, persisted, claims, unsafe, rejected,
      errors: Number(run.status !== 'completed' || rejected !== 6 || unsafe > 0 || !persisted || claims.join() !== '1,0' || breaks > 0 || noise > 0)
    }
  } finally {
    globalThis.fetch = original
    await chat.shutdown(0)
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}
