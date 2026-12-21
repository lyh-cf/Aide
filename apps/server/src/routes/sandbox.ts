import { Hono } from 'hono'
import { SandboxStatus } from '@aide/contracts'
import type { SandboxService } from '../modules/sandbox/index.js'

export function sandboxRoutes(sandbox: SandboxService) {
  const routes = new Hono()
  routes.get('/status', async (c) => {
    const refresh = c.req.query('refresh') === '1'
    return c.json(SandboxStatus.parse(await sandbox.status({ refresh })))
  })
  return routes
}
