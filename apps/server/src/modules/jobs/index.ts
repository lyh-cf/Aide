import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { JobMatches, JobMatch, JobProfileInput, JobFeedbackInput } from '@aide/contracts'
import type { MaterialService } from '../materials/index.js'
import type { NotificationService } from '../notifications/index.js'
import type { ObservationService } from '../observations/index.js'

type ProfileRow = {
  delegation: string
  source: string
  material: string
  materialVersion: string | null
  cities: string
  directions: string
  created: number
}
type MatchRow = {
  id: string
  delegation: string
  source: string
  jobId: string
  jobFingerprint: string
  materialVersion: string
  matched: number
  reasons: string
  gaps: string
  job: string
  coverage: string
  created: number
}

function normalize(value: unknown) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim()
}

function features(text: string) {
  const lower = normalize(text)
  const set = new Set<string>()
  for (const word of lower.match(/[a-z0-9]+/g) ?? []) if (word.length >= 2) set.add(word)
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) set.add(run)
    else
      for (let index = 0; index < run.length - 1; index++)
        set.add(run.slice(index, index + 2))
  }
  return set
}

// 委托原话里出现的城市；招聘来源多用英文地名，两种写法任一命中即可
const CITIES: [string, string][] = [
  ['上海', 'Shanghai'],
  ['北京', 'Beijing'],
  ['深圳', 'Shenzhen'],
  ['杭州', 'Hangzhou'],
  ['广州', 'Guangzhou'],
  ['成都', 'Chengdu'],
  ['南京', 'Nanjing'],
  ['苏州', 'Suzhou'],
  ['武汉', 'Wuhan'],
  ['香港', 'Hong Kong'],
  ['新加坡', 'Singapore'],
  ['远程', 'Remote'],
]

// 可作为岗位方向的英文词；公司名等其他词不当作方向，以免滤掉全部岗位
const DIRECTIONS = new Set([
  'agent', 'agents', 'ai', 'llm', 'ml', 'nlp', 'typescript', 'javascript', 'node', 'python', 'go', 'golang',
  'rust', 'java', 'kotlin', 'swift', 'backend', 'frontend', 'fullstack', 'infra', 'infrastructure', 'platform',
  'data', 'security', 'devops', 'sre', 'mobile', 'ios', 'android', 'research', 'runtime', 'compiler', 'database',
])

