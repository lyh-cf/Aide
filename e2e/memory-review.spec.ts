import { test, expect, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { start, setup } from './fixture.js'

const DAY = 86_400_000
const shown = (ms: number) =>
  new Date(ms).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })

// 卡片要等记忆列表读回后才能判断显不显示，断言“不显示”前先等这次请求
const memoriesLoaded = (page: Page) =>
  page.waitForResponse((r) => r.url().endsWith('/api/private/memories/all'))

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(1)
}

type Seed = { text: string; reviewDays?: number; recorded: number; reviewAt?: number }

/** 通过接口写入长期记忆，再把记下日期和复查时间改到过去，模拟过了一段时间。 */
async function seed(page: Page, server: { address: string; dir: string }, items: Seed[]) {
  for (const item of items) {
    const response = await page.request.post(server.address + '/api/private/memories/consider', {
      headers: { origin: server.address },
      data: { text: item.text, quote: item.text, source: 'user', scope: 'global', ...(item.reviewDays ? { reviewDays: item.reviewDays } : {}) },
    })
    expect((await response.json()).status).toBe('stored')
  }
  const db = new Database(join(server.dir, 'aide.sqlite'))
  try {
    for (const item of items)
      db.prepare('UPDATE memories SET validFrom=?,created=?,reviewAt=COALESCE(?,reviewAt) WHERE text=?').run(
        item.recorded,
        item.recorded,
        item.reviewAt ?? null,
        item.text,
      )
  } finally {
    db.close()
  }
}

const FOCUS = '我最近最关心：年后跳槽，找 AI Agent 岗位'
const INTERVIEW = '我这个月在准备面试'
const JOB = '我是后端 Java 工程师'
const LEARNING = '我最近在学 LangGraph'

test('到了复查时间的记忆，对话页一次问一条：还是这样、有变化都会过 30 天再问，问完卡片不再出现', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const server = await start()
  try {
    await setup(page, server.address)
    await seed(page, server, [
      { text: FOCUS, reviewDays: 30, recorded: Date.UTC(2026, 8, 18, 4), reviewAt: Date.UTC(2026, 9, 18, 4) },
      { text: INTERVIEW, reviewDays: 30, recorded: Date.UTC(2026, 9, 1, 4), reviewAt: Date.UTC(2026, 9, 31, 4) },
      { text: JOB, recorded: Date.UTC(2026, 5, 1, 4) },
      { text: LEARNING, reviewDays: 30, recorded: Date.now() - DAY },
    ])
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const card = page.getByRole('region', { name: '核对一条记忆' })
    await expect(card).toContainText(`你在 2026/09/18 说过「${FOCUS}」，现在还是这样吗？`)
    await expect(card).toBeInViewport()
    await expect(page.getByRole('region', { name: '了解你' })).toHaveCount(0)
    await noOverflow(page)
    await page.screenshot({ path: test.info().outputPath('review-card-1280.png') })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(card.getByRole('button', { name: '不再适用' })).toBeInViewport()
    await noOverflow(page)
    await page.screenshot({ path: test.info().outputPath('review-card-390.png') })
    await page.setViewportSize({ width: 1280, height: 900 })

    await card.getByRole('button', { name: '还是这样' }).click()
    const feedback = card.getByRole('status')
    await expect(feedback).toContainText(`好的，${shown(Date.now() + 30 * DAY)} 再问你`)
    await expect(feedback).toBeInViewport()
    await expect(card).toContainText(`你在 2026/10/01 说过「${INTERVIEW}」，现在还是这样吗？`)

    const change = card.getByRole('button', { name: '有变化' })
    await change.click()
    await expect(change).toHaveAttribute('aria-expanded', 'true')
    const now = card.getByRole('textbox', { name: '现在的情况' })
    await expect(now).toHaveValue(INTERVIEW)
    await now.fill('我这个月在准备字节的面试')
    await card.getByRole('button', { name: '保存', exact: true }).click()
    await expect(feedback).toContainText('已更新为「我这个月在准备字节的面试」')
    await expect(feedback).toBeInViewport()
    await expect(card.getByRole('button')).toHaveCount(0)

    const loaded = memoriesLoaded(page)
    await page.reload()
    await loaded
    await expect(page.getByRole('button', { name: /^示例：/ }).first()).toBeVisible()
    await expect(card).toHaveCount(0)

    await page.getByRole('button', { name: '设置', exact: true }).click()
    const later = '复查：' + shown(Date.now() + 30 * DAY)
    await expect(page.getByRole('region', { name: '记忆 ' + FOCUS })).toContainText(later)
    await expect(page.getByRole('region', { name: '记忆 我这个月在准备字节的面试' })).toContainText(later)
    await expect(page.getByRole('region', { name: '记忆 ' + LEARNING })).toContainText('复查：')
    await expect(page.getByRole('region', { name: '记忆 ' + JOB })).not.toContainText('复查')
    await expect(page.getByText('该复查了')).toHaveCount(0)
    await page.getByRole('group', { name: '记忆历史' }).locator('summary').click()
    const replaced = page.getByRole('region', { name: '记忆 ' + INTERVIEW })
    await expect(replaced).toContainText('已取代')
    await expect(replaced).not.toContainText('复查')
  } finally {
    await server.stop()
  }
})

