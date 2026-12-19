import { fetchPublicSource } from '../../apps/server/dist/modules/observations/index.js'

const sizeMiB = Number(process.argv[2])
if (![8, 100].includes(sizeMiB)) throw Error('请选择 8 或 100 MiB 样本')
const size = sizeMiB * 1024 * 1024
const block = 64 * 1024
const prefix = Buffer.from('[{"id":1,"tag_name":"v1","padding":"')
const suffix = Buffer.from('"}]')
let bytes = 0
let cancelled = false
const response = new Response(new ReadableStream({
  pull(controller) {
    const chunk = Buffer.alloc(block, 97)
    if (bytes === 0) prefix.copy(chunk)
    bytes += block
    if (bytes === size) suffix.copy(chunk, block - suffix.length)
    controller.enqueue(chunk)
    if (bytes === size) controller.close()
  },
  cancel() { cancelled = true },
}, { highWaterMark: 0 }))

globalThis.fetch = async () => response
const priorMaxKiB = process.resourceUsage().maxRSS
const result = await fetchPublicSource({
  id: 'sample', kind: 'releases', label: '合成发布', url: 'https://sample.example/releases', config: {},
}, { lookup: async () => [{ address: '93.184.216.34', family: 4 }] })
const maxKiB = process.resourceUsage().maxRSS
if (result.state === 'complete') {
  if (bytes !== size || cancelled || result.items.length !== 1 || result.items[0].title !== 'v1')
    throw Error('未读完合法样本')
} else if (sizeMiB !== 100 || result.state !== 'failed' || !result.error?.includes('超过 8 MiB') ||
           !cancelled || bytes !== 8 * 1024 * 1024 + block) {
  throw Error('超限后未按预期中止')
}
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, sizeMiB, block,
  bytes, cancelled, state: result.state, priorMaxKiB, maxKiB,
}))
