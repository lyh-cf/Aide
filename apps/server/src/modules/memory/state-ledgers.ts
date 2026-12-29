import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { assertSafeModelText } from '../../inference-guard.js'

type Binding = { topic: number; delegation?: string; timer?: string; ownsAttempt?: () => boolean; sourceRun?: string }
type Progress = { task_key: string; title: string; summary: string; state?: unknown; status?: string; expected_revision?: number; scope?: 'topic' | 'global' }
export type Report = { key: string; title: string; summary?: string; source_url?: string }
const credentials = /^(?:token|access_token|api_?key|key|secret|sig|signature|auth|password|passwd|credential|session|jwt|x-amz-signature|x-amz-credential)$/i
export function canonicalKey(raw: string, requireUrl = false) {
  const key = raw.trim()
  if (!key) throw Error('缺少条目标识')
  if (!requireUrl && !/^https?:/i.test(key)) return key
  let url: URL
  try { url = new URL(key) } catch { throw Error('无效的网址') }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('不安全的网址')
  url.hash = ''
  for (const name of [...url.searchParams.keys()]) {
    if (credentials.test(name)) throw Error('网址包含凭据')
    if (/^(utm_.*|fbclid|gclid|spm|from|vd_source|igshid|mc_cid|mc_eid)$/i.test(name)) url.searchParams.delete(name)
  }
  url.searchParams.sort()
  return url.href
}
function assertSafeLedgerPayload(payload: unknown, secrets: readonly string[]) {
  const json = JSON.stringify(payload)
  assertSafeModelText(json, secrets)
  JSON.parse(json, (key, value: unknown) => {
    assertSafeModelText(key, secrets)
    if (typeof value === 'string') assertSafeModelText(value, secrets)
    return value
  })
}
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex')
export function openLedgers(db: Database.Database, binding: Binding, refresh: () => readonly string[], clock = Date.now) {
  const { delegation, timer, topic, sourceRun } = binding
  const progressScope = delegation ? 'delegation' : 'topic'
  const progressRef = delegation ?? String(topic)
  const reportScope = delegation ? 'delegation' : 'topic'
  const reportRef = delegation ?? String(topic)
  const staged = new Map<string, Report>()
  function validate(item: Report) {
    const key = canonicalKey(item.key)
    const source_url = item.source_url ? canonicalKey(item.source_url, true) : null
    assertSafeLedgerPayload([item, key, source_url], refresh())
    if (Buffer.byteLength(item.title) > 300 || Buffer.byteLength(item.summary ?? '') > 4096 || Buffer.byteLength(source_url ?? '') > 2048)
      throw Error('报告条目过长')
    return { key, source_url }
  }
  function read(taskKey?: string) {
    return db.prepare(`SELECT scope,task_key,title,status,summary,state_json,tainted,revision FROM task_progress
      WHERE ((scope=? AND scope_ref=?) OR scope='global')
      AND CASE WHEN ? IS NULL THEN status IN ('active','blocked') ELSE task_key=? END
      ORDER BY updated_at DESC LIMIT 20`).all(progressScope, progressRef, taskKey ?? null, taskKey ?? null) as
      { scope: string; task_key: string; title: string; status: string; summary: string; state_json: string; tainted: number; revision: number }[]
  }
  function reports(keys?: string[], query = '', limit = 5) {
    const now = clock()
    return db.prepare(`SELECT title,summary,canonical_key,source_url,tainted,reported_at FROM reported_items
      WHERE ((scope=? AND scope_ref=?) OR (? IS NOT NULL AND scope='timer' AND scope_ref=?) OR scope='global')
      AND reported_at>=? AND (expires_at IS NULL OR expires_at>?)
      AND (? IS NULL OR canonical_key IN (SELECT value FROM json_each(?)))
      AND instr(lower(title||summary||canonical_key),lower(?))>0 ORDER BY reported_at DESC LIMIT ?`)
      .all(reportScope, reportRef, timer ?? null, timer ?? '', now - 30 * 86400000, now, keys ? 1 : null, JSON.stringify(keys?.map(k => canonicalKey(k)) ?? []), query, limit) as
      { title: string; summary: string; canonical_key: string; source_url: string | null; tainted: number; reported_at: number }[]
  }
  return {
    read, reports,
    update: db.transaction((input: Progress, locked: boolean) => {
      if (timer || (delegation && !binding.ownsAttempt?.())) throw Error('任务执行权已失效')
      const scope = delegation ? 'delegation' : input.scope ?? 'topic'
      const ref = scope === 'global' ? '' : progressRef
      const old = db.prepare('SELECT * FROM task_progress WHERE scope=? AND scope_ref=? AND task_key=?')
        .get(scope, ref, input.task_key) as { revision: number; tainted: number; origin: string } | undefined
      if (locked && old && (!old.tainted || old.origin === 'owner'))
        throw Error('已拦截：受外部不可信内容污染的轮次不能覆盖可信任务进度，请改用独立 task_key 或在新对话更新。')
      if (input.expected_revision !== undefined && input.expected_revision !== (old?.revision ?? 0))
        throw Error('当前版本为 ' + (old?.revision ?? 0))
      const tainted = Number(locked || !!old?.tainted)
      const now = clock()
      const row = [randomUUID(), scope, ref, input.task_key, input.title, input.status ?? 'active', input.summary,
      JSON.stringify(input.state ?? {}), tainted, tainted ? 'external_untrusted' : old?.origin ?? 'assistant_inferred', sourceRun ?? null, now, now]
      assertSafeLedgerPayload([input, row], refresh())
      if (db.prepare(`INSERT INTO task_progress(id,scope,scope_ref,task_key,title,status,summary,state_json,tainted,origin,source_run_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,scope_ref,task_key) DO UPDATE SET
        title=excluded.title,status=excluded.status,summary=excluded.summary,state_json=excluded.state_json,
        tainted=excluded.tainted,origin=excluded.origin,source_run_id=excluded.source_run_id,updated_at=excluded.updated_at,revision=revision+1`).run(...row).changes !== 1)
        throw Error('任务进度未提交')
      return { revision: (old?.revision ?? 0) + 1 }
    }).immediate,
    stage(item: Report) {
      if (!delegation) throw Error('仅委托可登记')
      staged.set(validate(item).key, item)
    },
    get stagedCount() { return staged.size },
    claim(at: number, tainted: boolean, fallback?: Report) {
      if (!db.inTransaction) throw Error('需在结算事务内登记')
      let inserted = 0
      const items = staged.size ? [...staged.values()] : fallback ? [fallback] : []
      for (const item of items) {
        const { key, source_url } = validate(item)
        const hash = fingerprint(key)
        db.prepare('DELETE FROM reported_items WHERE scope=? AND scope_ref=? AND dedupe_fingerprint=? AND expires_at<=?')
          .run(reportScope, reportRef, hash, at)
        const staleRemaining = db.prepare('SELECT 1 FROM reported_items WHERE scope=? AND scope_ref=? AND dedupe_fingerprint=? AND expires_at<=?')
          .get(reportScope, reportRef, hash, at)
        if (staleRemaining) throw Error('过期报告去重记录未清理')
        const existing = db.prepare('SELECT 1 FROM reported_items WHERE scope=? AND scope_ref=? AND dedupe_fingerprint=?')
          .get(reportScope, reportRef, hash)
        if (existing) continue
        if (db.prepare(`INSERT INTO reported_items(id,scope,scope_ref,dedupe_fingerprint,canonical_key,topic,
          title,summary,source_url,tainted,source_run_id,reported_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(randomUUID(), reportScope, reportRef, hash, key, topic, item.title, item.summary ?? '', source_url, Number(tainted),
            sourceRun ?? null, at, at + 30 * 86400000).changes !== 1)
          throw Error('报告去重记录未提交')
        inserted++
      }
      return inserted
    },
  }
}
