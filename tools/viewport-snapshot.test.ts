import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'
import { performAction, type BrowserActionInput } from '../apps/server/src/modules/browser/actions.js'
import { extractPageSnapshot } from '../apps/server/src/modules/browser/snapshot.js'

test('scroll 按像素滚动并回传动作后的视口，默认、取整、上下界与方向一致', async () => {
  let y = 0
  const page = {
    url: () => 'https://page.invalid/',
    mouse: { wheel: async (_x: number, delta: number) => { y += delta } },
    waitForTimeout: async () => {},
  }
  const tab = { page, snapshot: () => snapshot(y) } as unknown as Parameters<typeof performAction>[0]
  const scroll = async (expected: number, input: Partial<BrowserActionInput>) => {
    const result = await performAction(tab, { action: 'scroll', ...input }, async url => new URL(url), 1000)
    expect(y).toBe(expected)
    expect('snap' in result && result.snap.formatted).toContain('scrollY=' + expected)
  }
  for (let n = 1; n <= 6; n++) await scroll(n * 1400, { amount: 1399.8 })
  await scroll(3400, { direction: 'up', amount: 6000 })
  await scroll(3500, { amount: 1 })
  await scroll(4140, {})
})

// Execute the page script against deterministic layout boxes. No browser or server.
function snapshot(scrollY: number) {
  const rows = (tagName: string, label: string) => Array.from({ length: 120 }, (_, index) => ({
    nodeType: 1, tagName, textContent: label + index,
    hasAttribute: () => false, getAttribute: () => null, closest: () => null, matches: () => false,
    getBoundingClientRect() {
      const top = index * 100 - scrollY
      return { top, bottom: top + 40, width: 250, height: 40, left: 0, right: 250 }
    },
  }))
  const page = {
    evaluate: (script: string) => runInNewContext(script, {
      innerHeight: 800, innerWidth: 1280,
      window: { scrollY, innerHeight: 800, innerWidth: 1280, getComputedStyle: () => ({ opacity: 1 }) },
      location: { href: 'https://page.invalid/' },
      document: {
        documentElement: { scrollHeight: 12_000 },
        querySelectorAll(selector: string) {
          if (selector.startsWith('h1,')) return rows('H2', '标题')
          if (selector.startsWith('main article,')) return rows('P', '段落')
          if (selector.startsWith('a[href], button')) return rows('BUTTON', '按钮')
          return []
        },
      },
    }),
  }
  return extractPageSnapshot(page as unknown as Parameters<typeof extractPageSnapshot>[0])
}

test('120 段长页在滚动后优先呈现视口、邻段和相应控件，底部按距离补足正文', async () => {
  for (const y of [8400, 0, 1400, 2800, 4200, 5600, 7000, 11200]) {
    const page = await snapshot(y)
    expect(page.textBlocks).toHaveLength(45)
    expect(page.headings).toHaveLength(24)
    expect(page.refs).toHaveLength(100)
    const first = y / 100
    expect(page.textBlocks[0]).toBe('段落' + first)
    expect(page.headings[0]).toBe('标题' + first)
    expect(page.refs[0]).toMatchObject({ ref: 'e1', label: '按钮' + first })
    if (first) expect(page.textBlocks.slice(0, 15)).toContain('段落' + (first - 1))
    if (first >= 84) expect(page.textBlocks).not.toContain('段落0')
    expect(page.formatted).toContain(`滚动位置：y=${y} / max=11200`)
    expect(page.formatted).toContain(`scrollY=${y}`)
    expect(page.formatted).toContain('viewportHeight=800')
    expect(page.formatted).toContain('scrollHeight=12000')
  }
  const end = await snapshot(11200)
  expect(end.textBlocks).toContain('段落119')
  expect(end.textBlocks.at(-1)).toBe('段落75')
})
