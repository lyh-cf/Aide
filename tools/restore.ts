import { restoreBackup } from '../apps/server/src/modules/backup/index.js'

try {
  const [source, target] = process.argv.slice(2)
  if (!source || !target) throw Error('用法：npm run restore -- <备份目录> <新数据目录>')
  const summary = restoreBackup(source, target)
  console.log(JSON.stringify({ status: '恢复成功', ...summary }, null, 2))
} catch (error) {
  console.error('恢复失败：' + (error instanceof Error ? error.message : '未知错误'))
  process.exitCode = 1
}
