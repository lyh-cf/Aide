import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, onTestFinished, test, vi } from 'vitest'
import { BrowserClientMessage, BrowserServerMessage, type BrowserActivity, type BrowserSessionSummary } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import {
  detectPageGate, extractPageSnapshot, openBrowserPool, type BrowserPoolOptions, type SnapshotRefEntry,
} from '../apps/server/src/modules/browser/index.js'
import { lastBlockedRequest } from '../apps/server/src/modules/browser/ssrf.js'
import { openResponder, retainLatestBrowserThumbnails } from '../apps/server/src/modules/chat/response.js'
import { createChatRuntime, type ActivityItem } from '../apps/server/src/modules/chat/runtime.js'
import { openWorkTools } from '../apps/server/src/modules/chat/tools.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { attachBrowserLiveWebSocket, browserRoutes } from '../apps/server/src/routes/browser.js'
import { BrowserCard, LiveBrowserSessions, OpenBrowserSession, reopenBrowserCard } from '../apps/web/src/BrowserCard.js'
import { BrowserPanel } from '../apps/web/src/BrowserPanel.js'
import { acceptBrowserSelection } from '../apps/web/src/RightWorkspaceDrawer.js'
import * as live from '../apps/web/src/useBrowserLive.js'

const address = 'http://127.0.0.1/search'
const challenge = {
  url: address, title: '验证码中间页', headings: [], textBlocks: ['点击两个形状相同的物体'],
  mainTextChars: 12, hasVerificationWidget: false, verificationHint: null, hasLoginModal: false,
  loginModalHint: null, hasPasswordInput: false, hasLoggedInIndicator: false,
}

