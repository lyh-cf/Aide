import type Database from 'better-sqlite3'
import { constants, existsSync, lstatSync, readdirSync } from 'node:fs'
import { chmod, copyFile, link, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { MediaRef, safeSandboxFileName } from '@aide/contracts'
import type { AttachmentService } from '../attachments/index.js'
import { assertSafeExtraReadPaths, checkedMediaSource } from './mounts.js'

import { sandboxUser } from './container.js'

const mediaRefs = MediaRef.array()

export type InputScope = ({ topic: number } | { delegationRun: string } | { sessionKey: string }) & {
  turnId?: string | null
  inputFiles?: readonly MediaRef[]
  includeLibrary?: boolean
  extraReadPaths?: readonly string[]
}

export function inputPlan(db: Database.Database, home: string, attachments: AttachmentService, input: InputScope) {
  const names = new Map<string, string>()
  const used = new Set<string>()
  const reserve = (ref: Pick<MediaRef, 'name' | 'id'>) => {
    if (!names.has(ref.id)) names.set(ref.id, safeSandboxFileName(ref.name, used))
  }
  const topic = 'topic' in input ? input.topic : 'delegationRun' in input
    ? db.prepare('SELECT t.topic FROM task_runs r JOIN delegations d ON d.id=r.delegation JOIN turns t ON t.id=d.origin WHERE r.id=? AND r.state=\'running\'').pluck().get(input.delegationRun)
    : undefined
  const maxRowid =
    'topic' in input && input.turnId
      ? (db.prepare('SELECT rowid FROM turns WHERE id=?').pluck().get(input.turnId) as number | undefined)
      : undefined
  if (typeof topic === 'number') {
    const rows = db
      .prepare(
        `SELECT t.files,a.id,a.name FROM turns t
      LEFT JOIN attachments a ON a.id=json_extract(t.image,'$.id')
      WHERE t.topic=@topic AND (@maxRowid IS NULL OR t.rowid<=@maxRowid) AND (t.files!='[]' OR t.image IS NOT NULL) ORDER BY t.rowid`,
      )
      .all({ topic, maxRowid: maxRowid ?? null }) as { files: string; id: string | null; name: string | null }[]
    for (const { files } of rows) {
      if (files === '[]') continue
      const refs = mediaRefs.safeParse(JSON.parse(files))
      if (refs.success) refs.data.forEach(reserve)
    }
    // ChatImage stores only the id. Allocate its name after the stable files[] slots.
    for (const { id, name } of rows) if (id && name) reserve({ id, name })
  }
  // Reserve historical names before filtering deleted files, as in chat's topicSafeFileNames.
  const explicitLibraryIds = new Set<string>()
  for (const ref of input.inputFiles ?? []) {
    const file = attachments.find(ref.id)
    if (!file || names.has(file.id)) continue
    // Files on this topic were already reserved above. A cached library listing grants no access.
    if (file.inLibrary) explicitLibraryIds.add(file.id)
    else if (!input.includeLibrary) throw Error('拒绝暂存未授权话题的附件')
  }
  if (input.includeLibrary || explicitLibraryIds.size > 0) {
    for (const slot of attachments.librarySlotHistory()) {
      if (names.has(slot.id)) continue
      const allocated = safeSandboxFileName(slot.name, used)
      if (slot.active && (input.includeLibrary || explicitLibraryIds.has(slot.id))) {
        names.set(slot.id, allocated)
      }
    }
    for (const id of explicitLibraryIds) {
      if (!names.has(id)) {
        const file = attachments.find(id)
        if (file?.inLibrary) reserve(file)
      }
    }
  }
  const plan = new Map<string, string>()
  for (const [id, name] of names) {
    const file = attachments.find(id)
    if (!file || /\.secret(?:\.|$)/i.test(name) || /\.secret(?:\.|$)/i.test(file.name)) continue
    const source = join(home, 'attachments', file.id)
    if (checkedMediaSource(home, source)?.size === file.bytes) plan.set(name, source)
  }
  assertSafeExtraReadPaths(input.extraReadPaths ?? [], new Set(plan.values()))
  return plan
}

export async function stageInputFiles(
  session: { inputsDir: string; stagedFiles: Map<string, string> },
  files: ReadonlyMap<string, string>,
) {
  const { inputsDir, stagedFiles } = session
  for (const [name, source] of stagedFiles) {
    if (files.get(name) === source) continue
    await unlink(join(inputsDir, name))
    stagedFiles.delete(name)
  }
  for (const [name, source] of files) {
    if (stagedFiles.get(name) === source) continue
    const target = join(inputsDir, name)
    // Only the isolated copy may be chmod'ed. A hard link shares the original inode.
    let copy = lstatSync(source).uid !== Number(sandboxUser.split(':')[0])
    if (!copy) {
      try {
        await link(source, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        copy = true
      }
    }
    if (copy) {
      await copyFile(source, target, constants.COPYFILE_EXCL)
      try {
        await chmod(target, 0o444)
      } catch (error) {
        await unlink(target)
        throw error
      }
    }
    stagedFiles.set(name, source)
  }
}

export type SandboxOutputFile = {
  id: string
  name: string
  mime: string
  size: number
  url: string
  createdByAttempt?: boolean
}

export function snapshotOutputs(outputsDir: string): Map<string, string> {
  const snap = new Map<string, string>()
  if (!existsSync(outputsDir)) return snap
  for (const entry of readdirSync(outputsDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue
    try {
      const st = lstatSync(join(outputsDir, entry.name))
      if (st.isFile() && !st.isSymbolicLink()) {
        snap.set(entry.name, `${st.size}:${st.mtimeMs}`)
      }
    } catch {}
  }
  return snap
}

export async function ingestOutputs(
  attachments: AttachmentService,
  outputsDir: string,
  before: Map<string, string>,
): Promise<SandboxOutputFile[]> {
  const created: SandboxOutputFile[] = []
  if (!existsSync(outputsDir)) return created
  for (const entry of readdirSync(outputsDir, { withFileTypes: true })) {
    if (created.length >= 16) break
    if (entry.name.startsWith('.') || /\.secret(?:\.|$)/i.test(entry.name)) continue
    const fullPath = join(outputsDir, entry.name)
    try {
      const st = lstatSync(fullPath)
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue
      const sig = `${st.size}:${st.mtimeMs}`
      if (before.get(entry.name) === sig) continue
      const saved = await attachments.saveFromPath(fullPath, entry.name)
      if (saved) {
        created.push({
          id: saved.id,
          createdByAttempt: saved.createdByAttempt,
          name: saved.name,
          mime: saved.type,
          size: saved.bytes,
          url: `/api/private/attachments/${saved.id}`,
        })
      }
    } catch {}
  }
  return created
}
