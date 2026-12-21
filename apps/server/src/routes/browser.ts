import { Hono } from 'hono'
import {
  BrowserAddSiteInput,
  BrowserHandoffInput,
  BrowserHandoffResult,
  BrowserOverview,
  BrowserSite,
  BrowserVerifySiteInput,
} from '@aide/contracts'
import {
  BrowserGuardError,
  type BrowserService,
} from '../modules/browser/index.js'

export function browserRoutes(browser: BrowserService) {
  const routes = new Hono()

  routes.get('/', async (c) => {
    const data =
      c.req.query('refresh') === '1'
        ? await browser.refreshSites()
        : browser.overview()
    return c.json(BrowserOverview.parse(data))
  })

  routes.get('/sites', async (c) => {
    const data =
      c.req.query('refresh') === '1'
        ? await browser.refreshSites()
        : browser.overview()
    return c.json(BrowserOverview.parse(data))
  })

  routes.post('/sites', async (c) => {
    const input = BrowserAddSiteInput.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!input.success) return c.body(null, 400)
    try {
      const site = browser.addSite(input.data)
      return c.json(BrowserSite.parse(site), 201)
    } catch (error) {
      if (error instanceof BrowserGuardError) {
        return c.json({ error: error.message }, 422)
      }
      return c.body(null, 400)
    }
  })

  routes.post('/refresh', async (c) => {
    const updated = await browser.refreshSites()
    return c.json(BrowserOverview.parse(updated))
  })

  routes.post('/handoff', async (c) => {
    const input = BrowserHandoffInput.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!input.success) return c.body(null, 400)
    try {
      const result = await browser.handoff(input.data)
      return c.json(BrowserHandoffResult.parse(result))
    } catch (error) {
      if (error instanceof BrowserGuardError) {
        return c.json({ error: error.message }, 422)
      }
      return c.json(
        { error: error instanceof Error ? error.message : '无法打开受控登录窗口' },
        404,
      )
    }
  })

  routes.post('/verify-site', async (c) => {
    const input = BrowserVerifySiteInput.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!input.success) return c.body(null, 400)
    const updated = await browser.verifySite(
      input.data.siteKey,
      Boolean(input.data.checkLive),
    )
    if (!updated) return c.body(null, 404)
    return c.json(BrowserSite.parse(updated))
  })

  routes.post('/sites/:key/clear', async (c) => {
    const cleared = await browser.clearSiteCookies(c.req.param('key'))
    if (!cleared) return c.body(null, 404)
    return c.json(BrowserSite.parse(cleared))
  })

  routes.delete('/sites/:key', (c) => {
    const ok = browser.removeSite(c.req.param('key'))
    return c.body(null, ok ? 204 : 404)
  })

  return routes
}
