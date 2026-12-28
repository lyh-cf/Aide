import { emptyCommand, readJsonBody } from './json-body.js'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { stream } from 'hono/streaming'
import { z } from 'zod'
import {
  Artifact,
  ArtifactAskInput,
  ArtifactFollowupItem,
  ArtifactReviseInput,
  ArtifactReviseResult,
  Artifacts,
} from '@aide/contracts'
import type { ArtifactService } from '../modules/artifacts/index.js'

const OptionalVersionQuery = z.coerce.number().int().positive().optional()

export function artifactRoutes(artifacts: ArtifactService, valid: (token: string) => boolean) {
  const routes = new Hono()

  routes.get('/', (c) => {
    const delegationId = c.req.query('delegation') || undefined
    const turnId = c.req.query('turn') || undefined
    return c.json(Artifacts.parse(artifacts.list({ delegationId, turnId })))
  })

  routes.get('/:id', (c) => {
    const found = artifacts.get(c.req.param('id'))
    return found ? c.json(Artifact.parse(found)) : c.body(null, 404)
  })

  routes.delete('/:id', emptyCommand, (c) => {
    if (!valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    return c.body(null, artifacts.remove(c.req.param('id')) ? 204 : 404)
  })

  routes.get('/:id/download', async (c) => {
    const rawVersion = c.req.query('version')
    const parsedVersion = rawVersion === undefined ? undefined : OptionalVersionQuery.safeParse(rawVersion)
    if (parsedVersion && !parsedVersion.success) return c.body(null, 400)
    const item = await artifacts.download(c.req.param('id'), parsedVersion?.data)
    if (!item) return c.body(null, 404)
    if (!valid(getCookie(c, 'aide') ?? '')) {
      item.stream?.destroy()
      return c.body(null, 401)
    }
    const encodedName = encodeURIComponent(item.filename)
    c.header(
      'Content-Disposition',
      `attachment; filename="${item.asciiFilename}"; filename*=UTF-8''${encodedName}`,
    )
    c.header('Content-Type', item.mimeType)
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Length', String(item.size))
    if (item.bytes) return c.body(item.bytes)
    return stream(c, async (output) => {
      if (!item.stream) return
      for await (const chunk of item.stream) {
        if (output.aborted) break
        await output.write(chunk as Uint8Array)
      }
    })
  })

  routes.get('/:id/preview', async (c) => {
    const rawVersion = c.req.query('version')
    const parsedVersion = rawVersion === undefined ? undefined : OptionalVersionQuery.safeParse(rawVersion)
    if (parsedVersion && !parsedVersion.success) return c.body(null, 400)
    const item = await artifacts.preview(c.req.param('id'), parsedVersion?.data)
    if (!item) return c.body(null, 404)
    if (!valid(getCookie(c, 'aide') ?? '')) {
      item.stream?.destroy()
      return c.body(null, 401)
    }
    if (item.mimeType === 'image/svg+xml')
      c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:")
    c.header('Content-Type', item.mimeType)
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Length', String(item.size))
    if (item.bytes) return c.body(item.bytes)
    return stream(c, async (output) => {
      if (!item.stream) return
      for await (const chunk of item.stream) {
        if (output.aborted) break
        await output.write(chunk as Uint8Array)
      }
    })
  })

  routes.post('/:id/ask', async (c) => {
    const input = ArtifactAskInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    const result = await artifacts.ask(c.req.param('id'), input.data)
    if (result.status !== 200) return c.json({ message: result.message }, result.status)
    return c.json(ArtifactFollowupItem.parse(result.item))
  })

  routes.post('/:id/revise', async (c) => {
    const input = ArtifactReviseInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    const result = await artifacts.revise(c.req.param('id'), input.data)
    if (result.status !== 200) return c.json({ message: result.message }, result.status)
    return c.json(ArtifactReviseResult.parse({ artifact: result.artifact, version: result.version }))
  })

  return routes
}
