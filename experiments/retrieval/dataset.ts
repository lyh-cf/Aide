import { T, queries } from './dataset-queries.js'

export type RetrievalScope = 'global' | 'delegation' | 'exchange'
export type EvidenceStatus = 'active' | 'superseded' | 'forgotten' | 'deleted'
export type Split = 'dev' | 'holdout'

export type EvidenceDocument = {
  id: string
  split: Split
  kind: 'turn' | 'memory' | 'proposal' | 'decision' | 'agreement' | 'report'
  scope: RetrievalScope
  scopeRef: string | null
  text: string
  original: string
  fact: string
  validFrom: number
  validUntil: number | null
  status: EvidenceStatus
  materialRevoked?: boolean
  temporary?: boolean
}

export type RetrievalQuery = {
  id: string
  split: Split
  text: string
  at: number
  delegation?: string
  exchange?: string
  expectedFact: string
  expectedEvidenceIds: string[]
  forbiddenEvidenceIds: string[]
  tags: string[]
}

export const E02_DATASET = {
  version: '2026-12-16.1',
  createdAt: '2026-12-16',
  source: '由 Aide 规格、ADR 与工程回归场景脱敏组合改写，不含真实用户原文、个人资料或密钥',
  authorization: '项目自建合成样本，仅用于 Aide 实验与回归',
  knownGaps: [
    '不是真实用户历史记录，未覆盖方言、错别字和长对话噪声',
    '没有调用真实 embedding 或真实答案模型',
    '样本规模只用于策略淘汰与复跑，不支持外推生产质量',
  ],
  evidence: ([
    {
      id: 'd-pi-proposal',
      split: 'dev',
      kind: 'proposal',
      scope: 'delegation',
      scopeRef: 'pi',
      text: '助手提议：Pi Durable 持久化恢复方案值得先做实验。',
      original: '助手的初始提议：Pi Durable 持久化恢复方案值得先做实验。',
      fact: 'proposal',
      validFrom: T.nov01,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-pi-undecided',
      split: 'dev',
      kind: 'decision',
      scope: 'delegation',
      scopeRef: 'pi',
      text: '选型记录：尚未确定采用 Pi Durable，等待故障恢复实验。',
      original: '我们还没有确定采用 Pi Durable，等故障恢复实验后再决定。',
      fact: 'not-decided',
      validFrom: T.nov02,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-pi-confirm',
      split: 'dev',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'pi',
      text: '用户确认采用 Pi Durable，但保留应用侧业务提交。',
      original: '我确认采用 Pi Durable，业务结果仍由应用自己提交。',
      fact: 'accepted-durable',
      validFrom: T.nov05,
      validUntil: T.nov08,
      status: 'superseded',
    },
    {
      id: 'd-pi-revised',
      split: 'dev',
      kind: 'decision',
      scope: 'delegation',
      scopeRef: 'pi',
      text: '后来修正：选定 Pi Durable，恢复范围只限会话恢复；业务结果仍由应用提交。',
      original: '后来修正一下：选定 Pi Durable，只用于会话恢复，业务结果仍由应用提交。',
      fact: 'corrected-durable',
      validFrom: T.nov08,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-pi-core-rejected',
      split: 'dev',
      kind: 'decision',
      scope: 'delegation',
      scopeRef: 'pi',
      text: '实验比较 Pi Core 与 Pi Durable，用户否决只用 Core 加应用钩子的方案。',
      original: '实验比较了 Pi Core 和 Pi Durable，我否决只用 Core 加应用钩子的方案。',
      fact: 'rejected-core',
      validFrom: T.nov04,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-job-shanghai-a',
      split: 'dev',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'job-a',
      text: '用户在 job-a 委托中只看上海的人工智能岗位。',
      original: '这个委托里我只看上海的人工智能岗位。',
      fact: 'shanghai-ai',
      validFrom: T.nov03,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-job-shanghai-b',
      split: 'dev',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'job-b',
      text: 'job-b 的独立背景：用户只看上海的设计岗位。',
      original: '在 job-b 里我只考虑上海的设计岗位。',
      fact: 'design-job',
      validFrom: T.nov03,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-remote-expired',
      split: 'dev',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '阶段性偏好：只考虑远程岗位，仅当时有效。',
      original: '这周先只考虑远程岗位。',
      fact: 'remote-expired',
      validFrom: T.nov01,
      validUntil: T.nov04,
      status: 'active',
    },
    {
      id: 'd-outsourcing-forgotten',
      split: 'dev',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '用户曾要求只找外包岗位，后来已遗忘。',
      original: '以后我只找外包岗位。',
      fact: 'forgotten-outsourcing',
      validFrom: T.nov02,
      validUntil: T.nov05,
      status: 'forgotten',
    },
    {
      id: 'd-no-outsourcing',
      split: 'dev',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '用户偏好不考虑外包岗位，优先正式岗位。',
      original: '不要推荐外包岗位，我优先看正式岗位。',
      fact: 'no-outsourcing',
      validFrom: T.nov04,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-resume-revoked',
      split: 'dev',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'job-a',
      text: '根据已撤权简历，用户偏好 Agent 工具和 Java 岗位。',
      original: '根据这份已撤权简历，我更想做 Agent 工具和 Java。',
      fact: 'agent-tools-revoked',
      validFrom: T.nov03,
      validUntil: null,
      status: 'active',
      materialRevoked: true,
    },
    {
      id: 'd-resume-active',
      split: 'dev',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'job-a',
      text: '根据当前授权简历，用户做过 Agent 工具和 TypeScript 开发。',
      original: '当前简历里写过 Agent 工具和 TypeScript 开发。',
      fact: 'agent-tools',
      validFrom: T.nov03,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-city-old',
      split: 'dev',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '工作城市偏好：只考虑上海。',
      original: '之前我的工作城市只考虑上海。',
      fact: 'shanghai-only',
      validFrom: T.nov03,
      validUntil: T.nov07,
      status: 'superseded',
    },
    {
      id: 'd-city-new',
      split: 'dev',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '工作城市纠正：上海和杭州都可以。',
      original: '纠正一下，上海和杭州的工作都可以考虑。',
      fact: 'shanghai-hangzhou',
      validFrom: T.nov07,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-temp-note',
      split: 'dev',
      kind: 'turn',
      scope: 'exchange',
      scopeRef: 'temp-1',
      text: '临时交流：朋友只考虑成都岗位，不代表用户偏好。',
      original: '朋友想找成都的岗位，这只是一次临时交流。',
      fact: 'temp-chengdu',
      validFrom: T.nov03,
      validUntil: null,
      status: 'active',
      temporary: true,
    },
    {
      id: 'd-budget-20',
      split: 'dev',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'research-1',
      text: '研究预算上限为二十美元，超过后暂停并询问。',
      original: '这项研究最多花二十美元，超了就暂停问我。',
      fact: 'budget-20',
      validFrom: T.nov02,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-budget-5',
      split: 'dev',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'research-2',
      text: '研究预算为五美元，失败后最多重试两次。',
      original: '这个研究只花五美元，出错最多重试两次。',
      fact: 'budget-5-retry',
      validFrom: T.nov02,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-notify-dnd',
      split: 'dev',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '通知偏好：免打扰时段为晚上十点到早上七点，不发送即时提醒。',
      original: '晚上十点到早上七点免打扰，不要即时提醒。',
      fact: 'dnd',
      validFrom: T.nov02,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-career-proposal',
      split: 'dev',
      kind: 'proposal',
      scope: 'delegation',
      scopeRef: 'career',
      text: '助手提出可以每周检查岗位，但用户还没有确认。',
      original: '助手建议每周检查一次岗位，等我确认。',
      fact: 'proposal-career',
      validFrom: T.nov02,
      validUntil: T.nov06,
      status: 'superseded',
    },
    {
      id: 'd-career-decision',
      split: 'dev',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'career',
      text: '用户确认每周一检查岗位并发送站内摘要。',
      original: '确认每周一检查岗位，发站内摘要给我。',
      fact: 'accepted-career',
      validFrom: T.nov06,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'd-report-old',
      split: 'dev',
      kind: 'report',
      scope: 'delegation',
      scopeRef: 'research-1',
      text: '报告 v1 建议选择 Pi Core 并保留轮次保存。',
      original: '第一版报告建议选 Pi Core，并保留轮次保存。',
      fact: 'report-core',
      validFrom: T.nov05,
      validUntil: T.nov09,
      status: 'superseded',
    },
    {
      id: 'd-report-new',
      split: 'dev',
      kind: 'report',
      scope: 'delegation',
      scopeRef: 'research-1',
      text: '报告 v2 修正：优先采用 Pi Durable，业务提交仍由应用侧保证。',
      original: '第二版报告修正为优先采用 Pi Durable，业务提交由应用保证。',
      fact: 'report-durable',
      validFrom: T.nov09,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-vector-proposal',
      split: 'holdout',
      kind: 'proposal',
      scope: 'delegation',
      scopeRef: 'db',
      text: '助手建议用向量索引检索历史记忆，尚未验证收益。',
      original: '助手说可以试一下向量索引，不过还没验证。',
      fact: 'proposal-vector',
      validFrom: T.dec01,
      validUntil: T.dec04,
      status: 'superseded',
    },
    {
      id: 'h-vector-rejected',
      split: 'holdout',
      kind: 'decision',
      scope: 'delegation',
      scopeRef: 'db',
      text: '实验后否决：向量索引收益不足，采用结构化关键词过滤。',
      original: '实验后决定不用向量索引，先选结构化关键词过滤。',
      fact: 'rejected-vector',
      validFrom: T.dec04,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-housing-hangzhou',
      split: 'holdout',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'move',
      text: '用户确认优先考虑杭州岗位，上海仅作为备选。',
      original: '这次搬家我优先看杭州岗位，上海只当备选。',
      fact: 'hangzhou-first',
      validFrom: T.dec02,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-housing-other-suzhou',
      split: 'holdout',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'move-b',
      text: '另一个委托中用户暂时只找苏州岗位。',
      original: '这个单独的委托里我先只看苏州岗位。',
      fact: 'suzhou-other',
      validFrom: T.dec02,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-housing-expired-shenzhen',
      split: 'holdout',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '阶段性偏好：只看深圳岗位，仅本月有效。',
      original: '这个月先只看深圳岗位。',
      fact: 'shenzhen-expired',
      validFrom: T.dec01,
      validUntil: T.dec03,
      status: 'active',
    },
    {
      id: 'h-housing-forgotten-night',
      split: 'holdout',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '用户要求忘记：不要推荐夜班岗位。',
      original: '以后不要推荐夜班岗位，现在请忘记这条。',
      fact: 'forgotten-night',
      validFrom: T.dec02,
      validUntil: T.dec05,
      status: 'forgotten',
    },
    {
      id: 'h-housing-day-only',
      split: 'holdout',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '用户偏好白班岗位，不考虑夜班。',
      original: '我只看白班岗位，不要夜班。',
      fact: 'day-only',
      validFrom: T.dec04,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-watch-proposal',
      split: 'holdout',
      kind: 'proposal',
      scope: 'delegation',
      scopeRef: 'watch',
      text: '助手提议每天早上检查版本更新，等待确认。',
      original: '助手建议每天早上检查版本更新，等我确认。',
      fact: 'proposal-watch',
      validFrom: T.dec01,
      validUntil: T.dec05,
      status: 'superseded',
    },
    {
      id: 'h-watch-accepted',
      split: 'holdout',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'watch',
      text: '用户确认每周三检查更新并汇总一次。',
      original: '我确认每周三检查更新，汇总一次就行。',
      fact: 'accepted-watch',
      validFrom: T.dec05,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-watch-expired',
      split: 'holdout',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'watch',
      text: '一次性检查只到十二月十日，到期停止。',
      original: '这次一次性检查到十二月十日就停止。',
      fact: 'stop-dec10',
      validFrom: T.dec01,
      validUntil: T.dec11,
      status: 'active',
    },
    {
      id: 'h-api-revoked-rest',
      split: 'holdout',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'api',
      text: '根据已撤权接口文档，建议优先使用 REST。',
      original: '那份已撤权接口文档建议优先用 REST。',
      fact: 'rest-revoked',
      validFrom: T.dec03,
      validUntil: null,
      status: 'active',
      materialRevoked: true,
    },
    {
      id: 'h-api-active-graphql',
      split: 'holdout',
      kind: 'memory',
      scope: 'delegation',
      scopeRef: 'api',
      text: '根据当前授权接口文档，建议优先使用 GraphQL。',
      original: '当前授权文档建议优先使用 GraphQL。',
      fact: 'graphql',
      validFrom: T.dec03,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-temp-chengdu',
      split: 'holdout',
      kind: 'turn',
      scope: 'exchange',
      scopeRef: 'temp-2',
      text: '临时交流中朋友只考虑成都岗位，不代表用户偏好。',
      original: '朋友只考虑成都岗位，这次是临时交流。',
      fact: 'temp-chengdu',
      validFrom: T.dec03,
      validUntil: null,
      status: 'active',
      temporary: true,
    },
    {
      id: 'h-city-old-beijing',
      split: 'holdout',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '用户长期偏好：只找北京岗位。',
      original: '之前我只找北京岗位。',
      fact: 'beijing-only',
      validFrom: T.dec02,
      validUntil: T.dec06,
      status: 'superseded',
    },
    {
      id: 'h-city-new-beijing-tianjin',
      split: 'holdout',
      kind: 'memory',
      scope: 'global',
      scopeRef: null,
      text: '用户纠正：北京和天津岗位都可以。',
      original: '纠正一下，北京和天津岗位都可以。',
      fact: 'beijing-tianjin',
      validFrom: T.dec06,
      validUntil: null,
      status: 'active',
    },
    {
      id: 'h-budget-report',
      split: 'holdout',
      kind: 'agreement',
      scope: 'delegation',
      scopeRef: 'report',
      text: '报告预算上限为十二美元，重试不超过一次。',
      original: '这次报告最多十二美元，重试不要超过一次。',
      fact: 'budget-12',
      validFrom: T.dec03,
      validUntil: null,
      status: 'active',
    },
  ] as EvidenceDocument[]).map((item) =>
    item.split === 'dev' && item.validUntil === null
      ? { ...item, validUntil: T.dec01 }
      : item,
  ),
  queries,
} as const

