import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import {
  HistoryDecisionInput,
  HistoryRebuild,
  HistoryReferences,
  HistoryResult,
  type HistoryReference,
} from '@aide/contracts'
import { keywordFeatures } from '../../keywords.js'
import type { DelegationService } from '../delegation/index.js'
import type { MaterialService } from '../materials/index.js'
import type { MemoryService } from '../memory/index.js'
import type { ResearchService } from '../research/index.js'

type Reference = typeof HistoryReference._output
type Evidence = typeof HistoryResult._output['evidence'][number]
type Temporal = 'then' | 'now' | 'compare'
type Terms = {
  goal: string
  source: string
  budget: number
  deliverable: string
  acceptance: string
  stop: string
}
type TurnRow = {
  id: string
  question: string
  answer: string
  state: string
  kind: string
  topic: number
  created: number
  memoryDisabled: number
  history: string | null
}
type DecisionRow = {
  id: string
  decision: 'accepted' | 'rejected'
  note: string
  created: number
}
type SearchContext = { at: number; day?: string; forModel?: boolean }
type Candidate = {
  id: string
  kind: Evidence['kind']
  objectId: string
  version: string | null
  delegation: string | null
  label: string
  text: string
  excerpt?: string
  at: number
  available: boolean
  decision: 'accepted' | 'rejected' | null
}

const minimumEvidenceScore = 2.5
const finality = /决定|确认|采纳|接受|否决|敲定|选定|拍板|定了/
const fieldLabels: Record<keyof Terms, string> = {
  goal: '研究目标',
  source: '项目与版本',
  budget: '费用上限',
  deliverable: '交付物',
  acceptance: '验收条件',
  stop: '终止条件',
}
const fieldPatterns: [keyof Terms, RegExp][] = [
  ['goal', /目标|任务|研究什么|做什么/],
  ['source', /项目|来源|仓库|版本/],
  ['budget', /预算|费用|金额|上限/],
  ['deliverable', /交付/],
  ['acceptance', /验收/],
  ['stop', /终止|停止|结束/],
]

const scopeNames = { global: '长期', delegation: '委托', exchange: '当前交流' } as const
const turnKindNames: Record<string, string> = { chat: '对话', task: '后台交付', proposal: '委托草稿', clarify: '澄清' }

function normalizeText(text: string) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

// 与界面其他时间一样写到分钟，例如 2026/12/18 22:40
function formatTime(at: number) {
  return at > 0
    ? new Date(at).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    : '时间未知'
}

function truncate(text: string, query = '', max = 700) {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const lower = clean.toLowerCase()
  const probes = [
    normalizeText(query),
    ...[...keywordFeatures(query)].sort((left, right) => right.length - left.length),
  ].filter((probe) => probe.length >= 2)
  const index = probes.map((probe) => lower.indexOf(probe)).filter((value) => value >= 0)[0]
  if (index === undefined) return clean.slice(0, max)
  const start = Math.max(0, index - 100)
  return (start ? '…' : '') + clean.slice(start, start + max)
}

function termsText(terms: Terms) {
  return [
    terms.goal,
    terms.source,
    `预算 ${terms.budget}`,
    terms.deliverable,
    terms.acceptance,
    terms.stop,
  ].join(' ')
}

function termsSummary(question: string, terms: Terms) {
  const selected = fieldPatterns
    .filter(([, pattern]) => pattern.test(question))
    .map(([field]) => field)
  const fields = selected.length ? selected : (['goal', 'source', 'budget'] as (keyof Terms)[])
  return fields
    .map((field) =>
      field === 'budget'
        ? `${fieldLabels[field]}：${terms.budget}`
        : `${fieldLabels[field]}：${terms[field]}`,
    )
    .join('；')
}

