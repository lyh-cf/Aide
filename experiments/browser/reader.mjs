import { headline, origin, pages } from './fixtures.mjs'
import { scheduleSamples } from '../schedule.mjs'

export function createReader(browser) {
  return scheduleReads((key, signal) => render(browser, key, signal))
}

export function scheduleReads(run) {
  return scheduleSamples(pages, run)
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
