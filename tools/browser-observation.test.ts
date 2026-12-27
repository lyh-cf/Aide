import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import { BrowserSession } from '../apps/server/src/modules/browser/session.js'

function samplePage() {
  const events = new EventEmitter()
  let url = 'about:blank'
  const main = {}
  const respond = (status: number, frame = main, navigation = true) => {
    const response = { status: () => status, frame: () => frame, request: () => ({ isNavigationRequest: () => navigation }) }
    events.emit('response', response)
    return response
  }
  return Object.assign(events, {
    respond,
    mainFrame: () => main,
    setDefaultTimeout() {},
    isClosed: () => false,
    url: () => url,
    async goto(target: string) {
      url = target
      return respond(target.endsWith('/maintenance') ? 503 : 200)
    },
    async evaluate() {
      return { url, title: '页面', headings: ['标题'], rawRefs: [], textBlocks: ['正文'], scrollY: 0, maxScrollY: 0 }
    },
    async evaluateHandle() {
      const dispose = async () => {}
      const data = { jsonValue: () => this.evaluate(), dispose }
      return { getProperties: async () => new Map([['data', data]]), dispose }
    },
    async waitForLoadState() {},
    async waitForTimeout() {},
    async close() {},
  })
}

test('导航在主框架就绪前中断也标记加载失败，子框架失败不污染主文档', () => {
  const page = samplePage()
  const documentStatus = new WeakMap<Page, number>()
  const tab = new BrowserSession(page as unknown as Page, {
    timeout: 1000, documentStatus, validate: async url => new URL(url), findSite: () => undefined, closed() {},
  })
  tab.requestedUrl = 'https://example.invalid/page'
  const fail = (frame: () => object) => page.emit('requestfailed', {
    isNavigationRequest: () => true, url: () => tab.requestedUrl, frame,
  })
  page.respond(200)
  fail(() => ({}))
  expect(documentStatus.get(tab.page)).toBe(200)
  fail(() => { throw Error('Frame is not available') })
  expect(documentStatus.get(tab.page)).toBe(0)
  page.respond(200)
  expect(documentStatus.get(tab.page)).toBe(200)
  fail(page.mainFrame)
  expect(documentStatus.get(tab.page)).toBe(0)
})

test('主文档错误跨动作保留，子资源和其他标签页不影响基准，后续成功导航可恢复采集', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-browser-observation-'))
  const db = openDatabase(home)
  const first = samplePage()
  const pages = [first, samplePage()]
  const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue({
    async route() {}, async routeWebSocket() {}, on() {}, async close() {}, async newPage() { return pages.shift() },
  } as unknown as BrowserContext)
  const pool = openBrowserPool(db, home, { allowLoopbackTest: true })
  try {
    const url = 'http://127.0.0.1/maintenance'
    expect((await pool.executeAction({ action: 'open', url })).observation).toBeUndefined()
    first.respond(200, {})
    first.respond(200, undefined, false)
    expect((await pool.executeAction({ action: 'open', sessionKey: 'other', url: url + '/ok' })).observation).toBeDefined()
    for (const action of ['snapshot', 'extract'] as const) {
      const result = await pool.executeAction({ action })
      expect(result.text).toContain('正文')
      expect(result.observation).toBeUndefined()
    }
    expect((await pool.executeAction({ action: 'open', url: url + '/ok' })).observation).toBeDefined()
    first.respond(404)
    expect((await pool.executeAction({ action: 'snapshot' })).observation).toBeUndefined()
    first.respond(200)
    expect((await pool.executeAction({ action: 'extract' })).observation?.text).toContain('正文')
  } finally {
    await pool.shutdown()
    launch.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
