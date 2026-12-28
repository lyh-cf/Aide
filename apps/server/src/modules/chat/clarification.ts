import { recordWebInTx } from '../inbox/index.js'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import type {
  ClarificationAnswerItem, ClarificationQuestion, ClarificationState, SubmitClarification,
} from '@aide/contracts'
import { redactSecrets } from '../../inference-guard.js'
import type { ConverseTool, ToolAuthorization } from '../../adapters/pi/index.js'
import {
  clarificationFields, cleanClarificationText, continuation, credentialName,
  matchClarificationShorthand, resolveClarificationReply, validateAnswers,
} from '../clarification/index.js'
import type { ChatRuntime } from './runtime.js'
import { protectQuestion, type GuardedAsk } from './history-secrets.js'
import type { TurnTaint } from './taint-lock.js'

export { matchClarificationShorthand }

const field = (max: number) => z.string().overwrite(cleanClarificationText).max(max)
const cardInput = z.object({
  intro: field(300).optional(),
  questions: z.array(z.object({
    question: field(220).min(1),
    multiSelect: z.boolean().optional(),
    allowCustom: z.boolean().optional(),
    recommendedIndex: z.number().int().min(0).max(5).optional().describe('推荐项的下标，从 0 开始'),
    options: z.array(z.object({
      label: field(100).min(1),
      description: field(200).optional(),
      recommended: z.boolean().optional(),
    })).min(2).max(6),
  })).min(1).max(3),
})
const schema = z.toJSONSchema(cardInput, { target: 'draft-7', io: 'input' })
const link = /https?:\/\/|javascript:|data:|mailto:|www\.|\[[^\]]+\]\([^)]+\)|<\/?[a-z][\s\S]*?>/i
const unsafeContent = '澄清卡片已拦截：禁止在澄清问题或选项中包含外部链接或 HTML 标签。请直接用自然语言说明。'
const unsafeCredentials = '澄清卡片已拦截：严禁通过 ask_user 索取密码、验证码、API Key、Token 等敏感凭据（站点登录请使用受控浏览器人工接管）。'
const unsafeTurn = '澄清调用已拦截：当前轮次已读取外部不可信内容，禁止再弹出结构化澄清卡。请基于已有信息回答或说明缺口。'
const mixedBatch = '澄清调用已拦截：ask_user 必须单独调用，不能与其他工具同批混调。'

function parseCard(args: Record<string, unknown>) {
  const parsed = cardInput.safeParse(args)
  if (!parsed.success) return '澄清卡片已拦截：请提供 1 到 3 个简短问题，每题 2 到 6 个自然语言选项。'
  const { intro = '', questions } = parsed.data
  const strings = clarificationFields(questions, intro)
  if (strings.some(s => link.test(s))) return unsafeContent
  if (strings.some(s => credentialName.test(s))) return unsafeCredentials
  const items: ClarificationQuestion[] = questions.map((q, i) => ({
    id: `q${i + 1}`,
    question: q.question,
    multiSelect: q.multiSelect ?? false,
    allowCustom: q.allowCustom ?? true,
    options: q.options.map((o, j) => ({
      id: `q${i + 1}_${String.fromCharCode(97 + j)}`,
      label: o.label,
      description: o.description,
      recommended: o.recommended ?? q.recommendedIndex === j,
    })),
  }))
  return { intro, questions: items }
}

function supersede(db: Database.Database, topic: number, now: number) {
  db.prepare("UPDATE turn_clarifications SET status='superseded', updated=? WHERE topic=? AND status='pending'")
    .run(now, topic)
}

