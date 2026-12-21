import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MaterialReferenceInput,
  MaterialReferenceResult,
  Materials,
  MaterialVersion,
} from '@aide/contracts'

type MaterialInputValue = {
  name: string
  text: string
  source?: string
  purpose?: string
  allowModel?: boolean
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export function openMaterials(db: Database.Database, home: string) {
  const root = join(home, 'materials')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  function versionRow(id: string) {
    return db
      .prepare(
        'SELECT id,material,version,digest,source,purpose,allowModel,revoked,created FROM material_versions WHERE id=?',
      )
      .get(id) as
      | {
          id: string
          material: string
          version: number
          digest: string
          source: string
          purpose: string
          allowModel: number
          revoked: number | null
          created: number
        }
      | undefined
  }
  function version(id: string) {
    const row = versionRow(id)
    return row
      ? MaterialVersion.parse({
          ...row,
          allowModel: !!row.allowModel,
          revoked: row.revoked !== null,
        })
      : null
  }
  function saveVersion(material: string, input: MaterialInputValue) {
    const id = randomUUID()
    const key = digest(input.text)
    writeFileSync(join(root, id), input.text, {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    const next =
      Number(
        db
          .prepare('SELECT COALESCE(MAX(version),0) FROM material_versions WHERE material=?')
          .pluck()
          .get(material),
      ) + 1
    const source = (input.source ?? '').trim()
    const purpose = (input.purpose ?? '').trim()
    const allowModel = input.allowModel ?? true
    db.prepare(
      'INSERT INTO material_versions(id,material,version,digest,source,purpose,allowModel,created) VALUES(?,?,?,?,?,?,?,?)',
    ).run(id, material, next, key, source, purpose, allowModel ? 1 : 0, Date.now())
    return id
  }
  function list() {
    const rows = db
      .prepare('SELECT id,name,created FROM materials ORDER BY rowid DESC')
      .all() as { id: string; name: string; created: number }[]
    return Materials.parse(
      rows.map((row) => {
        const versions = (
          db
            .prepare('SELECT id FROM material_versions WHERE material=? ORDER BY version DESC')
            .pluck()
            .all(row.id) as string[]
        ).map((id) => version(id)!)
        return { ...row, current: versions[0] ?? null, versions }
      }),
    )
  }
  function create(input: MaterialInputValue) {
    return db.transaction(() => {
      const id = randomUUID()
      db.prepare('INSERT INTO materials VALUES(?,?,?)').run(id, input.name, Date.now())
      saveVersion(id, input)
      return id
    }).immediate()
  }
  function update(id: string, input: MaterialInputValue) {
    return db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM materials WHERE id=?').get(id)) return null
      return saveVersion(id, input)
    }).immediate()
  }
  function readVersion(versionId: string) {
    const item = version(versionId)
    if (!item || item.revoked) return null
    try {
      const text = readFileSync(join(root, item.id), 'utf8')
      return digest(text) === item.digest ? { version: item, text } : null
    } catch {
      return null
    }
  }
  function isAvailable(versionId: string, forModel = false) {
    if (forModel) {
      const current = db.prepare(`SELECT id,allowModel FROM material_versions
        WHERE material=(SELECT material FROM material_versions WHERE id=?) ORDER BY version DESC LIMIT 1`)
        .get(versionId) as { id: string; allowModel: number } | undefined
      if (current?.id !== versionId || !current.allowModel) return false
    }
    return !!readVersion(versionId)
  }
  function revoke(versionId: string) {
    return (
      db
        .prepare('UPDATE material_versions SET revoked=? WHERE id=? AND revoked IS NULL')
        .run(Date.now(), versionId).changes > 0
    )
  }
  function addReference(input: typeof MaterialReferenceInput._output) {
    if (!db.prepare('SELECT 1 FROM materials WHERE id=?').get(input.material)) return null
    const delegation = db
      .prepare('SELECT state FROM delegations WHERE id=?')
      .get(input.delegation) as { state: string } | undefined
    if (!delegation || delegation.state === 'Cancelled') return null
    if (input.mode === 'fixed') {
      if (!input.version) return null
      const row = versionRow(input.version)
      if (!row || row.material !== input.material) return null
    }
    const id = randomUUID()
    db.prepare(
      'INSERT INTO material_references(id,delegation,material,mode,fixedVersion,created) VALUES(?,?,?,?,?,?)',
    ).run(id, input.delegation, input.material, input.mode, input.mode === 'fixed' ? input.version! : null, Date.now())
    return id
  }
  function resolve(reference: string, run: string, options: { forModel?: boolean } = {}) {
    const ref = db
      .prepare('SELECT * FROM material_references WHERE id=?')
      .get(reference) as
      | { id: string; delegation: string; material: string; mode: 'dynamic' | 'fixed'; fixedVersion: string | null }
      | undefined
    if (!ref) return null
    if (
      !db
        .prepare("SELECT 1 FROM delegations WHERE id=? AND state='Active'")
        .get(ref.delegation)
    )
      return null
    const prior = db
      .prepare('SELECT version FROM material_run_snapshots WHERE reference=? AND run=?')
      .pluck()
      .get(reference, run) as string | undefined
    let selected = prior
    if (!selected) {
      if (ref.mode === 'fixed') selected = ref.fixedVersion ?? undefined
      else
        selected =
          (db
            .prepare('SELECT id FROM material_versions WHERE material=? ORDER BY version DESC LIMIT 1')
            .pluck()
            .get(ref.material) as string | undefined) ?? undefined
    }
    if (!selected) return null
    const row = version(selected)
    if (!row || row.revoked) return null
    if (options.forModel && !row.allowModel) return null
    let text: string
    try {
      text = readFileSync(join(root, row.id), 'utf8')
    } catch {
      return null
    }
    if (digest(text) !== row.digest) return null
    db.prepare(
      'INSERT OR IGNORE INTO material_run_snapshots(reference,run,version,resolvedAt) VALUES(?,?,?,?)',
    ).run(reference, run, row.id, Date.now())
    return MaterialReferenceResult.parse({
      reference,
      delegation: ref.delegation,
      material: ref.material,
      mode: ref.mode,
      version: row.id,
      digest: row.digest,
      text,
    })
  }
  function references() {
    return db.prepare('SELECT id,delegation,material,mode,fixedVersion,created FROM material_references ORDER BY rowid DESC').all()
  }
  function history(run: string) {
    return db
      .prepare(
        `SELECT s.reference,s.version,v.version AS number,v.source,v.purpose,v.allowModel,v.revoked,v.digest
         FROM material_run_snapshots s JOIN material_versions v ON v.id=s.version
         WHERE s.run=? ORDER BY s.rowid`,
      )
      .all(run)
  }
  /** 每份资料的当前版本中，未撤销、文件完整且允许外部模型处理的那些。 */
  function forModel() {
    return list().flatMap((item) => {
      const current = item.current
      if (!current || current.revoked || !current.allowModel) return []
      const read = readVersion(current.id)
      if (!read) return []
      return [{
        id: current.id,
        name: item.name,
        version: current.version,
        purpose: current.purpose,
        source: current.source,
        chars: read.text.length,
      }]
    })
  }
  /** 改变资料是否允许外部模型处理：沿用当前版本的正文、来源和用途生成新版本；当前版本不可用或状态没变时返回 null。 */
  function setModelAccess(materialId: string, allowModel: boolean) {
    return db.transaction(() => {
      const row = db.prepare('SELECT name FROM materials WHERE id=?').get(materialId) as { name: string } | undefined
      const current = db
        .prepare('SELECT id FROM material_versions WHERE material=? ORDER BY version DESC LIMIT 1')
        .pluck()
        .get(materialId) as string | undefined
      const read = current ? readVersion(current) : null
      if (!row || !read || read.version.allowModel === allowModel) return null
      return saveVersion(materialId, {
        name: row.name,
        text: read.text,
        source: read.version.source,
        purpose: read.version.purpose,
        allowModel,
      })
    }).immediate()
  }
  /** 当前版本可用、但没有允许外部模型处理的资料份数；只给数量，不给名称和内容。 */
  function withheld() {
    return list().filter((item) => item.current && !item.current.revoked && !item.current.allowModel).length
  }
  function readForModel(versionId: string) {
    const item = forModel().find((m) => m.id === versionId)
    const read = item && readVersion(versionId)
    return item && read ? { name: item.name, version: item.version, text: read.text } : null
  }
  return { list, create, update, revoke, readVersion, isAvailable, addReference, references, resolve, history, forModel, readForModel, withheld, setModelAccess }
}
export type MaterialService = ReturnType<typeof openMaterials>
