import { readFileSync } from 'node:fs'
import { z } from 'zod'
const page = z.object({
  status: z.number(),
  body: z.unknown(),
  next: z.boolean().optional(),
})
export const samples = z
  .object({
    github: page.array(),
    rss: page.array(),
    stripe: page.array(),
    tencent: page.array(),
  })
  .parse(
    JSON.parse(
      readFileSync(new URL('./samples.json', import.meta.url), 'utf8'),
    ),
  )
