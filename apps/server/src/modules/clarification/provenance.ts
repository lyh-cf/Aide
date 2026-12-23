import type { ClarificationAnswerItem, ClarificationOption, ClarificationQuestion } from '@aide/contracts'
import { maskExternalSourceBlocks } from '../../external-source.js'

export const defaultReply = '跳过偏好确认，请按稳妥通用的默认假设直接继续，并在开头用一句话说明你采用的默认假设。'
const bullet = '- '
type Span = { start: number; end: number; source: 'owner' | 'system' }
type Template = ReturnType<typeof continuationWithSpans>

function segment(choices: ClarificationOption[] = []) {
  const spans: Span[] = []
  const options: { id: string; start: number; end: number }[] = []
  const customFields = new Map<number, ClarificationOption[]>()
  return { text: '', spans, options, customFields, choices, valuesStart: 0 }
}

type Segment = ReturnType<typeof segment>

export function optionText(o: ClarificationOption) {
  return o.label + (o.description ? `（${o.description}）` : '')
}

function optionPhrases(o: ClarificationOption) {
  return o.description ? [optionText(o), o.label, o.description] : [o.label]
}

/** Each independently movable row owns its UTF-16 offsets. */
export function continuationWithSpans(questions: ClarificationQuestion[], answers: readonly ClarificationAnswerItem[]) {
  let row = segment()
  const segments = [row]
  const items: string[] = []
  function append(value: string, source: Span['source'] = 'system') {
    if (!value) return
    const start = row.text.length
    row.text += value
    row.spans.push({ start, end: row.text.length, source })
  }
  append(answers.length ? '补充确认：' : defaultReply)
  for (const answer of answers) {
    const q = questions.find(q => q.id === answer.questionId)!
    row = segment(q.options)
    segments.push(row)
    append(bullet)
    append(q.question.replace(/[?？]$/, ''))
    append('：')
    row.valuesStart = row.text.length
    for (const option of q.options.filter(o => answer.optionIds.includes(o.id))) {
      if (row.options.length) append('、')
      const start = row.text.length
      append(optionText(option))
      row.options.push({ id: option.id, start, end: row.text.length })
    }
    if (answer.custom) {
      const followsOption = row.options.length > 0
      if (followsOption) append('、')
      row.customFields.set(row.text.length, followsOption ? q.options : [])
      append(answer.custom, 'owner')
    }
    items.push(row.text.slice(bullet.length))
  }
  return { text: segments.map(s => s.text).join('\n'), segments, items, choices: questions.flatMap(q => q.options) }
}

function tokenize(text: string) {
  return Array.from(text.matchAll(/[^\S\n]+|./gsu), match => ({
    start: match.index, end: match.index + match[0].length,
    key: match[0].normalize('NFKC'), significant: /[^\s\p{P}]/u.test(match[0]),
  }))
}
type Token = ReturnType<typeof tokenize>[number]

const shortPhrase = (s: string) => [...s.replace(/[\s\p{P}]/gu, '')].length <= 2

// Alignment locates selected values. Authorship covers every option, including unanswered
// questions, punctuation edits, and repeated phrases. Map normalized searches back to UTF-16 spans.
function markPresets(choices: ClarificationOption[], tokens: Token[], text: string, generated: Uint8Array) {
  const offsets: Token[] = []
  const sigOffsets: Token[] = []
  let compact = ''
  let sigCompact = ''
  for (const token of tokens) {
    if (!token.key.trim()) continue
    compact += token.key
    for (let i = 0; i < token.key.length; i++) offsets.push(token)
    if (!token.significant) continue
    sigCompact += token.key
    for (let i = 0; i < token.key.length; i++) sigOffsets.push(token)
  }
  const found = new Set<string>()
  for (const option of choices) for (const phrase of optionPhrases(option)) {
    const normalized = phrase.normalize('NFKC')
    const short = shortPhrase(normalized)
    const key = short ? normalized.replace(/\s+/gu, '') : normalized.replace(/[\s\p{P}]+/gu, '')
    if (!key) continue
    const haystack = short ? compact : sigCompact
    const map = short ? offsets : sigOffsets
    for (let at = haystack.indexOf(key); at >= 0; at = haystack.indexOf(key, at + 1)) {
      const start = map[at]!.start
      const end = map[at + key.length - 1]!.end
      if (short && ((start && /[^\s\p{P}]/u.test(text[start - 1]!)) ||
        (end < text.length && /[^\s\p{P}]/u.test(text[end]!)))) continue
      generated.fill(1, start, end)
      found.add(option.id)
    }
  }
  return found
}

