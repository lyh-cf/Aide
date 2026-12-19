import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'

const home = mkdtempSync(join(tmpdir(), 'aide-page-probe-'))
const size = 27000
const first = randomUUID()
let child
try {
  const db = openDatabase(home)
  try {
    const add = db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created)
      VALUES(?,?,?,'done',?,'chat',?)`)
    const filler = 'a'.repeat(4096)
    db.transaction(() => {
      for (let i = 0; i < size; i++) {
        const answer = i === 0 ? filler.slice(0, -8) + 'EARLY001' : filler
        add.run(i === 0 ? first : randomUUID(), `合成问答 ${i}`, answer, i < size - 30 ? 1 : 2, 1700000000000 + i)
      }
    }).immediate()
  } finally {
    db.close()
  }
  child = spawn(process.execPath, ['apps/server/dist/main.js'], {
    env: { PATH: process.env.PATH, HOME: home, AIDE_HOME: home, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const address = await Promise.race([
    once(child.stdout, 'data').then(([line]) => String(line).trim()),
    once(child, 'exit').then(() => { throw Error('隔离实例启动失败') }),
  ])
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/)
  let cookie = ''
  async function call(path, body) {
    const response = await fetch(address + path, {
      method: body ? 'POST' : 'GET', headers: { origin: address, 'content-type': 'application/json', cookie },
      body: body ? JSON.stringify(body) : undefined,
    })
    assert.ok(response.ok, `请求失败 ${response.status}`)
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0]
    return response.text()
  }
  await call('/api/setup', { password: 'temporary-test-passphrase' })
  const api = '/api/private/chat'
  const raw = await call(api + '/page')
  const recent = JSON.parse(raw)
  assert.equal(recent.total, size)
  assert.equal(recent.entries.length, 60)
  assert.equal(recent.entries[0].index, size - 60)
  assert.equal(recent.entries.at(-1).turn.question, `合成问答 ${size - 1}`)
  assert.deepEqual(recent.entries.filter((entry) => entry.topicStart).map((r) => r.index), [size - 30])
  assert.ok(!raw.includes('EARLY001'))
  const hit = await call(api + '/search', { term: 'early001' })
  const matches = JSON.parse(hit)
  assert.equal(matches.total, 1)
  assert.equal(matches.items[0].id, first)
  assert.ok(matches.items[0].answer.endsWith('EARLY001'))
  const target = JSON.parse(await call(api + '/page?around=' + first))
  assert.equal(target.entries.length, 60)
  assert.equal(target.entries[0].turn.id, first)
  assert.ok(target.entries[0].turn.answer.endsWith('EARLY001'))
  console.log(JSON.stringify({ turns: size, answerBytes: size * 4096, recentBytes: Buffer.byteLength(raw),
    recentTurns: recent.entries.length, searchBytes: Buffer.byteLength(hit), locatedIndex: target.entries[0].index }))
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  rmSync(home, { recursive: true, force: true })
}