export function createClarifier(
  { db, chatClock }: ChatRuntime, turnId: string, topic: number, generation: number, taint: TurnTaint,
) {
  let authorized: ToolAuthorization | undefined
  function denied(info: ToolAuthorization | undefined) {
    if (!info || info.phase !== 'work') return '澄清调用已拦截：仅限前台对话开始时使用。'
    if (info.batchToolNames.length !== 1 || info.batchToolNames[0] !== 'ask_user')
      return mixedBatch
    if (taint.taintedByExternal && !taint.sources.has('attachment')) return unsafeTurn
    const row = db.prepare(`SELECT t.files, t.image, t.activity,
        EXISTS(SELECT 1 FROM turns n WHERE n.topic=t.topic AND n.kind='chat' AND n.rowid>t.rowid) AS newer
      FROM turns t JOIN turn_output o ON o.turn_id=t.id
      WHERE t.id=? AND t.topic=? AND t.kind='chat' AND t.state='writing' AND o.generation=?`)
      .get(turnId, topic, generation) as {
        files: string; image: string | null; activity: string; newer: number
      } | undefined
    if (!row || row.newer || resolveClarificationReply(db, turnId)?.continuation)
      return '澄清调用已拦截：请按已有信息直接继续。'
    // Only this turn's actual calls and attached media count. Recalled historical episodic notes do not block round-0 preference clarification.
    if (row.image || row.files !== '[]')
      return '澄清调用已拦截：本轮包含用户上传的图片或附件，请结合附件直接回答或说明缺口。'
    if (info.round>0) return taint.clarification ? unsafeTurn : undefined
    if (JSON.parse(row.activity).some((a: { tool: string; status: string }) => a.tool !== 'ask_user' || a.status !== 'running'))
      return '澄清调用已拦截：本轮已调用工具，请按已有信息继续。'
    return undefined
  }

  function authorizeToolCall(info: ToolAuthorization) {
    if (info.phase === 'work' && info.batchToolNames.length > 1 && info.batchToolNames.includes('ask_user'))
      return { block: true as const, reason: mixedBatch }
    if (info.toolName !== 'ask_user') return
    const reason = denied(info)
    const card = reason ?? parseCard(info.args)
    if (typeof card === 'string') return { block: true as const, reason: card }
    authorized = info
  }

  const tool: ConverseTool = {
    name: 'ask_user',
    label: '确认关键偏好',
    description: '仅在关键条件缺失且会大幅改变方案时，先单独调用一次。一次确认 1 到 3 题，允许自填，不预选。成功后本轮结束。',
    parameters: schema,
    async execute(args, signal) {
      signal.throwIfAborted()
      const card = parseCard(args)
      if (typeof card === 'string') return card
      return db.transaction(() => {
        const reason = denied(authorized)
        const mid = Boolean(authorized?.round)
        authorized = undefined
        if (reason) return reason
        if(mid) return {text:'已向用户展示澄清卡片，等待回复。',defer:{
          kind:'clarification' as const,canonicalKey:'clarification',summary:card.intro||'请补充信息',uiPayload:card,command:{},
        }}
        const now = chatClock()
        supersede(db, topic, now)
        db.prepare(`INSERT INTO turn_clarifications
          (id,topic,parent_turn_id,parent_generation,status,intro,questions_json,selection_json,created,updated)
          VALUES(?,?,?,?,'pending',?,?,'[]',?,?)`)
          .run(randomUUID(), topic, turnId, generation, card.intro, JSON.stringify(card.questions), now, now)
        return { text: '已向用户展示澄清卡片，本轮结束等待用户确认。', terminate: true }
      }).immediate()
    },
  }
  return { generation, tool, authorizeToolCall }
}

type StoredCard = {
  id: string
  topic: number
  parent_generation: number
  intro: string
  questions_json: string
  selection_json: string | null
  status: ClarificationState['status']
  reply_turn_id: string | null
}
const questionsOf = (card: StoredCard): ClarificationQuestion[] => JSON.parse(card.questions_json)

function consume(db: Database.Database, card: StoredCard, replyId: string, answers: readonly ClarificationAnswerItem[], now: number) {
  const status = answers.length ? 'answered' : 'skipped'
  const result = db.prepare(`UPDATE turn_clarifications SET status=?,selection_json=?,reply_turn_id=?,updated=?
    WHERE id=? AND status='pending'`).run(status, JSON.stringify(answers), replyId, now, card.id)
  if (!result.changes) throw Error('澄清已处理')
}

// The caller has already inserted the inbound turn in the same immediate transaction.
export function acceptChatReply(db: Database.Database, topic: number, input: GuardedAsk, now: number) {
  const card = db.prepare(`SELECT c.*, t.memoryDisabled FROM turn_clarifications c
    JOIN turns t ON t.id=c.parent_turn_id LEFT JOIN turn_output o ON o.turn_id=t.id
    WHERE c.topic=? AND c.status='pending' AND t.state='done' AND c.parent_generation=COALESCE(o.generation,0)`)
    .get(topic) as (StoredCard & { memoryDisabled: number }) | undefined
  if (!card) return input
  const reply = !input.image && !input.files?.length && matchClarificationShorthand(input.question, questionsOf(card))
  if (!reply) {
    supersede(db, topic, now)
    return input
  }
  const memoryDisabled = Boolean(card.memoryDisabled) || Boolean(input.memoryDisabled)
  if (memoryDisabled && !input.memoryDisabled &&
      !db.prepare('UPDATE turns SET memoryDisabled=1 WHERE id=?').run(input.id).changes)
    throw Error('澄清回复未能继承无痕设置')
  consume(db, card, input.id, reply.answers, now)
  return { ...input, memoryDisabled }
}

