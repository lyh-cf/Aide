#!/usr/bin/env node
// 用法：timeline-scale.mjs 100 500 2000（需先 npm run build）
import { mkdtempSync, rmSync, readFileSync, openSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
const repo = new URL('../../../../', import.meta.url).pathname.replace(/\/$/, '')
const require = createRequire(join(repo, 'apps/server/package.json'))
const Database = require('better-sqlite3')
const { chromium } = createRequire(join(repo, 'package.json'))('@playwright/test')
const sizes = process.argv.slice(2).map(Number)
const answer = (i) => `第 ${i} 轮的回答。\n\n## 要点\n\n` + Array.from({ length: 8 }, (_, k) => `- 第 ${k + 1} 条：` + '这是一段用于模拟真实回答长度的文字，'.repeat(3)).join('\n') + '\n\n```ts\nconst x = 1\n```\n'
const activity = JSON.stringify([{ tool: 'web_search', label: '联网搜索：示例', status: 'done' }, { tool: 'fetch_page', label: '读取网页：https://example.com/a', status: 'done' }])
for (const n of sizes) {
  const home = mkdtempSync(join(tmpdir(), 'aide-scale-'))
  const log = join(home, 'server.log')
  const out = openSync(log, 'a')
  const server = spawn(process.execPath, [join(repo, 'apps/server/dist/main.js')], { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME, AIDE_HOME: home, PORT: '0' }, stdio: ['ignore', out, out] })
  closeSync(out)
  try {
    let url
    for (let i = 0; i < 100 && !url; i++) { await new Promise((r) => setTimeout(r, 100)); url = /http:\/\/127\.0\.0\.1:\d+/.exec(readFileSync(log, 'utf8'))?.[0] }
    let cookie = ''
    const call = async (path, body) => {
      const res = await fetch(url + path, { method: body === undefined ? 'GET' : 'POST', headers: { origin: url, 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) })
      const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0]
      return res
    }
    await call('/api/setup', { password: 'scale-check-passphrase-1234' })
    await call('/api/private/profile', { name: 'Aide', avatar: '🌿', nickname: '' })
    const db = new Database(join(home, 'aide.sqlite'))
    const insert = db.prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created,activity) VALUES(?,?,?,'done',?,?,?,?)")
    const start = Date.now() - n * 3600_000
    db.transaction(() => { for (let i = 0; i < n; i++) insert.run(randomUUID(), `第 ${i} 个问题：帮我看看这个`, answer(i), Math.floor(i / 10) + 1, i % 3 === 0 ? 'task' : 'chat', start + i * 3600_000, activity) })()
    db.close()
    const times = []
    let bytes = 0
    for (let k = 0; k < 5; k++) {
      const t = performance.now()
      const response = await call('/api/private/chat/page')
      const body = await response.text()
      times.push(performance.now() - t)
      const { total, entries } = JSON.parse(body)
      if (!response.ok || total !== n || entries.length !== Math.min(n, 60) || entries.at(-1)?.index !== n - 1)
        throw Error('近期页的总数、轮数或末条位置不一致')
      bytes = Buffer.byteLength(body)
    }
    times.sort((a, b) => a - b)
    const browser = await chromium.launch()
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage()
    await page.goto(url)
    await page.getByLabel('密码').fill('scale-check-passphrase-1234')
    await page.getByRole('button', { name: '登录' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).waitFor()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const t0 = performance.now()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.waitForFunction((question) => {
      const turn = document.querySelector('.chat-turn.latest')
      const area = document.querySelector('.conversation-scroll')?.getBoundingClientRect()
      const rect = turn?.getBoundingClientRect()
      return turn?.textContent.includes(question) && area && rect && rect.top < area.bottom && rect.bottom > area.top
    }, `第 ${n - 1} 个问题：帮我看看这个`, { timeout: 60000 })
    const paint = performance.now() - t0
    const dom = await page.evaluate(() => ({ nodes: document.querySelectorAll('*').length, articles: document.querySelectorAll('article').length, heapMB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576) }))
    // 在页面里计时：从按键事件到下一帧绘制，避免把测试工具找元素的时间算进去
    const box = page.locator('textarea[aria-label="输入消息"]')
    await box.focus()
    await page.evaluate(() => {
      window.__keys = []
      const el = document.querySelector('textarea[aria-label="输入消息"]')
      el.addEventListener('input', () => { const t = window.__down ?? performance.now(); requestAnimationFrame(() => setTimeout(() => window.__keys.push(performance.now() - t))) })
      el.addEventListener('keydown', () => { window.__down = performance.now() })
    })
    for (const ch of 'abcdef') await page.keyboard.press(ch)
    await page.waitForTimeout(300)
    const keys = (await page.evaluate(() => window.__keys)).sort((a, b) => a - b)
    const typing = keys[Math.floor(keys.length / 2)] ?? -1
    await browser.close()
    console.log(JSON.stringify({ turns: n, apiMedianMs: Math.round(times[2]), apiBytes: bytes, apiMB: +(bytes / 1048576).toFixed(2), chatViewMs: Math.round(paint), keyMedianMs: Math.round(typing), ...dom }))
  } finally {
    server.kill()
    await new Promise((r) => setTimeout(r, 300))
    rmSync(home, { recursive: true, force: true })
  }
}
