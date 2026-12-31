import type Database from 'better-sqlite3'
import { isRasterImage, Turn, type MediaRef, type TurnSourceChannel } from '@aide/contracts'
import { formatStableUserTurnHeader } from './capability-registry.js'
import { replayAssistantText, replayTurns } from '../history/index.js'
import { redactSecrets, SECRET_TRIPWIRE } from '../../inference-guard.js'
import { redactReplay, redactTopic, type StoredReplay } from './history-secrets.js'
import type { ConverseHistoryMessage } from '../../adapters/pi/index.js'
import type { Picture } from '../attachments/index.js'
import { linkedArtifacts } from '../artifacts/index.js'
import { fenceExternal, stripInvisibleUnicode } from '../../untrusted-content.js'
import { estimateTextTokens, resolveTopicContextBudget } from './compaction.js'
import type { ReadSources } from './tool-context.js'
export const ACTIVE_MEDIA_TURNS = 3
export const ARCHIVED_REPLAY_MAX_BYTES = 64 * 1024

export function renderedMessageBytes(msg: ConverseHistoryMessage): number {
  return (
    Buffer.byteLength(msg.content) +
    (msg.image ? Buffer.byteLength(msg.image.data) + Buffer.byteLength(msg.image.mimeType ?? '') : 0)
  )
}

