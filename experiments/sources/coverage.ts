import { z } from 'zod'
type Page = { status: number; body: unknown; next?: boolean }
const jobs = z.object({
  jobs: z.array(z.object({ id: z.number(), title: z.string().trim().min(1) })),
  meta: z.object({ total: z.number().int().nonnegative() }),
})
export function coverage(kind: 'jobs' | 'github' | 'rss', pages: Page[]) {
  const ids: string[] = []
  if (kind === 'github') {
    const release = z.object({
      id: z.number(),
      tag_name: z.string().trim().min(1),
    })
    for (const page of pages) {
      const data = release.array().safeParse(page.body)
      if (page.status !== 200 || !data.success)
        return { state: ids.length ? 'partial' : 'unknown', ids }
      for (const item of data.data) ids.push(String(item.id))
    }
    return {
      state: !pages.length
        ? 'unknown'
        : pages.at(-1)?.next
          ? 'partial'
          : ids.length
            ? 'covered'
            : 'empty',
      ids,
    }
  }
  const page = pages[0]
  if (kind === 'rss') {
    const feed = z
      .array(
        z.object({
          guid: z.string().trim().min(1),
          title: z.string().trim().min(1),
        }),
      )
      .nonempty()
      .safeParse(page?.body)
    return page?.status === 200 && feed.success
      ? { state: 'window', ids: feed.data.map((i) => i.guid) }
      : { state: 'unknown', ids }
  }
  const parsed = jobs.safeParse(page?.body)
  if (page?.status !== 200 || !parsed.success) return { state: 'unknown', ids }
  for (const job of parsed.data.jobs) ids.push(String(job.id))
  return {
    state:
      ids.length !== parsed.data.meta.total
        ? 'partial'
        : ids.length
          ? 'covered'
          : 'empty',
    ids,
  }
}