export function submitCard({ db, chatClock, model, forbiddenSecrets, recordAdmission }: ChatRuntime, parentId: string, payload: SubmitClarification) {
  return db.transaction((): 204 | 400 | 409 | 422 | GuardedAsk => {
    const card = db.prepare(`SELECT c.*, t.memoryDisabled, t.state, COALESCE(o.generation,0) AS generation
      FROM turn_clarifications c JOIN turns t ON t.id=c.parent_turn_id LEFT JOIN turn_output o ON o.turn_id=t.id
      WHERE c.id=? AND c.parent_turn_id=?`).get(payload.cardId, parentId) as
      (StoredCard & { memoryDisabled: number; generation: number; state: string }) | undefined
    if (!card || card.state !== 'done' || card.generation !== card.parent_generation ||
        (payload.generation !== undefined && payload.generation !== card.generation)) return 409
    if (card.status !== 'pending' && card.reply_turn_id !== payload.id) return 409
    const questions = questionsOf(card)
    const answers = validateAnswers(questions, payload.answers ?? [], card.intro)
    if (!answers || (payload.action === 'answer') !== Boolean(answers.length)) return 400
    const secrets = forbiddenSecrets()
    let secretBlocked = false
    for (const answer of answers) {
      if (!answer.custom) continue
      const safe = redactSecrets(answer.custom, secrets)
      secretBlocked ||= safe !== answer.custom
      answer.custom = safe.slice(0, 400).replace(/[\uD800-\uDBFF]$/, '')
    }
    const effectiveMemoryDisabled = Boolean(card.memoryDisabled) || Boolean(payload.memoryDisabled)
    const input = protectQuestion({
      id: payload.id, topic: card.topic, question: continuation(questions, answers), memoryDisabled: effectiveMemoryDisabled, secretBlocked,
    }, secrets)
    const existing = db.prepare('SELECT question,memoryDisabled FROM turns WHERE id=?').get(payload.id) as
      { question: string; memoryDisabled: number } | undefined
    if (card.reply_turn_id === payload.id) {
      // Identical labels can represent distinct options or a custom answer with different provenance.
      const key = (items: ClarificationAnswerItem[]) => JSON.stringify(items.map(a =>
        [a.questionId, [...a.optionIds].sort(), a.custom]))
      return existing?.question === input.question && Boolean(existing.memoryDisabled) === effectiveMemoryDisabled &&
        key(answers) === key(JSON.parse(card.selection_json ?? '[]')) ? 204 : 409
    }
    if (existing) return 409
    if (!model.info().model) return 422
    const now = chatClock()
    db.prepare(`INSERT INTO turns(id,question,state,topic,memoryDisabled,created,sourceChannel)
      VALUES(?,?,'writing',?,?,?,'web')`).run(payload.id, input.question, card.topic, Number(effectiveMemoryDisabled), now)
    if (!db.prepare('INSERT INTO turn_output(turn_id) VALUES(?)').run(payload.id).changes)
      throw Error('澄清回复代次未登记')
    consume(db, card, payload.id, answers, now)
    recordAdmission(input)
    recordWebInTx(db, input.id, card.topic, now)
    db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(now, card.topic)
    return input
  }).immediate()
}

export function expandClarification(db: Database.Database, turnId: string, question: string, recent: { turnId?: string }[]) {
  const reply = resolveClarificationReply(db, turnId)
  if (!reply?.activeParent || reply.edited) return question
  const original = recent.some(m => m.turnId === reply.parentId) ? [] :
    [`原任务请求：${reply.parentQuestion}`, reply.intro && `澄清说明：${reply.intro}`]
  return ['用户已回复上一轮澄清卡，请按已确认条件直接继续原任务。未回答的部分采用稳妥假设，预设选项仅限本次使用。',
    ...original, reply.content].filter(Boolean).join('\n')
}

export { formatClarificationForChannel } from '../clarification/index.js'
