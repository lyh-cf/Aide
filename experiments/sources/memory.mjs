import { fetchPublicPage } from '../../apps/server/dist/modules/search/index.js'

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
}, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } })

globalThis.fetch = async () => response
const priorMaxKiB = process.resourceUsage().maxRSS
const result = await fetchPublicPage('https://sample.example/releases', {
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
})
const maxKiB = process.resourceUsage().maxRSS
const cap = 2 * 1024 * 1024
if (!result.truncated || result.body.length !== cap || !cancelled || bytes !== cap + block)
  throw Error('公开网页超限后未按预期中止')
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, sizeMiB, block,
  bytes, cancelled, truncated: result.truncated, priorMaxKiB, maxKiB,
}))
