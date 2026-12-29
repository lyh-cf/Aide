import { test, expect } from '@playwright/test'
import { openDatabase } from '../apps/server/src/database.js'
import { start, setup } from './fixture.js'

test('在设置里只填一句话就能记住，默认长期；可纠正、遗忘并单条删除而不影响同范围其他记忆', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await expect(page.getByLabel('用户原话', { exact: true })).toHaveCount(0)
    await expect(page.getByLabel('作用范围', { exact: true })).toHaveCount(0)
    await page.getByLabel('记忆内容', { exact: true }).fill('偏好上海的 Agent 岗位')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByRole('status').filter({ hasText: '已记住' })).toBeVisible()
    await expect(page.getByLabel('记忆内容', { exact: true })).toHaveValue('')
    const card = page.getByRole('region', { exact: true, name: '记忆 偏好上海的 Agent 岗位' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('长期 · 生效中')
    await expect(card).toContainText('你手动添加')
    await expect(card).not.toContainText('原话')
    await card.getByRole('button', { exact: true, name: '纠正' }).click()
    await expect(page.getByLabel('纠正依据的用户原话', { exact: true })).toHaveCount(0)
    await page.getByLabel('纠正后的记忆内容', { exact: true }).fill('偏好上海和杭州的 Agent 岗位')
    await page.getByRole('button', { exact: true, name: '保存纠正' }).click()
    const history = page.getByRole('group', { exact: true, name: '记忆历史' })
    await expect(history.locator('summary')).toHaveText('历史：1 条已取代或已遗忘')
    await expect(card).toBeHidden()
    await history.locator('summary').click()
    await expect(card).toContainText('已取代')
    await expect(card).toContainText('已被「偏好上海和杭州的 Agent 岗位」取代')
    await expect(card).toContainText('至')
    const corrected = page.getByRole('region', { exact: true, name: '记忆 偏好上海和杭州的 Agent 岗位' })
    await expect(corrected).toBeVisible()
    await expect(corrected).toContainText('更正自「偏好上海的 Agent 岗位」')
    await expect(corrected).toContainText('你手动更正')
    for (const text of [await card.innerText(), await corrected.innerText()]) {
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|global|superseded|active|来源 user/)
    }

    await page.getByLabel('记忆内容', { exact: true }).fill('周末不安排面试')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    const sibling = page.getByRole('region', { exact: true, name: '记忆 周末不安排面试' })
    await expect(sibling).toContainText('长期 · 生效中')

    await corrected.getByRole('button', { exact: true, name: '遗忘' }).click()
    await expect(history.locator('summary')).toHaveText('历史：2 条已取代或已遗忘')
    await expect(corrected).toContainText('已遗忘')
    await expect(corrected.getByRole('button', { exact: true, name: '彻底删除此范围' })).toHaveCount(0)

    await corrected.getByRole('button', { exact: true, name: '删除此条' }).click()
    await expect(page.getByRole('status', { exact: true, name: '操作提示' })).toContainText('已删除「偏好上海和杭州的 Agent 岗位」')
    await expect(page.getByRole('region', { exact: true, name: '记忆 偏好上海和杭州的 Agent 岗位' })).toHaveCount(0)
    await expect(sibling).toContainText('长期 · 生效中')
    await expect(card).toBeVisible()

    await page.getByLabel('记忆内容', { exact: true }).fill('偏好上海和杭州的 Agent 岗位')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 偏好上海和杭州的 Agent 岗位' })).toContainText('长期 · 生效中')
  } finally {
    await server.stop()
  }
})