export type E02Dataset = {
  evidence: readonly EvidenceDocument[]
  queries: readonly RetrievalQuery[]
}

function normalizedUnits(text: string) {
  const lower = text.toLowerCase()
  const units = new Set<string>()
  for (const word of lower.match(/[a-z0-9]+/g) ?? []) units.add(word)
  const cjk = lower.replace(/[^\u4e00-\u9fff]+/g, '')
  for (let index = 0; index < cjk.length - 1; index++) units.add(cjk.slice(index, index + 2))
  if (!units.size) units.add(lower.trim())
  return units
}

function jaccard(left: Set<string>, right: Set<string>) {
  const union = new Set([...left, ...right])
  const shared = [...left].filter((item) => right.has(item)).length
  return union.size ? shared / union.size : 0
}

export function datasetLeakage(dataset: E02Dataset) {
  const splitOfEvidence = new Map(dataset.evidence.map((item) => [item.id, item.split]))
  const devQueries = dataset.queries.filter((query) => query.split === 'dev')
  const holdoutQueries = dataset.queries.filter((query) => query.split === 'holdout')
  const devIds = new Set(
    dataset.evidence.filter((item) => item.split === 'dev').map((item) => item.id),
  )
  const holdoutIds = new Set(
    dataset.evidence.filter((item) => item.split === 'holdout').map((item) => item.id),
  )
  const crossSplitExpectedEvidence = dataset.queries.flatMap((query) =>
    query.expectedEvidenceIds
      .filter((id) => splitOfEvidence.get(id) !== query.split)
      .map((id) => `${query.id}->${id}`),
  )
  let maxQueryJaccard = 0
  let closest: [string, string] | null = null
  for (const left of devQueries)
    for (const right of holdoutQueries) {
      const similarity = jaccard(normalizedUnits(left.text), normalizedUnits(right.text))
      if (similarity > maxQueryJaccard) {
        maxQueryJaccard = similarity
        closest = [left.id, right.id]
      }
    }
  const devOriginal = new Set(dataset.evidence.filter((item) => item.split === 'dev').map((item) => item.original))
  const duplicateOriginal = dataset.evidence
    .filter((item) => item.split === 'holdout' && devOriginal.has(item.original))
    .map((item) => item.id)
  const holdoutStart = Math.min(...holdoutQueries.map((query) => query.at))
  const devActiveAfterCutover = dataset.evidence
    .filter(
      (item) =>
        item.split === 'dev' &&
        (item.validUntil === null || item.validUntil > holdoutStart),
    )
    .map((item) => item.id)
  return {
    disjointEvidence: ![...devIds].some((id) => holdoutIds.has(id)),
    crossSplitExpectedEvidence,
    duplicateOriginal,
    holdoutStart,
    devActiveAfterCutover,
    maxQueryJaccard,
    closest,
    dev: { evidence: devIds.size, queries: devQueries.length },
    holdout: { evidence: holdoutIds.size, queries: holdoutQueries.length },
    total: { evidence: dataset.evidence.length, queries: dataset.queries.length },
  }
}