function fixture(options: BrowserPoolOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aide-cdp-'))
  const db = openDatabase(home)
  const pool = openBrowserPool(db, home, { allowLoopbackTest: true, maxConcurrent: 1, ...options })
  const site = pool.addSite({ domainOrUrl: address })
  const cookies: string[] = []
  const pageState = { ...challenge, rawRefs: [] as Omit<SnapshotRefEntry, 'irreversibleReason'>[] }
  const calls: string[] = []
  const sources: ReturnType<typeof session>[] = []
  function session(page: Page) {
    const source = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string, _params?: unknown) => {
        // A separate CDP session handles network interception. Count live video sources only.
        if (method === 'Page.startScreencast') sources.push(Object.assign(source, { page }))
        calls.push(method)
        return { data: 'seed-' + pageState.title }
      }),
      detach: vi.fn(async () => {}),
    })
    return source
  }
  const goto = vi.fn()
  const evaluate = vi.fn(async () => pageState)
  const click = vi.fn()
  const handles: { node: object; dispose: ReturnType<typeof vi.fn> }[] = []
  const pages: ReturnType<typeof makePage>[] = []
  function makePage(initial: string) {
    let url = initial, closed = false
    const main = {}
    const events = new EventEmitter()
    return Object.assign(events, {
      setDefaultTimeout() {}, isClosed: () => closed, url: () => url, context: (): BrowserContext => ctx as unknown as BrowserContext,
      title: async () => pageState.title, mainFrame: () => main, setViewportSize: vi.fn(async () => {}),
      navigate(target: string) { url = target; events.emit('framenavigated', main) },
      async goto(target: string) { goto(target); url = pageState.url = target },
      async evaluate(_fn?: unknown, pair?: { node: object }[]) {
        if (pair) return pair[0]!.node === pair[1]!.node
        return { ...await evaluate(), url }
      },
      async evaluateHandle() {
        const data = structuredClone({ ...await evaluate(), url })
        const props = new Map<string, unknown>()
        props.set('data', { jsonValue: async () => data, dispose: async () => {} })
        for (const node of pageState.rawRefs) {
          const handle = { node, click, evaluate: async () => {}, dispose: vi.fn(async () => {}) }
          handles.push(handle)
          props.set(node.ref, { asElement: () => handle, dispose: handle.dispose })
        }
        return { getProperties: async () => props, dispose: async () => {} }
      },
      async waitForLoadState() {}, async waitForTimeout() {}, async bringToFront() {},
      async close() { closed = true; events.emit('close') },
    })
  }
  function fakePage(initial = 'about:blank') {
    const page = makePage(initial)
    pages.push(page)
    return page
  }
  const ctx = {
    async route() {}, async routeWebSocket() {}, on() {}, async close() {},
    async cookies() { return cookies.map((name) => ({ name, expires: -1, value: 'test', domain: '127.0.0.1' })) },
    async clearCookies() { cookies.length = 0 },
    async newCDPSession(page: Page) {
      return session(page)
    },
    async newPage() { return fakePage() },
  }
  const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx as unknown as BrowserContext)
  onTestFinished(async () => {
    await pool.shutdown()
    launch.mockRestore()
    vi.useRealTimers()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  function peer(connectionId: string) {
    const messages: BrowserServerMessage[] = []
    const transport = {
      connectionId, bufferedAmount: 0, close: vi.fn(),
      send: (message: BrowserServerMessage) => messages.push(BrowserServerMessage.parse(message)),
    }
    const { receive, disconnect } = pool.connectLive(transport)
    return {
      messages, receive, disconnect, transport,
      frames: () => messages.filter((message) => message.type === 'frame'),
      state: () => messages.filter((message) => message.type === 'state').at(-1)!,
    }
  }
  function unlock() {
    pageState.title = '搜索结果'
    pageState.textBlocks = ['原页实例标识']
  }
  return { home, db, pool, site, pageState, cookies, sources, calls, goto, evaluate, launch, peer, unlock, pages, fakePage, click, handles }
}

test('真实 Chromium 专用 Worker 能返回结果，fetch 重定向到元数据地址被拦截且第二个标签页保持可用', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-worker-'))
  const db = openDatabase(home)
  const pool = openBrowserPool(db, home, { allowLoopbackTest: true })
  const launch = vi.spyOn(chromium, 'launchPersistentContext') // Observe the real context without replacing its transport.
  let redirects = 0
  const server = createServer((req, res) => {
    if (req.url === '/worker.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      return res.end(`onmessage = async ({ data }) => {
        postMessage('worker=' + (data * 2))
        try { await fetch('/bounce'); postMessage(' allowed') }
        catch { postMessage(' denied') }
      }`)
    }
    if (req.url === '/bounce') {
      redirects++
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(req.url === '/run' ? `<h1>计算结果</h1><output></output><script>
      const worker = new Worker('/worker.js')
      worker.onmessage = event => document.querySelector('output').textContent += event.data
      worker.postMessage(21)
    </script>` : '<h1>另一页仍可读取</h1>')
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('临时站点启动失败')
    const origin = 'http://127.0.0.1:' + address.port
    await pool.executeAction({ action: 'open', sessionKey: 'other', url: origin + '/other' })
    const ctx = await launch.mock.results[0]!.value as BrowserContext
    const other = ctx.pages().find(page => page.url() === origin + '/other')!
    await pool.executeAction({ action: 'open', sessionKey: 'worker', url: origin + '/run' })
    const owner = ctx.pages().find(page => page.url() === origin + '/run')!
    await owner.getByText('worker=42 denied', { exact: true }).waitFor({ timeout: 5000 })
    expect(redirects).toBe(1)
    expect(lastBlockedRequest(owner)?.message).toBe('已拦截受限或私网地址重定向（防 SSRF）：169.254.169.254')
    expect(other.isClosed()).toBe(false)
    expect((await pool.executeAction({ action: 'snapshot', sessionKey: 'other' })).observation?.text).toContain('另一页仍可读取')
    expect(pool.overview().sessions).toHaveLength(2)
    expect(launch).toHaveBeenCalledOnce()
  } finally {
    launch.mockRestore()
    await pool.shutdown()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 35_000)

test('短标题、指令和挑战地址与长文分开判断', () => {
  expect(detectPageGate(challenge).kind).toBe('verification_required')
  for (const instruction of ['拖动下方滑块', '点击两个形状相同的物体', '请依次点击', '请完成安全验证']) {
    const raw = { ...challenge, title: '搜索', textBlocks: [instruction] }
    expect(detectPageGate(raw).kind).toBe('verification_required')
    const docs = { ...raw, url: 'https://example.org/docs/captcha/architecture', mainTextChars: 1800, title: '安全验证' }
    expect(detectPageGate(docs).kind).toBe('none')
    expect(detectPageGate({ ...docs, hasVerificationWidget: true }).kind).toBe('verification_required')
    expect(detectPageGate({ ...docs, url: 'https://sec.example.org/' }).kind).toBe('verification_required')
  }
})

test('同一页面等待不占池，独占租约隔离画面与输入，交还复查通过后恢复原调用', async () => {
  const { pool, peer, goto, launch, sources, evaluate, cookies, unlock, site } = fixture()
  const waiting = vi.fn()
  const result = pool.executeAction({ action: 'open', url: address, onWaiting: waiting })
  await expect.poll(() => waiting.mock.calls.length).toBe(1)
  expect(pool.overview().activeTasks).toBe(0)
  const sessionId = pool.overview().activeSessionId!
  const a = peer('a'), b = peer('b')
  await a.receive({ type: 'subscribe', sessionId })
  await expect.poll(() => a.frames().length).toBe(1)
  await b.receive({ type: 'subscribe', sessionId })
  expect(b.frames()).toEqual(a.frames())
  expect(sources.length).toBe(1)
  const source = sources[0]!
  const grant = a.receive({ type: 'takeover', sessionId })
  await expect(b.receive({ type: 'takeover', sessionId })).rejects.toThrow()
  await grant
  expect(b.state()).toMatchObject({ holder: 'other', session: { controlState: 'HUMAN_TAKEOVER' } })
  expect(b.state().leaseId).toBeUndefined()
  const leaseId = a.state().leaseId!
  const input = { type: 'insertText', sessionId, leaseId, text: '输入' } as const
  await expect(b.receive(input)).rejects.toThrow()
  await expect(a.receive({ ...input, leaseId: 'wrong' })).rejects.toThrow()
  await expect(a.receive({ type: 'key', sessionId, leaseId, key: 'w', modifiers: 4 })).rejects.toThrow()
  expect(BrowserClientMessage.safeParse({ ...input, text: '字'.repeat(342) }).success).toBe(false)
  await a.receive(input)
  expect(source.send).toHaveBeenCalledWith('Input.insertText', { text: input.text })
  await a.receive({ type: 'wheel', sessionId, leaseId, x: -1, y: 900, deltaX: 2, deltaY: 3 })
  expect(source.send).toHaveBeenCalledWith('Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: 0, y: 800, deltaX: 2, deltaY: 3 })
  source.emit('Page.screencastFrame', { sessionId: 8, data: 'private' })
  expect(source.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 8 })
  expect(b.frames()).toHaveLength(1)
  evaluate.mockClear()
  for (const action of ['snapshot', 'extract', 'screenshot'] as const) {
    expect((await pool.executeAction({ action })).handoffActive).toBe(true)
  }
  expect(evaluate).not.toHaveBeenCalled()
  await a.receive({ type: 'release', sessionId, leaseId })
  expect(a.messages).toContainEqual(expect.objectContaining({ type: 'release_check', ok: false }))
  expect(waiting).toHaveBeenCalledTimes(1)
  await a.receive({ type: 'takeover', sessionId })
  expect(a.state().leaseId).not.toBe(leaseId)
  cookies.push('s_v_web_id', 'risk_token')
  unlock()
  await a.receive({ type: 'release', sessionId, leaseId: a.state().leaseId })
  expect((await result).observation?.text).toContain('原页实例标识')
  expect(waiting.mock.calls).toEqual([[true], [false]])
  expect(pool.listSites().find((s) => s.siteKey === site.siteKey)).toMatchObject({
    status: 'needs_login', pendingReason: null, pendingReminder: false,
  })
  expect(b.frames().at(-1)?.data).toBe('seed-搜索结果')
  expect(b.frames().some(({ data }) => data === 'private')).toBe(false)
  expect(goto).toHaveBeenCalledTimes(1)
  expect(launch).toHaveBeenCalledTimes(1)
  a.disconnect()
  await b.receive({ type: 'unsubscribe' })
  await expect.poll(() => source.detach.mock.calls.length).toBe(1)
  expect(source.send).toHaveBeenCalledWith('Page.stopScreencast')
  expect(pool.overview().sessions[0]?.observerCount).toBe(0)
})

test('超时和主动降级保留提醒，直接检查原页只接受登录时新增的凭证', async () => {
  const { pool, peer, pageState, cookies, site, goto, unlock } = fixture({ takeoverWaitTimeoutMs: 100, idleMs: 30 })
  vi.useFakeTimers()
  const pending = pool.executeAction({ action: 'open', url: address })
  await vi.advanceTimersByTimeAsync(120)
  expect((await pending).gated?.mode).toBe('remote_fallback')
  expect(pool.isAwake()).toBe(true)
  expect(pool.listSites().find((s) => s.siteKey === site.siteKey)?.pendingReminder).toBe(true)
  unlock()
  expect(await pool.verifySite(site.siteKey)).toMatchObject({ status: 'needs_login', pendingReminder: false })
  pageState.hasLoginModal = true
  const login = pool.executeAction({ action: 'snapshot' })
  await vi.advanceTimersByTimeAsync(0)
  const { sessionId, mode } = await pool.handoff({ siteKey: site.siteKey })
  expect(mode).toBe('web_panel')
  const a = peer('a')
  await a.receive({ type: 'subscribe', sessionId: sessionId! })
  await a.receive({ type: 'release', sessionId: sessionId!, fallbackToPublicSearch: true })
  expect((await login).text).toMatch(/web_search.*fetch_page/)
  pageState.hasLoginModal = false
  cookies.push('member')
  expect(await pool.verifySite(site.siteKey)).toMatchObject({ status: 'logged_in', pendingReminder: false })
  expect(goto).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(40)
  expect(pool.isAwake()).toBe(true)
  a.disconnect()
  await vi.advanceTimersByTimeAsync(40)
  expect(pool.isAwake()).toBe(false)
})

test('接管前页面自动写入的 Cookie 不能当作用户登录证据', async () => {
  const { pool, peer, unlock, pageState, cookies, site } = fixture()
  unlock()
  pageState.hasLoginModal = true
  const { sessionId } = await pool.handoff({ siteKey: site.siteKey })
  const viewer = peer('viewer')
  await viewer.receive({ type: 'subscribe', sessionId: sessionId! })
  cookies.push('web_session')
  await viewer.receive({ type: 'takeover', sessionId: sessionId! })
  pageState.hasLoginModal = false
  await viewer.receive({ type: 'release', sessionId: sessionId!, leaseId: viewer.state().leaseId })
  expect(viewer.messages).toContainEqual({ type: 'release_check', ok: true, siteStatus: 'needs_login' })
})

test('等页面操作完成才授予控制权，心跳续租，断连立即使租约失效', async () => {
  const { pool, peer, unlock, pageState, evaluate } = fixture()
  unlock()
  vi.useFakeTimers()
  await pool.executeAction({ action: 'open', url: address })
  const sessionId = pool.overview().activeSessionId!
  const a = peer('a'), b = peer('b')
  await a.receive({ type: 'subscribe', sessionId })
  await b.receive({ type: 'subscribe', sessionId })
  let finish!: () => void
  evaluate.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(pageState) }))
  const reading = pool.executeAction({ action: 'snapshot' })
  await vi.advanceTimersByTimeAsync(0)
  const grant = a.receive({ type: 'takeover', sessionId })
  await vi.advanceTimersByTimeAsync(0)
  expect(a.state().holder).toBe('none')
  finish()
  await reading
  await grant
  expect(a.state().holder).toBe('self')
  const leaseId = a.state().leaseId!
  await vi.advanceTimersByTimeAsync(25_000)
  await a.receive({ type: 'heartbeat', leaseId })
  await vi.advanceTimersByTimeAsync(25_000)
  expect(a.state().holder).toBe('self')
  await vi.advanceTimersByTimeAsync(5000)
  expect(a.state().holder).toBe('none')
  await expect(a.receive({ type: 'heartbeat', leaseId })).rejects.toThrow()
  await a.receive({ type: 'takeover', sessionId })
  a.disconnect()
  expect(b.state().holder).toBe('none')
  await b.receive({ type: 'takeover', sessionId })
  expect(b.state().holder).toBe('self')
})

test('交互延长等待但不超过上限，下一轮在原页重新请求接管，停止会解除等待', async () => {
  const { pool, peer, goto } = fixture({ takeoverWaitTimeoutMs: 1000, takeoverMaxActiveMs: 2500 })
  vi.useFakeTimers()
  const pending = pool.executeAction({ action: 'open', url: address })
  await vi.advanceTimersByTimeAsync(0)
  const sessionId = pool.overview().activeSessionId!
  const a = peer('a')
  await a.receive({ type: 'subscribe', sessionId })
  await a.receive({ type: 'takeover', sessionId })
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(900)
    await a.receive({ type: 'key', sessionId, leaseId: a.state().leaseId!, key: 'Enter' })
  }
  await vi.advanceTimersByTimeAsync(700)
  expect((await pending).gated?.mode).toBe('remote_fallback')
  expect(a.state().session.controlState).toBe('NEEDS_HUMAN')
  const epoch = a.state().session.controlEpoch
  const stop = new AbortController()
  const retry = pool.executeAction({ action: 'open', url: address }, stop.signal)
  await vi.advanceTimersByTimeAsync(0)
  expect(a.state().session.controlEpoch).toBeGreaterThan(epoch)
  expect(goto).toHaveBeenCalledTimes(1)
  stop.abort()
  await expect(retry).rejects.toThrow()
  expect(pool.overview().activeTasks).toBe(0)
})

test('换页迁移单条投流，慢客户端跳过中间帧，过期回执不解锁新帧', async () => {
  const { pool, peer, sources, unlock } = fixture()
  unlock()
  vi.useFakeTimers()
  await pool.executeAction({ action: 'open', url: address })
  const a = peer('a')
  await a.receive({ type: 'subscribe', sessionId: pool.overview().activeSessionId! })
  await vi.advanceTimersByTimeAsync(80)
  const old = a.frames()[0]!
  await pool.executeAction({ action: 'open', url: 'http://localhost/search' })
  expect(sources).toHaveLength(2)
  expect(sources[0]!.detach).toHaveBeenCalledTimes(1)
  const source = sources[1]!
  const frame = (sessionId: number) => source.emit('Page.screencastFrame', { sessionId, data: 'jpeg-' + sessionId })
  frame(1)
  frame(2)
  frame(3)
  const fresh = a.frames().at(-1)!
  expect(fresh.generation).toBe(old.generation + 1)
  await a.receive({ type: 'painted', seq: fresh.seq, generation: old.generation })
  await vi.advanceTimersByTimeAsync(399)
  expect(a.frames().at(-1)?.data).toBe('jpeg-1')
  await vi.advanceTimersByTimeAsync(1)
  expect(a.frames().at(-1)?.data).toBe('jpeg-3')
  a.transport.bufferedAmount = 512 * 1024
  frame(4)
  await vi.advanceTimersByTimeAsync(500)
  expect(a.frames()).toHaveLength(3)
  a.transport.bufferedAmount = 2 * 1024 * 1024
  frame(5)
  expect(a.transport.close).toHaveBeenCalled()
  expect(source.send.mock.calls.filter(([method]) => method === 'Page.screencastFrameAck')).toHaveLength(5)
})

test('WebSocket 升级按本机端口、来源和登录态检查，退出登录即时断开对应连接', async () => {
  const { pool, db, home } = fixture()
  const account = openAccount(home, db)
  const token = (await account.setup('synthetic-test-password'))!
  const { sessionId } = await pool.handoff({ url: address })
  const server = createServer()
  attachBrowserLiveWebSocket(server, pool, account)
  const host = '127.0.0.1:49152'
  const local = 'http://' + host
  function upgrade(origin: string | undefined, cookie?: string, hostHeader = host, remoteAddress = '127.0.0.1') {
    const outputs: Buffer[] = []
    const socket = Object.assign(new Duplex({
      read() {}, write(chunk, _encoding, callback) { outputs.push(Buffer.from(chunk)); callback() },
    }), { remoteAddress, localPort: 49152 })
    const req = {
      method: 'GET', url: '/api/private/browser/live', socket,
      headers: {
        host: hostHeader, origin, cookie, upgrade: 'websocket', connection: 'Upgrade',
        'sec-websocket-key': Buffer.alloc(16).toString('base64'), 'sec-websocket-version': '13',
      },
    }
    server.emit('upgrade', req, socket, Buffer.alloc(0))
    return { socket, data: () => Buffer.concat(outputs) }
  }
  const cookie = 'aide=' + token
  for (const origin of [undefined, 'null', 'http://127.0.0.1:49153', 'https://example.org']) {
    expect(upgrade(origin, cookie).data().toString()).toContain('403 Forbidden')
  }
  expect(upgrade(local).data().toString()).toContain('401 Unauthorized')
  expect(upgrade(local, cookie, host, '192.0.2.1').data().toString()).toContain('403 Forbidden')
  expect(upgrade('http://localhost:42', cookie, 'localhost:42').data().toString()).toContain('403 Forbidden')
  const connection = upgrade(local, cookie)
  expect(connection.data().toString()).toContain('101 Switching Protocols')
  function send(message: BrowserClientMessage) {
    const payload = Buffer.from(JSON.stringify(message))
    expect(payload.length).toBeLessThan(126)
    const mask = Buffer.from([9, 4, 3, 2])
    const masked = payload.map((value, i) => value ^ mask[i % 4]!)
    connection.socket.push(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]))
  }
  send({ type: 'subscribe', sessionId: sessionId! })
  send({ type: 'takeover', sessionId: sessionId! })
  await expect.poll(() => pool.overview().sessions[0]?.controlState).toBe('HUMAN_TAKEOVER')
  account.logout(token)
  expect(pool.overview().sessions[0]).toMatchObject({ controlState: 'NEEDS_HUMAN', observerCount: 0 })
  expect(connection.data().toString()).toContain('Session logged out')
  connection.socket.destroy()
  server.close()
})

test('DOM 提取在标签和值中都隐藏敏感字段，普通查询仍可见', async () => {
  const fields: Record<string, string>[] = [
    { autocomplete: 'one-time-code' }, { name: 'verifyToken' }, { id: 'otp' }, { placeholder: '验证码' },
    { 'aria-label': 'PIN' }, { type: 'email' }, { type: 'tel' }, { 'data-aide-human-secret': '' },
    { autocomplete: 'cc-number' }, { autocomplete: 'username' }, { type: 'search', name: 'q' },
  ]
  const inputs = fields.map((attrs, index) => ({
    tagName: 'INPUT', nodeType: 1, value: 'synthetic-' + index,
    getAttribute(key: string) { return key === 'value' ? this.value : attrs[key] },
    hasAttribute: (key: string) => key in attrs, closest: () => null, setAttribute() {},
    getBoundingClientRect: () => ({ width: 100, height: 25 }),
  }))
  const page = {
    evaluate: (script: string) => runInNewContext(script, {
      crypto,
      document: { querySelectorAll: (s: string) => s.startsWith('a[href], button') ? inputs : [] },
      window: { getComputedStyle: () => ({ opacity: 1 }) }, location: { href: address }, innerHeight: 800, innerWidth: 1280,
    }),
  } as unknown as Page
  const snap = await extractPageSnapshot(page)
  expect(snap.refs.map(r => r.value)).toEqual([...Array(10).fill('******'), 'synthetic-10'])
  expect(snap.formatted.replaceAll('synthetic-10', '')).not.toContain('synthetic-')
})

test.each(['insertText', 'key'] as const)('接管 %s 后交还和后续读取都不暴露无标记输入框', async (type) => {
  const { pool, peer, pageState, unlock } = fixture()
  vi.useFakeTimers()
  const pending = pool.executeAction({ action: 'open', url: address })
  await vi.advanceTimersByTimeAsync(0)
  const sessionId = pool.overview().activeSessionId!
  const a = peer('owner')
  await a.receive({ type: 'subscribe', sessionId })
  await a.receive({ type: 'takeover', sessionId })
  const leaseId = a.state().leaseId!
  await a.receive(type === 'key' ? { type, sessionId, leaseId, key: '5' } : { type, sessionId, leaseId, text: 'synthetic' })
  unlock()
  for (const tagName of ['input', 'textarea']) pageState.rawRefs.push({
    ref: tagName, tagName, inputType: 'text', role: 'textbox', label: 'field', href: null,
    value: 'synthetic', checked: null, selected: null, disabled: false,
  })
  await a.receive({ type: 'release', sessionId, leaseId })
  for (const result of [await pending, await pool.executeAction({ action: 'snapshot' })]) {
    expect(result.text).toContain('******')
    expect(JSON.stringify(result)).not.toContain('synthetic')
  }
})

test('主框架切换来源和弹窗返回都同步租约、画面与输入，禁止的地址立即关闭', async () => {
  const { pool, peer, pages, fakePage, sources, site, pageState } = fixture()
  const sessionId = (await pool.handoff({ url: address })).sessionId!
  const a = peer('owner')
  await a.receive({ type: 'subscribe', sessionId })
  await a.receive({ type: 'takeover', sessionId })
  const leaseId = a.state().leaseId!
  const opener = pages[0]!
  pageState.title = 'Identity'
  opener.navigate('http://localhost/auth')
  await expect.poll(() => a.state().session.domain).toBe('localhost')
  expect(a.state().session).toMatchObject({ title: 'Identity', url: 'http://localhost/auth', initialDomain: '127.0.0.1' })
  opener.navigate(address)
  await expect.poll(() => a.state().session.domain).toBe('127.0.0.1')
  const blocked = fakePage('file:///blocked')
  opener.emit('popup', blocked)
  await expect.poll(() => blocked.isClosed()).toBe(true)
  const popup = fakePage('http://localhost/sso')
  opener.emit('popup', popup)
  await expect.poll(() => a.state().session.url).toBe(popup.url())
  expect(popup.setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 800 })
  expect(sources[0]!.detach).toHaveBeenCalledOnce()
  expect(sources.at(-1)).toHaveProperty('page', popup)
  await a.receive({ type: 'key', sessionId, leaseId, key: 'Enter' })
  expect(sources.at(-1)!.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', expect.anything())
  await popup.close()
  await expect.poll(() => a.state().session.url).toBe(address)
  expect(a.state().leaseId).toBe(leaseId)
  expect(sources.at(-1)).toHaveProperty('page', opener)
  const second = fakePage('http://localhost/second')
  opener.emit('popup', second)
  await expect.poll(() => a.state().session.url).toBe(second.url())
  await pool.clearSiteCookies(site.siteKey)
  expect([opener.isClosed(), second.isClosed()]).toEqual([true, true])
})

test('子框架不能更改接管来源，主框架跳转到被禁止的协议会关闭会话', async () => {
  const { pool, peer, pages, pageState } = fixture()
  const { sessionId } = await pool.handoff({ url: address })
  const viewer = peer('a')
  await viewer.receive({ type: 'subscribe', sessionId: sessionId! })
  await viewer.receive({ type: 'takeover', sessionId: sessionId! })
  const page = pages[0]!
  const title = vi.spyOn(page, 'title')
  page.emit('framenavigated', { url: () => 'http://localhost/frame' })
  expect(viewer.state().session.domain).toBe('127.0.0.1')
  pageState.title = '新标题'
  page.emit('load')
  await expect.poll(() => viewer.state().session.title).toBe('新标题')
  expect(title).toHaveBeenCalledOnce()
  page.navigate('file:///denied')
  await expect.poll(() => pool.overview().sessions).toHaveLength(0)
  expect(viewer.transport.close).toHaveBeenCalledOnce()
})

test('不同路径的 open 不能继续上次等待，缓存优先淘汰普通页再淘汰旧挑战，空闲可休眠', async () => {
  const { pool, goto, pages, unlock, pageState, site } = fixture({ idleMs: 40 })
  vi.useFakeTimers()
  await pool.executeTool({ action: 'open', url: address })
  const old = pool.overview().activeSessionId
  unlock()
  const other = address + '?page=2'
  expect((await pool.executeTool({ action: 'open', url: other })).observation?.url).toBe(other)
  expect(pool.overview().activeSessionId).not.toBe(old)
  expect(goto).toHaveBeenCalledTimes(2)
  pageState.title = challenge.title
  for (let n = 0; n < 5; n++) {
    await pool.executeTool({ action: 'open', url: address + n, sessionKey: 'gate' + n })
  }
  expect(pages[0]!.isClosed()).toBe(false)
  expect(pages[1]!.isClosed()).toBe(true)
  for (let n = 5; n < 9; n++) await pool.executeTool({ action: 'open', url: address + n, sessionKey: 'gate' + n })
  expect(pages[0]!.isClosed()).toBe(true)
  expect(pool.overview().sessions).toHaveLength(6)
  await vi.advanceTimersByTimeAsync(41)
  expect(pool.isAwake()).toBe(false)
  expect(pool.listSites().find(s => s.siteKey === site.siteKey)?.pendingReminder).toBe(true)
  await pool.handoff({ siteKey: site.siteKey })
  expect(goto).toHaveBeenLastCalledWith(address + '8')
})

test('全部页面均被观察时也有硬上限，活跃租约不被驱逐', async () => {
  const { pool, peer, unlock, pages } = fixture()
  unlock()
  for (let n = 0; n < 12; n++) {
    await pool.executeTool({ action: 'open', url: address + n, sessionKey: String(n) })
    const sessionId = pool.overview().activeSessionId!
    const viewer = peer(String(n))
    await viewer.receive({ type: 'subscribe', sessionId })
    if (!n) await viewer.receive({ type: 'takeover', sessionId })
  }
  await expect(pool.executeTool({ action: 'open', url: address })).rejects.toThrow(/繁忙/)
  expect(pages).toHaveLength(12)
  expect(pool.overview().sessions[0]?.controlState).toBe('HUMAN_TAKEOVER')
})

test('无人值守的拦截按页面验证，普通同站标签不能清掉提醒', async () => {
  const { pool, site, peer, goto, pages, unlock } = fixture()
  vi.useFakeTimers()
  await pool.executeTool({ action: 'open', url: address, unattended: true })
  const gatedId = pool.overview().activeSessionId
  await vi.advanceTimersByTimeAsync(10)
  unlock()
  await pool.executeTool({ action: 'open', url: address + '/other', sessionKey: 'other' })
  const viewer = peer('viewer')
  const sessionId = pool.overview().activeSessionId!
  await viewer.receive({ type: 'subscribe', sessionId })
  await viewer.receive({ type: 'takeover', sessionId })
  await viewer.receive({ type: 'release', sessionId, leaseId: viewer.state().leaseId })
  expect(pool.listSites().find(s => s.siteKey === site.siteKey)?.pendingReminder).toBe(true)
  viewer.disconnect()
  const evaluation = vi.spyOn(pages[0]!, 'evaluate').mockResolvedValue({ ...challenge, rawRefs: [] })
  expect(await pool.verifySite(site.siteKey)).toMatchObject({ pendingReminder: true })
  expect(evaluation).toHaveBeenCalled()
  expect((await pool.handoff({ siteKey: site.siteKey })).sessionId).toBe(gatedId)
  await pages[0]!.close()
  await pool.verifySite(site.siteKey)
  expect(goto).toHaveBeenLastCalledWith(address)
})

test('主动查看普通页面后断开连接会立即交回控制权', async () => {
  const { pool, peer, unlock } = fixture()
  unlock()
  await pool.executeTool({ action: 'open', url: address })
  const sessionId = pool.overview().activeSessionId!
  const a = peer('a')
  await a.receive({ type: 'subscribe', sessionId })
  await a.receive({ type: 'takeover', sessionId })
  a.disconnect()
  expect(pool.overview().sessions[0]?.controlState).toBe('AGENT_CONTROL')
  expect((await pool.executeTool({ action: 'open', url: address + '/other' })).observation).toBeDefined()
})

test('自定义站点登出后，分析 Cookie 和无关的新会话均不能保留已登录状态', async () => {
  const { pool, site, cookies, unlock, pageState } = fixture()
  unlock()
  for (const refresh of [false, true]) {
    pageState.hasLoginModal = true
    await pool.handoff({ siteKey: site.siteKey })
    pageState.hasLoginModal = false
    cookies.splice(0, cookies.length, 'member', 'analytics')
    expect((await pool.verifySite(site.siteKey))?.status).toBe('logged_in')
    await pool.executeTool({ action: 'open', url: address })
    expect(pool.listSites().find(s => s.siteKey === site.siteKey)?.status).toBe('logged_in')
    cookies.splice(0, 1, refresh ? 'unrelated_session' : 'guest_token')
    if (refresh) await pool.refreshSites()
    else await pool.executeTool({ action: 'snapshot' })
    expect(pool.listSites().find(s => s.siteKey === site.siteKey)?.status).toBe('needs_login')
  }
})

test('独立验证页标题只在短页面触发验证', () => {
  for (const title of ['Security Verification', 'Human Verification', 'Verification Required', 'Bot Verification',
    '行为验证', '拼图验证', '点选验证', '验证中心']) {
    const raw = { ...challenge, title, textBlocks: [] }
    expect(detectPageGate(raw).kind).toBe('verification_required')
    expect(detectPageGate({ ...raw, mainTextChars: 450 }).kind).toBe('none')
  }
})

const publicCard: BrowserActivity = {
  sessionId: 'original', domain: '127.0.0.1', siteLabel: '示例', url: address, title: '公开页',
  actionLabel: '已读取页面', gateKind: 'none', gateReason: null, controlState: 'AGENT_CONTROL',
}

test('点击后跨站被拦仅限制目标站，允许再次打开公开来源页', async () => {
  const { db, home, pool, site } = fixture()
  const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { browser: pool })
  const execute = vi.spyOn(pool, 'executeAction').mockImplementation(async input => {
    if (input.action === 'click') {
      input.onActivity?.({ ...publicCard, domain: 'localhost', url: 'http://localhost/challenge' })
      return { text: 'blocked', gated: { mode: 'remote_fallback', site, kind: 'verification_required' } }
    }
    return { text: 'public' }
  })
  const tool = openWorkTools(runtime, openResponder(runtime))().find(t => t.name === 'browser')!
  const call = (args: Record<string, unknown>) => tool.execute(args, new AbortController().signal)
  const open = { action: 'open', url: 'https://public.invalid/feed' }
  expect(await call(open)).toBe('public')
  expect(await call({ action: 'click', ref: 'e1' })).toBe('blocked')
  for (const url of [address, 'http://localhost/other']) expect(await call({ action: 'open', url })).toContain('不要重试')
  expect(await call(open)).toBe('public')
  expect(execute).toHaveBeenCalledTimes(3)
})

test('一轮内保留起始与已返回快照的节点，批次结束、导航和关闭后释放旧句柄', async () => {
  const { pool, pageState, pages, unlock, handles, click } = fixture()
  unlock()
  pageState.rawRefs.push({ ref: 'e1', tagName: 'button', inputType: null, role: 'button', label: '下一步',
    href: null, value: null, checked: null, selected: null, disabled: false })
  await pool.executeAction({ action: 'open', url: address })
  const live = () => handles.filter(h => !h.dispose.mock.calls.length)
  const initial = live()[0]
  for (let i = 0; i < 2; i++) {
    await pool.executeAction({ action: 'click', ref: 'e1', batchKey: 'round' })
    expect(live()).toEqual([initial, handles.at(-1)])
  }
  expect(click).toHaveBeenCalledTimes(2)
  pool.endBatch('round')
  expect(live()).toEqual([handles.at(-1)])
  pages[0]!.navigate(address + '/other')
  expect(live()).toHaveLength(0)
  await pool.executeAction({ action: 'snapshot' })
  expect(live()).toHaveLength(1)
  await pool.shutdown()
  for (const handle of handles) expect(handle.dispose).toHaveBeenCalledTimes(1)
})

test('截图失败未返回新编号时，旧引用不能激活替换后的控件', async () => {
  const { pool, pageState, pages, unlock, click, handles } = fixture()
  unlock()
  pageState.rawRefs.push({ ref: 'e1', tagName: 'button', inputType: null, role: 'button', label: '下一步',
    href: null, value: null, checked: null, selected: null, disabled: false })
  await pool.executeAction({ action: 'open', url: address })
  pageState.rawRefs[0] = { ...pageState.rawRefs[0]! }
  Object.assign(pages[0]!, {
    locator: vi.fn(), screenshot: async () => { throw Error('截图失败') },
  })
  await expect(pool.executeAction({ action: 'screenshot' })).rejects.toThrow('截图失败')
  expect(handles[0]!.dispose).not.toHaveBeenCalled()
  expect(handles[1]!.dispose).toHaveBeenCalledOnce()
  expect(await pool.executeAction({ action: 'click', ref: 'e1' })).toMatchObject({ staleRef: true })
  expect(click).not.toHaveBeenCalled()
})

test('点击跳转后的挑战超时，重新打开来源页不会恢复目标站的等待', async () => {
  const { pool, pageState, pages, unlock, click } = fixture({ takeoverWaitTimeoutMs: 50 })
  vi.useFakeTimers()
  unlock()
  const target = 'http://localhost/challenge'
  pageState.rawRefs.push({ ref: 'e1', tagName: 'a', inputType: null, role: 'link', label: '详情', href: target,
    value: null, checked: null, selected: null, disabled: false })
  await pool.executeAction({ action: 'open', url: address })
  const page = pages[0]!
  click.mockImplementation(() => page.navigate(target))
  const clicked = pool.executeAction({ action: 'click', ref: 'e1' })
  await vi.advanceTimersByTimeAsync(55)
  expect((await clicked).gated?.mode).toBe('remote_fallback')
  const reopened = pool.executeAction({ action: 'open', url: address })
  await vi.advanceTimersByTimeAsync(55)
  expect((await reopened).observation?.url).toBe(address)
  expect(pool.overview().sessions.map(s => s.url)).toEqual([target, address])
})

test('后台接管通知不能替换当前租约，用户点击仍可选择，重复轮询不再弹出', () => {
  const seen = new Map<string, number>()
  const automatic = { sessionId: 'other', controlEpoch: 2 }
  expect(acceptBrowserSelection(automatic, true, seen)).toBe(false)
  expect(acceptBrowserSelection({ sessionId: 'other' }, true, seen)).toBe(true)
  expect(acceptBrowserSelection(automatic, false, seen)).toBe(true)
  expect(acceptBrowserSelection(automatic, false, seen)).toBe(false)
})

test('只有等待中的会话显示和接受公开搜索，手动登录与超时后均无此入口', async () => {
  const { pool, peer, site } = fixture({ takeoverWaitTimeoutMs: 100 })
  vi.useFakeTimers()
  const sessionId = (await pool.handoff({ siteKey: site.siteKey })).sessionId!
  let a = peer('a')
  await a.receive({ type: 'subscribe', sessionId })
  const fallback = () => a.receive({ type: 'release', sessionId, leaseId: a.state().leaseId, fallbackToPublicSearch: true })
  const mock = vi.spyOn(live, 'useBrowserLive')
  onTestFinished(() => { mock.mockRestore() })
  const panel = () => {
    mock.mockReturnValue({
      canvas: { current: null }, state: a.state(), checking: false, disconnected: false, notice: '',
      send: vi.fn(), takeover: vi.fn(), release: vi.fn(), reconnect: vi.fn(),
    })
    return renderToStaticMarkup(createElement(BrowserPanel, { sessionId, onClose: vi.fn() }))
  }
  expect(panel()).not.toContain('改用公开搜索')
  await expect(fallback()).rejects.toThrow('当前没有等待中的对话任务')
  await a.receive({ type: 'takeover', sessionId })
  await expect(fallback()).rejects.toThrow('当前没有等待中的对话任务')
  expect(a.state().holder).toBe('self')
  a.disconnect()
  a = peer('b')
  await a.receive({ type: 'subscribe', sessionId })
  const pending = pool.executeAction({ action: 'open', url: address, sessionKey: 'site:' + site.siteKey })
  await vi.advanceTimersByTimeAsync(0)
  expect(a.state().session.turnWaiting).toBe(true)
  expect(panel()).toContain('改用公开搜索')
  await vi.advanceTimersByTimeAsync(110)
  expect((await pending).gated?.mode).toBe('remote_fallback')
  expect(a.state().session.turnWaiting).toBe(false)
  expect(panel()).not.toContain('改用公开搜索')
  await expect(fallback()).rejects.toThrow('当前没有等待')
})

test('历史卡片重新请求原地址，不复用已跳转的会话，不为公开页伪造登录提示', async () => {
  const { pool, unlock, goto, site, pageState } = fixture()
  unlock()
  const routes = browserRoutes(pool)
  const post = vi.fn((_url: string, init: RequestInit) => routes.request('/handoff', init))
  vi.stubGlobal('fetch', post)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const id = await reopenBrowserCard(publicCard)
  expect(post.mock.calls[0]?.[0]).toBe('/api/private/browser/handoff')
  expect(JSON.parse(String(post.mock.calls[0]?.[1].body))).toEqual({ url: address, label: '示例', takeover: false })
  expect(pool.overview().sessions[0]).toMatchObject({ sessionId: id, url: address, controlState: 'AGENT_CONTROL' })
  expect(pool.listSites().find(s => s.siteKey === site.siteKey)?.pendingReminder).toBe(false)
  const markup = (sessions: BrowserSessionSummary[]) => renderToStaticMarkup(
    createElement(LiveBrowserSessions.Provider, { value: sessions },
      createElement(OpenBrowserSession.Provider, { value: id },
        createElement(BrowserCard, { browser: { ...publicCard, sessionId: id }, active: false }))))
  const session = pool.overview().sessions[0]!
  expect(markup([session])).toContain('已在右侧分栏打开')
  expect(markup([])).not.toContain('已在右侧分栏打开')
  expect(markup([{ ...session, domain: 'elsewhere.invalid' }])).not.toContain('已在右侧分栏打开')
  expect(await reopenBrowserCard(publicCard)).toBe(id)
  const another = await pool.handoff({ url: address + '/other', takeover: false })
  expect(another.sessionId).not.toBe(id)
  await pool.closeIdleNow()
  pageState.title = challenge.title
  expect(await reopenBrowserCard(publicCard)).not.toBe(id)
  expect(goto).toHaveBeenLastCalledWith(address)
  expect(pool.overview().sessions[0]).toMatchObject({ controlState: 'NEEDS_HUMAN', turnWaiting: false })
  const otherGate = await reopenBrowserCard({ ...publicCard, url: address + '/gate',
    controlState: 'NEEDS_HUMAN', gateKind: 'verification_required' })
  expect(JSON.parse(String(post.mock.calls.at(-1)?.[1].body)).takeover).toBe(true)
  expect(pool.overview().sessions.find(s => s.sessionId === otherGate)?.url).toBe(address + '/gate')
})

test.each([3000, 31000])('冷启动至少等待 25 秒，尊重更长的运行预算 %i', async operationTimeoutMs => {
  const { pool, unlock, launch } = fixture({ operationTimeoutMs })
  unlock()
  await pool.executeTool({ action: 'open', url: address })
  expect(launch.mock.calls[0]?.[1]?.timeout).toBe(Math.max(operationTimeoutMs, 25_000))
})

test('活动历史按会话仅保留最新缩略图，出现拦截后立即清除旧图', () => {
  const thumbnailDataUrl = 'data:image/jpeg;base64,/9j/AAAA'
  const activity: ActivityItem[] = ['a', 'b', 'a'].map((sessionId, index) => ({
    id: String(index), tool: 'browser', label: '打开', status: 'done', browser: { ...publicCard, sessionId, thumbnailDataUrl },
  }))
  retainLatestBrowserThumbnails(activity)
  expect(activity.map(item => item.browser?.thumbnailDataUrl)).toEqual([undefined, thumbnailDataUrl, thumbnailDataUrl])
  activity.push({ ...activity[2]!, id: '3', browser: { ...publicCard, sessionId: 'a', gateKind: 'needs_login',
    controlState: 'NEEDS_HUMAN' } })
  retainLatestBrowserThumbnails(activity)
  expect(activity.map(item => item.browser?.thumbnailDataUrl)).toEqual([undefined, thumbnailDataUrl, undefined, undefined])
})
