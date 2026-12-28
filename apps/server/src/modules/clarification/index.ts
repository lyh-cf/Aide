import type Database from 'better-sqlite3'
import { ClarificationState, type ClarificationAnswerItem, type ClarificationQuestion, type ClarificationStatus } from '@aide/contracts'
import { continuationWithSpans, currentAnchorValues, defaultReply, editedProvenance, optionText } from './provenance.js'
export { continuationWithSpans }

export const cleanClarificationText = (s: string) => s.normalize('NFC')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
  .replace(/\s+/gu, ' ').trim()

export const credentialName = new RegExp([
  /密码|口令|私钥|[密秘]\s*钥|助记词|银行卡|信用卡|身份证|配对码|令牌/,
  /(?:登录|验证|动态|短信|校验|恢复|安全|认证|确认|备份|备用|一次性)\s*代?码/,
  /password|(?:api|private|secret)[\s_-]*key|access[\s_-]*key\b|(?:app|client|bot|webhook|signing)[\s_-]*secret\b|\bsecret\b/,
  /cookie|session[\s_-]?id|(?:access|refresh|bearer|bot)[\s_-]*token|seed\s+phrase|mnemonic|passcode|passphrase|\b(?:otp|2fa|mfa|pin|cvc|cvv|ssn|token)\b/,
  /\b(?:verification|security|auth(?:entication|enticator)?|login|recovery|backup|sms|confirmation|one[- ]time)[\s_-]*(?:codes?|number|pin)\b|\bpin[\s_-]*(?:code\b|码)/,
].map(pattern => pattern.source).join('|'), 'iu')
// Without a delimiter, require a digit or token symbol in the next word to preserve prose like "password manager".
// A labeled value may span several words (seed phrases, grouped card numbers), but ends at a clause or line break.
const credentialValue = new RegExp(
  String.raw`(?:sk-|tvly-)[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}|` +
    String.raw`(?:${credentialName.source})(?:\s*[:：=＝是为]\s*|\s+(?:is|are|was)\s+|(?:(?<=[\p{Script=Han}])\s*|\s+)(?=[^\s,，。;；！？]*[\d_@%+/#=$-]))` +
    String.raw`.+?(?=[,，。;；！？]|[.!?]\s|$)|Bearer\s+[^\s,，。;；！？]+`,
  'gimu',
)

export function redactClarificationCredentials(text: string) {
  const original = text.replace(credentialValue, '[已隐藏]')
  const normalized = original.normalize('NFKC')
  const redacted = normalized.replace(credentialValue, '[已隐藏]')
  return redacted === normalized ? original : redacted
}

export function clarificationFields(questions: { question: string; options: { label: string; description?: string }[] }[], intro = '') {
  return [intro, ...questions.flatMap(q => [q.question, ...q.options.flatMap(o => [o.label, o.description ?? ''])])]
    .map(s => s.normalize('NFKC'))
}

/** A committed ask_user is terminal even if the process stopped before settling its parent. */
export function recoverUnsettledTurns(db: Database.Database) {
  const cards = db.prepare(`UPDATE turns SET state='done', runPhase='settled', compacted=0
    WHERE state IN ('writing','interrupted') AND runPhase!='queued' AND stopped=0 AND failure IS NULL
      AND EXISTS (SELECT 1 FROM turn_clarifications c LEFT JOIN turn_output o ON o.turn_id=c.parent_turn_id
        WHERE c.parent_turn_id=turns.id AND COALESCE(o.generation,0)=c.parent_generation)
    RETURNING id`).pluck().all()
  const interrupted = db.prepare(`UPDATE turns SET state='interrupted', runPhase='settled', compacted=0
    WHERE state='writing' AND (runPhase!='queued' OR stopped!=0 OR kind!='chat') RETURNING id`)
    .pluck().all()
  // Older snapshots can lack an output row. The generation fence requires one before execution.
  db.prepare(`INSERT INTO turn_output(turn_id) SELECT id FROM turns WHERE state='writing' AND runPhase='queued'
    ON CONFLICT(turn_id) DO NOTHING`).run()
  db.prepare(`UPDATE turn_clarifications SET status='superseded',updated=?
    WHERE status='pending' AND NOT EXISTS (
      SELECT 1 FROM turns t LEFT JOIN turn_output o ON o.turn_id=t.id
      WHERE t.id=turn_clarifications.parent_turn_id AND t.state='done'
        AND COALESCE(o.generation,0)=turn_clarifications.parent_generation)`).run(Date.now())
  return [...cards, ...interrupted] as string[]
}

