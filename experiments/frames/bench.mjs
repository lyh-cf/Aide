import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scheduleSamples } from '../schedule.mjs'
import { decoderArgs, extract, frameBytes, outputLimit, checkOutput } from './decode.mjs'
import { digest, makeSamples } from './fixtures.mjs'
import { trial } from './faults.mjs'

function colors(data, width = 160, height = 90) {
  const bytes = width * height * 3
  assert.equal(data.length % bytes, 0)
  return Array.from({ length: data.length / bytes }, (_, i) => {
    const at = i * bytes + 3 * (height / 2 * width + width / 2)
    const rgb = [...data.subarray(at, at + 3)]
    assert.ok(Math.max(...rgb) >= 100 && rgb.filter((n) => n > 20).length === 1)
    return 'RGB'[rgb.indexOf(Math.max(...rgb))]
  }).join('')
}

function compare(home, sample, baseline = false) {
  const fd = openSync(sample.path, 'r')
  try {
    const args = baseline ? [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'fd', '-f', 'mov', '-i', 'fd:', '-map', '0:v:0',
      '-frames:v', '3', '-an', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ] : decoderArgs(sample)
    const timed = !baseline && process.platform === 'darwin'
    const result = spawnSync(timed ? '/usr/bin/time' : 'ffmpeg', timed ? ['-l', 'ffmpeg', ...args] : args, {
      stdio: [fd, 'pipe', 'pipe'], cwd: home, maxBuffer: baseline ? 2073600 : outputLimit + 16 * 1024,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LC_ALL: 'C' },
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr?.toString())
    const peakBytes = timed ? Number(result.stderr.toString().match(/(\d+)\s+maximum resident set size/)?.[1]) : null
    if (timed) assert.ok(peakBytes > 0)
    return { data: result.stdout, peakBytes }
  } finally {
    closeSync(fd)
  }
}

function pixelControl(home, sample) {
  return [2304000, 9000000].map((maxPixels) => {
    const fd = openSync(sample.path, 'r')
    try {
      const args = decoderArgs(sample)
      args[args.indexOf('-max_pixels') + 1] = String(maxPixels)
      const result = spawnSync('ffmpeg', args, {
        stdio: [fd, 'pipe', 'pipe'], cwd: home, timeout: 5000, killSignal: 'SIGKILL',
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LC_ALL: 'C' },
      })
      const rejected = result.stderr.toString().includes('exceeds specified max pixel count')
      if (maxPixels === 2304000) {
        assert.ok(result.status !== 0 && rejected && !result.stdout.length)
      } else {
        assert.equal(result.status, 0)
        assert.equal(colors(result.stdout), 'R')
      }
      return { maxPixels, rejected, bytes: result.stdout.length, exit: result.status }
    } finally {
      closeSync(fd)
    }
  })
}

const home = mkdtempSync(join(tmpdir(), 'aide-frames-'))
const report = { node: process.version, platform: process.platform, arch: process.arch, frames: [], memory: [], faults: [] }
try {
  const { samples, version } = makeSamples(home)
  report.ffmpeg = version
  const initial = readdirSync(home).sort()
  const baseline = compare(home, samples.get('360p'), true).data
  report.baseline = { bytes: baseline.length, colors: colors(baseline, 640, 360) }
  assert.deepEqual(report.baseline, { bytes: 2073600, colors: 'RRR' })
  const healthy = new Map()
  let launches = 0
  const read = scheduleSamples(samples, async (key, signal) => extract(samples.get(key), home, signal, () => { launches++ }))
  await assert.rejects(read('outside.mp4'), /未登记/)
  await assert.rejects(read('360p', { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(launches, 0)
  for (const [key, expected] of [['360p', 'RGB'], ['1080p', 'RGB'], ['blue.mp4', 'BB'], ['green.webm', 'GG'], ['short', 'R']]) {
    const data = await read(key)
    assert.equal(colors(data), expected)
    assert.equal(data.length, expected.length * frameBytes)
    if (key === 'short') assert.deepEqual([...data.subarray(0, 3)], [0, 0, 0])
    healthy.set(key, data)
    report.frames.push({ key, bytes: data.length, colors: colors(data) })
  }
  report.pixelControl = pixelControl(home, samples.get('4k'))
  for (const key of ['4k', 'invalid']) await assert.rejects(read(key), /视频解码失败/)
  await assert.rejects(extract(samples.get('360p'), home, AbortSignal.timeout(5000), undefined, outputLimit - 1), /帧输出超限/)
  for (const size of [0, frameBytes - 1, outputLimit + 1]) assert.throws(() => checkOutput(Buffer.alloc(size)), /不完整或超限/)
  report.rejected = ['unregistered', 'preAborted', '4k', 'invalid', 'overLimit', 'empty', 'incomplete', 'oversized']
  for (let i = 0; i < 5; i++) {
    for (const key of i % 2 ? ['1080p', '360p'] : ['360p', '1080p']) {
      const { data, peakBytes } = compare(home, samples.get(key))
      assert.deepEqual(data, healthy.get(key))
      report.memory.push({ key, peakBytes, bytes: data.length })
    }
    for (const mode of i % 2 ? ['timeout', 'cancel'] : ['cancel', 'timeout'])
      report.faults.push(await trial(samples, home, mode, healthy))
  }
  for (const sample of samples.values()) assert.equal(digest(sample.path), sample.digest)
  assert.deepEqual(readdirSync(home).sort(), initial)
  report.unchanged = samples.size
} finally {
  rmSync(home, { recursive: true, force: true })
  assert.ok(!existsSync(home))
}
console.log(JSON.stringify({ ...report, removed: true }, null, 2))
