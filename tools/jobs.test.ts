import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openObservations, type FetchResult } from '../apps/server/src/modules/observations/index.js'
import { openJobs } from '../apps/server/src/modules/jobs/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openTracking } from '../apps/server/src/modules/tracking/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'

function delegation(db: ReturnType<typeof openDatabase>) {
  const tasks = openDelegations(db)
  const origin = randomUUID()
  tasks.propose({ id: origin, question: '请研究项目 jobs 的源码' })
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'jobs@1' })
  return draft.id
}

const job = (id: string, title: string, city: string, summary: string) => ({
  id,
  title,
  company: 'Example',
  city,
  url: 'https://example.test/jobs/' + id,
  summary,
  updatedAt: 1,
})

test('岗位匹配先过滤城市和方向，来源请求不含简历，保留历史版本与单项负反馈', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-jobs-'))
  const db = openDatabase(home)
  const delegationId = delegation(db)
  const materials = openMaterials(db, home)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const jobs = openJobs(db, { materials, observations, notifications })
  const calls: string[] = []
  let snapshot: FetchResult = {
    state: 'complete',
    items: [
      job('a', 'Development Engineer', '上海', 'TypeScript Agent runtime'),
      job('b', 'Development Engineer', '北京', 'TypeScript Agent runtime'),
      job('c', 'Designer', '上海', 'Figma design'),
      job('d', 'Development Manager', '上海', 'sales operations'),
    ],
  }
  const fetcher = async (source: { url: string; label: string; kind: string }) => {
    calls.push(JSON.stringify(source))
    return snapshot
  }
  try {
    const material = materials.create({
      name: '简历',
      text: 'TOKEN_RESUME_SECRET TypeScript distributed systems',
      source: '粘贴',
      purpose: '求职',
      allowModel: true,
    })
    const source = observations.configure({
      delegation: delegationId,
      kind: 'jobs',
      url: 'https://example.test/jobs',
      label: 'Example 招聘',
      firstBehavior: 'baseline',
      notifyPolicy: 'manual',
    })!
    await observations.checkDelegation(delegationId, 1000, fetcher)
    expect(jobs.configure({
      delegation: delegationId,
      source,
      material,
      cities: ['上海'],
      directions: ['Development'],
    })).toBe(true)
    expect(jobs.evaluate(delegationId, 2000).evaluated).toBe(4)
    expect(calls.join('\n')).not.toContain('TOKEN_RESUME_SECRET')
    const current = jobs.list(delegationId)
    expect(current.find((item) => item.jobId === 'a')).toMatchObject({
      matched: true,
      reasons: expect.arrayContaining(['城市匹配：上海', '方向匹配：Development']),
      gaps: [],
    })
    expect(current.find((item) => item.jobId === 'b')?.gaps).toContain('工作城市不符合公开条件')
    expect(current.find((item) => item.jobId === 'c')?.gaps).toContain('岗位方向不符合公开条件')
    expect(current.find((item) => item.jobId === 'd')?.gaps).toContain('简历中没有可核对的匹配依据')
    await notifications.dispatch(2000)
    expect(notifications.overview().items.filter((item) => item.kind === 'job-match')).toHaveLength(1)

    const version1 = materials.list().find((item) => item.id === material)!.current!.id
    const version2 = materials.update(material, {
      name: '简历',
      text: 'TOKEN_RESUME_SECRET TypeScript distributed systems sales operations',
      source: '更新',
      purpose: '求职',
      allowModel: true,
    })!
    expect(version2).not.toBe(version1)
    jobs.evaluate(delegationId, 3000)
    const all = jobs.list(delegationId, true)
    expect(all.filter((item) => item.jobId === 'd')).toHaveLength(2)
    expect(new Set(all.filter((item) => item.jobId === 'd').map((item) => item.materialVersion))).toEqual(
      new Set([version1, version2]),
    )
    expect(jobs.list(delegationId).find((item) => item.jobId === 'd')?.matched).toBe(true)

    expect(jobs.reject({ delegation: delegationId, jobId: 'a', feedback: 'rejected', note: '不合适' }, 4000)).toBe(true)
    expect(jobs.list(delegationId).find((item) => item.jobId === 'a')).toMatchObject({
      matched: false,
      gaps: expect.arrayContaining(['用户已标记这个岗位不感兴趣']),
    })
    expect(jobs.list(delegationId).find((item) => item.jobId === 'd')?.matched).toBe(true)

    snapshot = {
      state: 'complete',
      items: [
        job('a', 'Development Engineer!', '上海', 'TypeScript Agent runtime'),
        job('b', 'Development Engineer', '北京', 'TypeScript Agent runtime'),
        job('c', 'Designer', '上海', 'Figma design'),
        job('d', 'Development Manager', '上海', 'sales operations'),
      ],
    }
    const beforePunctuation = jobs.list(delegationId, true).length
    await observations.checkDelegation(delegationId, 5000, fetcher)
    jobs.evaluate(delegationId, 5000)
    expect(jobs.list(delegationId, true)).toHaveLength(beforePunctuation)

    snapshot = { state: 'complete', items: [job('b', 'Development Engineer', '北京', 'TypeScript Agent runtime')] }
    await observations.checkDelegation(delegationId, 6000, fetcher)
    expect(observations.activeObjects(delegationId, source).map((row) => row.objectId)).toEqual(['b'])
    await observations.checkDelegation(delegationId, 7000, fetcher)
    expect(observations.activeObjects(delegationId, source).map((row) => row.objectId)).toEqual(['b'])
    const beforeRemoved = jobs.list(delegationId, true).length
    jobs.evaluate(delegationId, 7000)
    expect(jobs.list(delegationId, true)).toHaveLength(beforeRemoved)
    const latestD = jobs.list(delegationId).find((item) => item.jobId === 'd')
    expect(latestD).toBeDefined()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('不同来源的同编号岗位只关联所选来源在同一时刻最后登记的变化', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-job-pending-'))
  const db = openDatabase(home)
  try {
    const id = delegation(db)
    const materials = openMaterials(db, home)
    const notifications = openNotifications(db)
    const observations = openObservations(db, { notifications })
    const jobs = openJobs(db, { materials, observations, notifications })
    const material = materials.create({ name: '资料', text: 'TypeScript', source: '样本', purpose: '匹配', allowModel: true })
    const add = (label: string) => observations.configure({
      delegation: id, kind: 'jobs', label, url: `https://example.test/${label}`,
      firstBehavior: 'notify', notifyPolicy: 'manual',
    })!
    const first = add('A')
    const other = add('B')
    const collect = (source: string, title: string) => {
      const check = observations.begin(source, 1000)!
      observations.complete(source, check.id, check.token, {
        state: 'complete', items: [job('1', title, '上海', 'TypeScript')],
      }, 1000)
    }
    collect(first, '第一版')
    collect(first, '第二版')
    collect(other, '其他来源')
    expect(jobs.configure({ delegation: id, source: first, material, cities: [], directions: [] })).toBe(true)
    expect(jobs.evaluate(id, 2000).evaluated).toBe(1)
    const changes = observations.overview(id).changes
    expect(changes.map((c) => [c.title, c.analysisState])).toEqual([
      ['其他来源', 'pending'], ['第二版', 'notified'], ['第一版', 'pending'],
    ])
    expect(db.prepare("SELECT changeId FROM notification_queue WHERE kind='job-match'").pluck().all()).toEqual([changes[1]!.id])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('报告追踪只在关注词命中时通知，并可从通知幂等发起后续研究草稿', async () => {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answer = '原结论：采用 Pi Core。\n[应用] alpha.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const home = mkdtempSync(join(tmpdir(), 'aide-tracking-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, tasks)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const scheduler = openScheduler(db)
  const tracking = openTracking(db, { delegations: tasks, observations, notifications, research, configureSchedule: (id, plan) => scheduler.configure(id, plan) })
  let snapshot: FetchResult = { state: 'complete', items: [job('r1', 'Docs typo', '', 'normal release')] }
  const fetcher = async () => snapshot
  try {
    const researchOrigin = randomUUID()
    tasks.propose({ id: researchOrigin, question: '请研究源码里的 Agent Loop' })
    const researchDraft = tasks.list().find((item) => item.origin === researchOrigin)!
    tasks.confirm(researchDraft.id, { ...researchDraft.terms, source: 'track@1', budget: 2 })
    await account.model.verify({ key: 'sample', model: 'test' }, () => true)
    for (const [name, text] of [
      ['package-lock.json', '{"version":"1.0.0","entry":"ENTRY=alpha.ts"}'],
      ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()'],
      ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
    ] as const)
      await resources.grant({
        delegation: researchDraft.id,
        scope: 'once',
        model: true,
        recipient: account.model.info(),
        file: { name, text },
      })
    research.ready(researchDraft.id, resources.list(researchDraft.id).map((item) => item.id))
    await research.scan()
    const report = research.report(researchDraft.id)!

    const trackDelegation = delegation(db)
    observations.configure({
      delegation: trackDelegation,
      kind: 'releases',
      url: 'https://example.test/releases',
      label: 'Runtime releases',
      firstBehavior: 'baseline',
      notifyPolicy: 'manual',
    })
    const trackInput = {
      delegation: trackDelegation,
      reportDelegation: researchDraft.id,
      reportVersion: report.id,
      conclusion: '采用 Pi Core，删除旧缓存，保留轮次保存',
      keywords: ['breaking change'],
    }
    expect(tracking.configure(trackInput)).toMatchObject({ schedule: 'daily' })
    const plan = () =>
      JSON.parse(String(db.prepare('SELECT plan FROM schedules WHERE delegation=?').pluck().get(trackDelegation)))
    expect(plan()).toMatchObject({ purpose: 'track', kind: 'calendar', timeOfDay: '09:00' })
    scheduler.configure(trackDelegation, { ...plan(), timeOfDay: '21:30' })
    expect(tracking.configure(trackInput)).toMatchObject({ schedule: 'kept' })
    expect(plan()).toMatchObject({ purpose: 'track', timeOfDay: '21:30' })
    await observations.checkDelegation(trackDelegation, 1000, fetcher)
    expect(await tracking.handlePending(trackDelegation, 1000)).toBe(0)
    expect(notifications.overview().pending).toBe(0)

    snapshot = {
      state: 'complete',
      items: [
        job('r1', 'Docs typo', '', 'normal release'),
        job('r2', 'Breaking change in runtime', '', 'breaking change affects execution loop'),
      ],
    }
    await observations.checkDelegation(trackDelegation, 2000, fetcher)
    expect(await tracking.handlePending(trackDelegation, 2000)).toBe(1)
    await notifications.dispatch(2000)
    const impact = notifications.overview().items.find((item) => item.kind === 'tracking-impact')!
    expect(impact.body).toContain('采用 Pi Core')
    expect(impact.body).toContain('Breaking change in runtime')
    expect(impact.action).toContain('continue:')
    const first = tracking.continueFromNotification(impact.id)!
    expect(first).toMatchObject({ delegation: expect.any(String), origin: expect.any(String) })
    expect(tracking.continueFromNotification(impact.id)).toEqual(first)
    const origin = tasks.timeline
      ? undefined
      : db.prepare('SELECT question FROM turns WHERE id=?').pluck().get(first.origin)
    expect(origin).toContain('采用 Pi Core')
    expect(origin).toContain('Breaking change in runtime')
    const continuedDraft = tasks.list().find((item) => item.id === first.delegation)
    expect(continuedDraft?.terms.goal).toContain('采用 Pi Core')
    expect(continuedDraft?.terms.goal).toContain('Breaking change in runtime')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})
