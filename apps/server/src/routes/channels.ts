import { emptyCommand, readJsonBody } from './json-body.js'
import { Hono } from 'hono'
import {
  ChannelsOverview,
  ChannelTestResult,
  FeishuChannelInput,
  TelegramChannelInput,
} from '@aide/contracts'
import type { ChannelService } from '../modules/channels/index.js'

export function channelRoutes(channels: ChannelService) {
  const routes = new Hono()

  routes.get('/', (c) => c.json(ChannelsOverview.parse(channels.overview())))

  routes.post('/pairing-code', emptyCommand, (c) =>
    c.json(ChannelsOverview.parse(channels.rotatePairingCode())),
  )

  routes.post('/telegram/test', async (c) => {
    const parsed = TelegramChannelInput.safeParse(await readJsonBody(c.req.raw))
    if (!parsed.success) return c.body(null, 400)
    const outcome = await channels.testTelegram(parsed.data)
    return c.json(ChannelTestResult.parse(outcome.result), outcome.status)
  })

  routes.post('/telegram', async (c) => {
    const parsed = TelegramChannelInput.safeParse(await readJsonBody(c.req.raw))
    if (!parsed.success) return c.body(null, 400)
    const outcome = await channels.configureTelegram(parsed.data)
    if (outcome.status !== 200) {
      return c.json({ message: outcome.message }, outcome.status)
    }
    return c.json(ChannelsOverview.parse(outcome.overview))
  })

  routes.delete('/telegram', emptyCommand, async (c) => {
    await channels.removeTelegram()
    return c.body(null, 204)
  })

  routes.post('/feishu/test', async (c) => {
    const parsed = FeishuChannelInput.safeParse(await readJsonBody(c.req.raw))
    if (!parsed.success) return c.body(null, 400)
    const outcome = await channels.testFeishu(parsed.data)
    return c.json(ChannelTestResult.parse(outcome.result), outcome.status)
  })

  routes.post('/feishu', async (c) => {
    const parsed = FeishuChannelInput.safeParse(await readJsonBody(c.req.raw))
    if (!parsed.success) return c.body(null, 400)
    const outcome = await channels.configureFeishu(parsed.data)
    if (outcome.status !== 200) {
      return c.json({ message: outcome.message }, outcome.status)
    }
    return c.json(ChannelsOverview.parse(outcome.overview))
  })

  routes.delete('/feishu', emptyCommand, async (c) => {
    await channels.removeFeishu()
    return c.body(null, 204)
  })

  return routes
}
