import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import {
  normalizeObservationUrl,
  ObservationCoverage,
  ObservationItem,
  ObservationOverview,
  ObservationSourceInput,
} from '@aide/contracts'
export { normalizeObservationUrl } from '@aide/contracts'
import type { NotificationService } from '../notifications/index.js'

type Item = typeof ObservationItem._output
type Coverage = typeof ObservationCoverage._output
type SourceRow = {
  id: string
  delegation: string
  kind: 'jobs' | 'releases'
  url: string
  label: string
  config: string
  coverage: Coverage
  lastChecked: number | null
  lastSuccess: number | null
  lastError: string | null
  consecutiveFailures: number
  nextAttempt: number | null
  enabled: number
  created: number
}
type ObjectRow = {
  source: string
  objectId: string
  payload: string
  fingerprint: string
  lifecycle: 'active' | 'missing' | 'removed'
  missingCount: number
  firstSeen: number
  lastSeen: number
  lastChanged: number
}
type ChangeRow = {
  id: string
  source: string
  objectId: string
  kind: 'new' | 'updated' | 'missing' | 'removed' | 'reappeared'
  fields: string
  value: string
  fingerprint: string
  created: number
  analysisState: 'pending' | 'analyzed' | 'notified' | 'discarded'
  analysis: string | null
}

export type FetchResult = {
  state: Coverage
  items?: Item[]
  error?: string
}

export type Fetcher = (source: {
  id: string
  kind: 'jobs' | 'releases'
  url: string
  label: string
  config: Record<string, unknown>
}) => Promise<FetchResult>

type HostLookup = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>

const MAX_REDIRECTS = 5
const blockedAddresses = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blockedAddresses.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  blockedAddresses.addSubnet(network, prefix, 'ipv6')

// Explicit local-fixture escape hatch for deterministic tests only. Production
// routes never set this variable, so user-supplied URLs cannot bypass the guard.
function allowLocalSources() {
  return process.env.AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES === '1'
}

function sourceHostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
}

function isPublicAddress(address: string) {
  const family = isIP(address)
  if (!family) return false
  return !blockedAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

function publicSourceUrl(raw: string, allowLocal = allowLocalSources()) {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('来源地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('来源必须是公开 HTTP(S) 地址')
  if (url.username || url.password)
    throw new Error('公开来源地址不能包含登录凭据')
  const hostname = sourceHostname(url)
  if (!hostname) throw new Error('来源地址缺少主机名')
  if (!allowLocal) {
    if (hostname === 'localhost' || hostname.endsWith('.localhost'))
      throw new Error('来源不能指向本机、内网或保留地址')
    if (isIP(hostname) && !isPublicAddress(hostname))
      throw new Error('来源不能指向本机、内网或保留地址')
  }
  return url
}

async function assertPublicHost(
  url: URL,
  lookup: HostLookup,
  allowLocal = allowLocalSources(),
) {
  if (allowLocal) return
  const hostname = sourceHostname(url)
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname))
      throw new Error('来源不能指向本机、内网或保留地址')
    return
  }
  const addresses = await lookup(hostname)
  if (
    !addresses.length ||
    addresses.some((entry) => !isPublicAddress(entry.address))
  )
    throw new Error('来源主机解析到本机、内网或保留地址')
}

function normalizeValue(value: unknown) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim()
}

function fingerprint(item: Item) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: normalizeValue(item.id),
        title: normalizeValue(item.title),
        company: normalizeValue(item.company),
        city: normalizeValue(item.city),
        url: normalizeValue(item.url),
        summary: normalizeValue(item.summary),
      }),
    )
    .digest('hex')
}

function changedFields(before: Item, after: Item) {
  const fields = ['title', 'company', 'city', 'url', 'summary'] as const
  return fields.filter(
    (field) => normalizeValue(before[field]) !== normalizeValue(after[field]),
  )
}

