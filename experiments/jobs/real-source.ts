import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../../apps/server/src/modules/materials/index.js'
import { openNotifications } from '../../apps/server/src/modules/notifications/index.js'
import { fetchPublicSource, openObservations } from '../../apps/server/src/modules/observations/index.js'
import { openJobs } from '../../apps/server/src/modules/jobs/index.js'

const url = 'https://boards-api.greenhouse.io/v1/boards/stripe/jobs'
const fetchedAt = new Date().toISOString()
const fetchStart = performance.now()
const live = await fetchPublicSource({ id: 'stripe-live', kind: 'jobs', url, label: 'Stripe 招聘', config: {} })
const fetchMs = Math.round(performance.now() - fetchStart)
const home = mkdtempSync(join(tmpdir(), 'aide-job-real-'))
const db = openDatabase(home)
try {
  const tasks = openDelegations(db)
  const origin = randomUUID()
  tasks.propose({ id: origin, question: '请研究项目 jobs-real 的源码' })
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'jobs-real@1' })
  const materials = openMaterials(db, home)
  const material = materials.create({
    name: '脱敏测试简历',
    text: 'software engineer typescript distributed systems platform',
    source: '合成测试样本',
    purpose: '验证真实来源岗位匹配',
    allowModel: true,
  })
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const jobs = openJobs(db, { materials, observations, notifications })
  const source = observations.configure({
    delegation: draft.id, kind: 'jobs', url, label: 'Stripe 招聘',
    firstBehavior: 'baseline', notifyPolicy: 'manual',
  })!
  await observations.checkDelegation(draft.id, Date.now(), async () => live)
  jobs.configure({
    delegation: draft.id, source, material,
    cities: ['San Francisco', 'Singapore', 'Tokyo'],
    directions: ['Engineer'],
  })
  const matchStart = performance.now()
  const evaluation = jobs.evaluate(draft.id)
  const matchMs = Math.round(performance.now() - matchStart)
  const matches = jobs.list(draft.id)
  const matched = matches.filter((item) => item.matched)
  const gaps = {
    city: matches.filter((item) => item.gaps.includes('工作城市不符合公开条件')).length,
    direction: matches.filter((item) => item.gaps.includes('岗位方向不符合公开条件')).length,
    resume: matches.filter((item) => item.gaps.includes('简历中没有可核对的匹配依据')).length,
  }
  const results = {
    experiment: 'E03-B-real-source', recordedAt: fetchedAt, node: process.version,
    source: {
      url, authorization: '公开匿名 GET，未登录，未提交任何个人资料',
      coverage: live.state, responseItems: live.items?.length ?? 0,
      urls: live.items?.filter((item) => item.url).length ?? 0,
      liveFetchMs: fetchMs,
      error: live.error ?? null,
      note: `Greenhouse 返回 ${live.items?.length ?? 0} 条结构化岗位；来源请求只含 URL，不含简历`,
    },
    matching: {
      resumeSentToSource: false,
      materialVersion: materials.list().find((item) => item.id === material)!.current!.id,
      cities: ['San Francisco', 'Singapore', 'Tokyo'], directions: ['Engineer'],
      evaluated: matches.length, matched: matched.length, unmatched: matches.length - matched.length,
      gaps, matchMs, evaluation,
      notifyQueued: notifications.overview().pending,
      sampleMatched: matched.slice(0, 3).map((item) => ({ id: item.jobId, title: item.job.title, city: item.job.city, url: item.job.url, reasons: item.reasons })),
      sampleUnmatched: matches.filter((item) => !item.matched).slice(0, 3).map((item) => ({ id: item.jobId, title: item.job.title, city: item.job.city, gaps: item.gaps })),
    },
    limitations: ['本轮为真实 GitHub/Greenhouse 网络读取后的本地匹配；未把简历发给来源，未调用真实模型；岗位实时状态与地域字段随上游变化。'],
  }
  mkdirSync('docs/experiments', { recursive: true })
  writeFileSync('docs/experiments/32-results.json', JSON.stringify(results, null, 2) + '\n')
  console.log(JSON.stringify(results, null, 2))
} finally {
  db.close()
  rmSync(home, { recursive: true, force: true })
}
