import { Hono } from 'hono'
import { emptyCommand } from './json-body.js'
import type { Chat } from '../modules/chat/index.js'

export function timerRoutes(chat: Pick<Chat, 'listTimers' | 'cancelTimer'>) {
  const api = new Hono()
  api.get('/', c => c.json(chat.listTimers()))
  api.post('/:id/cancel', emptyCommand, c => c.body(null, chat.cancelTimer(c.req.param('id'))))
  return api
}
