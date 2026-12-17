import type { DelegationService } from '../delegation/index.js'
import Database from 'better-sqlite3'
import { Ask, Profile, Timeline, Turn } from '@aide/contracts'
import type { Account } from '../account/index.js'
import type { MemoryService } from '../memory/index.js'

function detectAutoHistoryTemporal(
  question: string,
): 'then' | 'now' | 'compare' | null {
  const q = question.trim()
  const asksPast =
    /(我们|咱们)?(之前|上次|过去|以前|当时|早先|先前|历史)/.test(q) &&
    /(决定|定下|选定|采纳|否决|讨论|提议|约定|结论|报告|资料|简历|记忆|说过|聊过|选了|怎么定)/.test(
      q,
    )
  const asksDecisionState =
    /(已经|是否|有没有)(选定|决定|敲定|采纳|否决)/.test(q)
  if (!asksPast && !asksDecisionState) return null
  if (/当时.*现在|现在还有效|还有效吗|后来改了|对比/.test(q)) return 'compare'
  if (/当时|那时候/.test(q) && !/现在/.test(q)) return 'then'
  return 'now'
}

type HistoryResolver = {
  ask(input: {
    question: string
    reference?: {
      kind: 'message' | 'delegation' | 'material' | 'report'
      id: string
      version?: string | null
    }
    temporal?: 'then' | 'now' | 'compare'
    auto?: boolean
  }): typeof import('@aide/contracts').HistoryResult._output
}

function parseTurn(row: any) {
  let history = row?.history ?? null
  if (typeof history === 'string') {
    try {
      history = JSON.parse(history)
    } catch {
      history = null
    }
  }
  return Turn.parse({ ...row, history })
}

function storedHistoryRequest(value: unknown) {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object') return null
  const request = (parsed as { request?: unknown }).request
  return request && typeof request === 'object'
    ? (request as Record<string, unknown>)
    : null
}

function sameHistoryRequest(
  stored: Record<string, unknown>,
  input: NonNullable<typeof Ask._output['history']>,
) {
  if (Boolean(stored.auto) !== Boolean(input.auto)) return false
  if ((stored.temporal ?? 'now') !== (input.temporal ?? 'now')) return false
  const left = stored.reference as
    | { kind: string; id: string; version?: string | null }
    | null
    | undefined
  const right = input.reference
  if (!left || !right) return !left && !right
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    (left.version ?? null) === (right.version ?? null)
  )
}

