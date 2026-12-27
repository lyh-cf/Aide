import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { constants, existsSync, lstatSync, opendirSync, rmSync, type BigIntStats } from 'node:fs'
import { chmod, copyFile, link, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { inferAttachmentType, MAX_ATTACHMENT_BYTES, MediaRef, safeSandboxFileName } from '@aide/contracts'
import { assertSafeModelText, assertSafeOutputStream, isSecretFailure, type trackSecrets } from '../../inference-guard.js'
import {
  assertSafeAttachmentMetadata, decodeText, describeAttachment, inferArtifactKind, isInlineReadableMime, MAX_INLINE_TEXT_BYTES,
} from '../artifacts/index.js'
import type { AttachmentService } from '../attachments/index.js'
import { assertSafeExtraReadPaths, checkedMediaSource } from './mounts.js'

import { sandboxUser } from './container.js'

const mediaRefs = MediaRef.array()

export type InputScope = ({ topic: number } | { delegationRun: string } | { sessionKey: string }) & {
  turnId?: string | null
  inputFiles?: readonly MediaRef[]
  includeLibrary?: boolean
  onInput?: (attachmentId: string) => void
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
    if (checkedMediaSource(home, source)?.size !== file.bytes) continue
    plan.set(name, source)
    input.onInput?.(file.id)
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

const MAX_OUTPUT_ENTRIES = 200
const MAX_SCAN_BYTES = 2 * MAX_ATTACHMENT_BYTES
export class SandboxOutputLimit extends Error {}

// An equal-size replacement can restore the previous modification time.
const signature = (st: BigIntStats) => `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`

function inspectOutputs(outputsDir: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const files = new Map<string, string>()
  let bytes = 0, count = 0
  if (!existsSync(outputsDir)) return { files, bytes }
  // Stream directory entries too. A flood of non-files must not bypass the cap.
  const dir = opendirSync(outputsDir)
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      signal?.throwIfAborted()
      if (++count > MAX_OUTPUT_ENTRIES) throw new SandboxOutputLimit('沙盒输出超出目录项数量上限')
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      const st = lstatSync(join(outputsDir, entry.name), { bigint: true, throwIfNoEntry: false })
      if (!st?.isFile()) continue
      if (st.size > MAX_ATTACHMENT_BYTES) throw new SandboxOutputLimit('沙盒输出超出单个附件大小上限')
      bytes += Number(st.size)
      if (bytes > MAX_SCAN_BYTES) throw new SandboxOutputLimit('沙盒输出超出总字节上限')
      files.set(entry.name, signature(st))
    }
  } finally {
    dir.closeSync()
  }
  return { files, bytes }
}

export function snapshotOutputs(outputsDir: string, signal?: AbortSignal) {
  return inspectOutputs(outputsDir, signal).files
}

async function reviewOutput(path: string, name: string, expected: string, secrets: readonly string[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  assertSafeModelText(name, secrets)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || signature(stat) !== expected) throw Error('沙盒输出文件已变化')
    const type = inferAttachmentType(name) ?? 'text/plain'
    const file = { name, type, bytes: Number(stat.size) }
    const inline = file.bytes <= MAX_INLINE_TEXT_BYTES && isInlineReadableMime(type, inferArtifactKind(type, name))
    const chunks: Buffer[] = []
    const hash = createHash('sha256')
    signal?.throwIfAborted()
    const stream = handle.createReadStream({ autoClose: false, signal })
    await assertSafeOutputStream(stream, file.bytes, secrets, chunk => {
      hash.update(chunk)
      if (inline) chunks.push(chunk)
    }, signal)
    const content = inline ? decodeText(Buffer.concat(chunks)) : null
    const digest = hash.digest('hex')
    assertSafeAttachmentMetadata({ file, ...describeAttachment(file, content) }, secrets, 1, digest)
    return digest
  } finally {
    await handle.close()
  }
}

export async function ingestOutputs(
  attachments: AttachmentService,
  outputsDir: string,
  before: Map<string, string>,
  tracker: Pick<ReturnType<typeof trackSecrets>, 'refresh'>,
  logs: readonly string[] = [],
  signal?: AbortSignal,
): Promise<SandboxOutputFile[]> {
  const created: SandboxOutputFile[] = []
  const { files, bytes } = inspectOutputs(outputsDir, signal)
  const changed = new Set([...files.keys()].filter(name => before.get(name) !== files.get(name)))
  const reviewed = new Map<string, string>()
  let remainingBytes = MAX_SCAN_BYTES, remainingFiles = MAX_OUTPUT_ENTRIES
  async function review() {
    signal?.throwIfAborted()
    // Count re-reads after rotation against the same execution budget.
    remainingBytes -= bytes
    remainingFiles -= Math.max(1, files.size) // Bound retries for a logs-only batch too.
    if (remainingBytes < 0 || remainingFiles < 0) throw new SandboxOutputLimit('沙盒输出超出复查上限')
    const secrets = tracker.refresh()
    for (const log of logs) assertSafeModelText(log, secrets)
    // A warm session can retain earlier outputs across key rotations. Review all
    // regular files, but only deliver new or changed files (up to 16).
    for (const [name, expected] of files) {
      const digest = await reviewOutput(join(outputsDir, name), name, expected, secrets, signal).catch(cause => {
        if (isSecretFailure(cause)) changed.add(name)
        throw cause
      })
      if (!changed.has(name)) continue
      if (reviewed.has(name) && reviewed.get(name) !== digest) throw Error('沙盒输出文件已变化')
      reviewed.set(name, digest)
    }
    return secrets
  }
  try {
    let secrets = await review()
    while (tracker.refresh() !== secrets) secrets = await review()
    for (const [name, digest] of reviewed) {
      if (created.length >= 16) break
      if (name.startsWith('.') || /\.secret(?:\.|$)/i.test(name)) continue
      // The mount is writable. Bind registration to the exact bytes just checked.
      const saved = await attachments.saveFromPath(join(outputsDir, name), name, null, digest, signal)
      if (saved) created.push({
        id: saved.id, createdByAttempt: saved.createdByAttempt, name: saved.name, mime: saved.type,
        size: saved.bytes, url: `/api/private/attachments/${saved.id}`,
      })
      signal?.throwIfAborted()
    }
    while (tracker.refresh() !== secrets) secrets = await review()
    signal?.throwIfAborted()
    return created
  } catch (cause) {
    for (const file of created) {
      if (!file.createdByAttempt) continue
      const path = attachments.releaseArtifactBlob(file.id)
      if (path) rmSync(path, { force: true })
    }
    for (const name of changed) rmSync(join(outputsDir, name), { force: true })
    throw cause
  }
}
