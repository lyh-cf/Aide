import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { chromium, type BrowserContext, type Page, type Route } from 'playwright-core'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { BrowserGuardError, openBrowserPool, type BrowserPoolOptions } from '../apps/server/src/modules/browser/index.js'
import { browserNetwork, lastBlockedRequest } from '../apps/server/src/modules/browser/ssrf.js'

// This suite has no live browser, DNS or HTTP transport, even when an assertion fails.
vi.mock('playwright-core', () => ({
  chromium: { executablePath: () => '', launchPersistentContext: vi.fn() },
}))

const origin = 'http://127.0.0.1/start'
const metadata = 'http://169.254.169.254/latest/meta-data/'
const publicLookup = async (host: string) => {
  if (host === 'bad.invalid') throw Error('DNS unavailable')
  return [{ address: '93.184.216.34', family: 4 },
    ...(host === 'mixed.invalid' ? [{ address: '10.0.0.1', family: 4 }] : [])]
}

function fakeCDP() {
  const send = vi.fn(async (method: string, _params?: unknown): Promise<unknown> =>
    method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main' } } } : {})
  const events = new EventEmitter()
  let seq = 0
  async function pause(event: Record<string, unknown>) {
    const requestId = 'request-' + ++seq
    const handled = events.emit('Fetch.requestPaused', {
      requestId, request: { url: origin }, frameId: 'main', resourceType: 'Document', ...event,
    })
    expect(handled).toBe(true)
    await setImmediate()
    const decisions = send.mock.calls.filter(([, p]) => (p as { requestId?: string })?.requestId === requestId)
    expect(decisions).toHaveLength(1)
    const [method, params] = decisions[0]!
    expect(params).toEqual(method === 'Fetch.failRequest' ? { requestId, errorReason: 'AccessDenied' } : { requestId })
    return method
  }
  const redirect = (value: string, extra: Record<string, unknown> = {}) => pause({
    responseStatusCode: 302, responseHeaders: [{ name: 'Server', value: 'fixture' }, { name: 'LoCaTiOn', value }], ...extra,
  })
  const children = new Map<string, EventEmitter & { send: typeof send }>()
  const createChildSession = vi.fn((id: string) => children.get(id)!)
  const dispose = vi.fn()
  const session = Object.assign(events, { send, createChildSession, dispose, detach: vi.fn(async () => {}), pause, redirect })
  return Object.assign(session, { children, _connection: { toImpl: () => ({ _session: session }) } })
}

function fakePage(initial = 'about:blank') {
  let url = initial
  const cdp = fakeCDP()
  const stream = fakeCDP()
  const dispose = vi.fn(async () => {})
  const click = vi.fn(async () => {})
  const frame = {}
  return Object.assign(new EventEmitter(), {
    cdp, stream, click, dispose,
    url: () => url, mainFrame: () => frame,
    isClosed: () => false, // A crashed renderer can keep an open target.
    close: vi.fn(async () => {}),
    goto: vi.fn(async (target: string) => { url = target }),
    async waitForLoadState() {}, async waitForTimeout() {},
    async bringToFront() {}, async title() { return '测试' },
    async evaluate() { return true },
    async evaluateHandle() {
      const data = { url, title: '测试', headings: [], textBlocks: ['正文'], scrollY: 0, maxScrollY: 0,
        rawRefs: [{ ref: 'e1', role: 'link', tagName: 'a', label: '下一页', href: origin }] }
      const handle = { click, evaluate: async () => true, dispose }
      return { getProperties: async () => new Map<string, unknown>([
        ['data', { jsonValue: async () => data, dispose: async () => {} }],
        ['e1', { asElement: () => handle }],
      ]), dispose: async () => {} }
    },
  })
}

function fakeContext(...initial: ReturnType<typeof fakePage>[]) {
  const events = new EventEmitter()
  const attached = new Set<Page>()
  const ctx = Object.assign(events, {
    pages: () => initial, close: vi.fn(async () => {}), cookies: async () => [],
    async waitForEvent(name: string, { predicate }: { predicate: (page: Page) => boolean }) {
      const [page] = await once(events, name)
      if (predicate(page)) return page
      throw Error('unexpected page')
    },
    route: vi.fn(async (_match: unknown, _handler: (route: Route) => Promise<void>) => {}),
    routeWebSocket: vi.fn(async () => {}),
    newCDPSession: vi.fn(async (page: Page) => {
      const target = page as unknown as ReturnType<typeof fakePage>
      if (attached.has(page)) return target.stream
      attached.add(page)
      return target.cdp
    }),
    newPage: vi.fn(async () => fakePage()),
  })
  ctx.on('page', page => Object.assign(page, { context: () => ctx }))
  return { ctx, context: ctx as unknown as BrowserContext }
}

async function guard(loopback = true) {
  const page = fakePage()
  const { ctx, context } = fakeContext(page)
  const network = browserNetwork(loopback, publicLookup)
  await network.installNetworkGuards(context)
  return { ctx, page, cdp: page.cdp }
}

test('CDP 初始页和弹窗各启用一次双阶段拦截，同时保留 HTTP 与 WebSocket 路由', async () => {
  const { ctx, page } = await guard()
  expect(ctx.route).toHaveBeenCalledOnce()
  expect(ctx.routeWebSocket).toHaveBeenCalledOnce()
  const popup = fakePage()
  ctx.emit('page', page)
  ctx.emit('page', popup)
  await setImmediate()
  expect(ctx.newCDPSession).toHaveBeenCalledTimes(2)
  for (const target of [page, popup]) {
    expect(target.cdp.send).toHaveBeenCalledWith('Fetch.enable', { patterns: [
      { urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' },
    ] })
    expect(await target.cdp.redirect(metadata)).toBe('Fetch.failRequest')
  }
})

function attachChild(parent: ReturnType<typeof fakeCDP>, type: string, targetId = type, child = fakeCDP()) {
  const sessionId = 'session-' + targetId
  parent.children.set(sessionId, child)
  expect(parent.emit('Target.attachedToTarget', { sessionId, targetInfo: { type, targetId }, waitingForDebugger: true })).toBe(true)
  return child
}

const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }

test.each(['iframe', 'shared_worker', 'service_worker', 'page'])('CDP 在 %s 子目标启用 Fetch 后才放行，并保护嵌套跨进程子框架', async type => {
  const { cdp, page } = await guard()
  expect(cdp.send).toHaveBeenCalledWith('Target.setAutoAttach', autoAttach)
  const child = fakeCDP()
  let enable!: () => void
  child.send.mockImplementationOnce(() => new Promise<void>(resolve => { enable = resolve }))
  attachChild(cdp, type, 'sub', child)
  await setImmediate()
  expect(cdp.createChildSession).toHaveBeenCalledWith('session-sub')
  expect(child.send).toHaveBeenCalledWith('Fetch.enable', expect.objectContaining({ patterns: expect.any(Array) }))
  expect(child.send).not.toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
  enable()
  await setImmediate()
  expect(child.send).toHaveBeenCalledWith('Target.setAutoAttach', autoAttach)
  expect(child.send).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
  const nested = attachChild(child, 'iframe', 'nested')
  await setImmediate()
  for (const target of [child, nested]) {
    expect(await target.pause({ resourceType: 'Image' })).toBe('Fetch.continueRequest')
    expect(await target.redirect(metadata, { resourceType: 'Image' })).toBe('Fetch.failRequest')
    expect(await target.redirect('https://public.invalid', { resourceType: 'Fetch' })).toBe('Fetch.continueResponse')
  }
  expect(cdp.send.mock.calls.some(([name]) => name === 'Fetch.failRequest')).toBe(false)
  if (type === 'iframe') expect(lastBlockedRequest(page as unknown as Page)).toBeInstanceOf(BrowserGuardError)
  cdp.emit('Target.detachedFromTarget', { sessionId: 'session-sub' })
  expect(child.dispose).toHaveBeenCalledOnce()
  expect(nested.dispose).toHaveBeenCalledOnce()
})

test('CDP 专用 Worker 直接解除等待，由所属文档拦截重定向，保留其他标签页', async () => {
  const page = fakePage()
  const sibling = fakePage()
  sibling.cdp.send.mockResolvedValueOnce({ frameTree: { frame: { id: 'other' } } })
  const { ctx, context } = fakeContext(page, sibling)
  const root = fakeCDP()
  Object.assign(ctx, { browser: () => ({ newBrowserCDPSession: async () => root }) })
  await browserNetwork(true, publicLookup).installNetworkGuards(context)
  for (const parent of [root, page.cdp]) {
    const worker = fakeCDP()
    worker.send.mockImplementation(async method => {
      if (method === 'Fetch.enable') throw Error('Method not found')
    })
    parent.send.mockImplementation(async method => {
      if (method === 'Target.closeTarget') throw Error('Not a closable target')
    })
    attachChild(parent, 'worker', 'dedicated', worker)
    await setImmediate()
    expect(worker.send.mock.calls.map(([name]) => name)).toEqual(['Runtime.runIfWaitingForDebugger'])
    expect(parent.send).not.toHaveBeenCalledWith('Target.closeTarget', expect.anything())
    parent.emit('Target.detachedFromTarget', { sessionId: 'session-dedicated' })
    expect(worker.dispose).toHaveBeenCalledOnce()
  }
  expect(await page.cdp.redirect(metadata, { resourceType: 'Fetch' })).toBe('Fetch.failRequest')
  expect(lastBlockedRequest(page as unknown as Page)?.message).toContain('169.254.169.254')
  expect(await sibling.cdp.pause({})).toBe('Fetch.continueRequest')
  for (const target of [page, sibling, ctx]) expect(target.close).not.toHaveBeenCalled()
})

test.each(['shared_worker', 'service_worker'])('CDP %s 启用和关闭均被拒绝时仅脱离该子会话', async type => {
  const page = fakePage()
  const { ctx, context } = fakeContext(page)
  const root = fakeCDP()
  Object.assign(ctx, { browser: () => ({ newBrowserCDPSession: async () => root }) })
  await browserNetwork(true, publicLookup).installNetworkGuards(context)
  for (const parent of [root, page.cdp]) {
    const worker = fakeCDP()
    worker.send.mockRejectedValueOnce(Error('Method not found'))
    parent.send.mockRejectedValueOnce(Error('Not a closable target'))
    attachChild(parent, type, 'denied', worker)
    await setImmediate()
    expect(parent.send).toHaveBeenCalledWith('Target.closeTarget', { targetId: 'denied' })
    expect(worker.send).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
    expect(parent.send).toHaveBeenCalledWith('Target.detachFromTarget', { sessionId: 'session-denied' })
    expect(worker.dispose).toHaveBeenCalledOnce()
    parent.emit('Target.detachedFromTarget', { sessionId: 'session-denied' })
    expect(worker.dispose).toHaveBeenCalledOnce()
  }
  expect(ctx.close).not.toHaveBeenCalled()
  expect(page.close).not.toHaveBeenCalled()
  expect(await page.cdp.redirect(metadata)).toBe('Fetch.failRequest')
})

test('CDP 浏览器级子目标在主页面可见前启用拦截，拒绝原因归属对应页面', async () => {
  const { ctx, page, open } = browserFixture()
  const root = fakeCDP()
  const client = { _connection: { toImpl: () => ({ _session: root }) }, send: vi.fn() }
  Object.assign(ctx, { browser: () => ({ newBrowserCDPSession: async () => client }) })
  page.goto.mockImplementationOnce(async () => {
    const child = attachChild(root, 'page', 'main')
    await setImmediate()
    expect(await child.redirect(metadata)).toBe('Fetch.failRequest')
    throw Error('page.goto: net::ERR_ACCESS_DENIED')
  })
  await expect(open()).rejects.toThrow(/重定向（防 SSRF）.*169\.254\.169\.254/)
  expect(root.send).toHaveBeenCalledWith('Target.setAutoAttach', autoAttach)
  expect(client.send).not.toHaveBeenCalled()
  expect(root.children.get('session-main')!.send).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
})

test('CDP 子目标启用失败时关闭该目标并尝试解除等待，忽略已关闭的竞态', async () => {
  const { cdp } = await guard()
  const child = fakeCDP()
  child.send.mockRejectedValueOnce(Error('Fetch.enable failed')).mockRejectedValueOnce(Error('Target closed'))
  attachChild(cdp, 'iframe', 'gone', child)
  await setImmediate()
  expect(cdp.send).toHaveBeenCalledWith('Target.closeTarget', { targetId: 'gone' })
  expect(child.send).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
  const other = attachChild(cdp, 'other')
  await setImmediate()
  expect(other.send).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
})

test('CDP 子目标安装超时且无法单独关闭时回收所属页面，仍发出解除等待指令', async () => {
  const { page, cdp } = await guard()
  const child = fakeCDP()
  child.send.mockImplementationOnce(() => new Promise(() => {}))
  cdp.send.mockRejectedValueOnce(Error('cannot close just this frame'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    attachChild(cdp, 'iframe', 'stalled', child)
    await vi.advanceTimersByTimeAsync(5000)
    expect(cdp.send).toHaveBeenCalledWith('Target.closeTarget', { targetId: 'stalled' })
    expect(page.close).toHaveBeenCalledOnce()
    expect(child.send).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger')
  } finally {
    vi.useRealTimers()
  }
})

test('CDP 无协议的测试上下文仍安装两层 Playwright 路由，不能跳过地址校验', async () => {
  const { ctx, context } = fakeContext(fakePage())
  Object.assign(ctx, { newCDPSession: undefined })
  await browserNetwork(true, publicLookup).installNetworkGuards(context)
  const route = {
    request: () => ({ resourceType: () => 'image', url: () => metadata }),
    continue: vi.fn(async () => {}), abort: vi.fn(async () => {}),
  }
  await ctx.route.mock.calls[0]![1](route as unknown as Route)
  expect(route.abort).toHaveBeenCalledWith('accessdenied')
  expect(route.continue).not.toHaveBeenCalled()
  expect(ctx.routeWebSocket).toHaveBeenCalledOnce()
})

test('CDP 弹窗首个请求早于 page 事件时，不放行未受保护的跳转链', async () => {
  const { ctx } = await guard()
  const popup = fakePage(origin)
  const reload = vi.fn(() => popup.cdp.redirect(metadata))
  Object.assign(popup, { reload })
  let exposed = false
  const request = {
    resourceType: () => 'document', isNavigationRequest: () => true, url: () => origin, method: () => 'GET',
    frame: () => {
      if (!exposed) throw Error('Frame is not available')
      return { page: () => popup }
    },
  }
  const route = {
    request: () => request, continue: vi.fn(async () => {}), abort: vi.fn(async () => {}),
    fulfill: vi.fn(async () => { exposed = true; ctx.emit('page', popup) }),
  }
  await ctx.route.mock.calls[0]![1](route as unknown as Route)
  expect(route.continue).not.toHaveBeenCalled()
  expect(route.fulfill).toHaveBeenCalledWith(expect.objectContaining({ body: '' }))
  expect(reload).toHaveBeenCalledOnce()
  expect(popup.cdp.send).toHaveBeenCalledBefore(reload)
  await expect(reload.mock.results[0]!.value).resolves.toBe('Fetch.failRequest')
})

test('CDP 弹窗请求先发起、路由晚于 Fetch.enable 到达时仍须安全引导后重载', async () => {
  const { ctx } = await guard()
  const popup = fakePage()
  const frame = Object.assign(popup.mainFrame(), { page: () => popup })
  const request = { url: () => origin, resourceType: () => 'document', isNavigationRequest: () => true, frame: () => frame }
  const route = {
    request: () => request, continue: vi.fn(async () => {}), abort: vi.fn(async () => {}),
    fulfill: vi.fn(async () => { await popup.goto(origin) }),
  }
  ctx.emit('page', popup)
  await setImmediate()
  expect(popup.cdp.send).toHaveBeenCalledWith('Fetch.enable', expect.anything())
  const handle = ctx.route.mock.calls[0]![1]
  const retry = { ...route, continue: vi.fn(async () => {}), fulfill: vi.fn(async () => {}) }
  const reload = vi.fn(async () => {
    await handle(retry as unknown as Route)
    return popup.cdp.redirect(metadata)
  })
  Object.assign(popup, { reload })
  await handle(route as unknown as Route)
  expect(route.continue).not.toHaveBeenCalled()
  expect(route.fulfill).toHaveBeenCalledOnce()
  expect(reload).toHaveBeenCalledOnce()
  expect(retry.continue).toHaveBeenCalledOnce()
  await expect(reload.mock.results[0]!.value).resolves.toBe('Fetch.failRequest')
  expect(popup.close).toHaveBeenCalledOnce()
})

test('CDP 校验首个地址时错过弹窗事件，提交后仍能重新取得该页并保护重载', async () => {
  const { ctx, context } = fakeContext()
  const url = 'https://public.invalid/start'
  const reload = vi.fn(async () => {})
  const popup = Object.assign(fakePage(url), { reload })
  let visible = false
  await browserNetwork(false, async host => {
    visible = true
    ctx.emit('page', popup)
    return publicLookup(host)
  }).installNetworkGuards(context)
  const request = {
    resourceType: () => 'document', isNavigationRequest: () => true, url: () => url,
    frame: () => {
      if (!visible) throw Error('Frame is not available')
      return { page: () => popup }
    },
  }
  const route = {
    request: () => request, continue: vi.fn(async () => {}), abort: vi.fn(async () => {}),
    fulfill: vi.fn(async () => {}),
  }
  const wait = vi.spyOn(ctx, 'waitForEvent').mockRejectedValue(Error('page was already reported'))
  await ctx.route.mock.calls[0]![1](route as unknown as Route)
  expect(wait).not.toHaveBeenCalled()
  expect(route.continue).not.toHaveBeenCalled()
  expect(reload).toHaveBeenCalledOnce()
})

test('CDP 弹窗未确认首次导航时拒绝提前到来的子资源，不能只看启用状态', async () => {
  const { ctx } = await guard()
  const popup = fakePage(origin)
  let enable!: () => void
  popup.cdp.send.mockImplementationOnce(() => new Promise<void>(resolve => { enable = resolve }))
  ctx.emit('page', popup)
  await setImmediate()
  const handle = ctx.route.mock.calls[0]![1]
  const route = {
    request: () => ({ resourceType: () => 'image', url: () => origin, frame: () => ({ page: () => popup }) }),
    continue: vi.fn(async () => {}), abort: vi.fn(async () => {}),
  }
  await handle(route as unknown as Route)
  expect(route.abort).toHaveBeenCalledWith('accessdenied')
  expect(route.continue).not.toHaveBeenCalled()
  enable()
  await setImmediate()
  await handle(route as unknown as Route)
  expect(route.abort).toHaveBeenCalledTimes(2)
  expect(route.continue).not.toHaveBeenCalled()
})

test('CDP 同时解析同一主机只查一次，解析挂起时每一跳都在期限内拒绝，随后重新验证', async () => {
  const page = fakePage()
  const { context } = fakeContext(page)
  const lookup = vi.fn(publicLookup).mockImplementationOnce(() => new Promise(() => {}))
  await browserNetwork(true, lookup).installNetworkGuards(context)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    for (const requestId of ['a', 'b']) page.cdp.emit('Fetch.requestPaused', {
      requestId, request: { url: origin }, responseStatusCode: 302,
      responseHeaders: [{ name: 'Location', value: 'https://public.invalid' }],
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookup).toHaveBeenCalledOnce()
    for (const requestId of ['a', 'b'])
      expect(page.cdp.send).toHaveBeenCalledWith('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' })
    expect(await page.cdp.redirect('https://public.invalid')).toBe('Fetch.continueResponse')
    expect(lookup).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

test.each([
  metadata, 'http://10.0.0.1/', '//172.16.1.4/', 'http://172.31.255.255', 'https://192.168.1.1', 'http://0.0.0.0/',
  'http://100.64.0.1/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://2852039166/',
  'file:///etc/passwd', 'data:text/plain,test', 'blob:https://example.invalid/id', 'javascript:void(0)', 'ftp://example.invalid',
  'http://user:pass@example.invalid/', 'https://mixed.invalid/', 'https://bad.invalid/', 'https://[', '', '  ',
])('CDP 开启回环测试后仍拒绝 302 到 %j', async location => {
  const { cdp } = await guard()
  expect(await cdp.redirect(location)).toBe('Fetch.failRequest')
})

test.each([301, 302, 303, 307, 308])('CDP 对 %i 逐跳检查相对、协议相对和最终地址', async responseStatusCode => {
  const { cdp } = await guard()
  expect(await cdp.redirect('/hop2', { responseStatusCode })).toBe('Fetch.continueResponse')
  expect(await cdp.redirect(metadata, { responseStatusCode, request: { url: 'http://127.0.0.1/hop2' } })).toBe('Fetch.failRequest')
  for (const safe of ['//public.invalid/news', 'https://public.invalid/', 'http://localhost/', 'http://127.12.1.1/', 'http://[::1]/']) {
    expect(await cdp.redirect(safe, { responseStatusCode })).toBe('Fetch.continueResponse')
  }
})

test('CDP 无回环许可时限制本机，拒绝冲突的 Location，放行无跳转响应和安全请求', async () => {
  const { cdp } = await guard(false)
  expect(await cdp.redirect('/local')).toBe('Fetch.failRequest')
  expect(await cdp.redirect('https://public.invalid/', { responseHeaders: [
    { name: 'Location', value: 'https://public.invalid/' }, { name: 'location', value: metadata },
  ] })).toBe('Fetch.failRequest')
  expect(await cdp.redirect(metadata, { responseStatusCode: 200 })).toBe('Fetch.continueResponse')
  expect(await cdp.pause({ responseStatusCode: 304 })).toBe('Fetch.continueResponse')
  for (const url of ['about:blank', 'https://public.invalid/'])
    expect(await cdp.pause({ request: { url } })).toBe('Fetch.continueRequest')
  for (const url of [origin, metadata, 'file:///etc/passwd', 'data:text/plain,ok', 'blob:https://public.invalid/a'])
    expect(await cdp.pause({ request: { url }, redirectedRequestId: 'prior' })).toBe('Fetch.failRequest')
})

test.each(['Image', 'Fetch', 'Document', 'XHR'])('CDP 拦截 %s 子资源与重定向，关页竞态不泄漏拒绝', async resourceType => {
  const { cdp, page } = await guard()
  const request = (url: string) => cdp.pause({ resourceType, request: { url } })
  expect(await request(metadata)).toBe('Fetch.failRequest')
  for (const url of ['data:image/png,ok', 'blob:https://public.invalid/a'])
    expect(await request(url)).toBe(resourceType === 'Document' ? 'Fetch.failRequest' : 'Fetch.continueRequest')
  cdp.send.mockRejectedValueOnce(Error('Target closed'))
  expect(await cdp.redirect(metadata, { resourceType })).toBe('Fetch.failRequest')
  expect(lastBlockedRequest(page as unknown as Page)?.message).toBe('已拦截受限或私网地址重定向（防 SSRF）：169.254.169.254')
  cdp.send.mockRejectedValueOnce(Error('InvalidRequest'))
  expect(await request(origin)).toBe('Fetch.continueRequest')
})

function browserFixture(options: BrowserPoolOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aide-ssrf-mock-'))
  const db = openDatabase(home)
  const { ctx, context } = fakeContext()
  vi.mocked(chromium.launchPersistentContext).mockResolvedValue(context)
  const pool = openBrowserPool(db, home, { allowLoopbackTest: true, lookup: publicLookup, ...options })
  const page = fakePage()
  ctx.newPage.mockImplementationOnce(async () => {
    ctx.emit('page', page)
    return page
  })
  onTestFinished(async () => {
    await pool.shutdown()
    vi.clearAllMocks()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { pool, page, ctx, open: () => pool.executeAction({ action: 'open', url: origin }) }
}

test.each(['newCDPSession', 'Page.getFrameTree', 'Fetch.enable', 'Target.setAutoAttach'])(
  'CDP 初始页 %s 卡住时整条链路共用期限，关页和关闭上下文卡住也能关停', async stage => {
    const { pool, ctx, open } = browserFixture({ guardTimeoutMs: 100, closeTimeoutMs: 50 })
    const initial = fakePage()
    ctx.pages = () => [initial]
    vi.useFakeTimers()
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
    const send = initial.cdp.send.getMockImplementation()!
    ctx.newCDPSession.mockImplementationOnce(async () => {
      await delay(stage === 'newCDPSession' ? 1000 : 60)
      return initial.cdp
    })
    initial.cdp.send.mockImplementation(async (method, params) => {
      if (method === stage) await delay(1000)
      return send(method, params)
    })
    initial.close.mockImplementation(() => delay(1000))
    ctx.close.mockImplementation(() => delay(1000))
    const rejected = vi.fn()
    const stopped = vi.fn()
    const opening = open().catch(rejected)
    await vi.advanceTimersByTimeAsync(70)
    const shutdown = pool.shutdown().then(stopped)
    try {
      await vi.advanceTimersByTimeAsync(29)
      expect(initial.close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(initial.close).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(150)
      expect(ctx.close).toHaveBeenCalledOnce()
      expect(rejected).toHaveBeenCalledWith(expect.any(BrowserGuardError))
      expect(stopped).toHaveBeenCalledOnce()
      expect(pool.overview().browserAwake).toBe(false)
      expect(ctx.newPage).not.toHaveBeenCalled()
      const calls = initial.cdp.send.mock.calls.length
      await vi.advanceTimersByTimeAsync(3000)
      expect(initial.cdp.send).toHaveBeenCalledTimes(calls)
      expect(initial.cdp.detach).toHaveBeenCalledOnce()
      expect(initial.cdp.listenerCount('Target.attachedToTarget')).toBe(0)
    } finally {
      await vi.advanceTimersByTimeAsync(5000)
      vi.useRealTimers()
      await Promise.all([opening, shutdown])
    }
  },
)

test.each(['newBrowserCDPSession', 'Target.setAutoAttach'])('CDP 浏览器级 %s 卡住时按默认五秒退出，迟到的会话只做清理', async stage => {
  const { ctx, context } = fakeContext(fakePage())
  const root = fakeCDP()
  let finish!: () => void
  const stalled = new Promise<void>(resolve => { finish = resolve })
  Object.assign(ctx, { browser: () => ({ newBrowserCDPSession: async () => {
    if (stage === 'newBrowserCDPSession') await stalled
    return root
  } }) })
  if (stage === 'Target.setAutoAttach') root.send.mockImplementationOnce(() => stalled)
  vi.useFakeTimers()
  try {
    const failed = vi.fn()
    const pending = browserNetwork(true, publicLookup).installNetworkGuards(context).catch(failed)
    await vi.advanceTimersByTimeAsync(4999)
    expect(failed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(failed).toHaveBeenCalledOnce()
    finish()
    await pending
    await vi.advanceTimersByTimeAsync(1)
    expect(root.detach).toHaveBeenCalledOnce()
    expect(root.listenerCount('Target.attachedToTarget')).toBe(0)
    expect(ctx.newCDPSession).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    finish()
    vi.useRealTimers()
  }
})

test.each(['ERR_ACCESS_DENIED', 'ERR_ABORTED', 'ERR_FAILED'])('CDP 导航拒绝将 %s 还原为本次拦截原因且不自动重试', async code => {
  const { ctx, page, open } = browserFixture()
  page.goto.mockImplementationOnce(async () => {
    expect(await page.cdp.redirect('/hop2')).toBe('Fetch.continueResponse')
    expect(await page.cdp.redirect(metadata, { request: { url: 'http://localhost/hop2' } })).toBe('Fetch.failRequest')
    throw Error('page.goto: net::' + code)
  })
  await expect(open()).rejects.toThrow(BrowserGuardError)
  expect(ctx.newPage).toHaveBeenCalledOnce()
  expect(lastBlockedRequest(page as unknown as Page)?.message).toContain('169.254.169.254')
  expect(page.close).toHaveBeenCalledOnce()
  const next = fakePage()
  ctx.newPage.mockResolvedValueOnce(next)
  expect((await open()).observation?.text).toContain('正文')
  expect(next.goto).toHaveBeenCalledOnce()
  expect(page.goto).toHaveBeenCalledOnce()
  next.goto.mockRejectedValueOnce(Error('page.goto: net::ERR_FAILED'))
  await expect(open()).rejects.toThrow('page.goto: net::ERR_FAILED')
  expect(lastBlockedRequest(next as unknown as Page)).toBeUndefined()
})

test('CDP 主文档拒绝可从点击和接管入口返回，图片、fetch 和子框架的失败不污染主文档', async () => {
  const { pool, page, open, ctx } = browserFixture()
  page.goto.mockImplementationOnce(async () => {
    await page.cdp.pause({ request: { url: 'http://10.0.0.1/' } })
    throw Error('page.goto: net::ERR_ACCESS_DENIED')
  })
  await expect(pool.handoff({ url: origin, takeover: false })).rejects.toThrow(/防 SSRF.*10\.0\.0\.1/)
  const other = fakePage()
  // A distinct session must have its own guard even after a handoff failed.
  ctx.newPage.mockImplementationOnce(async () => {
    ctx.emit('page', other)
    return other
  })
  other.goto.mockImplementationOnce(async () => {
    for (const resourceType of ['Image', 'Fetch', 'Document'])
      expect(await other.cdp.redirect(metadata, { resourceType, frameId: 'child' })).toBe('Fetch.failRequest')
    await other.goto(origin)
  })
  expect((await open()).observation?.text).toContain('正文')
  other.click.mockImplementationOnce(async () => {
    await other.cdp.redirect(metadata)
    throw Error('net::ERR_ABORTED')
  })
  await expect(pool.executeAction({ action: 'click', ref: 'e1' })).rejects.toThrow(/重定向（防 SSRF）.*169\.254\.169\.254/)
  expect(other.close).toHaveBeenCalledOnce()
})

test('CDP 拒绝后等待关页完成才返回，下一次显式打开直接使用已保护的正常请求', async () => {
  const { ctx, page, open } = browserFixture()
  let closed!: () => void
  page.close.mockImplementationOnce(() => new Promise<void>(resolve => { closed = resolve }))
  page.goto.mockImplementationOnce(async () => {
    await page.cdp.redirect(metadata)
    throw Error('page.goto: net::ERR_FAILED')
  })
  let done = false
  const denied = open().catch(error => { done = true; return error })
  await setImmediate()
  await setImmediate()
  expect(page.close).toHaveBeenCalledOnce()
  expect(done).toBe(false)
  closed()
  expect(await denied).toBeInstanceOf(BrowserGuardError)
  const next = fakePage()
  ctx.newPage.mockResolvedValueOnce(next)
  const frame = Object.assign(next.mainFrame(), { page: () => next })
  const route = {
    request: () => ({ url: () => origin, resourceType: () => 'document', isNavigationRequest: () => true, frame: () => frame }),
    continue: vi.fn(async () => {}), fulfill: vi.fn(async () => {}), abort: vi.fn(async () => {}),
  }
  const goto = next.goto.getMockImplementation()!
  next.goto.mockImplementationOnce(async url => {
    await ctx.route.mock.calls[0]![1](route as unknown as Route)
    await goto(url)
  })
  expect((await open()).observation?.url).toBe(origin)
  expect(route.continue).toHaveBeenCalledOnce()
  expect(route.fulfill).not.toHaveBeenCalled()
  expect(next.goto).toHaveBeenCalledOnce()
})

test('CDP 未启用前不能导航，启用失败关闭页面，后续同键可用新页', async () => {
  const { page, open } = browserFixture()
  page.cdp.send.mockImplementation(async method => {
    if (method === 'Fetch.enable') throw Error('Failed to enable')
  })
  await expect(open()).rejects.toThrow(BrowserGuardError)
  expect(page.goto).not.toHaveBeenCalled()
  expect(page.close).toHaveBeenCalled()
  expect((await open()).observation).toBeDefined()
})

test('CDP 普通中断重试时新页必须等拦截启用，拒绝后不暴露凭据或查询参数', async () => {
  const { page, ctx, open } = browserFixture()
  page.goto.mockRejectedValueOnce(Error('page.goto: net::ERR_ABORTED'))
  const fresh = fakePage()
  ctx.newPage.mockResolvedValueOnce(fresh)
  let enable!: () => void
  fresh.cdp.send.mockImplementationOnce(() => new Promise<void>(resolve => { enable = resolve }))
  fresh.goto.mockImplementationOnce(async () => {
    await fresh.cdp.redirect('https://user:private@public.invalid/path?key=secret')
    throw Error('page.goto: net::ERR_FAILED')
  })
  const result = open()
  await setImmediate()
  expect(fresh.goto).not.toHaveBeenCalled()
  enable()
  await expect(result).rejects.toMatchObject({ message: '已拦截受限或私网地址重定向（防 SSRF）：public.invalid' })
  expect(fresh.goto).toHaveBeenCalledOnce()
})

test('渲染器崩溃即清除引用和投流，下一次同键操作重建健康页', async () => {
  const { ctx, page, pool, open } = browserFixture()
  expect((await open()).observation).toBeDefined()
  const sessionId = pool.overview().activeSessionId!
  const peer = { connectionId: 'viewer', bufferedAmount: 0, send: vi.fn(), close: vi.fn() }
  await pool.connectLive(peer).receive({ type: 'subscribe', sessionId })
  page.emit('crash')
  await setImmediate()
  expect(page.dispose).toHaveBeenCalled()
  expect(peer.close).toHaveBeenCalled()
  expect(page.stream.send).toHaveBeenCalledWith('Page.stopScreencast')
  expect(page.stream.detach).toHaveBeenCalled()
  expect(pool.overview().sessions).toEqual([])
  expect((await open()).observation).toBeDefined()
  expect(ctx.newPage).toHaveBeenCalledTimes(2)
  expect(pool.overview().activeSessionId).not.toBe(sessionId)
})

test('渲染器崩溃解除人工接管等待，不占用下一次操作', async () => {
  const { page, pool, open } = browserFixture()
  await open()
  const onWaiting = vi.fn()
  const waiting = pool.executeAction({ action: 'request_human_takeover', onWaiting })
  await setImmediate()
  expect(onWaiting).toHaveBeenCalledWith(true)
  page.emit('crash')
  expect((await waiting).gated?.mode).toBe('remote_fallback')
  expect(onWaiting.mock.calls).toEqual([[true], [false]])
  expect(pool.overview().handoffActive).toBe(false)
  expect((await open()).observation).toBeDefined()
})

test('弹窗崩溃后回到健康父页，保留会话且恢复父页画面', async () => {
  const { ctx, page, pool, open } = browserFixture()
  await open()
  const sessionId = pool.overview().activeSessionId!
  const peer = { connectionId: 'viewer', bufferedAmount: 0, send: vi.fn(), close: vi.fn() }
  await pool.connectLive(peer).receive({ type: 'subscribe', sessionId })
  const popup = fakePage('http://localhost/popup')
  ctx.emit('page', popup)
  page.emit('popup', popup)
  await setImmediate()
  expect(pool.overview().sessions[0]?.url).toBe(popup.url())
  popup.emit('crash')
  await setImmediate()
  expect(popup.stream.detach).toHaveBeenCalled()
  expect(pool.overview().sessions[0]).toMatchObject({ sessionId, url: origin })
  expect(peer.close).not.toHaveBeenCalled()
  expect((await pool.executeAction({ action: 'snapshot' })).observation?.url).toBe(origin)
})