/** 只访问公网主机，逐跳校验重定向目标；失败时抛出可读原因。 */
async function guardedFetch(raw: string, accept: string, lookup: HostLookup, signal?: AbortSignal) {
  const allowLocal = allowLocalSources()
  let current = publicSourceUrl(raw, allowLocal)
  for (let redirects = 0; ; redirects++) {
    if (signal?.aborted) throw signal.reason
    await assertPublicHost(current, lookup, allowLocal)
    if (signal?.aborted) throw signal.reason
    const response = await fetch(current, {
      headers: { accept, 'user-agent': 'Aide-Personal-Agent/1.0' },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    })
    if (response.status < 300 || response.status >= 400)
      return { response, url: current.toString() }
    const location = response.headers.get('location')
    if (response.body) await response.body.cancel().catch(() => {})
    if (!location) throw new Error('来源重定向缺少目标地址')
    if (redirects >= MAX_REDIRECTS) throw new Error('来源重定向次数过多')
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new Error('来源重定向地址无效')
    }
    current = publicSourceUrl(next.toString(), allowLocal)
  }
}

const defaultLookup: HostLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true })

export async function fetchPublicSource(
  source: Parameters<Fetcher>[0],
  dependencies: { lookup?: HostLookup } = {},
): Promise<FetchResult> {
  try {
    const { response } = await guardedFetch(
      source.url,
      'application/vnd.github+json, application/json',
      dependencies.lookup ?? defaultLookup,
    )
    if (!response.ok)
      return { state: 'failed', error: `来源返回 HTTP ${response.status}` }
    const data = (await response.json().catch(() => null)) as any
    if (source.kind === 'releases') {
      if (!Array.isArray(data))
        return { state: 'unknown', error: '来源响应不是发布列表' }
      const items: Item[] = data
        .filter((item) => item && typeof item.id === 'number' && item.tag_name)
        .map((item) => ({
          id: String(item.id),
          title: String(item.tag_name),
          company: source.label,
          city: null,
          url: item.html_url ? String(item.html_url) : source.url,
          summary: item.body ? String(item.body).slice(0, 4000) : '',
          updatedAt: item.published_at ? Date.parse(item.published_at) : null,
        }))
      return { state: 'complete', items }
    }
    if (Array.isArray(data)) {
      const items: Item[] = data
        .filter(
          (item: any) => item && item.id !== undefined && (item.text || item.title),
        )
        .map((item: any) => ({
          id: String(item.id),
          title: String(item.text ?? item.title),
          company: String(source.label),
          city: item.categories?.location
            ? String(item.categories.location)
            : item.location
              ? String(item.location)
              : null,
          url: item.hostedUrl
            ? String(item.hostedUrl)
            : item.applyUrl
              ? String(item.applyUrl)
              : source.url,
          summary: item.descriptionPlain
            ? String(item.descriptionPlain).slice(0, 4000)
            : item.description
              ? String(item.description).slice(0, 4000)
              : '',
          updatedAt:
            typeof item.createdAt === 'number' ? item.createdAt : null,
        }))
      return { state: 'complete', items }
    }
    if (!data || !Array.isArray(data.jobs))
      return { state: 'unknown', error: '来源响应不是结构化岗位列表' }
    const items: Item[] = data.jobs
      .filter((item: any) => item && item.id !== undefined && item.title)
      .map((item: any) => ({
        id: String(item.id),
        title: String(item.title),
        company: String(data.company ?? source.label),
        city: item.location?.name ? String(item.location.name) : null,
        url: item.absolute_url ? String(item.absolute_url) : source.url,
        summary: item.content ? String(item.content).slice(0, 4000) : '',
        updatedAt: item.updated_at ? Date.parse(item.updated_at) : null,
      }))
    const total = Number(data.meta?.total)
    return {
      state:
        Number.isFinite(total) && items.length < total ? 'partial' : 'complete',
      items,
    }
  } catch (error) {
    return {
      state: 'failed',
      error: error instanceof Error ? error.message : '来源请求失败',
    }
  }
}