test('在设置里遗忘后底部提示可以撤销；记忆历史里已遗忘的可以恢复，已取代的可以改回；又更正过的旧记录不能越过', async ({ page }) => {
  const server = await start()
  const status = async (text: string) =>
    ((await (await page.request.get(server.address + '/api/private/memories/all')).json()) as { text: string; status: string }[]).find(
      (m) => m.text === text,
    )?.status
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await page.getByLabel('记忆内容', { exact: true }).fill('我住在杭州')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    const hangzhou = page.getByRole('region', { exact: true, name: '记忆 我住在杭州' })
    await expect(hangzhou).toContainText('长期 · 生效中')

    // 遗忘后底部出现提示，可以当场撤销
    await hangzhou.getByRole('button', { exact: true, name: '遗忘' }).click()
    const toast = page.getByRole('status', { exact: true, name: '操作提示' })
    await expect(toast).toContainText('已遗忘「我住在杭州」')
    await expect(toast.getByRole('button', { exact: true, name: '撤销' })).toBeInViewport()
    await toast.getByRole('button', { exact: true, name: '撤销' }).click()
    await expect(toast).toContainText('已恢复「我住在杭州」')
    await expect(toast.getByRole('button', { exact: true, name: '撤销' })).toHaveCount(0)
    await expect(hangzhou).toContainText('长期 · 生效中')
    expect(await status('我住在杭州')).toBe('active')

    // 提示过一会儿收起后，在记忆历史里恢复
    await hangzhou.getByRole('button', { exact: true, name: '遗忘' }).click()
    await expect(toast).toContainText('已遗忘「我住在杭州」')
    const history = page.getByRole('group', { exact: true, name: '记忆历史' })
    await history.locator('summary').click()
    await hangzhou.getByRole('button', { exact: true, name: '恢复' }).click()
    await expect(hangzhou).toContainText('长期 · 生效中')
    expect(await status('我住在杭州')).toBe('active')

    // 纠正后，旧的那条可以改回；改回后新的一条归档
    await hangzhou.getByRole('button', { exact: true, name: '纠正' }).click()
    await page.getByLabel('纠正后的记忆内容', { exact: true }).fill('我住在上海')
    await page.getByRole('button', { exact: true, name: '保存纠正' }).click()
    const shanghai = page.getByRole('region', { exact: true, name: '记忆 我住在上海' })
    await expect(shanghai).toContainText('长期 · 生效中')
    await expect(page.getByRole('status').filter({ hasText: '已纠正' })).toBeVisible()
    // 历史清空后折叠组会收起，这里再展开一次
    await history.locator('summary').click()
    await hangzhou.getByRole('button', { exact: true, name: '改回这条' }).click()
    await expect(hangzhou).toContainText('长期 · 生效中')
    // 同一次操作只在底部提示里反馈，顶部上一次纠正的结果不再留着
    await expect(page.getByRole('status', { exact: true, name: '操作提示' })).toContainText('已恢复「我住在杭州」')
    await expect(page.getByRole('status').filter({ hasText: '已纠正' })).toHaveCount(0)
    expect(await status('我住在上海')).toBe('forgotten')
    await expect(shanghai.getByRole('button', { exact: true, name: '恢复' })).toBeVisible()

    // 恢复更正后的那条：旧的重新标为已取代；再更正一次后，最早那条不能越过中间那条
    await shanghai.getByRole('button', { exact: true, name: '恢复' }).click()
    await expect(shanghai).toContainText('长期 · 生效中')
    expect(await status('我住在杭州')).toBe('superseded')
    await shanghai.getByRole('button', { exact: true, name: '纠正' }).click()
    await page.getByLabel('纠正后的记忆内容', { exact: true }).fill('我住在深圳')
    await page.getByRole('button', { exact: true, name: '保存纠正' }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 我住在深圳' })).toContainText('长期 · 生效中')
    await expect(shanghai.getByRole('button', { exact: true, name: '改回这条' })).toBeVisible()
    for (const name of ['改回这条', '恢复'])
      await expect(hangzhou.getByRole('button', { name, exact: true })).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('双层记忆界面分组展示核心画像与情景外部线索，支持原位编辑与手动提升为核心画像', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()

    await page.getByLabel('记忆内容', { exact: true }).fill('我吃面条时不放香菜')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    const coreRegion = page.getByRole('region', { exact: true, name: '核心画像' })
    await expect(coreRegion).toContainText('核心画像（长期身份与偏好）')
    const coreCard = coreRegion.getByRole('region', { exact: true, name: '记忆 我吃面条时不放香菜' })
    await expect(coreCard).toBeVisible()

    await coreCard.getByRole('button', { exact: true, name: '编辑' }).click()
    await coreCard.getByRole('textbox', { name: '编辑记忆内容', exact: true }).fill('我吃面条和火锅都不放香菜')
    await coreCard.getByRole('button', { exact: true, name: '保存编辑' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已保存修改' })).toBeVisible()
    await expect(coreRegion.getByRole('region', { exact: true, name: '记忆 我吃面条和火锅都不放香菜' })).toBeVisible()
    await expect(page.getByRole('group', { exact: true, name: '记忆历史' })).toHaveCount(0)

    await page.getByRole('combobox', { name: '记忆层级', exact: true }).selectOption('episodic')
    await page.getByLabel('记忆内容', { exact: true }).fill('下个月打算去千岛湖徒步露营')
    await page.getByRole('button', { name: '记住', exact: true }).click()

    const episodicRegion = page.getByRole('region', { exact: true, name: '情景与外部线索' })
    await expect(episodicRegion).toBeVisible()
    const epCard = episodicRegion.getByRole('region', { exact: true, name: '记忆 下个月打算去千岛湖徒步露营' })
    await expect(epCard).toContainText('持久留存')
    await expect(epCard).toContainText('情景记录')

    const db = openDatabase(server.dir)
    let externalId = ''
    try {
      const epRow = db
        .prepare('SELECT id FROM memories WHERE text = ?')
        .get('下个月打算去千岛湖徒步露营') as { id: string }
      externalId = epRow.id
      db.prepare("UPDATE memories SET origin = 'external_untrusted', source = 'model' WHERE id = ?").run(
        externalId,
      )
    } finally {
      db.close()
    }

    await page.reload()
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const reloadedEpisodic = page.getByRole('region', { exact: true, name: '情景与外部线索' })
    const extCard = reloadedEpisodic.getByRole('region', { exact: true, name: '记忆 下个月打算去千岛湖徒步露营' })
    await expect(extCard).toContainText('外部线索')
    await expect(extCard).toContainText('30天自然衰减')
    await expect(extCard).toContainText('来自外部网页或搜索线索（隔离存储）')

    await extCard.getByRole('button', { exact: true, name: '提升为核心画像' }).click()
    await expect(page.getByRole('status', { exact: true, name: '操作提示' })).toContainText(
      '已提升为核心画像「下个月打算去千岛湖徒步露营」',
    )
    await expect(page.getByRole('region', { exact: true, name: '情景与外部线索' })).toHaveCount(0)
    const promotedCard = page
      .getByRole('region', { exact: true, name: '核心画像' })
      .getByRole('region', { exact: true, name: '记忆 下个月打算去千岛湖徒步露营' })
    await expect(promotedCard).toBeVisible()
    await expect(promotedCard).not.toContainText('外部线索')

    const all = (await (
      await page.request.get(server.address + '/api/private/memories/all')
    ).json()) as { id: string; tier: string; origin: string }[]
    const promotedRecord = all.find((m) => m.id === externalId)!
    expect(promotedRecord).toMatchObject({ tier: 'core', origin: 'owner' })
  } finally {
    await server.stop()
  }
})
