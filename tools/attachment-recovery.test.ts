import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'

const input = { name: '保留.png', type: 'image/png' as const, bytes: 4 }
async function* sample() {
  yield Buffer.from('keep')
}

for (const point of ['writing', 'publishing']) {
  test(`上传在${point === 'writing' ? '写入途中' : '改名后登记前'}退出，重开只回收未提交的附件`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-upload-recovery-'))
    const root = join(home, 'attachments')
    let db = openDatabase(home)
    try {
      const store = openAttachments(db, home)
      await store.save(input, sample(), () => true)
      const [saved] = store.list()
      db.close()
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'tools/attachment-crash-child.ts', home, point], {
        timeout: 12000,
        encoding: 'utf8',
      })
      expect(child.error).toBeUndefined()
      expect(child.signal, child.stderr).toBe('SIGKILL')
      const parts = () => readdirSync(home).filter((name) => name.endsWith('.part'))
      const extras = () => readdirSync(root).filter((name) => name !== saved!.id)
      const residue = point === 'writing' ? parts() : extras()
      expect(residue).toHaveLength(1)
      const bytes = point === 'writing' ? 1048576 : 2097152
      expect(statSync(join(point === 'writing' ? home : root, residue[0]!)).size).toBe(bytes)
      const unknown = randomUUID()
      writeFileSync(join(home, `${unknown}.part`), 'private')
      writeFileSync(join(root, unknown), 'private')
      db = openDatabase(home)
      for (let attempt = 0; attempt < 2; attempt++) {
        const reopened = openAttachments(db, home)
        expect(reopened.list()).toEqual([saved])
        expect(readFileSync(join(root, saved!.id), 'utf8')).toBe('keep')
        expect(parts()).toEqual([`${unknown}.part`])
        expect(extras()).toEqual([unknown])
      }
      expect(await openAttachments(db, home).save(input, sample(), () => true)).toMatchObject(input)
    } finally {
      if (db.open) db.close()
      rmSync(home, { recursive: true, force: true })
    }
  }, 20000)
}

test('残留路径不能清理时保留记录，已保存的原件仍能列出，下一次上传重试清理', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-upload-retry-'))
  const db = openDatabase(home)
  try {
    const store = openAttachments(db, home)
    await store.save(input, sample(), () => true)
    const saved = store.list()
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    expect(child.status).toBe(0)
    const id = randomUUID()
    const path = join(home, `${id}.part`)
    mkdirSync(path)
    db.prepare('INSERT INTO media_uploads(id,pid,bytes) VALUES(?,?,4)').run(id, child.pid)
    const reopened = openAttachments(db, home)
    expect(reopened.list()).toEqual(saved)
    expect(await reopened.save(input, sample(), () => true)).toMatchObject(input)
    expect(statSync(path).isDirectory()).toBe(true)
    rmSync(path, { recursive: true })
    writeFileSync(path, '剩余数据')
    expect(await reopened.save(input, sample(), () => true)).toMatchObject(input)
    expect(readdirSync(home)).not.toContain(`${id}.part`)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('重启复用同一个进程号时，未在当前进程开始的上传可以回收', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-upload-pid-'))
  const db = openDatabase(home)
  try {
    const id = randomUUID()
    writeFileSync(join(home, `${id}.part`), '旧上传')
    db.prepare('INSERT INTO media_uploads(id,pid,bytes) VALUES(?,?,4)').run(id, process.pid)
    const store = openAttachments(db, home)
    expect(readdirSync(home)).not.toContain(`${id}.part`)
    expect(await store.save(input, sample(), () => true)).toMatchObject(input)
    const [file] = store.list()
    db.prepare('INSERT INTO media_uploads(id,pid,bytes) VALUES(?,?,4)').run(file!.id, process.pid)
    expect(openAttachments(db, home).list()).toEqual([file])
    expect(readFileSync(join(home, 'attachments', file!.id), 'utf8')).toBe('keep')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('上传仍在进行时打开同一资料目录，不回收活跃上传', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-upload-live-'))
  const db = openDatabase(home)
  try {
    const store = openAttachments(db, home)
    async function* upload() {
      yield Buffer.from('ke')
      const backup = join(home, 'backup')
      const target = join(home, 'restored')
      expect(createBackup(db, home, backup).files).toEqual([])
      restoreBackup(backup, target)
      const restored = openDatabase(target)
      const other = openDatabase(home)
      try {
        expect(await openAttachments(restored, target).save(input, sample(), () => true)).toMatchObject(input)
        const second = openAttachments(other, home)
        expect(second.list()).toEqual([])
        expect(await second.save(input, sample(), () => true)).toMatchObject(input)
      } finally {
        restored.close()
        other.close()
      }
      yield Buffer.from('ep')
    }
    expect(await store.save(input, upload(), () => true)).toMatchObject(input)
    expect(store.list()).toHaveLength(1)
    expect(db.prepare('SELECT count(*) FROM media_uploads').pluck().get()).toBe(0)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('重开带主话题约束的 v2 库，保留媒体、交付关联、行号和 FTS，并允许已有话题收取完成消息', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-topic-recovery-'))
  let db = openDatabase(home)
  try {
    const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE name='turns'").pluck().get() as string
    db.exec(`PRAGMA foreign_keys=OFF;
      DROP TABLE turns;
      ${ddl.replace("kind!='task' OR state='done'", "kind!='task' OR (topic=1 AND state='done')")};
      PRAGMA foreign_keys=ON;`)
    const media = JSON.stringify([{ id: randomUUID(), name: 'check.csv', mime: 'text/csv', size: 20 }])
    const origin = randomUUID()
    db.exec(`CREATE TRIGGER turns_fts_insert AFTER INSERT ON turns BEGIN
      INSERT INTO turns_fts(rowid,turn_id,question,answer,bigrams) VALUES(NEW.rowid,NEW.id,NEW.question,'','');
    END;`)
    db.prepare("INSERT INTO turns(rowid,id,question,state,kind,files) VALUES(42,?,'forecast','done','task',?)").run(
      origin,
      media,
    )
    db.exec(`INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','样本',1,1);
      INSERT INTO delegations(id,origin,state,terms) VALUES('task','root','Active','{}');`)
    db.prepare(
      "INSERT INTO task_runs(id,delegation,turn,state,scheduledAt,created) VALUES('run','task',?,'succeeded',1,1)",
    ).run(origin)
    expect(() =>
      db.prepare("INSERT INTO turns(id,topic,kind,question,state) VALUES(?,2,'task','batch','done')").run(randomUUID()),
    ).toThrow(/CHECK/)
    db.close()
    db = openDatabase(home)
    expect(db.prepare('SELECT t.rowid,t.files FROM task_runs r JOIN turns t ON r.turn=t.id').get()).toEqual({
      rowid: 42,
      files: media,
    })
    expect(db.prepare("SELECT rowid FROM turns_fts WHERE turns_fts MATCH 'forecast'").pluck().get()).toBe(42)
    const delivery = db.prepare("INSERT INTO turns(id,topic,kind,question,state) VALUES(?,?,'task','batch','done')")
    delivery.run(randomUUID(), 2)
    expect(() => delivery.run(randomUUID(), 3)).toThrow(/FOREIGN KEY/)
    expect(db.prepare("SELECT count(*) FROM turns_fts WHERE turns_fts MATCH 'batch'").pluck().get()).toBe(1)
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
