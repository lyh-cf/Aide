import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openAccount } from '../../apps/server/dist/modules/account/index.js'
import { openChat } from '../../apps/server/dist/modules/chat/index.js'
import { openDelegations } from '../../apps/server/dist/modules/delegation/index.js'
import { openAttachments } from '../../apps/server/dist/modules/attachments/index.js'
import { openMemory, shutdownLocalEmbedder } from '../../apps/server/dist/modules/memory/index.js'

const samples = {
  english: 'Compare the two scheduled trains and keep the source. ',
  chinese: '请核对日期、时间和原文，保留所有用户要求。',
  mixed: '第 19 项，ID=ab12-48，保留 origin 和 revision。\n',
  emoji: '🌊🪶🚲🌳 🏔️ ',
  dense: '甲乙丙丁 戊己庚辛 壬癸 ',
}
const prompt = '核对合成记录，不要发送。'
const preference = '长期偏好只给草稿'
const fill = (pattern, size) => pattern.repeat(Math.ceil(size / pattern.length)).slice(0, size).replace(/[\uD800-\uDBFF]$/, ' ')

async function capture(mode, pattern, background) {
  const home = mkdtempSync(join(tmpdir(), 'aide-model-budget-'))
  const db = openDatabase(home)
  const turns = []
  const attachments = openAttachments(db, home)
  const text = Array.from({ length: 7 }, (_, n) => `证据${n} ` + fill(pattern, 7996)).join('')
  const file = await attachments.createNote({ title: '合成资料', content: text })
  assert.equal(typeof file, 'object')
  const provider = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    const payload = JSON.parse(raw)
    const step = turns.length
    turns.push({ mode, background, step, raw })
    const call = step < 7
    const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: `c${step}`, type: 'function',
      function: { name: 'file_read', arguments: JSON.stringify({ attachment_id: file.id, offset: step * 8000, limit: 8000 }) } }] }
      : { role: 'assistant', content: '合成回放完成' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  try {
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    const base = `http://127.0.0.1:${provider.address().port}/v1`
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base, model: 'sample', key: 'test-only' }), { mode: 0o600 })
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const memory = openMemory(db)
    assert.equal(memory.consider({ text: preference, quote: preference, source: 'user', scope: 'global' }).status, 'stored')
    const chat = openChat(db, account.model, delegations, memory, undefined, { attachments })
    const add = db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)")
    const now = Date.now()
    const target = randomUUID()
    if (background) {
      add.run(target, prompt, '', now)
      const task = delegations.createScheduled(target, {
        goal: '合成任务', source: '合成资料', deliverable: prompt, acceptance: '标明证据', stop: '取消时停止', budget: 0,
      }, { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: now + 1000, firstBehavior: 'notify' }, now)
      assert.ok(await chat.runDelegation(task.id, task.nextRun))
    } else {
      for (let n = 0; n < 20; n++) {
        const prefix = mode === 'longQuestions' ? fill(pattern, 4200) : ''
        add.run(randomUUID(), prefix + `约束${n}只留草稿`, `开头${n} ` + fill(pattern, 4800) + ` 结尾${n}`, now)
      }
      assert.equal(chat.ask({ id: target, question: prompt }), 202)
      const end = Date.now() + 15000
      while (chat.get(target)?.state === 'writing' && Date.now() < end) await delay(10)
      assert.equal(chat.get(target)?.answer, '合成回放完成')
    }
    assert.equal(turns.length, 8)
    for (const row of turns) {
      const { messages, tools, max_completion_tokens, max_tokens } = JSON.parse(row.raw)
      assert.equal(max_completion_tokens ?? max_tokens, 16384)
      assert.ok(messages[0].content.includes(preference))
      assert.ok(tools.some((t) => t.function.name === 'file_read'))
      const current = messages.findIndex((m) => m.role === 'user' && m.content.includes(prompt))
      assert.equal(current, background ? 1 : 41)
      if (!background) for (let n = 0; n < 20; n++) {
        assert.ok(messages[2 * n + 1].content.endsWith(`约束${n}只留草稿`))
        assert.ok(messages[2 * n + 2].content.startsWith(`开头${n} `) && messages[2 * n + 2].content.endsWith(` 结尾${n}`))
      }
      const results = messages.filter((m) => m.role === 'tool')
      assert.equal(results.length, row.step)
      assert.deepEqual(results.map((m) => m.tool_call_id), messages.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []))
      if (row.step) assert.ok(results.at(-1).content.includes(`证据${row.step - 1} `))
      process.stdout.write(JSON.stringify(row) + '\n')
    }
  } finally {
    provider.closeAllConnections()
    provider.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

try {
  for (const [mode, text] of Object.entries(samples)) {
    await capture(mode, text, false)
    await capture(mode, text, true)
  }
  await capture('longQuestions', samples.dense, false)
} finally {
  shutdownLocalEmbedder()
}