// A deleted template row may share a word with a completely new sentence. Keep short matches
// only on a structurally related line. Longer contiguous fragments still protect bare labels.
function discardIncidentalMatches(current: Token[], matches: Int32Array) {
  let start = 0
  for (let end = 0; end <= current.length; end++) {
    if (end < current.length && current[end]!.key !== '\n') continue
    let size = 0, overlap = 0, run = 0, longest = 0
    let structured = false
    for (let i = start; i < end; i++) {
      if (matches[i]! >= 0 && ['-', ':', '、'].includes(current[i]!.key)) structured = true
      if (!current[i]!.significant) continue
      size++
      if (matches[i]! < 0) {
        run = 0
        continue
      }
      overlap++
      longest = Math.max(longest, ++run)
    }
    if (!structured && longest <= 2 && overlap < size * 0.4) matches.fill(-1, start, end)
    start = end + 1
  }
}

function matchRow(row: Segment, current: Token[], system: Uint8Array) {
  const base = tokenize(row.text)
  if (!row.options.length) return align(base, current, system)

  // Even a single choice can move past the heading or a longer custom answer.
  const pinned = new Map<Token, number>()
  const options = [...row.options].sort((a, b) => (b.end - b.start) - (a.end - a.start))
  for (const { start, end } of [{ start: bullet.length, end: row.valuesStart }, ...options]) {
    const span = base.filter(t => t.start >= start && t.end <= end)
    const matches = (t: Token, i: number) => t.key === span[0]?.key && span.every((b, j) => {
      const token = current[i + j]
      return token?.key === b.key && !pinned.has(token) && (!j || current[i + j - 1]!.end === token.start)
    })
    // With the title removed, prefer a list item over the same words inside a separate statement.
    const item = current.findIndex((t, i) => matches(t, i) && (!i || /^[\s:、]+$/u.test(current[i - 1]!.key)))
    const at = item < 0 ? current.findIndex(matches) : item
    if (at < 0) continue
    span.forEach((token, i) => pinned.set(current[at + i]!, token.start))
  }
  const used = new Set(pinned.values())
  const rest = align(base.filter(t => !used.has(t.start)), current.filter(t => !pinned.has(t)), system)
  if (!rest) return null
  let j = 0
  return Int32Array.from(current, t => pinned.get(t) ?? rest[j++]!)
}

/** Map each current token to its original UTF-16 offset. Prefer generated tokens on LCS ties. */
function align(base: Token[], current: Token[], system: Uint8Array) {
  const matches = new Int32Array(current.length).fill(-1)
  // Prefer an intact moved row over a sequence pieced together from unrelated lines.
  const exact = current.findIndex((token, i) =>
    token.key === base[0]?.key && base.every((b, j) => b.key === current[i + j]?.key))
  if (exact >= 0) {
    for (let i = 0; i < base.length; i++) matches[exact + i] = base[i]!.start
    return matches
  }
  let prefix = 0
  while (prefix < base.length && base[prefix]!.key === current[prefix]?.key) {
    matches[prefix] = base[prefix]!.start
    prefix++
  }
  const rows = base.length - prefix
  const cols = current.length - prefix
  if (!rows || !cols) return matches
  // Bound the table even for a 16k edit of a full multi-select card. An ambiguous oversized
  // replacement cannot grant permissions. Exact templates with long appendices use the prefix path.
  if (rows * cols > 4_000_000) return null
  const width = cols + 1
  const score = new Uint32Array((rows + 1) * width)
  const weight = (i: number) => rows + 1 + system[base[i + prefix]!.start]!
  for (let i = rows - 1; i >= 0; i--) {
    const key = base[i + prefix]!.key
    const value = weight(i)
    for (let j = cols - 1; j >= 0; j--) {
      const k = i * width + j
      const diagonal = key === current[j + prefix]!.key ? score[k + width + 1]! + value : 0
      score[k] = Math.max(diagonal, score[k + 1]!, score[k + width]!)
    }
  }
  for (let i = 0, j = 0; i < rows && j < cols;) {
    const k = i * width + j
    if (base[i + prefix]!.key === current[j + prefix]!.key && score[k] === score[k + width + 1]! + weight(i)) {
      matches[j + prefix] = base[i + prefix]!.start
      i++
      j++
    } else if (score[k] === score[k + width]) i++
    else j++
  }
  return matches
}

