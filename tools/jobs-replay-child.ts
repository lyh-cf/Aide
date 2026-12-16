import { openDatabase } from '../apps/server/src/database.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openObservations } from '../apps/server/src/modules/observations/index.js'
import { openJobs } from '../apps/server/src/modules/jobs/index.js'

const home = process.argv[2]!
const delegation = process.argv[3]!
const db = openDatabase(home)
try {
  const materials = openMaterials(db, home)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const jobs = openJobs(db, { materials, observations, notifications })
  jobs.evaluate(delegation)
} finally {
  db.close()
}
