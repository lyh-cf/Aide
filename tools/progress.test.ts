import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase, readProgressSnapshot, type ProgressSnapshot } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openPairing } from '../apps/server/src/modules/channels/pairing.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { progressRoutes } from '../apps/server/src/routes/progress.js'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-progress-'))
  const db = openDatabase(home)
  onTestFinished(() => {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, db }
}

test('领域进度与业务写入原子提交，通知、聊天等七个领域互不唤醒', () => {
  const { home, db } = fixture()
  const snapshot = () => readProgressSnapshot(db)
  function changes(domain: Exclude<keyof ProgressSnapshot, 'version'>, ...statements: string[]) {
    for (const sql of statements) {
      const before = snapshot()
      db.exec(sql)
      expect(snapshot(), sql).toEqual({
        ...before, version: before.version + 1, [domain]: before[domain] + 1,
      })
    }
  }
  expect(snapshot()).toEqual({
    version: 0, chat: 0, delegations: 0, artifacts: 0, memories: 0, notifications: 0, channels: 0, browser: 0,
  })
  changes('chat',
    "UPDATE chat_topics SET title='话题' WHERE id=1",
    "INSERT INTO turns(id,question,state) VALUES('turn','问题','writing')",
    "UPDATE turns SET artifacts='[{}]'",
    "INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,created,updated) VALUES('c',1,'turn','pending','[]',1,1)",
  )
  const writing = snapshot()
  db.exec(`INSERT INTO turn_output(turn_id) VALUES('turn');
    UPDATE turn_output SET draft_json='{}',seq=1;
    UPDATE turns SET answer='增量'`)
  expect(snapshot()).toEqual(writing)
  changes('chat', "UPDATE turn_output SET progress_json='[{}]'", 'UPDATE turn_output SET generation=1',
    "UPDATE turns SET state='done'", "DELETE FROM turn_clarifications")
  changes('delegations',
    "INSERT INTO delegations(id,origin,state,terms) VALUES('d','o','Active','{}')",
    "INSERT INTO delegation_revisions(delegation,revision,terms,created) VALUES('d',1,'{}',1)",
    "INSERT INTO schedules(delegation,revision,status,plan) VALUES('d',1,'active','{}')",
    "INSERT INTO timers(id,topic,title,prompt,fire_at,tainted,memory_disabled,created_at) VALUES('t',1,'提醒','记录',2,0,0,1)",
    "INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES('r','d',1,'queued',1)",
  )
  changes('notifications',
    "UPDATE notification_preferences SET digestMinutes=5",
    "INSERT INTO outbox(id,delegation_id,timer_id,topic,kind,title,text,delivery_id,created_at,deliver_at,updated_at,surface,recipient_id) VALUES('n','d',NULL,1,'alert','提示','摘要','n',1,1,1,'web','web')",
    "INSERT INTO inbox_notifications(id,delegation,timer_id,topic,kind,title,body,dedupeKey,created) VALUES('n',NULL,'t',1,'alert','提示','摘要','n',1)",
    'UPDATE inbox_notifications SET readAt=2', 'DELETE FROM inbox_notifications',
  )
  changes('artifacts',
    "INSERT INTO attachments(id,name,type,bytes,digest,created) VALUES('f','文档','text/plain',1,'hash',1)",
    "INSERT INTO artifacts(id,kind,title,currentVersion,createdAt,updatedAt) VALUES('a','markdown','标题',1,1,1)",
    "INSERT INTO artifact_versions(id,artifactId,version,mimeType,size,digest,createdAt) VALUES('v','a',1,'text/plain',1,'hash',1)",
    "INSERT INTO artifact_followups(id,artifactId,version,question,answer,createdAt) VALUES('p','a',1,'问','答',1)",
  )
  changes('memories', `INSERT INTO memories(id,scope,text,quote,source,validFrom,created,tier,origin)
    VALUES('m','global','偏好','','user',1,1,'core','owner')`)
  changes('browser', "UPDATE browser_sites SET cookieCount=1 WHERE siteKey='github'")
  changes('channels',
    "INSERT INTO channel_cursors VALUES('telegram','1',0)",
    `INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES('i','telegram','m','s','s','{}',1,'human','telegram:m',0,'telegram:m',1)`,
    "INSERT INTO outbox(id,surface,recipient_id,text,state,deliver_at,created_at,updated_at,kind,delivery_id) VALUES('o','feishu','s','答','pending',1,1,1,'system','o')",
    "UPDATE outbox SET state='sending',claim_token='crash' WHERE surface!='web'",
  )
  const pairing = openPairing(db, home, Date.now, () => {})
  const before = snapshot()
  pairing.bumpProgress()
  expect(snapshot()).toEqual({ ...before, version: before.version + 1, channels: before.channels + 1 })
  pairing.rotatePairingCode()
  const after = snapshot()
  expect(after.channels).toBeGreaterThan(before.channels + 1)
  expect(after).toEqual({ ...before, channels: after.channels, version: before.version + after.channels - before.channels })
  expect(() => db.transaction(() => {
    db.exec('DELETE FROM memories')
    expect(snapshot().memories).toBe(after.memories + 1)
    throw Error('回滚')
  })()).toThrow('回滚')
  expect(snapshot()).toEqual(after)
  expect(db.prepare('SELECT version FROM progress').pluck().get()).toBe(after.version)
})

