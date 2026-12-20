import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'

const cases = [
  ['meeting', 1418, 402, 22, 8],
  ['compact', 1024, 768, 16, 18],
  ['web', 1440, 960, 14, 28],
  ['dark', 1280, 1440, 18, 36],
  ['wide', 2880, 1800, 24, 36],
  ['long', 900, 3200, 18, 78],
  ['narrow', 720, 4800, 15, 120],
  ['single', 1000, 720, 24, 12],
  ['sentence', 1536, 864, 30, 12],
  ['center', 1600, 1600, 30, 23],
  ['grid', 1440, 960, 14, 28, 'jpeg'],
  ['mobile', 828, 1792, 24, 28, 'webp'],
  ['title', 960, 1280, 72, 1],
]
const phrase = '请核对参会人数和会议地点并在出发前再次确认当天的活动编号'
const labels = ['BLUE', 'MOON', 'SAND', 'PARK', 'MINT', 'WIND', 'ROSE', 'GOLD']
const seed = Number(process.argv[2] ?? 163)
let state = seed
function draw(limit) {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0
  return Math.floor(state / 4294967296 * limit)
}

function score(lines, rows) {
  const parsed = lines.map((line) => ({
    line,
    labels: line.match(/\b(?:[A-Z]{4}|R\d{3})\b/g) ?? [],
    codes: line.match(/\b\d{6}\b/g) ?? [],
  }))
  const hits = { labels: 0, codes: 0, paired: 0, intact: 0, wrong: 0, crossed: 0, missing: [] }
  const expected = new Set(rows.map((r) => r.code))
  for (const [i, { label, code, middle }] of rows.entries()) {
    const named = parsed.filter((item) => item.labels.includes(label))
    if (named.length) hits.labels++
    if (parsed.some((item) => item.codes.includes(code))) hits.codes++
    const other = named.flatMap((item) => item.codes).filter((value) => value !== code)
    if (other.length) hits.wrong++
    if (other.some((value) => expected.has(value))) hits.crossed++
    const [item] = named
    if (named.length === 1 && item.labels.length === 1 && item.codes.length === 1 &&
        item.codes[0] === code && item.line.indexOf(label) < item.line.indexOf(code)) {
      hits.paired++
      if (item.line.replace(/\s/g, '') === label + middle + code) hits.intact++
    } else hits.missing.push(i)
  }
  return hits
}

const sample = [{ label: 'PARK', code: '345678', middle: '编号' }, { label: 'GOLD', code: '452183', middle: '编号' }]
assert.equal(score(['PARK 编号 345678', 'GOLD 编号编号 452183'], sample).intact, 1)
assert.equal(score(['PARK\t345678', 'GOLD 452183'], sample).paired, 2)
assert.equal(score(['PARK\t345678 GOLD 452183'], sample).paired, 0)
assert.equal(score(['PARK 452183', 'GOLD 345678'], sample).crossed, 2)
assert.equal(score(['PARK 345679'], sample).wrong, 1)
assert.equal(score(['345678 PARK', 'GOLD', '452183'], sample).paired, 0)

const home = mkdtempSync(join(tmpdir(), 'aide-dense-'))
const browser = await chromium.launch()
const executable = resolve(process.argv[3] ?? 'apps/server/dist/image-input')
const report = { seed, node: process.version, chromium: browser.version(), cases: [] }
try {
  const page = await browser.newPage({ offline: true })
  for (const [name, width, height, font, count, format = 'png'] of cases) {
    const codes = new Set()
    while (codes.size < count) codes.add(String(100000 + draw(900000)))
    const inline = ['single', 'sentence', 'center'].includes(name)
    const rows = [...codes].map((code, i) => ({
      label: name === 'meeting' ? labels[i] : `R${i + 101}`,
      middle: inline ? (name === 'sentence' ? phrase : '编号') : (i % 2 ? '已确认' : '待确认'),
      code, offset: draw(3) - 1,
    }))
    if (name === 'title') rows[0] = { label: 'HILL', middle: '', code: '111111', offset: 0 }
    const dark = name === 'dark' || name === 'mobile' || (seed !== 163 && name === 'compact')
    const url = await page.evaluate(({ name, width, height, font, rows, dark, inline, format }) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = dark ? '#172f27' : '#fff'
      ctx.fillRect(0, 0, width, height)
      const step = Math.floor((height - 40) / (rows.length + 1))
      if (name === 'grid') {
        ctx.fillStyle = '#d8dede'
        for (let i = 1; i <= rows.length + 1; i++) ctx.fillRect(20, i * step + 9, width - 40, 1)
        for (const x of [0.30, 0.67]) ctx.fillRect(width * x, 10, 1, height - 40)
      }
      ctx.fillStyle = dark ? '#fff' : '#122f27'
      ctx.font = `${font}px sans-serif`
      if (name === 'title') {
        ctx.font = `bold ${font}px sans-serif`
        ctx.fillText(`${rows[0].label} ${rows[0].code}`, 232, 667)
        return canvas.toDataURL()
      }
      ctx.fillText('项目代号', 40, step)
      if (!inline) {
        ctx.fillText('处理状态', width * 0.33, step)
        ctx.fillText('核对编号', width * 0.70, step)
      }
      rows.forEach(({ label, middle, code, offset }, i) => {
        const y = step * (i + 2)
        if (inline) {
          const x = name === 'sentence' ? 160 : name === 'center' ? 685 : 40
          ctx.fillText(`${label} ${middle} ${code}`, x, name === 'center' ? y + 24 : y)
        } else {
          ctx.fillText(label, 40, y)
          ctx.fillText(middle, width * 0.33, y + offset)
          ctx.fillText(code, width * 0.70, y - offset)
        }
      })
      return canvas.toDataURL(`image/${format}`, 0.90)
    }, { name, width, height, font, rows, dark, inline, format })
    assert.ok(url.startsWith(`data:image/${format};base64,`))
    const input = Buffer.from(url.split(',')[1], 'base64')
    const started = performance.now()
    const result = spawnSync('/usr/bin/time', ['-l', executable, 'text'], { cwd: home, input, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
    const ms = Math.round(performance.now() - started)
    const peakBytes = Number(result.stderr.toString().match(/(\d+)\s+maximum resident set size/)?.[1])
    assert.ok(peakBytes > 0 && ms < 15000 && [0, 4].includes(result.status), `合成样本 ${name} 处理失败 ${result.status} ${result.signal}`)
    const text = result.stdout.toString('utf8').slice(0, 12000)
    const lines = text ? text.split('\n') : []
    const hits = score(lines, rows)
    if (name === 'sentence') hits.sentences = lines.filter((line) => line.replace(/\s/g, '').includes(phrase)).length
    if (process.argv.includes('--show')) console.error(name, JSON.stringify(lines.slice(0, 7)))
    report.cases.push({ name, format, dark, width, height, font, count, ms, peakBytes, lines: lines.length,
      sha256: createHash('sha256').update(input).digest('hex'), ...hits })
  }
} finally {
  await browser.close()
  rmSync(home, { recursive: true, force: true })
}
console.log(JSON.stringify(report, null, 2))
