import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../../apps/server/src/modules/materials/index.js'
import { openNotifications } from '../../apps/server/src/modules/notifications/index.js'
import { openObservations, type FetchResult } from '../../apps/server/src/modules/observations/index.js'
import { openJobs } from '../../apps/server/src/modules/jobs/index.js'

const job = (id: string, title: string, city: string, summary = 'TypeScript Agent') => ({
  id, title, company: 'Example', city, url: 'https://example.test/jobs/' + id, summary, updatedAt: 1,
})
const home = mkdtempSync(join(tmpdir(), 'aide-e03a-'))
let db = openDatabase(home)
try {
  const tasks = openDelegations(db)
  const origin = randomUUID()
  tasks.propose({ id: origin, question: '请研究项目 replay 的源码' })
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'replay@1' })
  const delegation = draft.id
  const materials = openMaterials(db, home)
  const material = materials.create({ name: '简历', text: 'TypeScript Agent runtime', source: '粘贴', purpose: '求职', allowModel: true })
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const jobs = openJobs(db, { materials, observations, notifications })
  let snapshot: FetchResult = { state: 'complete', items: [] }
  const fetcher = async () => snapshot
  const source = observations.configure({
    delegation, kind: 'jobs', url: 'https://example.test/jobs', label: 'Example 招聘', firstBehavior: 'baseline', notifyPolicy: 'manual',
  })!
  await observations.checkDelegation(delegation, 1000, fetcher)
  jobs.configure({ delegation, source, material, cities: ['上海'], directions: ['Development'] })
  snapshot = {
    state: 'complete', items: [
      job('1', 'Development Engineer', '上海'), job('2', 'Development Engineer', '上海'),
      job('3', 'Development Engineer', '上海'), job('4', 'Development Engineer', '北京'),
      job('5', 'Designer', '上海', 'Figma'),
    ],
  }
  await observations.checkDelegation(delegation, 2000, fetcher)
  const before = { pending: observations.pendingChanges(delegation).length, matches: jobs.list(delegation, true).length }
  db.close()
  const child = spawn(process.execPath, ['--import', 'tsx', 'tools/jobs-replay-child.ts', home, delegation], {
    env: { ...process.env, AIDE_JOBS_FAULT_AFTER: '2' }, stdio: 'ignore',
  })
  const [exitCode, signal] = await once(child, 'exit')

  db = openDatabase(home)
  const afterCrash = {
    signal, exitCode,
    matches: (() => {
      const m = openMaterials(db, home); const n = openNotifications(db); const o = openObservations(db, { notifications: n })
      return openJobs(db, { materials: m, observations: o, notifications: n }).list(delegation).length
    })(),
    pending: (() => {
      const m = openMaterials(db, home); const n = openNotifications(db); const o = openObservations(db, { notifications: n })
      return o.pendingChanges(delegation).length
    })(),
  }
  db.close()

  const resumed = spawn(process.execPath, ['--import', 'tsx', 'tools/jobs-replay-child.ts', home, delegation], { env: process.env, stdio: 'ignore' })
  const [resumeCode, resumeSignal] = await once(resumed, 'exit')
  db = openDatabase(home)
  const fm = openMaterials(db, home)
  const fn = openNotifications(db)
  const fo = openObservations(db, { notifications: fn })
  const fj = openJobs(db, { materials: fm, observations: fo, notifications: fn })
  const afterResume = {
    exitCode: resumeCode, signal: resumeSignal,
    matches: fj.list(delegation).length, pending: fo.pendingChanges(delegation).length,
    delivered: fn.dispatch(Date.now() + 10000),
    duplicateDispatch: fn.dispatch(Date.now() + 10000),
    notifiedJobs: fn.overview().items.filter((item) => item.kind === 'job-match').length,
  }
  const beforeCity = fj.list(delegation, true).length
  fj.configure({ delegation, source, material, cities: ['北京'], directions: ['Development'] })
  fj.evaluate(delegation, 4000)
  const afterCity = {
    currentMatched: fj.list(delegation).filter((item) => item.matched).map((item) => item.jobId),
    historyRows: fj.list(delegation, true).length,
    previousHistoryRows: beforeCity,
  }
  const results = {
    experiment: 'E03-A', recordedAt: new Date().toISOString(), node: process.version,
    dataset: {
      version: '2026-12-16.1', source: '项目自建脱敏五岗位模拟快照',
      authorization: '仅用于 Aide 回归与实验', expectedMatchedIds: ['1', '2', '3'],
      totalJobs: 5, matching: 3, unmatchedCity: 1, unmatchedDirection: 1,
    },
    predeclaredRule: '单项负反馈不得扩散；标点变化不重评；失效岗位不重评；重启后无新增仍完成剩余任务；已通知项不得重复。',
    a1: { before, afterCrash, afterResume },
    a3: afterCity,
    realCalls: { source: 'not-run', model: 'not-run', reason: '未调用招聘上游或真实模型；A2 部分/失败/标点/重现由 tools/observations.test.ts 模拟来源回放。' },
    limitations: ['五岗位 killed 子进程仅验证可见数据，不证明真实上游时间；真实招聘来源覆盖与费用未验证。'],
  }
  mkdirSync('docs/experiments', { recursive: true })
  writeFileSync('docs/experiments/33-results.json', JSON.stringify(results, null, 2) + '\n')
  console.log(JSON.stringify(results, null, 2))
} finally {
  try { db.close() } catch {}
  rmSync(home, { recursive: true, force: true })
}