export function isArchivedReplayTurn(db: Database.Database, topic: number, id?: string): boolean {
  if (id === undefined) return false
  const row = db.prepare('SELECT rowid, compacted FROM turns WHERE topic=? AND id=?').get(topic, id) as
    | { rowid: number; compacted: number }
    | undefined
  if (!row) return false
  if (row.compacted === 1) return true
  const compactedThrough =
    (db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id=?').pluck().get(topic) as number | undefined) ?? 0
  return row.rowid <= compactedThrough
}

export type RecentMessage = {
  turnId?: string
  generation?: number | null
  role: 'user' | 'assistant'
  content: string
  image?: { id: string; mode: 'text' | 'vision' }
  files?: MediaRef[]
  taintedArtifact?: boolean
  taintedSource?: boolean
  externalTainted?: boolean
}

export type RecentContextProjection = {
  messages: RecentMessage[]
  taint: { locked: boolean; external: boolean }
  recentTaskCount: number
}

export function projectionTaint(messages: readonly RecentMessage[]) {
  let locked = false
  let external = false
  for (const msg of messages) {
    if (msg.taintedSource || msg.taintedArtifact) locked = true
    if (msg.externalTainted || msg.taintedArtifact) external = true
  }
  return { locked, external }
}

export function archivedImageMarker(id: string, name = id, mime = 'image/jpeg') {
  return (
    '[历史媒体已归档: ' +
    stripInvisibleUnicode(name) +
    ' (attachment_id=' +
    id +
    ', mime=' +
    mime +
    ')，如需重新查看画面细节请调用 view_media 或 inspect_media]'
  )
}

export function imageTextContext(pic: Extract<Picture, { mode: 'text' }>) {
  const header = `图片识别文字${pic.truncated ? '（仅前 12000 码元，后文未提供）' : ''}：`
  return fenceExternal('ocr', header + '\n' + JSON.stringify(pic.text))
}

async function resolveSingleUserMessage(
  msg: RecentMessage,
  loadPicture: ((id: string, mode: 'text' | 'vision', signal: AbortSignal) => Promise<Picture | string>) | undefined,
  signal: AbortSignal,
  forceText: boolean,
): Promise<ConverseHistoryMessage> {
  if (!msg.image || msg.role !== 'user') {
    return { role: msg.role, content: msg.content }
  }
  const mode = forceText ? 'text' : msg.image.mode
  const pic = await loadPicture?.(msg.image.id, mode, signal)
  if (!pic || typeof pic === 'string') {
    return { role: 'user', content: msg.content + '\n' + archivedImageMarker(msg.image.id) }
  }
  if (pic.mode === 'text') {
    return { role: 'user', content: imageTextContext(pic) + '\n\n' + msg.content, media: { id: msg.image.id, ocr: pic.text } }
  }
  return { role: 'user', content: msg.content, media: { id: msg.image.id },
    image: { data: pic.jpeg, mimeType: pic.mimeType ?? 'image/jpeg' } }
}

export async function resolveRecentImages(
  messages: readonly RecentMessage[],
  loadPicture: ((id: string, mode: 'text' | 'vision', signal: AbortSignal) => Promise<Picture | string>) | undefined,
  signal: AbortSignal,
  forceText = false,
  maxBytes?: number,
): Promise<ConverseHistoryMessage[]> {
  if (maxBytes !== undefined && messages.length % 2 === 0) {
    let remaining = maxBytes
    const kept: ConverseHistoryMessage[] = []
    for (let i = messages.length - 2; i >= 0; i -= 2) {
      if (signal.aborted) break
      const rawUser = messages[i]!
      const rawAssistant = messages[i + 1]!
      const minPairBytes = Buffer.byteLength(rawUser.content) + Buffer.byteLength(rawAssistant.content)
      if (minPairBytes > remaining) break
      const userMsg = await resolveSingleUserMessage(rawUser, loadPicture, signal, forceText)
      if (signal.aborted) break
      const assistantMsg: ConverseHistoryMessage = { role: rawAssistant.role, content: rawAssistant.content }
      const fullBytes = renderedMessageBytes(userMsg) + renderedMessageBytes(assistantMsg)
      if (fullBytes <= remaining) {
        remaining -= fullBytes
        kept.unshift(userMsg, assistantMsg)
        continue
      }
      if (rawUser.image && rawUser.role === 'user') {
        const demotedUser: ConverseHistoryMessage = {
          role: 'user',
          content: rawUser.content + '\n' + archivedImageMarker(rawUser.image.id),
        }
        const demotedBytes = renderedMessageBytes(demotedUser) + renderedMessageBytes(assistantMsg)
        if (demotedBytes <= remaining) {
          remaining -= demotedBytes
          kept.unshift(demotedUser, assistantMsg)
          continue
        }
      }
      break
    }
    return kept
  }
  const history: ConverseHistoryMessage[] = []
  for (const msg of messages) {
    if (signal.aborted) break
    history.push(await resolveSingleUserMessage(msg, loadPicture, signal, forceText))
  }
  return history
}

const quarantinePrefix = 'quarantine:'

export function quarantineMedia(db: Database.Database, topic: number, id: string) {
  db.prepare(`UPDATE chat_topics SET retired_media_ids=json_insert(retired_media_ids,'$[#]',?)
    WHERE id=? AND NOT EXISTS (SELECT 1 FROM json_each(retired_media_ids) WHERE value=?)`)
    .run(quarantinePrefix + id, topic, quarantinePrefix + id)
}

function retireMedia(db: Database.Database, topic: number, cutoff: number, raw: string) {
  const historical =
    cutoff !== Number.MAX_SAFE_INTEGER &&
    Boolean(db.prepare('SELECT 1 FROM turns WHERE topic=? AND rowid>? LIMIT 1').pluck().get(topic, cutoff))
  const stored: string[] = JSON.parse(raw)
  const retired = new Set(historical ? stored.filter(id => id.startsWith(quarantinePrefix)) : stored)
  const initialSize = retired.size
  const rows = db
    .prepare(
      "SELECT id, image, files FROM turns WHERE topic=? AND rowid<=? AND (image IS NOT NULL OR files!='[]') ORDER BY rowid DESC",
    )
    .iterate(topic, cutoff) as Iterable<{ id: string; image: string | null; files: string }>
  let mediaTurns = 0
  for (const row of rows) {
    const ids = (JSON.parse(row.files) as MediaRef[])
      .filter((file) => isRasterImage(file.mime))
      .map((file) => file.id)
    if (row.image) ids.push(JSON.parse(row.image).id)
    if (ids.length && ++mediaTurns > ACTIVE_MEDIA_TURNS) ids.forEach((id) => retired.add(row.id + ':' + id))
  }
  if (!historical && initialSize !== retired.size)
    db.prepare('UPDATE chat_topics SET retired_media_ids=? WHERE id=?').run(JSON.stringify([...retired]), topic)
  return retired
}

// No id means the latest settled history, including the turn that launched a background job.
// Background task turns stay in timeline UI and session_search, never silently polluting foreground chat messages or taint.
export function projectRecentContext(
  db: Database.Database, topic: number, id?: string, secrets: readonly string[] = [], sources?: ReadSources,
): RecentContextProjection {
  const selfRow =
    id === undefined
      ? undefined
      : (db.prepare('SELECT rowid, compacted FROM turns WHERE topic=? AND id=?').get(topic, id) as
          | { rowid: number; compacted: number }
          | undefined)
  const cutoff = id === undefined ? Number.MAX_SAFE_INTEGER : selfRow?.rowid
  if (cutoff === undefined) return { messages: [], taint: { locked: false, external: false }, recentTaskCount: 0 }
  redactTopic(db, topic, secrets)
  const meta = db
    .prepare('SELECT checkpoint_summary, compacted_through_rowid, retired_media_ids FROM chat_topics WHERE id=?')
    .get(topic) as { checkpoint_summary: string; compacted_through_rowid: number; retired_media_ids: string } | undefined
  if (!meta) return { messages: [], taint: { locked: false, external: false }, recentTaskCount: 0 }
  const retired = retireMedia(db, topic, cutoff, meta.retired_media_ids)
  const floor = cutoff > meta.compacted_through_rowid ? meta.compacted_through_rowid : 0
  const messages: RecentMessage[] = []
  if (floor && meta.checkpoint_summary) {
    messages.push(
      { role: 'user', content: '[历史对话压缩检查点 | 同一话题早期对话结构化摘要]\n\n' + meta.checkpoint_summary },
      { role: 'assistant', content: '已载入历史检查点。摘要仅供参考，必要时调用 session_search 核实原文。' },
    )
  }
  // The current checkpoint can contain answers from the future of an archived edit.
  const replay = cutoff <= meta.compacted_through_rowid || selfRow?.compacted === 1
  let remaining = ARCHIVED_REPLAY_MAX_BYTES
  const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
  const rows = db
    .prepare(
      `SELECT t.id,t.generation,t.question,t.kind,t.topic,t.created,t.state,t.stopped,t.image,t.files,t.artifacts,t.answer,t.failure,
          t.tainted,t.history_tainted,t.sourceChannel,t.partial,t.replayQuestion,t.replayAnswer FROM ${replayTurns} t
        WHERE t.topic=? AND t.rowid>? AND t.rowid<? AND (?=0 OR t.compacted=0)
          AND t.kind='chat' AND t.state!='writing' ORDER BY t.rowid` +
        (replay ? ' DESC LIMIT 20' : ''),
    )
    .all(topic, floor, cutoff, floor) as (StoredReplay & {
      generation: number | null; image: string | null; tainted: number; history_tainted: number; sourceChannel: string | null
    })[]
  const recentTaskCount = Number(
    db.prepare(
      `SELECT COUNT(*) FROM turns WHERE topic=? AND rowid>? AND rowid<? AND kind='task' AND state='done' AND memoryDisabled=0`,
    ).pluck().get(topic, floor, cutoff) ?? 0,
  )
  const metadata = db.prepare('SELECT name,type FROM attachments WHERE id=?')
  const pointers = linkedArtifacts(db, rows.map(row => row.id), topic, cutoff)
  for (const row of rows) {
    redactReplay(db, row, secrets)
    const t = Turn.parse({ ...row, image: row.image ? JSON.parse(row.image) : undefined })
    const hasRowMedia = Boolean(row.image) || t.files.length > 0
    const rowLocked = Boolean(row.tainted || row.history_tainted || hasRowMedia)
    const rowExternal = Boolean(row.tainted || (row.history_tainted && !hasRowMedia))
    const src: TurnSourceChannel = row.sourceChannel === 'telegram' || row.sourceChannel === 'feishu' ? row.sourceChannel : 'web'
    const replayHeader = t.created > 0 ? formatStableUserTurnHeader(src, shanghaiDay.format(t.created)) : ''
    const user: RecentMessage = {
      turnId: t.id, generation: row.generation, role: 'user',
      content: replayHeader ? `${replayHeader}\n\n${row.replayQuestion}` : row.replayQuestion,
      ...(rowLocked ? { taintedSource: true } : {}),
      ...(rowExternal ? { externalTainted: true } : {}),
    }
    const archived = new Set<string>()
    if (t.failure?.message === SECRET_TRIPWIRE) {
      t.image = undefined
      t.files = []
      pointers.delete(t.id)
    }
    if (t.image && retired.has(quarantinePrefix + t.image.id)) t.image = undefined
    if (t.image) sources?.media.add(t.image.id)
    if (t.image && retired.has(t.id + ':' + t.image.id)) {
      const file = metadata.get(t.image.id) as { name: string; type: string } | undefined
      user.content += '\n' + archivedImageMarker(t.image.id, file?.name, file?.type)
      archived.add(t.image.id)
    } else if (t.image) user.image = t.image
    for (const file of t.files) {
      if (retired.has(quarantinePrefix + file.id)) continue
      sources?.media.add(file.id)
      if (isRasterImage(file.mime) && retired.has(t.id + ':' + file.id)) {
        if (!archived.has(file.id)) user.content += '\n' + archivedImageMarker(file.id, file.name, file.mime)
      } else (user.files ??= []).push(file)
    }
    let answer = replayAssistantText(row)
    const linked = pointers.get(t.id) ?? []
    for (const a of linked) {
      sources?.artifact(a)
      const title = a.title.replace(/\s+/gu, ' ')
      const attachment = a.attachmentId ? ', attachment_id=' + a.attachmentId : ''
      const pointer = fenceExternal('artifact',
        `[关联产物: ${title} (artifact_id=${a.id}, v${a.currentVersion}${attachment} — 修改前请先用 file_read 传入该 artifact_id 读取最新全文，再用 update_artifact 更新)]`)
      if (!answer.includes(pointer)) answer += '\n' + pointer
    }
    const assistant: RecentMessage = { role: 'assistant', content: redactSecrets(answer, secrets) }
    if (linked.some(a => a.tainted)) assistant.taintedArtifact = true
    if (replay) {
      remaining -= Buffer.byteLength(user.content) + Buffer.byteLength(answer) + Buffer.byteLength(JSON.stringify(t.files))
      if (remaining < 0) break
      messages.unshift(user, assistant)
    } else messages.push(user, assistant)
  }
  if (!replay && messages.length > 0) {
    // Fallback safety bound when <= MIN_RECENT_TURNS uncompacted turns alone exceed the topic context budget.
    const maxActiveTokens = Math.max(240, resolveTopicContextBudget())
    const pairTokens = (u: RecentMessage, a: RecentMessage) =>
      12 + estimateTextTokens(u.content) + estimateTextTokens(a.content) + (u.files?.length ?? 0) * 32
    const checkpointOffset = floor && meta.checkpoint_summary ? 2 : 0
    let totalTokens = 0
    for (let i = 0; i < messages.length; i += 2) {
      totalTokens += pairTokens(messages[i]!, messages[i + 1]!)
    }
    while (totalTokens > maxActiveTokens && messages.length - checkpointOffset > 2) {
      totalTokens -= pairTokens(messages[checkpointOffset]!, messages[checkpointOffset + 1]!)
      messages.splice(checkpointOffset, 2)
    }
    if (totalTokens > maxActiveTokens && messages.length >= 2) {
      const lastUser = messages[messages.length - 2]!
      const lastAssistant = messages[messages.length - 1]!
      const suffix = '\n[该轮历史回答超出上下文窗口上限，调用 session_search 查看完整原文]'
      const reserved =
        (checkpointOffset ? pairTokens(messages[0]!, messages[1]!) : 0) +
        12 +
        estimateTextTokens(lastUser.content) +
        (lastUser.files?.length ?? 0) * 32 +
        estimateTextTokens(suffix)
      const remainingTokens = Math.max(64, maxActiveTokens - reserved)
      if (estimateTextTokens(lastAssistant.content) > remainingTokens) {
        let lo = 0
        let hi = lastAssistant.content.length
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2)
          if (estimateTextTokens(lastAssistant.content.slice(0, mid)) <= remainingTokens) lo = mid
          else hi = mid - 1
        }
        lastAssistant.content = lastAssistant.content.slice(0, lo) + suffix
      }
    }
  }
  return { messages, taint: projectionTaint(messages), recentTaskCount }
}

export function recentContext(
  db: Database.Database, topic: number, id?: string, secrets: readonly string[] = [], sources?: ReadSources,
): RecentMessage[] {
  return projectRecentContext(db, topic, id, secrets, sources).messages
}
