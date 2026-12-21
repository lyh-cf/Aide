import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'

test('诊断脱敏 JSON 密钥、Bearer/Token 并排除原始报告正文', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-continuous-diagnostics-'))
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 diag 的源码', Date.now())
    tasks.draft(origin, 'research', '请研究项目 diag 的源码', '')
    const draft = tasks.list().find((item) => item.origin === origin)!
    tasks.confirm(draft.id, { ...draft.terms, source: 'diag@1' })
    const run = db
      .prepare('SELECT id FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
      .get(draft.id) as { id: string }
    db.prepare('UPDATE runs SET lastError=?, report=? WHERE id=?').run(
      JSON.stringify({
        api_key: 'SECRET_PROBE',
        password: 'PASSWORD_PROBE',
        token: 'TOKEN_PROBE',
        header: 'Bearer bearer_probe_value',
        prefixed: 'sk-secret-probe',
      }),
      'DIAG_REPORT_PROBE',
      run.id,
    )
    db.prepare(
      "INSERT INTO run_events(run,attempt,kind,payload,at) VALUES(?,?,'context',?,?)",
    ).run(
      run.id,
      'attempt-1',
      JSON.stringify({
        api_key: 'EVENT_SECRET_PROBE',
        password: 'EVENT_PASSWORD_PROBE',
        threshold: 0.8,
      }),
      Date.now(),
    )

    const overview = openDiagnostics(db).overview()
    const serialized = JSON.stringify(overview)
    expect(serialized).not.toContain('SECRET_PROBE')
    expect(serialized).not.toContain('PASSWORD_PROBE')
    expect(serialized).not.toContain('TOKEN_PROBE')
    expect(serialized).not.toContain('bearer_probe_value')
    expect(serialized).not.toContain('sk-secret-probe')
    expect(serialized).not.toContain('DIAG_REPORT_PROBE')
    expect(serialized).not.toContain('EVENT_SECRET_PROBE')
    expect(serialized).not.toContain('EVENT_PASSWORD_PROBE')
    expect(serialized).toContain('[redacted]')
    expect(serialized).toContain('threshold')
    expect(overview.runs[0]).not.toHaveProperty('report')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