const sentence = /[^\n。！？；!?;]*[。！？；!?;]|[^\n。！？；!?;]+|\n/gu

// Editing can restore the question mark omitted by continuationWithSpans or add space before the colon.
function normalizedHeading(heading: string) {
  return heading.normalize('NFKC').replace(/\??[^\S\n]*:$/u, ':')
}

function matchRows(template: Template, text: string) {
  const priority = (row: Segment) => text.includes(row.text) ? 2 :
    row.valuesStart && text.includes(row.text.slice(0, row.valuesStart)) ? 1 : 0
  const rows = [...template.segments].sort((a, b) => priority(b) - priority(a) || b.text.length - a.text.length)
  const current = tokenize(text)
  let remaining = current
  let sourceText = text
  const generated = new Uint8Array(text.length)
  const presets = markPresets(template.choices, current, text, generated)
  const boundaries = new Set<number>()
  const rowStarts = new Set<number>()
  const answerStarts = new Map<Segment, number>()
  const matched = new Map<Segment, Map<number, number>>()
  for (const row of rows) {
    const system = new Uint8Array(row.text.length)
    for (const span of row.spans) {
      if (span.source === 'system') system.fill(1, span.start, span.end)
    }
    const matches = matchRow(row, remaining, system)
    if (!matches) return
    discardIncidentalMatches(remaining, matches)
    const positions = new Map<number, number>()
    matched.set(row, positions)
    // Short options need item boundaries even when alignment also found the heading.
    const short = row.options.flatMap(({ id, start, end }) => {
      const { label, description } = row.choices.find(o => o.id === id)!
      const fields = [{ start, end: start + label.length }]
      if (description) fields.push({ start: end - description.length - 1, end: end - 1 })
      return fields.filter(f => shortPhrase(row.text.slice(f.start, f.end)))
    })
    for (let j = 0; j < remaining.length; j++) {
      const original = matches[j]!
      const token = remaining[j]!
      if (original < 0 || !system[original]) continue
      positions.set(original, token.start)
      if (token.significant && !short.some(o => o.start <= original && original < o.end))
        generated.fill(1, token.start, token.end)
    }
    const title = positions.get(bullet.length)
    const colon = positions.get(row.valuesStart - 1)
    const header = positions.get(0)
    if (!row.valuesStart && header !== undefined &&
        text.slice(header, header + row.text.length).normalize('NFKC') === row.text.normalize('NFKC')) rowStarts.add(header)
    if (title !== undefined && colon !== undefined &&
        normalizedHeading(text.slice(title, colon + 1)) === normalizedHeading(row.text.slice(bullet.length, row.valuesStart))) {
      const marker = /[-*+•][^\S\n]+$/u.exec(text.slice(0, title))
      const start = marker?.index ?? title
      rowStarts.add(start)
      answerStarts.set(row, colon + 1)
      // A generated question can name a speaker. Only hide the intact heading, never the answer.
      sourceText = sourceText.slice(0, start) + ' '.repeat(colon + 1 - start) + sourceText.slice(colon + 1)
    }
    remaining = remaining.filter((_, j) => matches[j]! < 0)
  }
  // Check the whole aligned line before detaching a custom field. An inserted speaker or
  // prohibition must remain in its clause, but an adjacent generated row is not a speaker.
  for (const [row, positions] of matched) {
    for (const [start, choices] of row.customFields) {
      const delimiter = positions.get(start - 1)
      if (delimiter === undefined) continue
      const line = text.lastIndexOf('\n', delimiter) + 1
      let prefixEnd = delimiter
      for (const o of choices) {
        const value = optionText(o)
        if (text.endsWith(value, delimiter) && /[：:、]/u.test(text[delimiter - value.length - 1] ?? ''))
          prefixEnd = Math.min(prefixEnd, delimiter - value.length)
      }
      if (current.some(t => t.start >= line && t.start < prefixEnd && t.significant && !generated[t.start])) continue
      boundaries.add(delimiter + 1)
      const custom = row.text.slice(start)
      const end = delimiter + 1 + custom.length
      if (text.startsWith(custom, delimiter + 1) && [...rowStarts].some(i => i >= end && !text.slice(end, i).trim()))
        boundaries.add(end)
    }
  }
  return {
    sourceText, generated, matched, answerStarts,
    retainsCard: answerStarts.size > 0 || rows.some(row => row.options.some(o => presets.has(o.id))),
    boundaries: [...boundaries].sort((a, b) => a - b),
    rowStarts: [...rowStarts].sort((a, b) => a - b),
  }
}