export function supersedeParentCard(db: Database.Database, id: string, now: number) {
  db.prepare("UPDATE turn_clarifications SET status='superseded',updated=? WHERE parent_turn_id=? AND status='pending'")
    .run(now, id)
}

export function validateAnswers(questions: ClarificationQuestion[], answers: ClarificationAnswerItem[], intro = '') {
  // A card saved before the prompt check may solicit a value with no identifying prefix.
  if (answers.some(a => a.custom?.trim()) && clarificationFields(questions, intro).some(s => credentialName.test(s))) return null
  const selected: ClarificationAnswerItem[] = []
  const seen = new Set<string>()
  for (const { questionId, optionIds, custom } of answers) {
    const q = questions.find(item => item.id === questionId)
    if (!q || seen.has(questionId) || new Set(optionIds).size !== optionIds.length ||
        (!q.multiSelect && optionIds.length > 1) || (!q.allowCustom && custom?.trim()) ||
        optionIds.some(id => !q.options.some(o => o.id === id))) return null
    seen.add(questionId)
    const text = redactClarificationCredentials(cleanClarificationText(custom ?? ''))
    if (!q.multiSelect && optionIds.length && text) return null
    if (optionIds.length || text) selected.push({ questionId, optionIds, ...(text ? { custom: text.slice(0, 400) } : {}) })
  }
  return selected
}

export function continuation(questions: ClarificationQuestion[], answers: readonly ClarificationAnswerItem[]) {
  return continuationWithSpans(questions, answers).text
}

export function matchClarificationShorthand(raw: string, questions: ClarificationQuestion[]) {
  let code = raw.trim().toUpperCase()
  if (code === '跳过' || code === 'SKIP') return { action: 'skip', answers: [] } as const
  if (questions.length === 1 && /^[A-F]+$/.test(code)) code = '1' + code
  const items: ClarificationAnswerItem[] = []
  for (const token of code.split(/(?:\s*[,，]\s*|\s+)/)) {
    const match = /^([1-3])\.?([A-F]{1,6})$/.exec(token)
    if (!match) return null
    const q = questions[Number(match[1]) - 1]
    if (!q) return null
    const optionIds = [...match[2]!].map(letter => q.options[letter.charCodeAt(0) - 65]?.id ?? '')
    items.push({ questionId: q.id, optionIds })
  }
  const answers = validateAnswers(questions, items)
  return answers ? { action: 'answer' as const, answers } : null
}

function classifyReply(questions: ClarificationQuestion[], stored: ClarificationAnswerItem[], reply: string) {
  const template = continuationWithSpans(questions, stored)
  if (reply === template.text) return { kind: 'submitted', answers: stored, template } as const
  const code = matchClarificationShorthand(reply, questions)
  if (code) return { kind: 'shorthand', answers: code.answers } as const
  return { kind: 'edited', answers: stored, template } as const
}

export function displayedSelection(
  status: ClarificationStatus, questions: ClarificationQuestion[], stored: ClarificationAnswerItem[], reply: string | null,
) {
  if (status === 'pending' || !reply) return { status, answers: stored }
  const form = classifyReply(questions, stored, reply)
  if (form.kind === 'submitted') return { status, answers: stored }
  if (form.kind === 'edited') return { status: 'superseded', answers: [] }
  return { status: form.answers.length ? 'answered' : 'skipped', answers: form.answers }
}