test('投影进度跟随交付反馈、委托置顶和 IM 等待恢复，跳过计数、回执与无关更新', () => {
  const { db, home } = fixture()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { home })
  const origin = randomUUID()
  const task = randomUUID()
  const interrupted = randomUUID()
  db.exec(`INSERT INTO turns(id,kind,question,state) VALUES
    ('${origin}','chat','委托','done'), ('${task}','task','交付','done'), ('${interrupted}','chat','手机','interrupted')`)
  function change(sql: string, domain: 'delegations' | 'channels', affectsChat = true) {
    const before = readProgressSnapshot(db)
    db.exec(sql)
    expect(readProgressSnapshot(db), sql).toEqual({
      ...before, version: before.version + 1, [domain]: before[domain] + 1, chat: before.chat + Number(affectsChat),
    })
  }
  change(`INSERT INTO delegations(id,origin,state,terms) VALUES('d','${origin}','Active','{}')`, 'delegations')
  db.exec(`INSERT INTO delegation_revisions(delegation,revision,terms,created) VALUES('d',1,'{}',1);
    INSERT INTO schedules(delegation,revision,status,plan) VALUES('d',1,'active','{}')`)
  change(`INSERT INTO task_runs(id,delegation,scheduledAt,state,turn,created)
    VALUES('r','d',1,'succeeded','${task}',1)`, 'delegations')
  change("UPDATE task_runs SET rating='useful',note='好'", 'delegations')
  expect(chat.get(task)?.delivery?.feedback).toEqual({ rating: 'useful', note: '好' })
  change("UPDATE schedules SET status='expired'", 'delegations')
  expect(chat.get(task)?.delivery).toBeNull()
  change("UPDATE schedules SET status='active'", 'delegations')
  change("UPDATE delegations SET state='Completed'", 'delegations')
  expect(chat.get(task)?.delivery).toBeNull()
  change("UPDATE delegations SET state='Active'", 'delegations')
  change('UPDATE task_runs SET calls=3', 'delegations', false)
  change('UPDATE delegations SET lastCheckAt=2', 'delegations', false)
  change('UPDATE schedules SET nextRun=2', 'delegations', false)
  change('DELETE FROM task_runs', 'delegations')
  expect(chat.get(task)?.delivery).toBeNull()

  change(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,created_at,turn_id,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES('i','telegram','m','s','s','{}',1,'${interrupted}','human','telegram:m',0,'telegram:m',1)`, 'channels')
  expect(chat.get(interrupted)?.pendingRecovery).toBe(true)
  change("UPDATE event_inbox SET receipts_json='[1]',attempts=1", 'channels', false)
  change("UPDATE event_inbox SET state='failed'", 'channels')
  expect(chat.get(interrupted)?.pendingRecovery).toBeFalsy()
  change("UPDATE event_inbox SET state='claimed'", 'channels')
  change("UPDATE event_inbox SET state='pending'", 'channels', false)
  change("UPDATE event_inbox SET reply_json='{}'", 'channels')
  expect(chat.get(interrupted)?.pendingRecovery).toBeFalsy()
  change('UPDATE event_inbox SET reply_json=NULL', 'channels')
  change('UPDATE event_inbox SET turn_generation=1', 'channels')
  change('UPDATE event_inbox SET turn_generation=0', 'channels')
  change('UPDATE event_inbox SET turn_id=NULL', 'channels')
  expect(chat.get(interrupted)?.pendingRecovery).toBeFalsy()
})

test('删除委托最后一份产物使委托链接失效，独立产物不唤醒委托', () => {
  const { db } = fixture()
  db.exec(`INSERT INTO delegations(id,origin,state,terms) VALUES('d','o','Active','{}');
    INSERT INTO artifacts(id,kind,title,currentVersion,delegationId,createdAt,updatedAt)
      VALUES('linked','markdown','委托',1,'d',1,1), ('other','markdown','独立',1,NULL,2,2);
    INSERT INTO artifact_versions(id,artifactId,version,mimeType,size,digest,createdAt)
      VALUES('v','linked',1,'text/plain',1,'hash',1)`)
  const before = readProgressSnapshot(db)
  db.exec("DELETE FROM artifacts WHERE id='other'")
  expect(readProgressSnapshot(db).delegations).toBe(before.delegations)
  db.exec("DELETE FROM artifacts WHERE id='linked'")
  expect(readProgressSnapshot(db)).toMatchObject({ delegations: before.delegations + 1, chat: before.chat })
})

test('完整 v3 库保留全局版本与领域计数，重开不重置或重复推进', () => {
  const { home, db } = fixture()
  db.exec('UPDATE progress SET version=41')
  db.close()
  const upgraded = openDatabase(home)
  try {
    upgraded.exec("INSERT INTO turns(id,question,state) VALUES('id','问题','done')")
    expect(readProgressSnapshot(upgraded)).toMatchObject({ version: 42, chat: 1, notifications: 0 })
  } finally {
    upgraded.close()
  }
  const reopened = openDatabase(home)
  try {
    expect(readProgressSnapshot(reopened)).toMatchObject({ version: 42, chat: 1 })
    reopened.exec("UPDATE notification_preferences SET digestMinutes=3")
    expect(readProgressSnapshot(reopened)).toMatchObject({ version: 43, chat: 1, notifications: 1 })
  } finally {
    reopened.close()
  }
})

test('SSE 首帧传 JSON，相同值不重复发送，变更后仅发送新快照', async () => {
  const { db } = fixture()
  const first = readProgressSnapshot(db)
  let reads = 0
  const route = progressRoutes(() => {
    if (++reads === 3) db.exec('UPDATE notification_preferences SET digestMinutes=2')
    return readProgressSnapshot(db)
  }, token => token === 'test' && reads < 3)
  const response = await route.request('/', { headers: { cookie: 'aide=test' } })
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const frames = (await response.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice('data: '.length)))
  expect(frames).toEqual([first, { ...first, version: 1, notifications: 1 }])
})

test('SSE 兼容仍提供数值的调用方', async () => {
  let valid = true
  const response = await progressRoutes(() => { valid = false; return 7 }, () => valid).request('/')
  expect(await response.text()).toBe('data: 7\n\n')
})

test('相同领域快照在 15 秒后保活，期间不重复写入事件流', async () => {
  const { db } = fixture()
  vi.useFakeTimers()
  try {
    const start = Date.now()
    const route = progressRoutes(() => readProgressSnapshot(db), () => Date.now() - start <= 15_000)
    const response = await route.request('/')
    const text = response.text()
    await vi.advanceTimersByTimeAsync(15_300)
    const frame = 'data: ' + JSON.stringify(readProgressSnapshot(db)) + '\n\n'
    expect(await text).toBe(frame.repeat(2))
  } finally {
    vi.useRealTimers()
  }
})
