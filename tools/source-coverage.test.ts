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
