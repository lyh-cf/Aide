import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'

const home = process.argv[2]!
const db = openDatabase(home)
const account = openAccount(home, db)
const tasks = openDelegations(db)
const resources = openResources(db, home, account.model.info)
const worker = openResearch(db, resources, account.model, tasks)
const stop = await worker.startup()
stop()
db.close()