/** A replaced card still identifies generated text, but no longer gives meaning to a reply. */
export function resolveClarificationReply(db: Database.Database, turnId: string) {
  const row = db.prepare(`SELECT t.question, c.questions_json, c.selection_json, c.intro, p.id AS parentId, p.question AS parentQuestion,
      COALESCE(po.generation,0)=c.parent_generation AS activeParent
    FROM turns t JOIN turn_clarifications c ON c.reply_turn_id=t.id
    JOIN turns p ON p.id=c.parent_turn_id LEFT JOIN turn_output po ON po.turn_id=p.id WHERE t.id=?`).get(turnId) as
    { question: string; questions_json: string; selection_json: string | null; activeParent: number
      intro: string; parentId: string; parentQuestion: string } | undefined
  if (!row) return
  const questions: ClarificationQuestion[] = JSON.parse(row.questions_json)
  const stored: ClarificationAnswerItem[] = JSON.parse(row.selection_json ?? '[]')
  const form = classifyReply(questions, stored, row.question)
  const { answers } = form
  // Custom input can repeat an offered phrase even before the first edit.
  const provenance = form.kind === 'edited' || (form.kind === 'submitted' && answers.some(a => a.custom))
    ? editedProvenance(form.template, row.question) : undefined
  const ownerText = provenance?.ownerText ?? ''
  return {
    activeParent: Boolean(row.activeParent), edited: form.kind === 'edited',
    continuation: Boolean(row.activeParent) && (form.kind !== 'edited' || Boolean(provenance?.retainsCard)),
    parentId: row.parentId, parentQuestion: row.parentQuestion, intro: row.intro,
    content: row.activeParent && form.kind === 'shorthand' ? continuation(questions, answers) : row.question,
    questions, answers, visibleOptions: provenance?.visibleOptions, corrections: provenance?.corrections ?? [],
    ownerText,
    // Mixed clauses can restrict persistence. Only ownerText can authorize a directive.
    scopeText: provenance?.scopeText ?? ownerText,
    // Match a single occurrence before testing consent. A separate occurrence in a preset
    // must never authorize a quote from a negated owner statement, or vice versa.
    quoteContext(quote: string) {
      if (!quote || !/[^\s\p{P}]/u.test(quote) || !row.question.includes(quote)) return
      if (ownerText.includes(quote)) return ownerText
      // The statement guards locate the first occurrence in a clause. Fail closed if it belongs to the template.
      return provenance?.ownerQuoteCorpus.find(({ run, clause, offset }) =>
        run.includes(quote) && clause.indexOf(quote) === offset + run.indexOf(quote))?.clause
    },
  }
}

/** Only selected values and surviving user text are evidence. Never scan the prompt or its alternatives. */
export function clarificationAnchorInput(question: string, reply: ReturnType<typeof resolveClarificationReply>) {
  if (!reply) return question
  const { questions, answers, ownerText, visibleOptions } = reply
  const confirmed = reply.activeParent ? answers.flatMap(a => {
    const q = questions.find(q => q.id === a.questionId)!
    return q.options.filter(o => a.optionIds.includes(o.id) && (!visibleOptions || visibleOptions.has(o.id))).map(optionText)
  }).concat(reply.corrections.map(currentAnchorValues)) : []
  return redactClarificationCredentials([...confirmed, currentAnchorValues(ownerText)].filter(Boolean).join('\n'))
}

function replayQuestions(json: string) {
  try {
    return ClarificationState.shape.questions.safeParse(JSON.parse(json)).data
  } catch {
    return undefined
  }
}

export function replayClarificationReply(question: string, questionsJson: string) {
  const questions = replayQuestions(questionsJson)
  if (!questions) return question
  const code = matchClarificationShorthand(question, questions)
  if (!code) return question
  const selection = code.action === 'skip' ? defaultReply : continuationWithSpans(questions, code.answers).items.join('；')
  return `${question}\n[已确认澄清项：${selection}]`
}

export function replayClarificationCard(answer: string, questionsJson: string, intro: string) {
  const questions = replayQuestions(questionsJson)
  if (!questions) return answer
  const prompts = questions.map((q, i) => {
    const choices = q.options.map((o, j) => `${String.fromCharCode(65 + j)}. ${optionText(o)}${o.recommended ? '（推荐）' : ''}`)
    return `${i + 1}. ${q.question}（${choices.join('、')}）`
  })
  const body = [intro.trim(), prompts.join('；')].filter(Boolean).join(' ')
  return [answer, `[已向用户确认关键偏好：${body}]`].filter(Boolean).join('\n')
}

export function formatClarificationForChannel(card: Pick<ClarificationState, 'questions' | 'intro'>) {
  const sections = card.questions.map((q, i) => [
    `${i + 1}. ${q.question}（${q.multiSelect ? '可多选' : '单选'}）`,
    ...q.options.map((o, j) => `${String.fromCharCode(65 + j)}. ${o.label}${o.recommended ? '（推荐）' : ''}${o.description ? ' — ' + o.description : ''}`),
  ].join('\n'))
  const example = card.questions.length > 1 ? '1A 2B' : '1A'
  return [card.intro || '为了给你更贴合的方案，先确认几个关键偏好：', ...sections,
    `可直接回复编号（如“${example}”）或自由补充。也可回复“跳过”，我会按稳妥假设直接继续。`].join('\n\n')
}
