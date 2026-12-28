import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'
import { diagnosticsRoutes } from '../apps/server/src/routes/diagnostics.js'

test('诊断跨七个子系统汇总，交付轮次不重复计费，静默任务和沙盒交付不漏计', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-overview-'))
  const db = openDatabase(home)
  try {
    const diagnostics = openDiagnostics(db)
    expect(diagnostics.overview()).toMatchObject({
      promptCache: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, hitRate: 0 },
      channels: { inboundByState: {}, outboxByState: {}, pendingOutbox: 0, failedOutbox: 0, outboxRetryBacklog: 0 },
      security: { readFailedStreaks: 0 },
      storage: { pendingSandboxSettlements: 0 },
      secretsIncluded: false,
    })
    db.exec(`
      INSERT INTO turns(id,kind,question,state,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,tainted,history_tainted)
      VALUES ('owner','chat','private-content','interrupted',15,2,20,5,1,1),
             ('delivery','task','private-content','done',20,7,5,1,1,0),
             ('sandbox','task','private-content','done',5,3,10,2,0,0);
      UPDATE chat_topics SET compaction_count=2 WHERE id=1;
      INSERT INTO delegations(id,origin,state,terms) VALUES ('d','owner','Active','{}');
      INSERT INTO task_runs(id,delegation,turn,state,outcome,scheduledAt,created,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens)
      VALUES ('run','d','delivery','succeeded','delivered',1,1,21,8,6,2),
             ('quiet','d',NULL,'succeeded','no_change',2,2,9,2,4,1);
      INSERT INTO memories(id,scope,text,quote,source,status,validFrom,validUntil,created,tier,origin)
      VALUES ('a','global','private-content','','user','active',0,NULL,1,'core','owner'),
             ('b','global','private-content','','user','active',0,NULL,1,'episodic','owner'),
             ('c','global','private-content','','user','active',0,1,1,'episodic','owner'),
             ('d','global','private-content','','user','forgotten',0,NULL,1,'core','owner');
      INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,state,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES('in','telegram','msg','owner','room','{"text":"private-content"}','pending',1,'human','telegram:msg',0,'telegram:msg',1);
      INSERT INTO sandbox_completions(turnId,topic,payload)
      VALUES ('one',1,'{"answer":"private-content","outputs":[]}'),
             ('two',1,'{"answer":"SANDBOX_SECRET","outputs":[{},{}]}');
      INSERT INTO outbox(id,surface,recipient_id,text,state,deliver_at,created_at,updated_at,kind,delivery_id)
      VALUES ('later','telegram','PRIVATE_RECIPIENT','OUTBOX_SECRET','retry',9999999999999,1,1,'system','later');
    `)
    for (const state of ['pending', 'retry', 'sending', 'failed', 'sent']) {
      db.prepare(`INSERT INTO outbox(id,surface,recipient_id,text,state,deliver_at,created_at,updated_at,kind,delivery_id)
        VALUES (?,'feishu','recipient','private-content',?,1,1,1,'system',?)`).run(state, state, state)
    }
    const response = await diagnosticsRoutes(diagnostics).request('/')
    const result = await response.json()
    expect(result).toMatchObject({
      promptCache: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 40, cacheWriteTokens: 10, hitRate: 0.4 },
      channels: { inboundByState: { queued: 1 }, outboxByState: { sent: 1, retry: 2 },
        pendingOutbox: 4, failedOutbox: 1, outboxRetryBacklog: 2 },
      compaction: { topicCount: 1, checkpointCount: 2, activeCoreMemories: 1, activeEpisodicMemories: 1 },
      security: { taintedTurns: 2, historyTaintedTurns: 1, interruptedTurns: 1 },
      storage: { journalMode: 'wal', pendingSandboxSettlements: 2 }, secretsIncluded: false,
    })
    const walBytes = statSync(db.name + '-wal').size
    expect(walBytes).toBeGreaterThan(0)
    expect(result.storage.approxBytes).toBe(result.storage.pageCount * result.storage.pageSizeBytes + walBytes)
    db.pragma('journal_mode = DELETE')
    const { storage } = diagnostics.overview()
    expect(storage.approxBytes).toBe(storage.pageCount * storage.pageSizeBytes)
    expect(JSON.stringify(result)).not.toMatch(/private-content|PRIVATE_RECIPIENT|OUTBOX_SECRET|SANDBOX_SECRET/)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('巡检连续失败按活跃委托计数，第三次起计入，暂停、取消、完成或恢复后排除', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-streaks-'))
  const db = openDatabase(home)
  try {
    const diagnostics = openDiagnostics(db)
    const insert = db.prepare(`INSERT INTO delegations(id,origin,state,terms,lastCheckOutcome,consecutiveReadFailures)
      VALUES (@id,@id,@state,'{"goal":"DELEGATION_SECRET"}','read_failed',@failures)`)
    for (const state of ['Active', 'Paused', 'Cancelled', 'Completed']) {
      for (const failures of [2, 3, 4]) insert.run({ id: state + failures, state, failures })
    }
    const result = diagnostics.overview()
    expect(result.security.readFailedStreaks).toBe(2)
    expect(result.secretsIncluded).toBe(false)
    expect(JSON.stringify(result)).not.toContain('DELEGATION_SECRET')
    db.exec("UPDATE delegations SET state='Paused' WHERE id='Active3'")
    expect(diagnostics.overview().security.readFailedStreaks).toBe(1)
    db.exec("UPDATE delegations SET lastCheckOutcome='failed' WHERE id='Active4'")
    expect(diagnostics.overview().security.readFailedStreaks).toBe(1)
    db.exec("UPDATE delegations SET consecutiveReadFailures=0,lastCheckOutcome='no_change' WHERE id='Active4'")
    expect(diagnostics.overview().security.readFailedStreaks).toBe(0)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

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
    expect(overview.secretsIncluded).toBe(false)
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
