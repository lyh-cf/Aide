import { Hono } from 'hono'
import {
  DelegationControl,
  DeleteDelegation,
  DeletionImpact,
  TaskTermsInput,
} from '@aide/contracts'
import type { Chat } from '../modules/chat/index.js'
import type { DelegationService } from '../modules/delegation/index.js'

export function delegationRoutes(
  delegations: Pick<DelegationService, 'listScheduled' | 'reviseTask' | 'impact' | 'remove'>,
  chat: Pick<Chat, 'controlTask' | 'triggerDelegationNow'>,
  researchControl: (
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'stop_future',
  ) => 202 | 204 | 404 | 409,
) {
  const routes = new Hono()

  routes.get('/', (c) => c.json(delegations.listScheduled()))

  routes.post('/:id/task-terms', async (c) => {
    const body = TaskTermsInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, delegations.reviseTask(c.req.param('id'), body.data))
  })

  routes.post('/:id/control', async (c) => {
    const body = DelegationControl.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const id = c.req.param('id')
    return c.body(
      null,
      chat.controlTask(id, body.data.action) ?? researchControl(id, body.data.action),
    )
  })

  routes.post('/:id/run-now', async (c) => {
    const triggered = chat.triggerDelegationNow(c.req.param('id'))
    if (triggered.status !== 202) return c.body(null, triggered.status)
    const waitQuery = c.req.query('wait')
    if (waitQuery === '1' || waitQuery === 'true') {
      const ok = await triggered.done
      return c.json({ runId: triggered.runId, ok }, 200)
    }
    return c.json({ runId: triggered.runId }, 202)
  })

  routes.get('/:id/delete-impact', (c) => {
    const impact = delegations.impact(c.req.param('id'))
    return impact ? c.json(DeletionImpact.parse(impact)) : c.body(null, 404)
  })

  routes.post('/:id/delete', async (c) => {
    const body = DeleteDelegation.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, delegations.remove(c.req.param('id'), body.data.confirm))
  })

  return routes
}