const changeMarker = /[，,\s]*(?:改为|改成|换成|调整为|更新为|修改为|更正为|->|→)\s*(?=\S)/u
const replacement = new RegExp('^' + changeMarker.source, 'u')

export function currentAnchorValues(text: string) {
  // Each explicit change replaces the immediately preceding item, including grouped amounts.
  const parts = text.split(changeMarker)
  const latest = parts.pop()!
  const oldItem = /(?:\d[\d,.]*[ \t]*\p{L}*|[^\s、，,。！？；!?;]+)$/u
  return parts.map(part => part.replace(oldItem, '')).join('') + latest
}

// Read corrected field values intact, even when part of a new value also matched the old one.
// Consume whole choices before splitting on punctuation inside their descriptions.
function correctedValues(row: Segment, values: string, generated: Uint8Array, emitted: Set<string>) {
  const known = row.choices.flatMap(optionPhrases)
    .map(value => ({ key: value.normalize('NFKC'), length: value.length }))
    .sort((a, b) => b.length - a.length)
  const result: string[] = []
  let rest = values.trimStart()
  while (rest) {
    const offset = values.length - rest.length
    const choice = known.find(({ key, length }) => rest.slice(0, length).normalize('NFKC') === key &&
      (!rest[length] || /[\s、，,。！？；!?;]/u.test(rest[length]!) || replacement.test(rest.slice(length))))
    if (choice) {
      // A substituted choice is still generated. Only selections already emitted via
      // visibleOptions can be omitted from the corrected task constraints.
      const preset = rest.slice(0, choice.length)
      generated.fill(1, offset, offset + preset.length)
      rest = rest.slice(preset.length)
      const change = replacement.exec(rest)
      if (change) {
        rest = rest.slice(change[0].length)
        continue
      }
      if (!emitted.has(preset.normalize('NFKC'))) result.push(preset)
    } else {
      const value = rest.split(/[\n、。！？；!?;]/u, 1)[0]!
      if (value.trim()) result.push(value.trim())
      rest = rest.slice(value.length)
    }
    const separator = /^[\s、，,。！？；!?;]+/u.exec(rest)
    if (!separator) break
    rest = rest.slice(separator[0].length)
  }
  return result
}

