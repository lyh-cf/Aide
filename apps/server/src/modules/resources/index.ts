import { snapshot } from './directory.js'
import { mkdir, writeFile } from 'node:fs/promises'
import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GrantInput, Resources, Search, Matches } from '@aide/contracts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const canonicalRecipient = (info: { base: string; model: string | null }) =>
  JSON.stringify({ base: info.base, model: info.model })

export function openResources(
  db: Database.Database,
  home: string,
  modelInfo: () => { base: string; model: string | null },
) {
  const root = join(home, 'sources')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const active = (id: string) =>
    !!db
      .prepare("SELECT 1 FROM delegations WHERE id=? AND state='Active'")
      .get(id)
  function list(delegation: string) {
    return Resources.parse(
      db
        .prepare(
          `SELECT id,label,scope,recipient,count(*) AS count FROM grants JOIN sources ON grants.id=sources.grantId
      WHERE delegation=? AND revoked IS NULL GROUP BY id`,
        )
        .all(delegation),
    )
  }
  async function grant(input: typeof GrantInput._output) {
    if (!active(input.delegation)) return false
    const info = modelInfo()
    if (
      input.model &&
      (!info.model ||
        info.model !== input.recipient?.model ||
        info.base !== input.recipient.base)
    )
      return false
    const id = randomUUID()
    const files = input.file
      ? [input.file]
      : input.files
        ? input.files
        : await snapshot(input.directory!, home)
    if (!files.length) return false
    const seenNames = new Set<string>()
    let totalBytes = 0
    for (const entry of files) {
      const baseName = entry.name.split('/').at(-1) ?? entry.name
      if (
        seenNames.has(entry.name) ||
        /^(?:credentials|secrets?)[.]/i.test(baseName)
      )
        return false
      seenNames.add(entry.name)
      const size = Buffer.byteLength(entry.text)
      totalBytes += size
      if (entry.text.includes('\0') || size > 524288 || totalBytes > 16777216)
        return false
    }
    const records: { name: string; hash: string }[] = []
    const seen = new Set<string>()
    await mkdir(join(root, id), { mode: 0o700 })
    for (const { name, text } of files) {
      const hash = digest(text)
      if (!seen.has(hash))
        await writeFile(join(root, id, hash), text, {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        })
      seen.add(hash)
      records.push({ name, hash })
    }
    const label =
      input.label ??
      input.file?.name ??
      (input.files
        ? input.files.length === 1
          ? input.files[0]!.name
          : `${input.files[0]!.name.split('/')[0]} 等 ${input.files.length} 个文件`
        : input.directory!)
    db.transaction(() => {
      db.prepare(
        'INSERT INTO grants(id,delegation,scope,label,recipient) VALUES(?,?,?,?,?)',
      ).run(
        id,
        input.delegation,
        input.scope,
        label,
        input.model ? canonicalRecipient(info) : null,
      )
      const insert = db.prepare('INSERT INTO sources VALUES(?,?,?)')
      for (const record of records) insert.run(id, record.name, record.hash)
    }).immediate()
    return true
  }
  function search(id: string, input: typeof Search._output) {
    if (
      !active(input.delegation) ||
      !list(input.delegation).some((r) => r.id === id)
    )
      return null
    const hits: typeof Matches._output = []
    const rows = db
      .prepare('SELECT name,digest FROM sources WHERE grantId=?')
      .all(id) as { name: string; digest: string }[]
    for (const row of rows) {
      const text = readFileSync(join(root, id, row.digest), 'utf8')
      if (digest(text) !== row.digest) throw Error('资料不完整')
      const lines = text.split('\n')
      for (const [index, line] of lines.entries()) {
        if (line.includes(input.query))
          hits.push({
            file: row.name,
            line: index + 1,
            text: line.slice(0, 500),
          })
        if (hits.length === 30) return hits
      }
    }
    return hits
  }
  function revoke(id: string) {
    return (
      db
        .prepare('UPDATE grants SET revoked=? WHERE id=? AND revoked IS NULL')
        .run(Date.now(), id).changes > 0
    )
  }
  type Use = { delegation: string; run: string; purpose: string }
  function forModel(id: string, use: Use) {
    if (!active(use.delegation) || !use.run || use.purpose !== 'research')
      return null
    const info = modelInfo()
    if (!info.model) return null
    const permitted = db
      .prepare(
        `UPDATE grants SET run=CASE WHEN scope='once' THEN ? ELSE run END
      WHERE id=? AND revoked IS NULL AND recipient=? AND
      (scope='research' OR (delegation=? AND (scope='delegation' OR (scope='once' AND (run IS NULL OR run=?)))))`,
      )
      .run(use.run, id, canonicalRecipient(info), use.delegation, use.run)
    if (!permitted.changes) return null
    return db
      .prepare('SELECT name,digest FROM sources WHERE grantId=? ORDER BY name')
      .all(id) as { name: string; digest: string }[]
  }
  function readForModel(id: string, use: Use, name: string) {
    const file = forModel(id, use)?.find((f) => f.name === name)
    if (!file) return null
    const text = readFileSync(join(root, id, file.digest), 'utf8')
    if (digest(text) !== file.digest) return null
    return { ...file, text }
  }
  function excerpt(id:string,delegation:string,_run:string,path:string,hash:string,line:number){
    const row=db.prepare(`SELECT digest FROM grants g JOIN sources s ON g.id=s.grantId
      WHERE g.id=? AND g.delegation=? AND g.revoked IS NULL AND s.name=?`).get(id,delegation,path) as {digest:string}|undefined
    if(row?.digest!==hash)return null
    try{
      const text=readFileSync(join(root,id,hash),'utf8')
      return digest(text)===hash?text.split('\n')[line-1]??null:null
    }catch{return null}
  }
  return { excerpt,list, grant, search, revoke, forModel, readForModel }
}
export type ResourceService = ReturnType<typeof openResources>
