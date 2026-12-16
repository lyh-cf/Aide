import { restoreBackup } from '../apps/server/src/modules/backup/index.js'

const [source, target] = process.argv.slice(2)
if (!source || !target) throw Error('用法：npm run restore -- <备份目录> <新数据目录>')
console.log(JSON.stringify(restoreBackup(source, target), null, 2))
