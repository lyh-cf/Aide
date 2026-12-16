import Database from 'better-sqlite3'
import {drizzle} from 'drizzle-orm/better-sqlite3'
import {integer, sqliteTable, text} from 'drizzle-orm/sqlite-core'
import {eq,and} from 'drizzle-orm'

const runs = sqliteTable('runs',{id:integer().primaryKey(),state:text().notNull(),owner:text()})
const results = sqliteTable('results',{id:integer().primaryKey().references(()=>runs.id),result:text().notNull()})
export type Mode = 'sql'|'drizzle'

export function seedV1(path:string) {
  const db = new Database(path)
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE runs(id INTEGER PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE results(id INTEGER PRIMARY KEY REFERENCES runs(id), result TEXT NOT NULL);
    INSERT INTO runs VALUES(1,'done'),(2,'pending');
    INSERT INTO results VALUES(1,'历史');
    PRAGMA user_version=1;
  `)
  db.close()
}

export function openStore(path:string,mode:Mode) {
  const db = new Database(path,{fileMustExist:true})
  db.pragma('foreign_keys = ON')
  const orm = drizzle(db)
  const transaction = <T>(fn:()=>T) => mode==='sql'
    ? db.transaction(fn).immediate()
    : orm.transaction(fn,{behavior:'immediate'})
  const version = () => db.pragma('user_version',{simple:true})
  transaction(()=>{
    if (version()===1) db.exec(`
      ALTER TABLE runs ADD COLUMN owner TEXT;
      CREATE INDEX pending ON runs(state,id);
      PRAGMA user_version=2;
    `)
    if(version()!==2) throw Error('未知数据库版本')
  })
  const record = (id:number,result:string) => mode==='sql'
    ? db.prepare('INSERT INTO results VALUES(?,?)').run(id,result)
    : orm.insert(results).values({id,result}).run()
  return {
    close:()=>{db.close()},
    record,
    finish:(id:number,owner:string,result:string,afterWrite?:()=>void)=>transaction(()=>{
      const update=mode==='sql'
        ? db.prepare("UPDATE runs SET state='done' WHERE id=? AND state='running' AND owner=?").run(id,owner)
        : orm.update(runs).set({state:'done'})
            .where(and(eq(runs.id,id),eq(runs.state,'running'),eq(runs.owner,owner))).run()
      if(update.changes!==1) return false
      record(id,result)
      afterWrite?.()
      return true
    }),
    claim:(id:number,owner:string)=>transaction(()=>{
      const update=mode==='sql'
        ? db.prepare("UPDATE runs SET owner=?,state='running' WHERE id=? AND state='pending'").run(owner,id)
        : orm.update(runs).set({owner,state:'running'})
            .where(and(eq(runs.id,id),eq(runs.state,'pending'))).run()
      return update.changes===1
    }),
    inspect:()=>({
      version:version(),foreignKeys:db.pragma('foreign_keys',{simple:true})===1,
      pendingIndex:!!db.prepare("SELECT 1 FROM pragma_index_list('runs') WHERE name='pending'").get()
    }),
    read:(id:number)=>mode==='sql'
      ? db.prepare('SELECT runs.*,result FROM runs LEFT JOIN results USING(id) WHERE id=?').get(id)
      : orm.select({...{id:runs.id,state:runs.state,owner:runs.owner},result:results.result})
          .from(runs).leftJoin(results,eq(runs.id,results.id)).where(eq(runs.id,id)).get()
  }
}
