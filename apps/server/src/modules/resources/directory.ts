import { constants } from 'node:fs'
import { realpath, open, lstat, opendir } from 'node:fs/promises'
import { join, sep } from 'node:path'

export type SourceFile = { name: string; text: string }
const allowed =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|py|rs|go|java|kt|c|cpp|h|rb|toml|yaml|yml|lock)$/i
export async function snapshot(directory: string, home: string) {
  const configured = process.env.AIDE_SOURCE_ROOT
  if (
    !configured ||
    directory
      .split('/')
      .some((s) => !s || s.startsWith('.') || s.includes('\\'))
  )
    throw Error('无效目录')
  const root = await realpath(configured)
  const path = join(root, directory)
  const privateDir = await realpath(home)
  if (
    root === sep ||
    (await realpath(path)) !== path ||
    path === privateDir ||
    path.startsWith(privateDir + sep) ||
    privateDir.startsWith(path + sep)
  )
    throw Error('目录越界')
  const files: SourceFile[] = []
  let bytes = 0,
    entries = 0
  async function walk(folder: string) {
    if ((await realpath(folder)) !== folder) throw Error('目录已变化')
    const items = []
    for await (const item of await opendir(folder)) {
      if (++entries > 10000) throw Error('目录过大')
      items.push(item)
    }
    // 同级有 src 时 dist 是构建产物；已发布的包往往只有 dist，此时它就是要读的代码
    const hasSource = items.some((item) => item.isDirectory() && item.name === 'src')
    for (const item of items) {
      if (
        item.name.startsWith('.') ||
        ['node_modules', 'vendor'].includes(item.name) ||
        (item.name === 'dist' && hasSource)
      )
        continue
      const file = join(folder, item.name)
      if (item.isDirectory()) {
        await walk(file)
        continue
      }
      if (
        !item.isFile() ||
        !allowed.test(file) ||
        /^(?:credentials|secrets?)[.]/i.test(item.name)
      )
        continue
      const before = await lstat(file)
      if (
        before.nlink !== 1 ||
        !before.isFile() ||
        before.size > 524288 ||
        (await realpath(file)) !== file
      )
        continue
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const stat = await handle.stat()
        if (
          !stat.isFile() ||
          stat.dev !== before.dev ||
          stat.ino !== before.ino ||
          stat.nlink !== 1 ||
          (await realpath(file)) !== file
        )
          throw Error('文件已变化')
        bytes += stat.size
        if (bytes > 16777216 || files.length >= 2000) throw Error('快照过大')
        const buffer = Buffer.alloc(stat.size)
        const { bytesRead } = await handle.read(buffer)
        if (bytesRead !== stat.size || buffer.includes(0)) continue
        const text = new TextDecoder('utf8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(buffer)
        files.push({ name: file.slice(path.length + 1), text })
      } finally {
        await handle.close()
      }
    }
  }
  await walk(path)
  return files
}