export function editedProvenance(template: Template, text: string) {
  const alignment = matchRows(template, text)
  const ownerQuoteCorpus: { run: string; clause: string; offset: number }[] = []
  const visibleOptions = new Set<string>()
  const corrections: string[] = []
  if (!alignment) return { ownerText: '', scopeText: '', ownerQuoteCorpus, visibleOptions, corrections, retainsCard: true }
  const { generated, boundaries, rowStarts, matched, answerStarts } = alignment
  // A mixed row can introduce a quotation that spans later rows. Resolve its full extent
  // before separating generated fields from the owner's words.
  const direct = maskExternalSourceBlocks(alignment.sourceText)
  for (const [row, positions] of matched) {
    // Commas can introduce either an additional constraint or an explicit replacement.
    for (const option of row.options) {
      const start = positions.get(option.start)
      if (start === undefined || (start && !/[\s：:、]/u.test(text[start - 1]!))) continue
      const value = row.text.slice(option.start, option.end)
      if (!text.startsWith(value, start)) continue
      const end = start + value.length
      const tail = text.slice(end, rowStarts.find(i => i >= end)).replace(/^[^\S\n]+/u, '')
      if (!tail || (/^[\n、，,。；;]/u.test(tail) && !replacement.test(tail))) visibleOptions.add(option.id)
    }
    const start = answerStarts.get(row)
    if (start === undefined) continue
    const end = rowStarts.find(i => i >= start)
    const values = direct.slice(start, end)
    const emitted = new Set(
      row.options.filter(o => visibleOptions.has(o.id)).map(o => row.text.slice(o.start, o.end).normalize('NFKC')),
    )
    corrections.push(...correctedValues(row, values, generated.subarray(start), emitted))
  }

  // Keep complete clauses for consent and compaction. Never splice words out of the middle.
  // An original custom field is a separate statement, even when it shares a line with presets.
  // Keep prohibitions in scopeText even when their wording coincides with a card preset.
  const presetOptOut =
    /(?:不要|不用|不必|无需|不需要|不再|(?<![特分])别|禁止|切勿|不可|不许|不想让你?)\s*(?:再?\s*(?:记住?|记着|保留|留着|保存|记录|存着?)|(?:把|将)[^,，。！？；!?;]+?(?:写|记|存|保存|留存|保留|持久化))|\b(?:stop|don['’]?t|do\s+not|no\s+longer|never)\s+(?:remember|keep|stor|sav|record|persist|write)/iu
  const owner: string[] = []
  const scope: string[] = []
  let lastEnd = 0
  function inspect(start: number, end: number) {
    // Skip leading spaces from the masked heading before checking answer provenance.
    while (start < end && /\s/u.test(direct[start]!)) start++
    const clause = direct.slice(start, end)
    if (!/[^\s\p{P}]/u.test(clause)) return
    const marks = generated.subarray(start, end)
    if (!marks.includes(1)) {
      scope.push(clause)
      const gap = text.slice(lastEnd, start)
      if (owner.length) owner.push(gap.trim() ? '\n' : gap)
      owner.push(clause)
      lastEnd = end
      return
    }
    const before = ownerQuoteCorpus.length
    let runStart = 0
    for (let i = 0; i <= marks.length; i++) {
      if (i < marks.length && !marks[i]) continue
      const run = clause.slice(runStart, i)
      if (/[^\s\p{P}]/u.test(run)) ownerQuoteCorpus.push({ run, clause, offset: runStart })
      runStart = i + 1
    }
    if (ownerQuoteCorpus.length > before || presetOptOut.test(clause)) scope.push(clause)
    if (ownerQuoteCorpus.length > before && !answerStarts.size && changeMarker.test(clause)) corrections.push(clause)
  }
  for (const part of direct.matchAll(sentence)) {
    let start = part.index
    const end = start + part[0].length
    for (const boundary of boundaries) {
      if (boundary <= start || boundary >= end) continue
      inspect(start, boundary)
      start = boundary
    }
    inspect(start, end)
  }
  const ownerText = owner.join('').trim()
  return {
    ownerText, scopeText: scope.join('\n'), ownerQuoteCorpus, visibleOptions, retainsCard: alignment.retainsCard,
    // Independent owner sentences already contribute their complete wording to the checkpoint.
    corrections: corrections.filter(value => !ownerText.includes(value)),
  }
}
