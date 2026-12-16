import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openObservations, type FetchResult } from '../apps/server/src/modules/observations/index.js'
import { openJobs } from '../apps/server/src/modules/jobs/index.js'

const job = (id: string, title: string, city: string, summary = 'TypeScript Agent') => ({
  id,
  title,
  company: 'Example',
  city,
  url: 'https://example.test/jobs/' + id,
  summary,
  updatedAt: 1,
})

test('A1 五岗位在真实子进程中分析两个后被杀，重启补齐剩余三个且通知不重复', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-jobs-replay-'))
  let db = openDatabase(home)
  const tasks = openDelegations(db)
  const origin = randomUUID()
  tasks.propose({ id: origin, question: '请研究项目 replay 的源码' })
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'replay@1' })
  const delegationId = draft.id
  const materials = openMaterials(db, home)
  const material = materials.create({
    name: '简历',
    text: 'TypeScript Agent runtime',
    source: '粘贴',
    purpose: '求职',
    allowModel: true,
  })
  const notifications = openNotifications(db)
  notifications.configure({ ...notifications.preferences(), dndStart: '00:00', dndEnd: '00:00' })
  const observations = openObservations(db, { notifications })
  const jobs = openJobs(db, { materials, observations, notifications })
  let snapshot: FetchResult = { state: 'complete', items: [] }
  const fetcher = async () => snapshot
  try {
    const source = observations.configure({
      delegation: delegationId,
      kind: 'jobs',
      url: 'https://example.test/jobs',
      label: 'Example 招聘',
      firstBehavior: 'baseline',
      notifyPolicy: 'manual',
    })!
    await observations.checkDelegation(delegationId, 1000, fetcher)
    jobs.configure({
      delegation: delegationId,
      source,
      material,
      cities: ['上海'],
      directions: ['Development'],
    })
    snapshot = {
      state: 'complete',
      items: [
        job('1', 'Development Engineer', '上海'),
        job('2', 'Development Engineer', '上海'),
        job('3', 'Development Engineer', '上海'),
        job('4', 'Development Engineer', '北京'),
        job('5', 'Designer', '上海', 'Figma'),
      ],
    }
    await observations.checkDelegation(delegationId, 2000, fetcher)
    expect(observations.pendingChanges(delegationId)).toHaveLength(5)
    db.close()

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'tools/jobs-replay-child.ts', home, delegationId],
      {
        env: { ...process.env, AIDE_JOBS_FAULT_AFTER: '2' },
        stdio: 'ignore',
      },
    )
    const [code, signal] = await once(child, 'exit')
    expect(code).toBeNull()
    expect(signal).toBe('SIGKILL')

    db = openDatabase(home)
    const afterCrashMaterials = openMaterials(db, home)
    const afterCrashNotifications = openNotifications(db)
    const afterCrashObservations = openObservations(db, { notifications: afterCrashNotifications })
    const afterCrashJobs = openJobs(db, {
      materials: afterCrashMaterials,
      observations: afterCrashObservations,
      notifications: afterCrashNotifications,
    })
    expect(afterCrashJobs.list(delegationId)).toHaveLength(2)
    expect(afterCrashObservations.pendingChanges(delegationId)).toHaveLength(3)
    db.close()

    const resumed = spawn(
      process.execPath,
      ['--import', 'tsx', 'tools/jobs-replay-child.ts', home, delegationId],
      { env: process.env, stdio: 'ignore' },
    )
    const [resumeCode, resumeSignal] = await once(resumed, 'exit')
    expect(resumeSignal).toBeNull()
    expect(resumeCode).toBe(0)

    db = openDatabase(home)
    const finalMaterials = openMaterials(db, home)
    const finalNotifications = openNotifications(db)
    const finalObservations = openObservations(db, { notifications: finalNotifications })
    const finalJobs = openJobs(db, {
      materials: finalMaterials,
      observations: finalObservations,
      notifications: finalNotifications,
    })
    expect(finalJobs.list(delegationId)).toHaveLength(5)
    expect(finalObservations.pendingChanges(delegationId)).toHaveLength(0)
    expect(finalNotifications.dispatch(Date.now() + 10000)).toBe(3)
    expect(finalNotifications.dispatch(Date.now() + 10000)).toBe(0)
    expect(
      finalNotifications.overview().items.filter((item) => item.kind === 'job-match'),
    ).toHaveLength(3)
    const beforeCityChange = finalJobs.list(delegationId, true).length
    finalJobs.configure({
      delegation: delegationId,
      source,
      material,
      cities: ['北京'],
      directions: ['Development'],
    })
    finalJobs.evaluate(delegationId, 4000)
    expect(finalJobs.list(delegationId).find((item) => item.jobId === '4')).toMatchObject({
      matched: true,
    })
    expect(finalJobs.list(delegationId).find((item) => item.jobId === '1')?.matched).toBe(false)
    expect(finalJobs.list(delegationId, true).length).toBeGreaterThan(beforeCityChange)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
