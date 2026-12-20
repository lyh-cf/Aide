import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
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

const size = 27000
const question = '核对近期窗口'
const answer = (n) => `answer-${n}`.padEnd(4096, 'x')

function seed(home, mode) {
  const db = openDatabase(home)
  try {
    const add = db.prepare('INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,?,?,?,?)')
    const target = randomUUID()
    const at = Date.UTC(2026, 0, 2, 1)
    db.transaction(() => {
      const old = (n) => add.run(randomUUID(), `旧记录 ${n}`, answer(n), 'done', 1, 'chat', at - 86400000)
      if (mode !== 'short' && mode !== 'retry') {
        for (let n = 0; n < size - 20; n++) old(n)
      }
      for (let n = 0; n < 20; n++) {
        add.run(randomUUID(), `近期 ${n}`, answer(n), 'done', 1, n === 10 ? 'task' : 'chat', at + n * 60000)
      }
      if (mode === 'retry') {
        add.run(target, question, '未完成', 'interrupted', 1, 'chat', at + 20 * 60000)
        for (let n = 0; n < size - 20; n++) old(n)
        db.exec('UPDATE current_topic SET topic=2')
      } else if (mode !== 'new') {
        add.run(randomUUID(), '合成提案', '', 'done', 1, 'proposal', Date.now())
      }
    }).immediate()
    if (mode === 'upgrade') db.exec('ALTER TABLE turns DROP COLUMN image; DROP INDEX turns_topic_window; DROP INDEX turns_topic_time; PRAGMA user_version=41;')
    return target
  } finally {
    db.close()
  }
}

async function measure(home, mode, id) {
  if (mode === 'upgrade') {
    const times = []
    for (let n = 0; n < 2; n++) {
      const start = performance.now()
      const db = openDatabase(home)
      try {
        times.push(performance.now() - start)
        assert.equal(db.pragma('user_version', { simple: true }), 43)
        assert.equal(db.prepare("SELECT COUNT(*) FROM turns WHERE kind='chat' OR kind='task'").pluck().get(), size)
      } finally {
        db.close()
      }
    }
    console.log(JSON.stringify({ mode, upgradeMs: times[0], reopenMs: times[1] }))
    return
  }
  const db = openDatabase(home)
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    requests.push(JSON.parse(raw).messages.filter((m) => m.role !== 'system'))
    const delta = { role: 'assistant', content: '已收到' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/v1`
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base, key: 'test-only', model: 'sample' }), { mode: 0o600 })
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
    const beforeKiB = process.resourceUsage().maxRSS
    const started = performance.now()
    const status = mode === 'retry' ? chat.retry(id) : chat.ask({ id, question })
    const elapsedMs = performance.now() - started
    const afterKiB = process.resourceUsage().maxRSS
    assert.equal(status, 202)
    const deadline = Date.now() + 10000
    while (chat.get(id)?.state === 'writing' && Date.now() < deadline) await delay(10)
    const turn = chat.get(id)
    assert.equal(turn.state, 'done')
    assert.equal(turn.answer, '已收到')
    assert.equal(turn.topic, mode === 'new' ? 2 : 1)
    assert.equal(requests.length, 1)
    const messages = requests[0]
    const pairs = mode === 'new' ? 0 : 20
    assert.equal(messages.length, 2 * pairs + 1)
    for (let n = 0; n < pairs; n++) {
      const label = n === 10 ? '，后台委托到点执行，这不是用户发来的消息' : ''
      const content = `（2026/01/02 09:${String(n).padStart(2, '0')}${label}）近期 ${n}`
      assert.deepEqual(messages[n * 2], { role: 'user', content })
      assert.deepEqual(messages[n * 2 + 1], { role: 'assistant', content: answer(n) })
    }
    assert.deepEqual(messages.at(-1), { role: 'user', content: question })
    const digest = createHash('sha256').update(JSON.stringify(messages)).digest('hex')
    console.log(JSON.stringify({ mode, pairs, beforeKiB, afterKiB, elapsedMs, digest }))
  } finally {
    server.closeAllConnections()
    server.close()
    db.close()
  }
}

if (process.argv[2] === 'measure') {
  await measure(...process.argv.slice(3))
} else {
  for (let trial = 0; trial < 5; trial++) {
    for (const mode of process.argv.includes('--upgrade') ? ['upgrade'] : ['short', 'long', 'new', 'retry']) {
      const home = mkdtempSync(join(tmpdir(), 'aide-turn-window-'))
      try {
        const id = seed(home, mode)
        const child = spawnSync(process.execPath, [process.argv[1], 'measure', home, mode, id], { encoding: 'utf8' })
        assert.equal(child.status, 0, child.stderr.slice(0, 600))
        process.stdout.write(child.stdout)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  }
}