test('「不再适用」忘掉这条记忆；设置页标出该复查了，没有复查时间的旧记忆从不被问', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const server = await start()
  try {
    await setup(page, server.address)
    await seed(page, server, [
      { text: JOB, recorded: Date.UTC(2026, 0, 5, 4) },
      { text: FOCUS, reviewDays: 30, recorded: Date.UTC(2026, 8, 18, 4), reviewAt: Date.UTC(2026, 9, 18, 4) },
    ])
    await page.reload()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByRole('region', { name: '记忆 ' + FOCUS })).toContainText('复查：2026/10/18 · 该复查了')
    await expect(page.getByRole('region', { name: '记忆 ' + JOB })).not.toContainText('复查')

    await page.getByRole('button', { name: '助手', exact: true }).click()
    const card = page.getByRole('region', { name: '核对一条记忆' })
    await expect(card).toContainText(FOCUS)
    await expect(card).not.toContainText(JOB)
    await card.getByRole('button', { name: '不再适用' }).click()
    const feedback = card.getByRole('status')
    await expect(feedback).toContainText(`已忘掉「${FOCUS}」`)
    await expect(feedback).toBeInViewport()
    await expect(card.getByRole('button')).toHaveCount(0)
    await noOverflow(page)

    const loaded = memoriesLoaded(page)
    await page.reload()
    await loaded
    await expect(page.getByRole('button', { name: /^示例：/ }).first()).toBeVisible()
    await expect(card).toHaveCount(0)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('group', { name: '记忆历史' }).locator('summary').click()
    await expect(page.getByRole('region', { name: '记忆 ' + FOCUS })).toContainText('已遗忘')
  } finally {
    await server.stop()
  }
})

test('「了解你」里答的最近最关心，30 天后复查；平时主要做什么不复查', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const intro = page.getByRole('region', { name: '了解你' })
    await intro.getByRole('button', { name: '开始' }).click()
    await intro.getByRole('textbox').fill('做后端开发')
    await intro.getByRole('button', { name: '保存并继续' }).click()
    await expect(intro).toContainText('第 2/3 个')
    await intro.getByRole('textbox').fill('年后跳槽')
    await intro.getByRole('button', { name: '保存并继续' }).click()
    await expect(intro.getByRole('status')).toContainText('已记住「我最近最关心：年后跳槽」')
    await expect(page.getByRole('region', { name: '核对一条记忆' })).toHaveCount(0)

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByRole('region', { name: '记忆 我最近最关心：年后跳槽' })).toContainText(
      '复查：' + shown(Date.now() + 30 * DAY),
    )
    await expect(page.getByRole('region', { name: '记忆 我平时主要做：做后端开发' })).not.toContainText('复查')
  } finally {
    await server.stop()
  }
})