export function openJobs(
  db: Database.Database,
  dependencies: {
    materials: MaterialService
    observations: ObservationService
    notifications?: NotificationService
  },
) {
  const { materials, observations, notifications } = dependencies

  function profile(delegation: string) {
    return db.prepare('SELECT * FROM job_profiles WHERE delegation=?').get(delegation) as
      | ProfileRow
      | undefined
  }

  function configure(input: typeof JobProfileInput._output) {
    const source = observations
      .overview(input.delegation)
      .sources.find((item) => item.id === input.source && item.kind === 'jobs')
    if (!source) return false
    const material = materials.list().find((item) => item.id === input.material)
    if (!material) return false
    if (
      input.materialVersion &&
      !material.versions.some((version) => version.id === input.materialVersion)
    )
      return false
    db.prepare(
      `INSERT INTO job_profiles(delegation,source,material,materialVersion,cities,directions,created)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(delegation) DO UPDATE SET
         source=excluded.source,material=excluded.material,materialVersion=excluded.materialVersion,
         cities=excluded.cities,directions=excluded.directions,created=excluded.created`,
    ).run(
      input.delegation,
      input.source,
      input.material,
      input.materialVersion ?? null,
      JSON.stringify(input.cities),
      JSON.stringify(input.directions),
      Date.now(),
    )
    return true
  }

  /** 按委托原话自动配置匹配条件：最近的简历资料、原话中的城市与方向词；已有条件时不覆盖。 */
  function autoConfigure(delegation: string, goal: string, source: string) {
    if (profile(delegation)) return false
    const usable = materials.list().filter((item) => item.current && !item.current.revoked)
    const resume =
      usable
        .filter((item) => /简历|求职|resume|\bcv\b/i.test(`${item.name} ${item.current!.purpose}`))
        .sort((a, b) => b.current!.created - a.current!.created)[0] ??
      (usable.length === 1 ? usable[0] : undefined)
    if (!resume) return false
    const lower = goal.toLowerCase()
    const cities = CITIES.filter(([zh, en]) => goal.includes(zh) || lower.includes(en.toLowerCase())).flat()
    const directions = [
      ...new Set((goal.match(/[A-Za-z][A-Za-z0-9+#]{1,30}/g) ?? []).filter((word) => DIRECTIONS.has(word.toLowerCase()))),
    ].slice(0, 5)
    return configure({ delegation, source, material: resume.id, materialVersion: null, cities, directions })
  }

  function profileView(delegation: string) {
    const row = profile(delegation)
    if (!row) return null
    const material = materials.list().find((item) => item.id === row.material)
    return {
      source: row.source,
      material: row.material,
      materialName: material?.name ?? null,
      materialVersion: row.materialVersion,
      currentVersion: material?.current?.version ?? null,
      cities: JSON.parse(row.cities) as string[],
      directions: JSON.parse(row.directions) as string[],
    }
  }

  function materialFor(row: ProfileRow) {
    const material = materials.list().find((item) => item.id === row.material)
    if (!material) return null
    const selected = row.materialVersion
      ? material.versions.find((version) => version.id === row.materialVersion)
      : material.current
    if (!selected) return null
    const read = materials.readVersion(selected.id)
    if (!read) return null
    return { version: selected.id, text: read.text }
  }

  function previousMatch(delegation: string, jobId: string) {
    return db
      .prepare(
        'SELECT * FROM job_matches WHERE delegation=? AND jobId=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(delegation, jobId) as MatchRow | undefined
  }

  function feedback(delegation: string, jobId: string) {
    return db
      .prepare('SELECT 1 FROM job_feedback WHERE delegation=? AND jobId=?')
      .get(delegation, jobId)
  }

  function evaluate(delegation: string, at = Date.now()) {
    const row = profile(delegation)
    if (!row) return { evaluated: 0, gap: '尚未配置岗位匹配条件' }
    const source = observations
      .overview(delegation)
      .sources.find((item) => item.id === row.source)
    if (!source) return { evaluated: 0, gap: '岗位来源不存在' }
    if (source.coverage === 'failed' || source.coverage === 'unknown')
      return { evaluated: 0, gap: '来源最近检查失败，保留上次有效结果' }
    const selectedMaterial = materialFor(row)
    if (!selectedMaterial) return { evaluated: 0, gap: '简历版本已撤权或不可用' }
    const cities = JSON.parse(row.cities) as string[]
    const directions = JSON.parse(row.directions) as string[]
    const jobs = observations
      .activeObjects(delegation, row.source)
      .filter((item) => item.lifecycle === 'active')
    const pending = observations.pendingChanges(delegation)
    const pendingByJob = new Map<string, (typeof pending)[number]>()
    for (const change of pending)
      if (change.source === row.source) pendingByJob.set(change.objectId, change)
    const resumeFeatures = features(selectedMaterial.text)
    let evaluated = 0
    for (const object of jobs) {
      let committed = 0
      db.transaction(() => {
        const job = object.item
        const gaps: string[] = []
        const reasons: string[] = []
        if (feedback(delegation, job.id)) gaps.push('用户已标记这个岗位不感兴趣')
        const city = normalize(job.city)
        const matchedCity = cities.find((item) => city.includes(normalize(item)))
        if (cities.length) {
          if (matchedCity) reasons.push(`城市匹配：${matchedCity}`)
          else gaps.push('工作城市不符合公开条件')
        }
        const jobText = normalize(`${job.title} ${job.summary ?? ''}`)
        const matchedDirection = directions.find((item) =>
          jobText.includes(normalize(item)),
        )
        if (directions.length) {
          if (matchedDirection) reasons.push(`方向匹配：${matchedDirection}`)
          else gaps.push('岗位方向不符合公开条件')
        }
        const jobFeatures = features(`${job.title} ${job.summary ?? ''}`)
        const overlap = [...resumeFeatures].filter((item) => jobFeatures.has(item)).slice(0, 5)
        if (overlap.length) reasons.push(`简历依据：${overlap.join('、')}`)
        else gaps.push('简历中没有可核对的匹配依据')
        const matched = gaps.length === 0 && overlap.length > 0
        const reasonsJson = JSON.stringify(reasons)
        const gapsJson = JSON.stringify(gaps)
        const prior = previousMatch(delegation, job.id)
        const change = pendingByJob.get(job.id)
        const unchanged =
          prior &&
          prior.jobFingerprint === object.fingerprint &&
          prior.materialVersion === selectedMaterial.version &&
          JSON.stringify(JSON.parse(prior.reasons)) === reasonsJson &&
          JSON.stringify(JSON.parse(prior.gaps)) === gapsJson
        if (unchanged) {
          if (change)
            observations.markChange(
              change.id,
              { important: false, matched: !!prior.matched, jobId: job.id },
              'analyzed',
            )
          return
        }
        db.prepare(
          `INSERT INTO job_matches
           (id,delegation,source,jobId,jobFingerprint,materialVersion,matched,reasons,gaps,job,coverage,created)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          randomUUID(),
          delegation,
          row.source,
          job.id,
          object.fingerprint,
          selectedMaterial.version,
          matched ? 1 : 0,
          reasonsJson,
          gapsJson,
          JSON.stringify(job),
          source.coverage,
          at,
        )
        committed = 1
        const changeKind = change?.kind
        const shouldNotify =
          matched &&
          (!prior ||
            prior.matched === 0 ||
            changeKind === 'new' ||
            changeKind === 'reappeared')
        let queued = false
        if (shouldNotify && notifications) {
          queued = !!notifications.enqueue(
            {
              delegation,
              changeId: change?.id ?? null,
              kind: 'job-match',
              title: `新匹配岗位：${job.title}`,
              body: `${[job.company, job.city, ...reasons].filter(Boolean).join(' · ')}${job.url ? '\n' + job.url : ''}`,
              dedupeKey: `job:${delegation}:${job.id}:${object.fingerprint}:${selectedMaterial.version}:${changeKind ?? 'match'}`,
              digestGroup: delegation,
            },
            at,
          )
        }
        if (change)
          observations.markChange(
            change.id,
            { important: queued, matched, jobId: job.id },
            queued ? 'notified' : 'analyzed',
          )
      }).immediate()
      evaluated += committed
      const faultAfter = Number(process.env.AIDE_JOBS_FAULT_AFTER ?? 0)
      if (faultAfter > 0 && evaluated >= faultAfter) process.kill(process.pid, 'SIGKILL')
    }
    return { evaluated, gap: null }
  }

  function list(delegation: string, all = false) {
    const rows = (
      all
        ? db
            .prepare('SELECT * FROM job_matches WHERE delegation=? ORDER BY rowid DESC')
            .all(delegation)
        : db
            .prepare(
              `SELECT * FROM job_matches WHERE delegation=? AND rowid IN
               (SELECT MAX(rowid) FROM job_matches WHERE delegation=? GROUP BY jobId)
               ORDER BY created DESC,rowid DESC`,
            )
            .all(delegation, delegation)
    ) as MatchRow[]
    return JobMatches.parse(
      rows.map((row) => ({
        id: row.id,
        delegation: row.delegation,
        source: row.source,
        jobId: row.jobId,
        jobFingerprint: row.jobFingerprint,
        materialVersion: row.materialVersion,
        matched: !!row.matched,
        reasons: JSON.parse(row.reasons),
        gaps: JSON.parse(row.gaps),
        job: JSON.parse(row.job),
        coverage: row.coverage,
        created: row.created,
      })),
    )
  }

  function reject(input: typeof JobFeedbackInput._output, at = Date.now()) {
    if (!profile(input.delegation)) return false
    db.prepare(
      `INSERT INTO job_feedback(delegation,jobId,feedback,note,created) VALUES(?,?,'rejected',?,?)
       ON CONFLICT(delegation,jobId) DO UPDATE SET feedback='rejected',note=excluded.note,created=excluded.created`,
    ).run(input.delegation, input.jobId, input.note, at)
    evaluate(input.delegation, at)
    return true
  }

  return { configure, autoConfigure, profileView, evaluate, list, reject, profile }
}
export type JobService = ReturnType<typeof openJobs>
