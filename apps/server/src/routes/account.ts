import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import {
  AttachmentType,
  Credentials,
  EmbeddingConfig,
  Profile,
  ModelConfig,
  ModelListRequest,
  ModelList,
  inferAttachmentType,
  normalizeModelBase,
} from '@aide/contracts'
import type { Account } from '../modules/account/index.js'

export function accountRoutes(account: Account, onModelConfigured?: () => void) {
  const routes = new Hono()
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const url = new URL(c.req.url)
    if (!['127.0.0.1', 'localhost'].includes(url.hostname))
      return c.body(null, 403)
    const contentType = c.req
      .header('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase()
    const upload = c.req.method === 'POST' && url.pathname === '/api/private/attachments'
    const validUploadType = () => {
      if (AttachmentType.safeParse(contentType).success) return true
      try {
        const fileName = decodeURIComponent(c.req.header('x-aide-filename') ?? '')
        return Boolean(contentType && inferAttachmentType(fileName, contentType))
      } catch {
        return false
      }
    }
    if (
      c.req.method !== 'GET' &&
      (c.req.header('origin') !== url.origin ||
        (upload ? !validUploadType() : contentType !== 'application/json'))
    )
      return c.body(null, 403)
    await next()
  })
  routes.get('/session', (c) =>
    c.json(account.session(getCookie(c, 'aide') ?? '')),
  )
  let authenticating = false
  for (const action of ['setup', 'login'] as const)
    routes.post('/' + action, async (c) => {
      const data = Credentials.safeParse(await c.req.json().catch(() => null))
      if (!data.success) return c.body(null, 400)
      if (action === 'setup' && !data.data.password.trim())
        return c.body(null, 400)
      if (authenticating) return c.body(null, 429)
      authenticating = true
      let token
      try {
        token = await account[action](data.data.password)
      } finally {
        authenticating = false
      }
      if (!token) return c.body(null, action === 'setup' ? 409 : 401)
      setCookie(c, 'aide', token, {
        httpOnly: true,
        sameSite: 'Strict',
        path: '/',
        maxAge: 86400,
      })
      return c.body(null, 204)
    })
  routes.use('/private/*', async (c, next) => {
    if (!account.valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    await next()
  })
  routes.post('/private/logout', (c) => {
    account.logout(getCookie(c, 'aide') ?? '')
    deleteCookie(c, 'aide', { path: '/' })
    return c.body(null, 204)
  })
  routes.post('/private/profile', async (c) => {
    const data = Profile.safeParse(await c.req.json().catch(() => null))
    if (!data.success) return c.body(null, 400)
    account.update(data.data)
    return c.body(null, 204)
  })
  routes.get('/private/model', (c) => {
    const callMaxUsd = account.model.callMaxUsd()
    return c.json({
      ...account.model.info(),
      ...(callMaxUsd !== null ? { callMaxUsd } : {}),
      failure: account.model.failure(),
    })
  })
  routes.post('/private/model/list', async (c) => {
    const input = ModelListRequest.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!input.success) return c.body(null, 400)
    const result = await account.model.list(input.data)
    if (!account.valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    return typeof result === 'number'
      ? c.body(null, result)
      : c.json(ModelList.parse(result))
  })
  routes.post('/private/model', async (c) => {
    const raw = await c.req.json().catch(() => null)
    if (
      raw &&
      typeof raw === 'object' &&
      'base' in raw &&
      typeof (raw as { base?: unknown }).base === 'string' &&
      !normalizeModelBase((raw as { base: string }).base)
    )
      return c.body(null, 422)
    const data = ModelConfig.safeParse(raw)
    if (!data.success) return c.body(null, 400)
    const status = await account.model.verify(data.data, () =>
      account.valid(getCookie(c, 'aide') ?? ''),
    )
    if (status === 204) onModelConfigured?.()
    return c.body(null, status)
  })
  routes.get('/private/embedding', (c) => c.json(account.embedding.info()))
  routes.post('/private/embedding', async (c) => {
    const raw = await c.req.json().catch(() => null)
    if (
      raw &&
      typeof raw === 'object' &&
      !(raw as { reuseMainProvider?: unknown }).reuseMainProvider &&
      'embeddingBase' in raw &&
      typeof (raw as { embeddingBase?: unknown }).embeddingBase === 'string' &&
      (raw as { embeddingBase: string }).embeddingBase.trim() !== '' &&
      !normalizeModelBase((raw as { embeddingBase: string }).embeddingBase)
    )
      return c.body(null, 422)
    const data = EmbeddingConfig.safeParse(raw)
    if (!data.success) return c.body(null, 400)
    const status = await account.embedding.verify(data.data, () =>
      account.valid(getCookie(c, 'aide') ?? ''),
    )
    return c.body(null, status)
  })
  routes.delete('/private/embedding', (c) => {
    account.embedding.clear()
    return c.body(null, 204)
  })
  return routes
}
