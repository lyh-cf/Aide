import { emptyCommand, readJsonBody } from './json-body.js'
import { getCookie } from 'hono/cookie'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import {
  PendingDeferredCalls, ResolveDeferredCall, Ask, ChatTopic, ChatTopics, CompactTopicInput, CreateTopicInput, EditTurn, MemoryTurnTimes, RateDelivery, RenameTopicInput,
  SubmitClarification, TimelineMatches, TimelinePage, TimelineQuery, TimelineSearch, TopicEpochsResponse,
} from '@aide/contracts'
import type { Chat } from '../modules/chat/index.js'

const TopicParam = z.coerce.number().int().positive()

export function chatRoutes(chat: Chat, valid: (token: string) => boolean) {
  const routes = new Hono()
  routes.get('/deferred', (c) => {
    const rawTopic = c.req.query('topic')
    if (rawTopic === undefined) return c.json(PendingDeferredCalls.parse(chat.listPendingDeferred()))
    const parsed = TopicParam.safeParse(rawTopic)
    if (!parsed.success) return c.body(null, 400)
    return c.json(PendingDeferredCalls.parse(chat.listPendingDeferred(parsed.data)))
  })
  routes.post('/deferred/:id/resolve', async c=>{
    const input=ResolveDeferredCall.safeParse(await readJsonBody(c.req.raw))
    if(!input.success) return c.body(null,400)
    return c.body(null,chat.resolveDeferredCall(c.req.param('id'),input.data))
  })
  routes.get('/', (c) => {
    const rawTopic = c.req.query('topic')
    if (rawTopic === undefined) return c.json(chat.timeline())
    const parsed = TopicParam.safeParse(rawTopic)
    if (!parsed.success) return c.body(null, 400)
    return c.json(chat.timeline(parsed.data))
  })
  routes.get('/topics', (c) => c.json(ChatTopics.parse(chat.listTopics())))
  routes.post('/topics', async (c) => {
    const input = CreateTopicInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    return c.json(ChatTopic.parse(chat.createTopic(input.data)), 201)
  })
  routes.patch('/topics/:topic', async (c) => {
    const id = TopicParam.safeParse(c.req.param('topic'))
    const input = RenameTopicInput.safeParse(await readJsonBody(c.req.raw))
    if (!id.success || !input.success) return c.body(null, 400)
    const updated = chat.renameTopic(id.data, input.data.title)
    if (updated === 'forbidden') return c.body(null, 409)
    return updated ? c.json(ChatTopic.parse(updated)) : c.body(null, 404)
  })
  routes.delete('/topics/:topic', emptyCommand, (c) => {
    const id = TopicParam.safeParse(c.req.param('topic'))
    if (!id.success) return c.body(null, 400)
    return c.body(null, chat.deleteTopic(id.data))
  })
  routes.get('/topics/:topic/epochs', (c) => {
    const id = TopicParam.safeParse(c.req.param('topic'))
    if (!id.success) return c.body(null, 400)
    const epochs = chat.topicEpochs(id.data)
    return epochs ? c.json(TopicEpochsResponse.parse(epochs)) : c.body(null, 404)
  })
  routes.post('/topics/:topic/compact', async (c) => {
    const id = TopicParam.safeParse(c.req.param('topic'))
    if (!id.success) return c.body(null, 400)
    const input = CompactTopicInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    let result
    try {
      result = await chat.compactTopicStrict(id.data, input.data.focus, input.data.memoryDisabled)
    } catch {
      return c.json({ error: '压缩执行失败，请稍后重试' }, 500)
    }
    const epochs = chat.topicEpochs(id.data)
    if (!epochs) return c.body(null, 404)
    return c.json({
      compacted: Boolean(result),
      reason: result ? 'compacted' : 'insufficient_turns',
      ...TopicEpochsResponse.parse(epochs),
    })
  })
  routes.get('/page', (c) => {
    const query = TimelineQuery.safeParse(c.req.query())
    if (!query.success) return c.body(null, 400)
    const page = chat.page(query.data)
    return page ? c.json(TimelinePage.parse(page)) : c.body(null, 404)
  })
  routes.post('/search', async (c) => {
    const input = TimelineSearch.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    return c.json(TimelineMatches.parse(chat.searchTimeline(input.data)))
  })
  routes.get('/memory-times', (c) => c.json(MemoryTurnTimes.parse(chat.memoryTurnTimes())))
  routes.on('POST', ['/', '/turns'], async (c) => {
    const input = Ask.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    return c.body(null, chat.ask(input.data))
  })
  routes.post('/:id/retry', emptyCommand, (c) => c.body(null, chat.retry(c.req.param('id'))))
  routes.post('/:id/clarification', async (c) => {
    const input = SubmitClarification.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    return c.body(null, chat.submitClarification(c.req.param('id'), input.data))
  })
  routes.post('/:id/edit', async (c) => {
    const input = EditTurn.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    return c.body(null, chat.edit(c.req.param('id'), input.data.question))
  })
  routes.post('/:id/stop', emptyCommand, (c) => c.body(null, chat.stop(c.req.param('id'))))
  routes.post('/:id/feedback', async (c) => {
    const input = RateDelivery.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    const { rating, note } = input.data
    return c.body(null, chat.rateDelivery(c.req.param('id'), rating ? { rating, note } : null))
  })
  routes.get('/:id/events', (c) =>
    streamSSE(c, async (stream) => {
      let last = ''
      const token = getCookie(c, 'aide') ?? ''
      while (!stream.aborted && valid(token)) {
        const turn = chat.get(c.req.param('id'))
        if (!turn) break
        const next = turn.state === 'writing' ? chat.waitForOutput(turn.id, 100) : null
        const current = JSON.stringify(turn)
        if (current !== last) await stream.writeSSE({ data: current })
        last = current
        if (!next) break
        await next
      }
    }),
  )
  return routes
}
