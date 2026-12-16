import { homedir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../apps/server/src/database.js'
import { createBackup } from '../apps/server/src/modules/backup/index.js'

const home = process.env.AIDE_HOME ?? join(homedir(), '.aide')
const target = process.argv[2]
if (!target) throw Error('用法：npm run backup -- <目标目录>')
const db = openDatabase(home)
try {
  console.log(JSON.stringify(createBackup(db, home, target), null, 2))
} finally {
  db.close()
}
