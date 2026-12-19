import { headline, origin, pages } from './fixtures.mjs'

const maxActive = 2
const maxQueued = 2

export function createReader(browser) {
  return scheduleReads((key, signal) => render(browser, key, signal))
}

export function scheduleReads(run) {
  let active = 0
  const queue = []

  function dispatch() {
    while (active < maxActive && queue.length) {
      const job = queue.shift()
      active++
      job.signal.removeEventListener('abort', job.cancel)
      run(job.key, job.signal).finally(() => {
        active--
        dispatch()
      }).then(job.resolve, job.reject)
    }
  }

  function read(key, { signal, timeoutMs = 5000 } = {}) {
    if (!pages.has(key)) return Promise.reject(Error('未登记的样本'))
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (queue.length >= maxQueued) return Promise.reject(Error('等待队列已满'))
    const deadline = AbortSignal.timeout(timeoutMs)
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
    return new Promise((resolve, reject) => {
      const cancel = () => {
        queue.splice(queue.indexOf(job), 1)
        reject(stop.reason)
      }
      const job = { key, signal: stop, resolve, reject, cancel }
      queue.push(job)
      stop.addEventListener('abort', cancel, { once: true })
      dispatch()
    })
  }
  return read
}

export async function render(browser, key, signal) {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false })
  let closing
  const close = () => closing ??= context.close()
  const abort = () => { void close().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw signal.reason
    const source = `${origin}/${key}`
    const denied = []
    await context.route('**/*', (route) => {
      const request = route.request()
      const url = request.url()
      if (request.method() === 'GET') {
        if (url === source) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: pages.get(key) })
        if (key === 'dynamic' && url === `${origin}/notice.json`)
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ title: headline }) })
      }
      denied.push(request.method())
      return route.abort()
    })
    const page = await context.newPage()
    await page.goto(source, { waitUntil: 'domcontentloaded' })
    const article = page.locator('main article')
    await article.waitFor({ state: 'visible' })
    const evidence = await article.evaluate((node) => {
      const text = node.innerText.trim()
      const excerpt = text.slice(0, 8000).replace(/[\uD800-\uDBFF]$/, '')
      return { text: excerpt, truncated: excerpt.length < text.length }
    })
    if (!evidence.text) throw Error('未取得可见正文')
    if (signal.aborted) throw signal.reason
    return { source, ...evidence, denied }
  } catch (error) {
    throw signal.aborted ? signal.reason : error
  } finally {
    signal.removeEventListener('abort', abort)
    await close()
  }
}
