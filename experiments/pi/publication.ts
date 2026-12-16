import Database from 'better-sqlite3'
import { join } from 'node:path'
export function openPublication(dir: string) {
  const db = new Database(join(dir, 'business.db'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS run(id INTEGER PRIMARY KEY,epoch INTEGER,spent INTEGER,progress INTEGER,baseline INTEGER,state TEXT);
    INSERT OR IGNORE INTO run VALUES(1,0,0,0,0,'running');
    CREATE TABLE IF NOT EXISTS version(run INTEGER PRIMARY KEY, report TEXT, accepted INTEGER);
    CREATE TABLE IF NOT EXISTS notification(run INTEGER PRIMARY KEY REFERENCES version(run))
  `)
  return {
    close: () => {
      db.close()
    },
    claim: (expected: number) =>
      db
        .prepare(
          "UPDATE run SET epoch=epoch+1 WHERE epoch=? AND state='running'",
        )
        .run(expected).changes
        ? expected + 1
        : null,
    advance: (epoch: number, cost: number) =>
      db
        .prepare(
          "UPDATE run SET progress=progress+1,spent=spent+? WHERE epoch=? AND state='running'",
        )
        .run(cost, epoch).changes === 1,
    publish: db.transaction((epoch: number, report: string) => {
      if (
        !db
          .prepare(
            "UPDATE run SET baseline=epoch,state='done' WHERE epoch=? AND state='running'",
          )
          .run(epoch).changes
      )
        return false
      db.prepare('INSERT INTO version VALUES(1,?,1)').run(report)
      db.exec('INSERT INTO notification VALUES(1)')
      return true
    }).immediate,
    status: () =>
      db
        .prepare(
          `SELECT spent,progress,baseline,state,report,accepted,
      (SELECT count(*) FROM version) versions,(SELECT count(*) FROM notification) notifications
      FROM run LEFT JOIN version ON run.id=version.run`,
        )
        .get(),
  }
}
