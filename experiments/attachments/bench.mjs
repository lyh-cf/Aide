import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MiB = 1024 * 1024
const sizes = [8, 100, 128]
const trials = []

async function run(size) {
  const body = Buffer.alloc(size * MiB, 42)
  const expected = createHash('sha256').update(body).digest('hex')
  const home = mkdtempSync(join(tmpdir(), 'aide-upload-rss-'))
  const child = spawn(process.execPath, ['--import', './experiments/attachments/sample.mjs', 'apps/server/dist/main.js'], {
    env: { PATH: process.env.PATH, HOME: home, AIDE_HOME: home, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
  })
  const ended = once(child, 'exit')
  const signal = AbortSignal.timeout(30000)
  async function measure(command) {
    const reply = once(child, 'message', { signal })
    child.send(command)
    return (await reply)[0]
  }
  try {
    const origin = String((await once(child.stdout, 'data', { signal }))[0]).trim()
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    const setup = await fetch(origin + '/api/setup', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ password: randomUUID() }), signal,
    })
    assert.equal(setup.status, 204)
    const cookie = setup.headers.get('set-cookie').split(';')[0]
    assert.equal(await measure('start'), 'ready')
    const response = await fetch(origin + '/api/private/attachments', {
      method: 'POST', headers: { origin, cookie, 'content-type': 'video/mp4', 'x-aide-filename': 'sample.mp4' },
      body, signal,
    })
    assert.equal(response.status, 201)
    const file = await response.json()
    const stats = await measure('stop')
    assert.ok(stats.samples > 1, '请求窗口内没有定时样本')
    assert.equal(file.bytes, body.length)
    assert.equal(file.digest, expected)
    const path = join(home, 'attachments', file.id)
    assert.equal(statSync(path).size, body.length)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    assert.equal(hash.digest('hex'), expected)
    return { sizeMiB: size, ...stats, status: response.status, digestMatch: true }
  } finally {
    child.kill()
    await ended
    rmSync(home, { recursive: true, force: true })
  }
}

for (let round = 0; round < 5; round++) {
  for (let i = 0; i < sizes.length; i++) {
    trials.push(await run(sizes[(round + i) % sizes.length]))
  }
}

function range(rows, value) {
  const sorted = rows.map((row) => value(row) / MiB).sort((a, b) => a - b)
  return { min: sorted[0], median: sorted[2], max: sorted[4] }
}
const summary = sizes.map((sizeMiB) => {
  const rows = trials.filter((row) => row.sizeMiB === sizeMiB)
  return {
    sizeMiB,
    peakRssMiB: range(rows, (row) => row.peakRss),
    rssIncreaseMiB: range(rows, (row) => row.peakRss - row.rss),
    bufferIncreaseMiB: range(rows, (row) => row.peakBuffers - row.arrayBuffers),
  }
})
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, intervalMs: 2, summary, trials }, null, 2))
