import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'

test('诊断脱敏 JSON 密钥、Bearer/Token 并排除原始工具记录', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-continuous-diagnostics-'))
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 diag 的源码', Date.now())
    const task = tasks.createScheduled(origin,
      { goal: '简报', source: '对话', budget: 0, deliverable: '整理简报', acceptance: '三条', stop: '取消时停止' },
      { kind: 'calendar', timeOfDay: '09:00' }, Date.now(),
    )!
    const run = randomUUID()
    db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,?,'queued',?)")
      .run(run, task.id, task.nextRun, Date.now())
    db.prepare("UPDATE task_runs SET state='running', attempts=1 WHERE id=?").run(run)
    db.prepare("UPDATE task_runs SET state='failed',lastError=? WHERE id=?").run(
      JSON.stringify({
        api_key: 'SECRET_PROBE',
        password: 'PASSWORD_PROBE',
        token: 'TOKEN_PROBE',
        header: 'Bearer bearer_probe_value',
        prefixed: 'sk-secret-probe',
      }),
      run,
    )
    db.prepare('UPDATE delegation_attempts SET tool_trace=? WHERE run=?').run(
      JSON.stringify({
        api_key: 'EVENT_SECRET_PROBE',
        password: 'EVENT_PASSWORD_PROBE',
        threshold: 0.8,
      }),
      run,
    )

    const overview = openDiagnostics(db).overview()
    const serialized = JSON.stringify(overview)
    expect(serialized).not.toContain('SECRET_PROBE')
    expect(serialized).not.toContain('PASSWORD_PROBE')
    expect(serialized).not.toContain('TOKEN_PROBE')
    expect(serialized).not.toContain('bearer_probe_value')
    expect(serialized).not.toContain('sk-secret-probe')
    expect(serialized).not.toContain('EVENT_SECRET_PROBE')
    expect(serialized).not.toContain('EVENT_PASSWORD_PROBE')
    expect(serialized).toContain('[redacted]')
    expect(serialized).not.toContain('threshold')
    expect(overview.attempts[0]).toMatchObject({ run, state: 'failed', attempt: 1 })
    expect(overview.runs[0]).not.toHaveProperty('report')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
