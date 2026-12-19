import { afterEach, expect, test, vi } from 'vitest'
import { fetchPublicSource } from '../apps/server/src/modules/observations/index.js'

const url = 'https://93.184.216.34/list'
const job = { id: 'abc', text: '开发工程师', categories: { location: '上海' } }
const release = { id: 1, tag_name: 'v1' }
const entry = { id: 1, title: '公开岗位' }

afterEach(() => vi.unstubAllGlobals())

async function read(kind: 'jobs' | 'releases', data: unknown, init: ResponseInit = {}) {
  const get = vi.fn(async () => new Response(JSON.stringify(data), init))
  vi.stubGlobal('fetch', get)
  const result = await fetchPublicSource({ kind, url, id: 'sample', label: '合成来源', config: {} })
  expect(get).toHaveBeenCalledTimes(1)
  return result
}

const limit = 8 * 1024 * 1024
const source = { kind: 'releases' as const, url, id: 'size', label: '合成发布', config: {} }

test('来源按流计量，恰好 8 MiB 跨块汉字可用，超出一字节就取消且不再拉取', async () => {
  const json = Buffer.from(JSON.stringify([{ id: 1, tag_name: '发布' }]))
  const body = Buffer.concat([json, Buffer.alloc(limit - json.length, 32)])
  const split = json.indexOf('布') + 1
  let pulls = 0
  let cancelled = false
  const get = vi.fn()
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(c) {
        c.enqueue(body.subarray(0, split))
        c.enqueue(body.subarray(split))
        c.close()
      },
    })))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      pull(c) {
        if (++pulls > 2) throw Error('不应再读第三块')
        c.enqueue(pulls === 1 ? body : Buffer.from(' '))
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }), { headers: { 'content-length': '1' } }))
  vi.stubGlobal('fetch', get)
  expect(await fetchPublicSource(source)).toMatchObject({ state: 'complete', items: [{ title: '发布' }] })
  expect(await fetchPublicSource(source)).toMatchObject({ state: 'failed', error: expect.stringContaining('超过 8 MiB') })
  expect({ pulls, cancelled }).toEqual({ pulls: 2, cancelled: true })
})

test('来源返回 HTTP 错误时释放未读正文，格式错误保持未知', async () => {
  let cancelled = false
  const get = vi.fn()
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 503 }))
    .mockResolvedValueOnce(new Response('[{'))
  vi.stubGlobal('fetch', get)
  expect(await fetchPublicSource(source)).toEqual({ state: 'failed', error: '来源返回 HTTP 503' })
  expect(cancelled).toBe(true)
  expect((await fetchPublicSource(source)).state).toBe('unknown')
})

test('来源正文断流不接受已经读到的合法前缀，也不展示底层错误详情', async () => {
  let first = true
  vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
    pull(c) {
      if (first) c.enqueue(Buffer.from('[]'))
      else c.error(Error('合成内部错误详情'))
      first = false
    },
  }, { highWaterMark: 0 })))
  expect(await fetchPublicSource(source)).toEqual({ state: 'failed', error: '来源响应未读完，本次未更新观察基准' })
})

test('每种列表最多接受 5000 条原始记录，重复和坏条目也计入', async () => {
  const rows = Array.from({ length: 5000 }, (_, id) => ({ id, tag_name: `v${id}` }))
  const result = await read('releases', rows)
  expect(result.state).toBe('complete')
  expect(result.items).toHaveLength(5000)
  const failure = { state: 'failed', error: expect.stringContaining('超过 5000 条') }
  expect(await read('releases', [...rows, null])).toMatchObject(failure)
  expect(await read('jobs', Array(5001).fill(job))).toMatchObject(failure)
  expect(await read('jobs', { jobs: Array(5001).fill(entry) })).toMatchObject(failure)
})

test('分页信号对发布和两种岗位结构都生效，其他链接不影响完整列表', async () => {
  for (const link of ['</next>; rel="next"', '</prev>; rel=prev', '</first>; REL="first", </last>; rel="last"']) {
    const headers = { link }
    expect(await read('releases', [release], { headers })).toMatchObject({ state: 'partial', items: [{ id: '1' }] })
    expect((await read('jobs', [job], { headers })).state).toBe('partial')
    expect((await read('jobs', { jobs: [entry], meta: { total: 1 } }, { headers })).state).toBe('partial')
  }
  expect((await read('releases', [release], { status: 206 })).state).toBe('partial')
  expect((await read('releases', [], { headers: { link: '</x>; rel="help"' } })).state).toBe('complete')
  expect((await read('jobs', [])).state).toBe('complete')
  expect((await read('jobs', { jobs: [], meta: { total: 0 } })).state).toBe('complete')
})

test('三种结构跳过无法核实的条目，不把全部损坏的响应当作空列表', async () => {
  for (const bad of [null, { id: 9 }, { id: 9, tag_name: ' ' }, { id: 9, tag_name: 'v9', published_at: '未知日期' }]) {
    expect(await read('releases', [release, bad])).toMatchObject({ state: 'partial', items: [{ id: '1' }] })
    expect((await read('releases', [bad])).state).toBe('unknown')
  }
  for (const bad of [null, { id: null, title: '编号为空' }, { id: {}, title: '编号不明' }, { id: 3, title: '长'.repeat(1001) }]) {
    expect(await read('jobs', [job, bad])).toMatchObject({ state: 'partial', items: [{ id: 'abc', city: '上海' }] })
    expect(await read('jobs', { jobs: [entry, bad] })).toMatchObject({ state: 'partial', items: [{ id: '1' }] })
    expect((await read('jobs', [bad])).state).toBe('unknown')
    expect((await read('jobs', { jobs: [bad] })).state).toBe('unknown')
  }
})

test('总数与唯一有效编号数比对，冲突编号不覆盖可信内容', async () => {
  for (const total of [2, 0, -1, '未知', null]) {
    expect((await read('jobs', { jobs: [entry, entry], meta: { total } })).state).toBe('partial')
  }
  expect(await read('jobs', { jobs: [entry, entry], meta: { total: 1 } })).toMatchObject({ state: 'complete', items: [{ id: '1' }] })
  const conflict = await read('releases', [release, { id: 1, tag_name: 'v2' }, { id: 2, tag_name: 'v3' }])
  expect(conflict).toMatchObject({ state: 'partial', items: [{ id: '2' }] })
})
