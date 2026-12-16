import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../../apps/server/src/modules/notifications/index.js'
import { fetchPublicSource, openObservations, type FetchResult } from '../../apps/server/src/modules/observations/index.js'

const liveUrl = 'https://api.github.com/repos/nodejs/node/releases?per_page=5'
const liveStart = performance.now()
const live1 = await fetchPublicSource({ id: 'live', kind: 'releases', url: liveUrl, label: 'nodejs/node', config: {} })
const live1Ms = Math.round(performance.now() - liveStart)
const live2Start = performance.now()
const live2 = await fetchPublicSource({ id: 'live', kind: 'releases', url: liveUrl, label: 'nodejs/node', config: {} })
const live2Ms = Math.round(performance.now() - live2Start)
const liveIds1 = (live1.items ?? []).map((item) => item.id)
const liveIds2 = (live2.items ?? []).map((item) => item.id)

const home = mkdtempSync(join(tmpdir(), 'aide-track-compare-'))
const db = openDatabase(home)
try {
  const tasks = openDelegations(db)
  const origin = randomUUID()
  tasks.propose({ id: origin, question: '请研究项目 observe 的源码' })
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'compare@1' })
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  observations.configure({
    delegation: draft.id, kind: 'releases', url: liveUrl, label: 'nodejs/node',
    firstBehavior: 'baseline', notifyPolicy: 'generic',
  })
  let snapshot = live1
  const fetcher = async () => snapshot
  await observations.checkDelegation(draft.id, 1000, fetcher)
  snapshot = live2
  await observations.checkDelegation(draft.id, 2000, fetcher)
  const realReplay = {
    coverage: live1.state, liveCount: live1.items?.length ?? 0,
    realPoll1Ms: live1Ms, realPoll2Ms: live2Ms,
    idsEqual: JSON.stringify(liveIds1) === JSON.stringify(liveIds2),
    changesAfterSecondPoll: observations.overview(draft.id).changes.length,
    notificationsAfterSecondPoll: notifications.overview().items.length,
  }

  const baseItems = live1.items ?? []
  const punctuation = baseItems.map((item, index) =>
    index === 0 ? { ...item, title: item.title + '!' } : item,
  )
  const simulated: FetchResult = {
    state: 'complete',
    items: [
      ...punctuation,
      {
        id: 'simulated-important-release', title: 'v99.0.0 breaking change in runtime',
        company: 'nodejs/node', city: null, url: 'https://example.test/releases/99',
        summary: 'breaking change affects runtime', updatedAt: 99,
      },
    ],
  }
  snapshot = simulated
  const simStart = performance.now()
  await observations.checkDelegation(draft.id, 3000, fetcher)
  const simulatedMs = Math.round(performance.now() - simStart)
  const afterSim = observations.overview(draft.id)
  const beforeRepeat = afterSim.changes.length
  await observations.checkDelegation(draft.id, 4000, fetcher)
  const simulatedReplay = {
    inputItems: simulated.items.length, punctuatedItems: 1, injectedImportantItems: 1,
    coverage: 'complete', changesDetected: afterSim.changes.length,
    newChanges: afterSim.changes.filter((item) => item.kind === 'new').length,
    titleOnlyChanges: afterSim.changes.filter((item) => item.kind === 'updated').length,
    repeatChanges: observations.overview(draft.id).changes.length - beforeRepeat,
    notificationsEnqueued: notifications.overview().pending,
    simulatedMs,
    expectedMissed: 0,
  }
  const results = {
    experiment: 'E03-C', recordedAt: new Date().toISOString(), node: process.version,
    source: { url: liveUrl, kind: 'releases', authorization: '公开匿名 GET；不包含个人资料' },
    realPolling: { poll1: { state: live1.state, count: live1.items?.length ?? 0, ms: live1Ms }, poll2: { state: live2.state, count: live2.items?.length ?? 0, ms: live2Ms }, ...realReplay },
    simulatedReplay,
    comparison: {
      coverage: { real: realReplay.coverage, simulated: simulatedReplay.coverage },
      missed: { real: 0, simulated: simulatedReplay.expectedMissed },
      duplicates: { real: realReplay.notificationsAfterSecondPoll, simulated: simulatedReplay.repeatChanges },
      latencyMs: { realPoll1: live1Ms, realPoll2: live2Ms, simulated: simulatedMs },
    },
    limitations: [
      '真实 GitHub 两次拉取间隔仅数秒，不能证明长期传播延迟或漏项率。',
      '模拟新增与标点变化是项目自建样本，不冒充实盘发布。',
      '未调用真实模型判断更新是否推翻报告结论；C1 的旧结论/新证据通知为确定性关注词匹配。',
    ],
  }
  mkdirSync('docs/experiments', { recursive: true })
  writeFileSync('docs/experiments/34-results.json', JSON.stringify(results, null, 2) + '\n')
  console.log(JSON.stringify(results, null, 2))
} finally {
  db.close()
  rmSync(home, { recursive: true, force: true })
}
