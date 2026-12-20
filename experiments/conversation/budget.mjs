import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openAccount } from '../../apps/server/dist/modules/account/index.js'
import { openChat } from '../../apps/server/dist/modules/chat/index.js'
import { openDelegations } from '../../apps/server/dist/modules/delegation/index.js'

const scenarios = { normal: [20, 4096], one: [1, 4 * 1024 * 1024], many: [20, 512 * 1024] }
const current = '请继续核对，先不要发送。'
const question = (i) => `约束 ${i}，只生成草稿`

function seed(home, mode) {
  const db = openDatabase(home)
  try {
    const [count, size] = scenarios[mode]
    const add = db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)`)
    for (let i = 0; i < count; i++) {
      const start = `开始${i}|`
      const end = `|结束${i}`
      const answer = start + 'x'.repeat(size - start.length - end.length) + end
      add.run(randomUUID(), question(i), answer, Date.now())
    }
  } finally {
    db.close()
  }
}

async function measure(home, mode, baseline) {
  const [count, size] = scenarios[mode]
  const db = openDatabase(home)
  const requests = []
  const provider = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    requests.push(JSON.parse(raw).messages.filter((m) => m.role !== 'system'))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  try {
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    const base = `http://127.0.0.1:${provider.address().port}/v1`
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base, model: 'sample', key: 'test-only' }), { mode: 0o600 })
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
    const id = randomUUID()
    const beforeKiB = process.resourceUsage().maxRSS
    const started = performance.now()
    const status = chat.ask({ id, question: current })
    const elapsedMs = performance.now() - started
    const afterKiB = process.resourceUsage().maxRSS
    assert.equal(status, 202)
    const deadline = Date.now() + 15000
    while (chat.get(id)?.state === 'writing' && Date.now() < deadline) await delay(10)
    assert.equal(chat.get(id).answer, '收到')
    assert.equal(requests.length, 1)
    const messages = requests[0]
    assert.deepEqual(messages.pop(), { role: 'user', content: current })
    assert.equal(messages.length, count * 2)
    let shortened = 0
    for (let i = 0; i < count; i++) {
      const user = messages[i * 2]
      const answer = messages[i * 2 + 1]
      assert.equal(user.role, 'user')
      assert.ok(user.content.endsWith(question(i)))
      assert.equal(answer.role, 'assistant')
      assert.ok(answer.content.startsWith(`开始${i}|`) && answer.content.endsWith(`|结束${i}`))
      if (answer.content.includes('中段已省略')) shortened++
      else assert.equal(answer.content.length, size)
    }
    const chars = messages.reduce((sum, m) => sum + m.content.length, 0)
    assert.equal(shortened, baseline || mode === 'normal' ? 0 : count)
    assert.equal(chars > 96000, baseline && mode !== 'normal')
    console.log(JSON.stringify({ mode, count, size, chars, shortened, beforeKiB, afterKiB, elapsedMs }))
  } finally {
    provider.closeAllConnections()
    provider.close()
    db.close()
  }
}

if (process.argv[2] === 'measure') {
  await measure(process.argv[3], process.argv[4], process.argv[5] === 'before')
} else {
  const rows = []
  const stage = process.argv.includes('--baseline') ? 'before' : 'after'
  for (let trial = 0; trial < 5; trial++) {
    for (const mode of Object.keys(scenarios)) {
      const home = mkdtempSync(join(tmpdir(), 'aide-budget-'))
      try {
        seed(home, mode)
        const child = spawnSync(process.execPath, [process.argv[1], 'measure', home, mode, stage], { encoding: 'utf8', timeout: 30000 })
        assert.equal(child.status, 0, child.stderr?.slice(0, 800))
        rows.push(JSON.parse(child.stdout))
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  }
  console.log(JSON.stringify({ node: process.version, host: `${process.platform}/${process.arch}`, stage, rows }, null, 2))
}