function reportSummary(markdown: string, question: string) {
  const marker = '## 模型判断'
  const index = markdown.indexOf(marker)
  let text = index >= 0 ? markdown.slice(index + marker.length) : markdown
  if (/修订|版本|当时|现在/.test(question)) {
    const rework = markdown.indexOf('**修订依据**')
    if (rework >= 0) {
      const end = markdown.indexOf('## 来源事实', rework)
      text =
        markdown.slice(rework, end >= 0 ? end : rework + 400).replace(/\*\*/g, '') +
        '\n' +
        text
    }
  }
  text = text
    .split('\n')
    .filter((line) => !line.startsWith('|') && !line.startsWith('#'))
    .join(' ')
    .replace(/\\([\\`*_{}[\]()<>#+.!|~-])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return truncate(text, question, 500)
}

function latestDecision(
  db: Database.Database,
  subjectId: string,
  at = Number.MAX_SAFE_INTEGER,
) {
  return db
    .prepare(
      `SELECT id,decision,note,created FROM history_decisions
       WHERE subjectKind='message' AND subjectId=? AND created<=?
       ORDER BY created DESC, rowid DESC LIMIT 1`,
    )
    .get(subjectId, at) as DecisionRow | undefined
}

function decisionRows(db: Database.Database, subjectId: string) {
  return db
    .prepare(
      `SELECT id,decision,note,created FROM history_decisions
       WHERE subjectKind='message' AND subjectId=?
       ORDER BY created, rowid`,
    )
    .all(subjectId) as DecisionRow[]
}

function originalTime(db: Database.Database, turnId: string) {
  return Number(
    db.prepare('SELECT created FROM turns WHERE id=?').pluck().get(turnId) ?? 0,
  )
}

export function openHistory(
  db: Database.Database,
  dependencies: {
    delegations: DelegationService
    materials: MaterialService
    research: ResearchService
    memory: MemoryService
  },
) {
  const { delegations, materials, research, memory } = dependencies

  function messageEvidence(
    turn: TurnRow,
    question: string,
    decision: DecisionRow | undefined,
  ): Evidence {
    const body = turn.answer.trim()
      ? `用户：${turn.question}\n助手：${turn.answer}`
      : `用户：${turn.question}`
    return {
      id: 'message:' + turn.id,
      kind: 'message',
      objectId: turn.id,
      version: null,
      delegation: null,
      label: '消息 · ' + turn.question.slice(0, 36),
      snippet: truncate(body, question, 800),
      at: turn.created,
      available: true,
      decision: decision?.decision ?? null,
    }
  }

  function decisionEvidence(turnId: string, decision: DecisionRow): Evidence {
    return {
      id: 'decision:' + decision.id,
      kind: 'decision',
      objectId: turnId,
      version: null,
      delegation: null,
      label: '决定 · ' + (decision.decision === 'rejected' ? '已否决' : '已采纳'),
      snippet: decision.note || '未填写说明',
      at: decision.created,
      available: true,
      decision: decision.decision,
    }
  }

  function delegationEvidence(
    delegation: ReturnType<DelegationService['list']>[number],
    side: { version: string; terms: Terms; at: number },
    question: string,
  ): Evidence {
    return {
      id: `delegation:${delegation.id}:${side.version}`,
      kind: 'delegation',
      objectId: delegation.id,
      version: side.version,
      delegation: delegation.id,
      label: `委托 v${side.version} · ${delegation.terms.goal}`,
      snippet: termsSummary(question, side.terms),
      at: side.at,
      available: true,
      decision: null,
    }
  }

  function materialEvidence(
    material: ReturnType<MaterialService['list']>[number],
    version: ReturnType<MaterialService['list']>[number]['versions'][number],
    question: string,
  ): Evidence {
    const read = materials.readVersion(version.id)
    return {
      id: 'material:' + version.id,
      kind: 'material',
      objectId: material.id,
      version: version.id,
      delegation: null,
      label: `资料 ${material.name} v${version.version}`,
      snippet: read ? truncate(read.text, question, 800) : '',
      at: version.created,
      available: !!read,
      decision: null,
    }
  }

  function reportEvidence(
    delegationId: string,
    versionId: string,
    number: number,
    question: string,
  ): Evidence | null {
    const report = research.report(delegationId, versionId)
    if (!report) return null
    return {
      id: 'report:' + versionId,
      kind: 'report',
      objectId: delegationId,
      version: versionId,
      delegation: delegationId,
      label: `报告 v${number}`,
      snippet: reportSummary(report.markdown, question),
      at: report.created,
      available: true,
      decision: null,
    }
  }

  function insufficient(question: string, temporal: Temporal): typeof HistoryResult._output {
    return HistoryResult.parse({
      status: 'insufficient',
      answer: '在当前授权、作用范围和时间有效记录中，没有找到足够可靠的依据。',
      gap: '未找到可核对来源；已过滤撤销资料、遗忘/删除记忆和其他委托范围。',
      temporal,
      evidence: [],
      choices: [],
    })
  }

  function unavailable(
    answer: string,
    gap: string,
    temporal: Temporal,
    evidence: Evidence[] = [],
  ): typeof HistoryResult._output {
    return HistoryResult.parse({
      status: 'unavailable',
      answer,
      gap,
      temporal,
      evidence,
      choices: [],
    })
  }

  /** 把原消息放进单独的 Markdown 引用块，原文里的代码块与列表不会吞掉前后的结论。 */
  function quoted(text: string) {
    return '\n\n' + text.split('\n').map((line) => (line ? '> ' + line : '>')).join('\n') + '\n\n'
  }

  function resolveMessage(reference: Reference, question: string, temporal: Temporal) {
    const turn = db.prepare('SELECT * FROM turns WHERE id=?').get(reference.id) as TurnRow | undefined
    if (!turn)
      return unavailable('找不到所引用的消息，可能已被删除。', '消息不存在，不能读取其内容。', temporal)
    const decisions = decisionRows(db, turn.id)
    const atThen = latestDecision(db, turn.id, turn.created || 0)
    const now = decisions.at(-1)
    const evidence: Evidence[] = []
    let answer = ''
    let gap: string | null = null
    let status: 'resolved' | 'insufficient' = 'resolved'

    if (temporal === 'then') {
      evidence.push(messageEvidence(turn, question, atThen))
      if (atThen) evidence.push(decisionEvidence(turn.id, atThen))
      answer = atThen
        ? `当时（${formatTime(turn.created)}）这条消息的状态是${atThen.decision === 'rejected' ? '已否决' : '已采纳'}。原文：${quoted(turn.answer || turn.question)}`
        : `当时（${formatTime(turn.created)}）的记录是：${quoted(`用户：${turn.question}\n\n助手：${turn.answer}`)}当时没有记录接受或否决，不能据此认定为最终决定。`
      if (!atThen) gap = '当时仅有原消息，没有接受或否决记录。'
    } else if (temporal === 'now') {
      evidence.push(messageEvidence(turn, question, now))
      if (now) evidence.push(decisionEvidence(turn.id, now))
      if (now)
        answer = `现在（${formatTime(now.created)}）该消息已被${now.decision === 'rejected' ? '否决' : '采纳'}${now.note ? `（说明：${now.note}）` : ''}。原文：${quoted(turn.answer || turn.question)}`
      else {
        answer = `现在没有记录为接受或否决，不能把这条消息当作最终决定。原文：${quoted(turn.answer || turn.question)}`
        gap = '仅有原消息，没有可核验的接受或否决记录。'
        if (finality.test(question)) status = 'insufficient'
      }
    } else {
      evidence.push(messageEvidence(turn, question, now))
      if (now) evidence.push(decisionEvidence(turn.id, now))
      if (now)
        answer = `当时（${formatTime(turn.created)}）的原话：${quoted(turn.answer || turn.question)}现在（${formatTime(now.created)}）该建议已被${now.decision === 'rejected' ? '否决' : '采纳'}${now.note ? `，说明：${now.note}` : ''}。`
      else {
        answer = `当时（${formatTime(turn.created)}）的记录是：${quoted(turn.answer || turn.question)}现在仍没有接受或否决记录，不能把它当作最终决定。`
        gap = '仅有原消息，没有可核验的接受或否决记录。'
        if (finality.test(question)) status = 'insufficient'
      }
    }
    return HistoryResult.parse({ status, answer: answer.trim(), gap, temporal, evidence, choices: [] })
  }

  function delegationSide(
    delegation: ReturnType<DelegationService['list']>[number],
    version: string | null | undefined,
    current: boolean,
  ) {
    const origin = originalTime(db, delegation.origin)
    const revisions = delegation.revisions
    if (current) {
      const latest = revisions.find((item) => item.revision === delegation.revision)
      if (latest)
        return { version: String(latest.revision), terms: delegation.terms, at: latest.created }
      return { version: '0', terms: delegation.terms, at: origin }
    }
    if (version) {
      const selected = revisions.find((item) => String(item.revision) === version)
      if (!selected) return null
      return { version: String(selected.revision), terms: selected.terms, at: selected.created }
    }
    const earliest = revisions[0]
    if (earliest)
      return { version: String(earliest.revision), terms: earliest.terms, at: earliest.created }
    return { version: '0', terms: delegation.terms, at: origin }
  }

  function resolveDelegation(reference: Reference, question: string, temporal: Temporal) {
    const delegation = delegations.list().find((item) => item.id === reference.id)
    if (!delegation)
      return unavailable('找不到所引用的委托。', '委托不存在或已被删除。', temporal)
    const thenSide = delegationSide(delegation, reference.version, false)
    if (!thenSide)
      return unavailable('找不到所引用的约定版本。', '该约定版本不存在。', temporal)
    const nowSide = delegationSide(delegation, null, true)!
    const thenEvidence = delegationEvidence(delegation, thenSide, question)
    const nowEvidence = delegationEvidence(delegation, nowSide, question)
    let evidence: Evidence[]
    let answer: string
    if (temporal === 'then') {
      evidence = [thenEvidence]
      answer = `当时 v${thenSide.version}（${formatTime(thenSide.at)}）的约定：${thenEvidence.snippet}。`
    } else if (temporal === 'now') {
      evidence = [nowEvidence]
      answer = `当前 v${nowSide.version}（${formatTime(nowSide.at)}，${delegation.state}）的约定：${nowEvidence.snippet}。`
    } else {
      evidence =
        thenSide.version === nowSide.version &&
        JSON.stringify(thenSide.terms) === JSON.stringify(nowSide.terms)
          ? [thenEvidence]
          : [thenEvidence, nowEvidence]
      answer =
        evidence.length === 1
          ? `约定 v${nowSide.version} 从当时至今未变化：${nowEvidence.snippet}。`
          : `当时 v${thenSide.version}（${formatTime(thenSide.at)}）：${thenEvidence.snippet}。现在 v${nowSide.version}（${formatTime(nowSide.at)}）：${nowEvidence.snippet}。`
    }
    return HistoryResult.parse({ status: 'resolved', answer, gap: null, temporal, evidence, choices: [] })
  }

  function resolveMaterial(reference: Reference, question: string, temporal: Temporal) {
    const material = materials.list().find((item) => item.id === reference.id)
    if (!material)
      return unavailable('找不到所引用的资料。', '资料不存在或已被删除。', temporal)
    const selected = reference.version
      ? material.versions.find((item) => item.id === reference.version)
      : material.current
    if (!selected)
      return unavailable('找不到所引用的资料版本。', '资料版本不存在。', temporal)
    const current = material.current
    const thenEvidence = materialEvidence(material, selected, question)
    const nowEvidence = current ? materialEvidence(material, current, question) : null

    if (temporal === 'then') {
      if (!thenEvidence.available)
        return unavailable(
          '所引资料版本已撤权或文件不可用，当前授权下不能读取原文。',
          '所引资料版本已撤权或文件不可用。',
          temporal,
          [thenEvidence],
        )
      return HistoryResult.parse({
        status: 'resolved',
        answer: `当时资料版本 v${selected.version}（${formatTime(selected.created)}）：${thenEvidence.snippet}。`,
        gap: null,
        temporal,
        evidence: [thenEvidence],
        choices: [],
      })
    }
    if (temporal === 'now') {
      if (!nowEvidence?.available)
        return unavailable(
          '当前资料版本已撤权或文件不可用，不能读取原文。',
          '当前资料版本已撤权或文件不可用。',
          temporal,
          nowEvidence ? [nowEvidence] : [],
        )
      return HistoryResult.parse({
        status: 'resolved',
        answer: `当前资料版本 v${current!.version}（${formatTime(current!.created)}）：${nowEvidence.snippet}。`,
        gap: null,
        temporal,
        evidence: [nowEvidence],
        choices: [],
      })
    }
    const evidence = [thenEvidence]
    if (current && current.id !== selected.id && nowEvidence) evidence.push(nowEvidence)
    if (!thenEvidence.available || (current && current.id !== selected.id && !nowEvidence?.available))
      return unavailable(
        '所引资料版本或当前版本已撤权、文件不可用，不能读取被禁用原文。',
        '资料版本已撤权或文件不可用，未返回受限原文。',
        temporal,
        evidence,
      )
    const answer =
      evidence.length === 1
        ? `资料版本 v${selected.version} 从当时至今未变化：${thenEvidence.snippet}。`
        : `当时资料版本 v${selected.version}（${formatTime(selected.created)}）：${thenEvidence.snippet}。现在资料版本 v${current!.version}（${formatTime(current!.created)}）：${nowEvidence!.snippet}。`
    return HistoryResult.parse({ status: 'resolved', answer, gap: null, temporal, evidence, choices: [] })
  }

  function resolveReport(reference: Reference, question: string, temporal: Temporal) {
    const delegationId = reference.id
    const state = research.status(delegationId)
    const versions = state?.versions ?? []
    if (!versions.length)
      return unavailable('找不到所引用的研究报告。', '该委托尚未生成可读报告。', temporal)
    const selectedId = reference.version ?? versions[0]!.id
    const selectedIndex = versions.findIndex((item) => item.id === selectedId)
    if (selectedIndex < 0)
      return unavailable('找不到所引用的报告版本。', '报告版本不存在。', temporal)
    const thenNumber = versions.length - selectedIndex
    const latest = versions[0]!
    const latestNumber = versions.length
    const thenEvidence = reportEvidence(delegationId, selectedId, thenNumber, question)
    const nowEvidence = reportEvidence(delegationId, latest.id, latestNumber, question)

    if (temporal === 'then') {
      if (!thenEvidence)
        return unavailable(
          '所引报告版本因授权变化或文件不可用而无法读取。',
          '报告文件或所需资料授权不可用，未返回旧结论。',
          temporal,
        )
      return HistoryResult.parse({
        status: 'resolved',
        answer: `当时报告 v${thenNumber}（${formatTime(thenEvidence.at)}）：${thenEvidence.snippet}。`,
        gap: null,
        temporal,
        evidence: [thenEvidence],
        choices: [],
      })
    }
    if (temporal === 'now') {
      if (!nowEvidence)
        return unavailable(
          '当前报告版本因授权变化或文件不可用而无法读取。',
          '报告文件或所需资料授权不可用，未返回结论。',
          temporal,
        )
      return HistoryResult.parse({
        status: 'resolved',
        answer: `当前报告 v${latestNumber}（${formatTime(nowEvidence.at)}）：${nowEvidence.snippet}。`,
        gap: null,
        temporal,
        evidence: [nowEvidence],
        choices: [],
      })
    }
    const evidence = thenEvidence ? [thenEvidence] : []
    if (selectedId !== latest.id && nowEvidence) evidence.push(nowEvidence)
    if (!thenEvidence || (selectedId !== latest.id && !nowEvidence))
      return unavailable(
        '报告的历史版本或当前版本因授权变化、文件缺失而不可用。',
        '所需授权或报告文件不可用，未返回被禁用结论。',
        temporal,
        evidence,
      )
    if (selectedId === latest.id)
      return HistoryResult.parse({
        status: 'resolved',
        answer: `报告 v${latestNumber} 从当时至今没有变化：${thenEvidence.snippet}。`,
        gap: null,
        temporal,
        evidence,
        choices: [],
      })
    return HistoryResult.parse({
      status: 'resolved',
      answer: `当时报告 v${thenNumber}（${formatTime(thenEvidence.at)}）：${thenEvidence.snippet}。现在报告 v${latestNumber}（${formatTime(nowEvidence!.at)}）：${nowEvidence!.snippet}。`,
      gap: null,
      temporal,
      evidence,
      choices: [],
    })
  }

  function ambiguity(question: string) {
    const query = normalizeText(question)
    if (query.length < 2) return []
    const matches = delegations.list().filter((delegation) => {
      const names = [
        delegation.terms.goal,
        ...delegation.revisions.map((revision) => revision.terms.goal),
      ].map(normalizeText)
      return names.some((name) => name.length >= 2 && (name.includes(query) || query.includes(name)))
    })
    if (matches.length < 2) return []
    return matches.map((delegation) => ({
      reference: {
        kind: 'delegation' as const,
        id: delegation.id,
        version: String(delegation.revision || 0),
      },
      label: `${delegation.terms.goal} · ${delegation.terms.source || delegation.id.slice(0, 8)}`,
      detail: `委托 v${delegation.revision || 0} · ${delegation.state} · ${formatTime(originalTime(db, delegation.origin))}`,
    }))
  }

  function* candidates(context: SearchContext): Generator<Candidate> {
    const rows = db.prepare(`SELECT t.id,t.question,t.answer,t.created,d.decision,d.note
      FROM turns t LEFT JOIN history_decisions d ON d.rowid=(
        SELECT rowid FROM history_decisions WHERE subjectKind='message' AND subjectId=t.id AND created<=?
        ORDER BY created DESC,rowid DESC LIMIT 1)
      WHERE t.memoryDisabled!=1 AND (t.history IS NULL OR t.history='')
        AND (t.state='done' OR t.answer!='') ORDER BY t.rowid`).iterate(Number.MAX_SAFE_INTEGER)
    for (const turn of rows as Iterable<Pick<TurnRow, 'id' | 'question' | 'answer' | 'created'> & {
      decision: DecisionRow['decision'] | null; note: string | null
    }>) {
      const text = [
        turn.question,
        turn.answer,
        turn.decision ? `决定：${turn.decision === 'rejected' ? '已否决' : '已采纳'} ${turn.note}` : '',
      ].join('\n')
      yield {
        id: 'message:' + turn.id,
        kind: 'message',
        objectId: turn.id,
        version: null,
        delegation: null,
        label: '消息 · ' + turn.question.slice(0, 36),
        text,
        at: turn.created,
        available: true,
        decision: turn.decision,
      }
    }
    const tasks = delegations.list()
    for (const delegation of tasks) {
      const origin = originalTime(db, delegation.origin)
      if (delegation.revisions.length) {
        for (const revision of delegation.revisions)
          yield {
            id: `delegation:${delegation.id}:${revision.revision}`,
            kind: 'delegation',
            objectId: delegation.id,
            version: String(revision.revision),
            delegation: delegation.id,
            label: `委托 v${revision.revision} · ${revision.terms.goal}`,
            text: termsText(revision.terms) + ' ' + delegation.state,
            at: revision.created,
            available: true,
            decision: 'accepted',
          }
      } else {
        yield {
          id: `delegation:${delegation.id}:0`,
          kind: 'delegation',
          objectId: delegation.id,
          version: '0',
          delegation: delegation.id,
          label: '委托草稿 · ' + delegation.terms.goal,
          text: termsText(delegation.terms) + ' ' + delegation.state,
          at: origin,
          available: true,
          decision: null,
        }
      }
    }
    for (const material of materials.list()) {
      for (const version of material.versions) {
        if (context.forModel && (version.id !== material.current?.id || !version.allowModel)) continue
        const read = materials.readVersion(version.id)
        if (!read) continue
        yield {
          id: 'material:' + version.id,
          kind: 'material',
          objectId: material.id,
          version: version.id,
          delegation: null,
          label: `资料 ${material.name} v${version.version}`,
          text: read.text,
          at: version.created,
          available: true,
          decision: null,
        }
      }
    }
    for (const delegation of tasks) {
      const versions = research.status(delegation.id)?.versions ?? []
      for (const [index, version] of versions.entries()) {
        const report = research.report(delegation.id, version.id)
        if (!report) continue
        yield {
          id: 'report:' + version.id,
          kind: 'report',
          objectId: delegation.id,
          version: version.id,
          delegation: delegation.id,
          label: `报告 v${versions.length - index} · ${delegation.terms.goal}`,
          text: report.markdown,
          at: version.created,
          available: true,
          decision: null,
        }
      }
    }
    const memories = context.forModel ? memory.modelCandidates({ at: context.at }) : memory.history({ at: context.at }).memories
    for (const item of memories) {
      yield {
        id: 'memory:' + item.id,
        kind: 'memory',
        objectId: item.id,
        version: null,
        delegation: item.scope === 'delegation' ? item.scopeRef : null,
        label: `个人记忆 · ${scopeNames[item.scope]} · ${formatTime(item.validFrom)}`,
        text: `${item.text}\n${item.quote}`,
        excerpt: item.text === item.quote ? item.text : undefined,
        at: item.validFrom,
        available: true,
        decision: null,
      }
    }
  }

  /** 关键词检索；给了日期（北京时间 YYYY-MM-DD）时只看那一天的记录，关键词只用来排序。 */
  function search(question: string, context: SearchContext) {
    const features = keywordFeatures(question)
    if (!features.size && !context.day) return []
    const phrase = normalizeText(question)
    const pairsOnly = [...features].every((term) => /^[\u4e00-\u9fff]{2}$/.test(term))
    function matches(text: string) {
      if (pairsOnly) return (term: string) => text.includes(term)
      const terms = keywordFeatures(text)
      return (term: string) => terms.has(term)
    }
    function containsPhrase(text: string) {
      if (phrase.length < 2) return false
      const lower = text.toLowerCase()
      return lower.includes(phrase) || (lower.includes(phrase[0]!) && normalizeText(lower).includes(phrase))
    }
    const day = context.day ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }) : null
    const documentFrequency = new Map<string, number>()
    let total = 0
    for (const item of candidates(context)) {
      if (day && day.format(item.at) !== context.day) continue
      total++
      const has = matches(item.text)
      for (const feature of features) {
        if (has(feature)) documentFrequency.set(feature, (documentFrequency.get(feature) ?? 0) + 1)
      }
    }
    const weights = [...features].map((feature) => ({
      feature, weight: Math.log((total + 1) / ((documentFrequency.get(feature) ?? 0) + 1)) + 1,
    }))
    type Hit = { item: Candidate; score: number }
    const compare = (left: Hit, right: Hit) => right.score - left.score ||
      right.item.at - left.item.at || left.item.id.localeCompare(right.item.id)
    const best: Hit[] = []
    for (const item of candidates(context)) {
      if (day && day.format(item.at) !== context.day) continue
      const has = matches(item.text)
      let score = 0
      for (const { feature, weight } of weights) if (has(feature)) score += weight
      if (containsPhrase(item.text)) score += 4
      if (!day && score < minimumEvidenceScore) continue
      const hit = { item, score }
      if (best.length === 5 && compare(hit, best[4]!) >= 0) continue
      const previous = best.findIndex((row) => row.item.kind === item.kind && row.item.objectId === item.objectId)
      if (previous >= 0) {
        if (compare(hit, best[previous]!) >= 0) continue
        best.splice(previous, 1)
      }
      best.push(hit)
      best.sort(compare)
      if (best.length > 5) best.pop()
    }
    return best.map(({ item }) => ({
      id: item.id,
      kind: item.kind,
      objectId: item.objectId,
      version: item.version,
      delegation: item.delegation,
      label: item.label,
      snippet: truncate(item.excerpt ?? item.text, question, 700),
      at: item.at,
      available: item.available,
      decision: item.decision,
    }))
  }

  function references() {
    const entries: (typeof HistoryReferences._output)[number][] = []
    const messages = db.prepare("SELECT id,question,kind,created FROM turns WHERE state='done' ORDER BY rowid").iterate()
    for (const turn of messages as Iterable<Pick<TurnRow, 'id' | 'question' | 'kind' | 'created'>>) {
      entries.push({
        key: `message:${turn.id}:`,
        reference: { kind: 'message', id: turn.id, version: null },
        label: '消息 · ' + turn.question.slice(0, 36),
        detail: `${formatTime(turn.created)} · ${turnKindNames[turn.kind] ?? '对话'}`,
        at: turn.created,
        available: true,
      })
    }
    for (const delegation of delegations.list()) {
      const origin = originalTime(db, delegation.origin)
      if (delegation.revisions.length) {
        for (const revision of delegation.revisions)
          entries.push({
            key: `delegation:${delegation.id}:${revision.revision}`,
            reference: {
              kind: 'delegation',
              id: delegation.id,
              version: String(revision.revision),
            },
            label: `委托 v${revision.revision} · ${revision.terms.goal}`,
            detail: `${revision.terms.source || '未指定来源'} · ${formatTime(revision.created)}`,
            at: revision.created,
            available: true,
          })
      } else {
        entries.push({
          key: `delegation:${delegation.id}:0`,
          reference: { kind: 'delegation', id: delegation.id, version: '0' },
          label: '委托草稿 · ' + delegation.terms.goal,
          detail: `${delegation.terms.source || '未指定来源'} · ${formatTime(origin)}`,
          at: origin,
          available: true,
        })
      }
    }
    for (const material of materials.list()) {
      for (const version of material.versions)
        entries.push({
          key: `material:${material.id}:${version.id}`,
          reference: { kind: 'material', id: material.id, version: version.id },
          label: `资料 ${material.name} v${version.version}`,
          detail: `${version.source} · ${materials.isAvailable(version.id) ? '可读取' : '已撤权或不可用'}`,
          at: version.created,
          available: materials.isAvailable(version.id),
        })
    }
    for (const delegation of delegations.list()) {
      const versions = research.status(delegation.id)?.versions ?? []
      for (const [index, version] of versions.entries()) {
        const available = !!research.report(delegation.id, version.id)
        entries.push({
          key: `report:${delegation.id}:${version.id}`,
          reference: { kind: 'report', id: delegation.id, version: version.id },
          label: `报告 v${versions.length - index} · ${delegation.terms.goal}`,
          detail: `委托 v${version.revision} · ${formatTime(version.created)} · ${available ? '可读取' : '不可用'}`,
          at: version.created,
          available,
        })
      }
    }
    return HistoryReferences.parse(entries.sort((left, right) => right.at - left.at))
  }

  function ask(input: {
    question: string
    reference?: Reference
    temporal?: Temporal
    auto?: boolean
    day?: string
    forModel?: boolean
  }): typeof HistoryResult._output {
    const temporal = input.temporal ?? 'now'
    if (input.reference) {
      if (input.reference.kind === 'message')
        return resolveMessage(input.reference, input.question, temporal)
      if (input.reference.kind === 'delegation')
        return resolveDelegation(input.reference, input.question, temporal)
      if (input.reference.kind === 'material')
        return resolveMaterial(input.reference, input.question, temporal)
      return resolveReport(input.reference, input.question, temporal)
    }
    const choices = ambiguity(input.question)
    if (choices.length > 1)
      return HistoryResult.parse({
        status: 'ambiguous',
        answer: `找到 ${choices.length} 个同名或同样相关的委托，请先确认指向：${choices.map((item) => item.label).join('；')}`,
        gap: '指向不明，未自动选择或修改任何委托。',
        temporal,
        evidence: [],
        choices,
      })
    const hits = search(input.question, { at: Date.now(), day: input.day, forModel: input.forModel })
    if (!hits.length) return insufficient(input.question, temporal)
    const hasDecision = hits.some((item) => item.decision !== null)
    if (finality.test(input.question) && !hasDecision) {
      const top = hits[0]!
      return HistoryResult.parse({
        status: 'insufficient',
        answer: `找到 ${hits.length} 条相关历史内容，但没有可核验的接受、否决或已确认约定；最相关的是${top.label}（${formatTime(top.at)}）：${top.snippet}`,
        gap: '仅找到相关历史内容，没有可核验的最终决定记录。',
        temporal,
        evidence: hits,
        choices: [],
      })
    }
    const top = hits[0]!
    let decision = ''
    if (top.decision === 'rejected') decision = '（已否决）'
    if (top.decision === 'accepted') decision = top.kind === 'delegation' ? '（已确认约定）' : '（已采纳）'
    const source = top.kind === 'memory' ? top.label : `${top.label}（${formatTime(top.at)}）`
    return HistoryResult.parse({
      status: 'related',
      answer: `找到 ${hits.length} 条相关记录。首条是${source}${decision}。${quoted(top.snippet).trimEnd()}`,
      gap: '相关记录未必包含你问的细节。采纳或否决只适用于标注的那条记录。',
      temporal,
      evidence: hits,
      choices: [],
    })
  }

  function recordDecision(input: typeof HistoryDecisionInput._output) {
    if (input.subjectKind === 'message') {
      if (!db.prepare('SELECT 1 FROM turns WHERE id=?').get(input.subjectId)) return false
    } else if (input.subjectKind === 'delegation') {
      if (!delegations.list().some((item) => item.id === input.subjectId)) return false
    } else if (input.subjectKind === 'material') {
      if (!materials.list().some((item) => item.id === input.subjectId)) return false
    } else if (!db.prepare('SELECT 1 FROM runs WHERE report=?').get(input.subjectId))
      return false
    db.prepare(
      'INSERT INTO history_decisions(id,subjectKind,subjectId,decision,note,created) VALUES(?,?,?,?,?,?)',
    ).run(
      randomUUID(),
      input.subjectKind,
      input.subjectId,
      input.decision,
      input.note,
      Date.now(),
    )
    return true
  }

  function rebuild() {
    return HistoryRebuild.parse({
      at: Date.now(),
      strategy: 'structured-keyword',
      indexed: 0,
      note: '当前没有独立持久化索引；已按权威记录重新计算授权、范围、时间和遗忘过滤。',
    })
  }

  return { references, ask, recordDecision, rebuild }
}

export type HistoryService = ReturnType<typeof openHistory>
