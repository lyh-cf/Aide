import { openDatabase } from '../apps/server/src/database.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'

const [home, point] = process.argv.slice(2)
if (!home || !['writing', 'publishing'].includes(point ?? '')) throw Error('需要隔离目录和中断位置')
const db = openDatabase(home)
const store = openAttachments(db, home)
const stop = () => process.kill(process.pid, 'SIGKILL')
if (point === 'publishing') {
  db.function('stop_upload', stop)
  db.exec('CREATE TEMP TRIGGER stop_upload BEFORE INSERT ON attachments BEGIN SELECT stop_upload(); END')
}
async function* chunks() {
  yield Buffer.alloc(1024 * 1024, 1)
  if (point === 'writing') stop()
  yield Buffer.alloc(1024 * 1024, 2)
}
await store.save({ name: '样本.mp4', type: 'video/mp4', bytes: 2 * 1024 * 1024 }, chunks(), () => true)
throw Error('未触发指定中断')
