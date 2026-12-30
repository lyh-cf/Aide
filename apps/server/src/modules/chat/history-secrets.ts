import type Database from 'better-sqlite3'
import type { Ask, MediaRef } from '@aide/contracts'
import { containsSecret, redactSecrets, sensitiveFileName } from '../../inference-guard.js'
import { replayTurns, sessionSearch, syncTurnSearchIndex, type ReplayText, type SessionSearchInput } from '../history/index.js'

export type GuardedAsk = typeof Ask._output & { secretBlocked?: boolean }

function redactField(text: string, secrets: readonly string[], limit: number) {
  const safe = redactSecrets(text, secrets)
  return safe === text ? text : safe.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

function safeDisplayName(name: string, secrets: readonly string[]) {
  if (!sensitiveFileName(name, secrets)) return name
  return /\.secret(?:\.|$)/i.test(name) ? '[REDACTED_SECRET].secret' : '[REDACTED_SECRET]'
}

function protectFiles(files: MediaRef[], secrets: readonly string[]) {
  let changed = false
  const safe = files.map(file => {
    const name = safeDisplayName(file.name, secrets)
    if (name === file.name) return file
    changed = true
    return { ...file, name }
  })
  return changed ? safe : files
}

export function protectQuestion(input: GuardedAsk, secrets: readonly string[]): GuardedAsk {
  const question = redactField(input.question, secrets, 16000)
  const files = input.files && protectFiles(input.files, secrets)
  if (question === input.question && files === input.files) return input
  return { ...input, question, files, secretBlocked: true }
}

export type StoredReplay = ReplayText & { id: string; question: string; answer: string }

export function redactReplay(db: Database.Database, row: StoredReplay, secrets: readonly string[]): boolean {
  if (!secrets.length) return false
  const question = redactField(row.question, secrets, 16000)
  const answer = redactSecrets(row.answer, secrets)
  const partial = row.partial && redactSecrets(row.partial, secrets)
  const changed = question !== row.question || answer !== row.answer || partial !== row.partial
  if (question !== row.question || answer !== row.answer) {
    db.prepare("UPDATE turns SET question=?,answer=?,estimated_tokens=0 WHERE id=? AND state!='writing'")
      .run(question, answer, row.id)
  }
  if (partial !== row.partial) {
    db.prepare('UPDATE turn_output SET partial=?,seq=seq+1 WHERE turn_id=? AND partial=?').run(partial, row.id, row.partial)
  }
  row.replayQuestion = row.replayQuestion === row.question ? question : redactSecrets(row.replayQuestion, secrets)
  row.replayAnswer = row.replayAnswer === row.answer ? answer : redactSecrets(row.replayAnswer, secrets)
  Object.assign(row, { question, answer, partial })
  return changed
}

function repairSources(
  db: Database.Database,
  ids: string[],
  secrets: readonly string[],
  onRedacted?: (turnId: string) => void,
) {
  const rows = db.prepare(`SELECT t.id,t.question,t.answer,t.replayQuestion,t.replayAnswer,t.state,t.stopped,t.partial,
      f.question IS NOT t.replayQuestion OR f.answer IS NOT CASE WHEN t.state='done' THEN t.replayAnswer ELSE '' END AS stale
    FROM ${replayTurns} t LEFT JOIN turns_fts f ON f.rowid=t.rowid
    WHERE t.id IN (SELECT value FROM json_each(?)) AND t.state!='writing'`)
    .all(JSON.stringify(ids)) as (StoredReplay & { stale: number })[]
  for (const row of rows) {
    const mutated = redactReplay(db, row, secrets)
    if (mutated) onRedacted?.(row.id)
    if (row.stale || mutated) syncTurnSearchIndex(db, row.id)
  }
}

const cardLimits = new Map([['question', 240], ['label', 120], ['description', 240], ['custom', 400]])

function redactCardJson(raw: string, secrets: readonly string[]) {
  if (!raw.includes('\\') && !containsSecret(raw, secrets)) return raw
  let changed = false
  const data = JSON.parse(raw, (key, value) => {
    const limit = cardLimits.get(key)
    if (!limit || typeof value !== 'string') return value
    const safe = redactField(value, secrets, limit)
    changed ||= safe !== value
    return safe
  })
  return changed ? JSON.stringify(data) : raw
}

function redactClarifications(db: Database.Database, topic: number, secrets: readonly string[]) {
  const cards = db.prepare(`SELECT id,parent_turn_id,reply_turn_id,intro,questions_json,selection_json
    FROM turn_clarifications WHERE topic=?`).all(topic) as {
    id: string; parent_turn_id: string; reply_turn_id: string | null
    intro: string; questions_json: string; selection_json: string | null
  }[]
  for (const card of cards) {
    const intro = redactField(card.intro, secrets, 400)
    const questions = redactCardJson(card.questions_json, secrets)
    const selection = card.selection_json && redactCardJson(card.selection_json, secrets)
    if (intro === card.intro && questions === card.questions_json && selection === card.selection_json) continue
    db.transaction(() => {
      db.prepare('UPDATE turn_clarifications SET intro=?,questions_json=?,selection_json=? WHERE id=?')
        .run(intro, questions, selection, card.id)
      const ids = card.reply_turn_id ? [card.parent_turn_id, card.reply_turn_id] : [card.parent_turn_id]
      repairSources(db, ids, secrets)
    })()
  }
}

export function safeSessionSearch(
  db: Database.Database,
  input: SessionSearchInput,
  secrets: readonly string[],
  onRedacted?: (turnId: string) => void,
) {
  return db.transaction(() => {
    const result = sessionSearch(db, input, text => redactSecrets(text, secrets))
    const rows = result.mode === 'window' ? result.windowTurns : result.hits
    if (secrets.length && rows.length) {
      for (const topic of new Set(rows.map(row => row.topicId))) redactTopic(db, topic, secrets)
      repairSources(db, rows.map(row => row.turnId), secrets, onRedacted)
    }
    return result
  })()
}

function redactFileNames(db: Database.Database, topic: number, secrets: readonly string[]) {
  const rows = db.prepare("SELECT id,files,json_extract(image,'$.id') AS image FROM turns WHERE topic=? AND (files!='[]' OR image IS NOT NULL)")
    .all(topic) as { id: string; files: string; image: string | null }[]
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.image) ids.add(row.image)
    if (row.files === '[]') continue
    const files = JSON.parse(row.files) as MediaRef[]
    for (const file of files) ids.add(file.id)
    const safe = protectFiles(files, secrets)
    if (files !== safe) db.prepare('UPDATE turns SET files=? WHERE id=?').run(JSON.stringify(safe), row.id)
  }
  if (!ids.size) return
  const metadata = db.prepare('SELECT a.id,a.name,a.title,s.name AS slot FROM attachments a LEFT JOIN library_slots s ON a.id=s.id WHERE a.id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify([...ids])) as { id: string; name: string; title: string; slot: string | null }[]
  for (const file of metadata) {
    const name = safeDisplayName(file.name, secrets)
    const title = redactField(file.title, secrets, 160)
    if (name !== file.name || title !== file.title)
      db.prepare('UPDATE attachments SET name=?,title=? WHERE id=?').run(name, title, file.id)
    const slot = file.slot && safeDisplayName(file.slot, secrets)
    if (slot !== file.slot) db.prepare('UPDATE library_slots SET name=? WHERE id=?').run(slot, file.id)
  }
}

function redactJsonValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, secrets))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactJsonValue(v, secrets)
    return out
  }
  return value
}

export function redactTopic(db: Database.Database, topic: number, secrets: readonly string[]) {
  if (!secrets.length) return
  redactFileNames(db, topic, secrets)
  redactClarifications(db, topic, secrets)
  const meta = db.prepare('SELECT title,checkpoint_summary,checkpoint_anchors FROM chat_topics WHERE id=?').get(topic) as
    { title: string; checkpoint_summary: string; checkpoint_anchors: string } | undefined
  if (meta) {
    const title = redactSecrets(meta.title, secrets)
    const summary = redactSecrets(meta.checkpoint_summary, secrets)
    let anchors = meta.checkpoint_anchors
    if (anchors !== '[]' && secrets.some(secret => secret.length >= 8 && anchors.includes(JSON.stringify(secret).slice(1, -1)))) {
      anchors = JSON.stringify(JSON.parse(anchors, (key, value) =>
        key === 'value' && typeof value === 'string' ? redactSecrets(value, secrets) : value))
    }
    if (title !== meta.title || summary !== meta.checkpoint_summary || anchors !== meta.checkpoint_anchors) {
      db.prepare('UPDATE chat_topics SET title=?,checkpoint_summary=?,checkpoint_anchors=? WHERE id=?')
        .run(title, summary, anchors, topic)
    }
  }
  const epochs = db.prepare('SELECT id,summary,state_json FROM compaction_epochs WHERE topic=?').all(topic) as
    { id: string; summary: string; state_json: string }[]
  for (const ep of epochs) {
    const summary = redactSecrets(ep.summary, secrets)
    let stateJson = ep.state_json
    if (secrets.some(secret => secret.length >= 8 && stateJson.includes(JSON.stringify(secret).slice(1, -1)))) {
      try {
        stateJson = JSON.stringify(redactJsonValue(JSON.parse(stateJson) as unknown, secrets))
      } catch {
        stateJson = redactSecrets(stateJson, secrets)
      }
    }
    if (summary !== ep.summary || stateJson !== ep.state_json) {
      db.prepare('UPDATE compaction_epochs SET summary=?,state_json=? WHERE id=?').run(summary, stateJson, ep.id)
    }
  }
}