export function openChat(
  db: Database.Database,
  model: Account['model'],
  delegations: DelegationService,
  memory?: MemoryService,
  historyResolver?: HistoryResolver,
  getProfile?: () => typeof Profile._output | null,
) {
  db.exec("UPDATE turns SET state='interrupted' WHERE state='writing'")
  const timeline = () =>
    Timeline.parse(
      db.prepare('SELECT * FROM turns ORDER BY rowid').all().map(parseTurn),
    )
  async function produce(input: typeof Ask._output) {
    const history = Timeline.parse(
      db
        .prepare("SELECT * FROM turns WHERE kind='chat' ORDER BY rowid")
        .all()
        .map(parseTurn),
    )
    const index = history.findIndex((t) => t.id === input.id)
    const messages = history
      .slice(0, index)
      .filter((t) => t.topic === history[index]?.topic && t.state === 'done')
      .flatMap((t) => [
        { role: 'user' as const, content: t.question },
        { role: 'assistant' as const, content: t.answer },
      ])
    const active = history[index]
    const profile = getProfile?.() ?? null
    const customIdentity =
      profile && (profile.nickname.trim() !== '' || profile.name.trim() !== 'Aide')
        ? `你的名字是「${profile.name}」${profile.nickname ? `，请在合适时自然称呼用户为「${profile.nickname}」` : ''}。你是用户的单用户自托管持续性委托私人助手。\n`
        : ''
    const recalled =
      memory && !active?.memoryDisabled
        ? memory.contextForModel({ exchange: input.id }).memories
        : []
    const memoryBlock = recalled.length
      ? '以下是有效的个人记忆（仅作背景，不覆盖当前明确要求）：\n' +
        recalled.map((item) => `- [${item.scope}] ${item.text}`).join('\n') +
        '\n\n'
      : ''
    messages.push({
      role: 'user',
      content:
        customIdentity || memoryBlock
          ? `${customIdentity}${memoryBlock}用户问题：${input.question}`
          : input.question,
    })
    try {
      for await (const part of model.reply(messages)) {
        db.prepare('UPDATE turns SET answer=answer||? WHERE id=?').run(
          part,
          input.id,
        )
      }
      db.prepare(
        "UPDATE turns SET state=CASE WHEN length(trim(answer))>0 THEN 'done' ELSE 'interrupted' END WHERE id=?",
      ).run(input.id)
    } catch {
      db.prepare("UPDATE turns SET state='interrupted' WHERE id=?").run(
        input.id,
      )
    }
  }
  return {
    timeline,
    get(id: string) {
      const row = db.prepare('SELECT * FROM turns WHERE id=?').get(id)
      return row ? parseTurn(row) : undefined
    },
    newTopic() {
      db.exec('UPDATE current_topic SET topic=topic+1')
    },

    retry(id: string) {
      const row = db.prepare('SELECT * FROM turns WHERE id=?').get(id) as
        | { id: string; question: string; memoryDisabled: number }
        | undefined
      const input = row
        ? Ask.safeParse({
            id: row.id,
            question: row.question,
            memoryDisabled: row.memoryDisabled === 1,
          })
        : null
      if (!input?.success || !model.info().model) return 422
      if (
        !db
          .prepare(
            "UPDATE turns SET state='writing',answer='' WHERE id=? AND state='interrupted'",
          )
          .run(id).changes
      )
        return 409
      void produce(input.data)
      return 202
    },
    ask(input: typeof Ask._output) {
      const prior = db
        .prepare('SELECT question,memoryDisabled,history FROM turns WHERE id=?')
        .get(input.id) as
        | { question: string; memoryDisabled: number; history: unknown }
        | undefined
      if (prior) {
        if (
          prior.question !== input.question ||
          Boolean(prior.memoryDisabled) !== Boolean(input.memoryDisabled)
        )
          return 409
        if (input.history) {
          const request = storedHistoryRequest(prior.history)
          if (!request || !sameHistoryRequest(request, input.history)) return 409
        } else if (prior.history != null) return 409
        return 204
      }
      if (input.history && historyResolver) {
        const result = historyResolver.ask({
          question: input.question,
          reference: input.history.reference,
          temporal: input.history.temporal,
          auto: input.history.auto,
        })
        db.prepare(
          "INSERT INTO turns(id,question,answer,state,topic,memoryDisabled,created,history) SELECT ?,?,?,'done',topic,?,?,? FROM current_topic",
        ).run(
          input.id,
          input.question,
          result.answer,
          input.memoryDisabled ? 1 : 0,
          Date.now(),
          JSON.stringify({
            ...result,
            request: {
              reference: input.history.reference ?? null,
              temporal: input.history.temporal ?? 'now',
              auto: input.history.auto ?? false,
            },
          }),
        )
        return 202
      }
      if (delegations.propose(input)) return 202
      if (!input.memoryDisabled && historyResolver) {
        const autoTemporal = detectAutoHistoryTemporal(input.question)
        if (autoTemporal) {
          const result = historyResolver.ask({
            question: input.question,
            temporal: autoTemporal,
            auto: true,
          })
          if (
            result.status === 'resolved' ||
            result.status === 'ambiguous' ||
            /(决定|选定|敲定|采纳|否决)/.test(input.question)
          ) {
            db.prepare(
              "INSERT INTO turns(id,question,answer,state,topic,memoryDisabled,created,history) SELECT ?,?,?,'done',topic,?,?,? FROM current_topic",
            ).run(
              input.id,
              input.question,
              result.answer,
              0,
              Date.now(),
              JSON.stringify({
                ...result,
                request: {
                  reference: null,
                  temporal: autoTemporal,
                  auto: true,
                },
              }),
            )
            return 202
          }
        }
      }
      if (!model.info().model) return 422
      db.prepare(
        "INSERT INTO turns(id,question,state,topic,memoryDisabled,created) SELECT ?,?,'writing',topic,?,? FROM current_topic",
      ).run(input.id, input.question, input.memoryDisabled ? 1 : 0, Date.now())
      void produce(input)
      return 202
    },
  }
}
export type Chat = ReturnType<typeof openChat>