/** 保留公开网页响应的前 2 MiB，超出时舍弃末尾未解完的字符并标明截断。 */
export async function fetchPublicPage(
  raw: string,
  dependencies: { lookup?: HostLookup; signal?: AbortSignal } = {},
) {
  const { response, url } = await guardedFetch(
    raw,
    'text/html, text/plain, application/json;q=0.9, */*;q=0.5',
    dependencies.lookup ?? defaultLookup,
    dependencies.signal,
  )
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`网页返回 HTTP ${response.status}`)
  }
  const type = response.headers.get('content-type') ?? ''
  if (!/text\/|json|xml/.test(type)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('不是可读取的文本网页')
  }
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  let remaining = 2 * 1024 * 1024
  let body = ''
  let truncated = false
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    body += decoder.decode(value.subarray(0, remaining), { stream: true })
    if (value.byteLength > remaining) {
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    remaining -= value.byteLength
  }
  if (!truncated) body += decoder.decode()
  return { url, html: /html/.test(type), body, truncated }
}

export function openObservations(
  db: Database.Database,
  dependencies: {
    notifications?: NotificationService
    fetcher?: Fetcher
  } = {},
) {
  const fetcher = dependencies.fetcher ?? fetchPublicSource
  const notifications = dependencies.notifications
  const sources = () =>
    db
      .prepare(
        `SELECT id,delegation,kind,url,label,config,coverage,lastChecked,lastSuccess,lastError,
                consecutiveFailures,nextAttempt,enabled,created
         FROM observation_sources ORDER BY rowid`,
      )
      .all() as SourceRow[]

  function configure(input: typeof ObservationSourceInput._output, at = Date.now()) {
    const normalizedUrl = normalizeObservationUrl(input.kind, input.url)
    try {
      publicSourceUrl(normalizedUrl)
    } catch {
      return null
    }
    if (!db.prepare("SELECT 1 FROM delegations WHERE id=? AND state IN ('Active','Paused')").get(input.delegation))
      return null
    const id = randomUUID()
    const config = {
      firstBehavior: input.firstBehavior,
      notifyPolicy: input.notifyPolicy,
    }
    db.prepare(
      `INSERT INTO observation_sources
       (id,delegation,kind,url,label,config,coverage,created) VALUES(?,?,?,?,?,?, 'unknown',?)`,
    ).run(
      id,
      input.delegation,
      input.kind,
      normalizedUrl,
      input.label,
      JSON.stringify(config),
      at,
    )
    return id
  }

  function begin(sourceId: string, at = Date.now()) {
    return db.transaction(() => {
      const source = sources().find((item) => item.id === sourceId)
      if (!source) return null
      db.prepare(
        "UPDATE observation_checks SET state='superseded',finished=? WHERE source=? AND state='running'",
      ).run(at, sourceId)
      const id = randomUUID()
      const token = randomUUID()
      db.prepare(
        "INSERT INTO observation_checks(id,source,token,state,started) VALUES(?,?,?,'running',?)",
      ).run(id, sourceId, token, at)
      return { id, token }
    }).immediate()
  }

  function complete(
    sourceId: string,
    checkId: string,
    token: string,
    result: FetchResult,
    at = Date.now(),
  ) {
    const outcome = db.transaction(() => {
      const check = db
        .prepare('SELECT source,token,state FROM observation_checks WHERE id=?')
        .get(checkId) as { source: string; token: string; state: string } | undefined
      if (
        !check ||
        check.source !== sourceId ||
        check.token !== token ||
        check.state !== 'running'
      )
        return { status: 'stale' as const }
      const source = sources().find((item) => item.id === sourceId)
      if (!source) return { status: 'stale' as const }
      const config = JSON.parse(source.config) as {
        firstBehavior?: 'baseline' | 'notify'
        notifyPolicy?: 'generic' | 'manual'
      }
      if (result.state === 'failed' || result.state === 'unknown') {
        const failures = source.consecutiveFailures + 1
        const nextAttempt = at + Math.min(3600000, 60000 * 2 ** Math.min(failures - 1, 5))
        db.prepare(
          `UPDATE observation_sources
           SET coverage=?,lastChecked=?,lastError=?,consecutiveFailures=?,nextAttempt=? WHERE id=?`,
        ).run(result.state, at, result.error ?? '来源检查失败', failures, nextAttempt, sourceId)
        db.prepare(
          'UPDATE observation_checks SET state=?,finished=?,coverage=?,error=? WHERE id=?',
        ).run(result.state, at, result.state, result.error ?? null, checkId)
        return { status: result.state, failures, firstFailure: failures === 1 }
      }
      const parsedItems = ObservationItem.array().parse(result.items ?? [])
      const parsed = [...new Map(parsedItems.map((item) => [item.id, item])).values()]
      const existing = new Map(
        (
          db
            .prepare('SELECT * FROM observation_objects WHERE source=?')
            .all(sourceId) as ObjectRow[]
        ).map((item) => [item.objectId, item]),
      )
      const hadBaseline = source.lastSuccess !== null
      const present = new Set(parsed.map((item) => item.id))
      let inserted = 0
      let changed = 0
      let removed = 0
      const insertChange = (
        item: Item,
        kind: ChangeRow['kind'],
        fields: string[],
        key: string,
      ) => {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO observation_changes
             (id,source,objectId,kind,fields,value,fingerprint,created,analysisState,dedupeKey)
             VALUES(?,?,?,?,?,?,?,?,'pending',?)`,
          )
          .run(
            randomUUID(),
            sourceId,
            item.id,
            kind,
            JSON.stringify(fields),
            JSON.stringify(item),
            fingerprint(item),
            at,
            key,
          )
        return !!result.changes
      }
      for (const item of parsed) {
        const hash = fingerprint(item)
        const previous = existing.get(item.id)
        let kind: ChangeRow['kind'] | null = null
        let fields: string[] = []
        if (!previous) {
          kind = 'new'
          inserted += 1
        } else if (previous.lifecycle !== 'active') {
          kind = 'reappeared'
          fields = changedFields(JSON.parse(previous.payload) as Item, item)
          inserted += 1
        } else if (previous.fingerprint !== hash) {
          kind = 'updated'
          fields = changedFields(JSON.parse(previous.payload) as Item, item)
          changed += 1
        }
        if (previous)
          db.prepare(
            `UPDATE observation_objects
             SET payload=?,fingerprint=?,lifecycle='active',missingCount=0,lastSeen=?,
                 lastChanged=CASE WHEN ? THEN ? ELSE lastChanged END
             WHERE source=? AND objectId=?`,
          ).run(
            JSON.stringify(item),
            hash,
            at,
            kind !== null ? 1 : 0,
            at,
            sourceId,
            item.id,
          )
        else
          db.prepare(
            `INSERT INTO observation_objects
             (source,objectId,payload,fingerprint,lifecycle,missingCount,firstSeen,lastSeen,lastChanged)
             VALUES(?,?,?,?,'active',0,?,?,?)`,
          ).run(sourceId, item.id, JSON.stringify(item), hash, at, at, at)
        if (kind) {
          const notifyFirst =
            !hadBaseline && config.firstBehavior === 'notify' && kind === 'new'
          if (hadBaseline || notifyFirst)
            insertChange(
              item,
              kind,
              fields,
              `${sourceId}:${item.id}:${kind}:${kind === 'reappeared' ? previous!.lastChanged : hash}`,
            )
        }
      }
      if (result.state === 'complete') {
        for (const previous of existing.values()) {
          if (present.has(previous.objectId)) continue
          const item = JSON.parse(previous.payload) as Item
          if (previous.lifecycle === 'active') {
            db.prepare(
              "UPDATE observation_objects SET lifecycle='missing',missingCount=1,lastChanged=? WHERE source=? AND objectId=?",
            ).run(at, sourceId, previous.objectId)
            insertChange(
              item,
              'missing',
              [],
              `${sourceId}:${item.id}:missing:${previous.lastSeen}`,
            )
          } else if (previous.lifecycle === 'missing' && previous.missingCount < 2) {
            db.prepare(
              "UPDATE observation_objects SET lifecycle='removed',missingCount=2,lastChanged=? WHERE source=? AND objectId=?",
            ).run(at, sourceId, previous.objectId)
            if (
              insertChange(
                item,
                'removed',
                [],
                `${sourceId}:${item.id}:removed:${previous.lastSeen}`,
              )
            )
              removed += 1
          }
        }
      }
      db.prepare(
        `UPDATE observation_sources
         SET coverage=?,lastChecked=?,lastSuccess=?,lastError=NULL,consecutiveFailures=0,nextAttempt=NULL
         WHERE id=?`,
      ).run(result.state, at, at, sourceId)
      db.prepare(
        `UPDATE observation_checks
         SET state=?,finished=?,coverage=?,inserted=?,changed=?,removed=? WHERE id=?`,
      ).run(result.state, at, result.state, inserted, changed, removed, checkId)
      return { status: result.state, inserted, changed, removed }
    }).immediate()
    if ('failures' in outcome && outcome.firstFailure && notifications) {
      const source = sources().find((item) => item.id === sourceId)!
      notifications.enqueue(
        {
          delegation: source.delegation,
          kind: 'source-failed',
          title: `${source.label} 检查失败`,
          body: `${source.lastError ?? '来源不可用'}；已保留上次有效基准，后续将有限退避重试。`,
          dedupeKey: `failure:${source.id}:${source.lastSuccess ?? 0}`,
          digestGroup: source.delegation,
        },
        at,
      )
    }
    return outcome
  }

  function analyzePending(delegation: string, at = Date.now()) {
    if (
      db.prepare('SELECT 1 FROM job_profiles WHERE delegation=?').get(delegation) ||
      db.prepare('SELECT 1 FROM report_tracks WHERE delegation=?').get(delegation)
    )
      return 0
    return db.transaction(() => {
      const rows = db
        .prepare(
          `SELECT c.*,s.label,s.delegation,s.config
           FROM observation_changes c JOIN observation_sources s ON s.id=c.source
           WHERE s.delegation=? AND c.analysisState='pending' ORDER BY c.created,c.rowid`,
        )
        .all(delegation) as (ChangeRow & {
        label: string
        delegation: string
        config: string
      })[]
      let analyzed = 0
      for (const row of rows) {
        const config = JSON.parse(row.config) as { notifyPolicy?: string }
        if (config.notifyPolicy === 'manual') continue
        const item = JSON.parse(row.value) as Item
        const important =
          config.notifyPolicy === 'generic' &&
          ['new', 'reappeared', 'removed'].includes(row.kind)
        const analysis = {
          important,
          policy: config.notifyPolicy ?? 'generic',
          kind: row.kind,
          fields: JSON.parse(row.fields),
        }
        let queued = false
        if (important && notifications) {
          const label =
            row.kind === 'new'
              ? '新增'
              : row.kind === 'reappeared'
                ? '重新出现'
                : '确认移除'
          queued =
            !!notifications.enqueue(
              {
                delegation: row.delegation,
                changeId: row.id,
                kind: 'observation-' + row.kind,
                title: `${row.label} · ${label}：${item.title}`,
                body: [item.title, item.company, item.city, item.url].filter(Boolean).join(' · '),
                dedupeKey: `change:${row.id}`,
                digestGroup: row.delegation,
              },
              at,
            )
        }
        db.prepare(
          'UPDATE observation_changes SET analysis=?,analysisState=? WHERE id=?',
        ).run(JSON.stringify(analysis), queued ? 'notified' : 'analyzed', row.id)
        analyzed += 1
      }
      return analyzed
    }).immediate()
  }

  async function checkDelegation(
    delegation: string,
    at = Date.now(),
    fetcherOverride?: Fetcher,
  ) {
    if (!db.prepare("SELECT 1 FROM delegations WHERE id=? AND state IN ('Active','Paused')").get(delegation))
      return false
    const list = sources().filter(
      (source) =>
        source.delegation === delegation &&
        source.enabled === 1 &&
        (!source.nextAttempt || source.nextAttempt <= at),
    )
    for (const source of list) {
      const started = begin(source.id, at)
      if (!started) continue
      let result: FetchResult
      try {
        result = await (fetcherOverride ?? fetcher)({
          id: source.id,
          kind: source.kind,
          url: source.url,
          label: source.label,
          config: JSON.parse(source.config),
        })
      } catch (error) {
        result = {
          state: 'failed',
          error: error instanceof Error ? error.message : '来源请求失败',
        }
      }
      complete(source.id, started.id, started.token, result, at)
    }
    analyzePending(delegation, at)
    return list.length > 0
  }

  function overview(delegation: string) {
    const list = sources().filter((source) => source.delegation === delegation)
    const state = list.map((source) => {
      const objects = Number(
        db
          .prepare("SELECT COUNT(*) FROM observation_objects WHERE source=? AND lifecycle='active'")
          .pluck()
          .get(source.id),
      )
      const pending = Number(
        db
          .prepare("SELECT COUNT(*) FROM observation_changes WHERE source=? AND analysisState='pending'")
          .pluck()
          .get(source.id),
      )
      const latest = db
        .prepare(
          'SELECT state,inserted,changed FROM observation_checks WHERE source=? ORDER BY started DESC,rowid DESC LIMIT 1',
        )
        .get(source.id) as { state: string; inserted: number; changed: number } | undefined
      const lastUnchanged =
        latest?.state === 'complete'
          ? Math.max(0, objects - latest.inserted - latest.changed)
          : null
      const unverifiedSince =
        source.coverage === 'complete'
          ? null
          : source.lastChecked ?? source.lastSuccess ?? source.created
      return {
        id: source.id,
        kind: source.kind,
        url: source.url,
        label: source.label,
        firstBehavior:
          (JSON.parse(source.config) as { firstBehavior?: 'baseline' | 'notify' })
            .firstBehavior ?? 'baseline',
        coverage: source.coverage,
        lastChecked: source.lastChecked,
        lastSuccess: source.lastSuccess,
        lastError: source.lastError,
        consecutiveFailures: source.consecutiveFailures,
        nextAttempt: source.nextAttempt,
        objects,
        pending,
        lastUnchanged,
        unverifiedSince,
      }
    })
    const changes = (
      db
        .prepare(
          `SELECT c.* FROM observation_changes c JOIN observation_sources s ON s.id=c.source
           WHERE s.delegation=? ORDER BY c.created DESC,c.rowid DESC LIMIT 100`,
        )
        .all(delegation) as ChangeRow[]
    ).map((row) => {
      const item = JSON.parse(row.value) as Item
      return {
        id: row.id,
        source: row.source,
        objectId: row.objectId,
        kind: row.kind,
        fields: JSON.parse(row.fields) as string[],
        title: item.title,
        url: item.url ?? null,
        city: item.city ?? null,
        company: item.company ?? null,
        created: row.created,
        analysisState: row.analysisState,
        analysis: row.analysis ? JSON.parse(row.analysis) : null,
      }
    })
    return ObservationOverview.parse({ delegation, sources: state, changes })
  }

  function pendingChanges(delegation: string) {
    return db
      .prepare(
        `SELECT c.id,c.source,c.objectId,c.kind,c.fields,c.value,c.fingerprint,c.created
         FROM observation_changes c JOIN observation_sources s ON s.id=c.source
         WHERE s.delegation=? AND c.analysisState='pending' ORDER BY c.created,c.rowid`,
      )
      .all(delegation) as {
      id: string
      source: string
      objectId: string
      kind: string
      fields: string
      value: string
      fingerprint: string
      created: number
    }[]
  }

  function activeObjects(delegation: string, sourceId?: string) {
    const rows = db
      .prepare(
        `SELECT o.source,o.objectId,o.payload,o.fingerprint,o.lifecycle,o.lastSeen,o.lastChanged
         FROM observation_objects o JOIN observation_sources s ON s.id=o.source
         WHERE s.delegation=? ${sourceId ? 'AND o.source=?' : ''}
         ORDER BY o.objectId`,
      )
      .all(...(sourceId ? [delegation, sourceId] : [delegation])) as {
      source: string
      objectId: string
      payload: string
      fingerprint: string
      lifecycle: string
      lastSeen: number
      lastChanged: number
    }[]
    return rows.map((row) => ({
      ...row,
      item: JSON.parse(row.payload) as Item,
    }))
  }

  function markChange(
    changeId: string,
    analysis: unknown,
    state: 'analyzed' | 'notified' | 'discarded' = 'analyzed',
  ) {
    return (
      db
        .prepare(
          `UPDATE observation_changes SET analysis=?,analysisState=?
           WHERE id=? AND analysisState='pending'`,
        )
        .run(JSON.stringify(analysis), state, changeId).changes > 0
    )
  }

  return {
    configure,
    begin,
    complete,
    checkDelegation,
    analyzePending,
    overview,
    pendingChanges,
    activeObjects,
    markChange,
  }
}
export type ObservationService = ReturnType<typeof openObservations>
