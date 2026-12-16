import { test, expect } from 'vitest'
import { coverage } from './coverage.js'

test('静态招聘页面没有正文时不能报告零岗位，结构化来源明确返回零条才算空', () => {
  expect(
    coverage('jobs', [
      { status: 200, body: '<body><div id="app"></div></body>' },
    ]),
  ).toEqual({ state: 'unknown', ids: [] })
  expect(
    coverage('jobs', [{ status: 200, body: { jobs: [], meta: { total: 0 } } }]),
  ).toEqual({ state: 'empty', ids: [] })
})

import { samples } from './samples.js'
test('GitHub 第二页失效仍保留第一页，不误报完整覆盖', () => {
  expect(
    coverage('github', [samples.github[0]!, { status: 503, body: null }]),
  ).toEqual({ state: 'partial', ids: ['475968903', '474905692'] })
})

test('RSS 按 guid 标识，只承诺本窗口，岗位按 ID 区分同名条目', () => {
  const feed = coverage('rss', samples.rss)
  expect(feed.state).toBe('window')
  expect(feed.ids[0]).toBe('https://news.ycombinator.com/item?id=50915069')
  expect(coverage('jobs', samples.stripe)).toEqual({
    state: 'partial',
    ids: ['8138044', '8332467', '8274927'],
  })
})
