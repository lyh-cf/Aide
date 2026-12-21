import { join } from 'node:path'

export async function auditLayout(page, evidenceDir) {
  const results = []
  let seed = 1216
  const random = (n) => (seed = (seed * 16807) % 2147483647) % n
  for (let i = 0; i < 16; i++) {
    const width = [1280, 320, 390, 900, 901][i] ?? 320 + random(1200)
    const height = i === 0 ? 850 : 568 + random(500)
    await page.setViewportSize({ width, height })
    const closeArtifact = page.getByRole('button', { name: '关闭产物预览' })
    if (await closeArtifact.isVisible().catch(() => false)) {
      await closeArtifact.click()
    }
    for (const name of ['主对话', '委托与产物', '资料与记忆', '设置']) {
      await page.getByRole('button', { name, exact: true }).click()
      if (name === '设置') await page.getByLabel('模型名称').waitFor()
      if (name === '委托与产物') await page.getByRole('region', { name: '产物库' }).waitFor()
      if (name === '资料与记忆') await page.getByLabel('记忆内容', { exact: true }).waitFor()
      if (name === '主对话') {
        await page.getByLabel('输入消息').waitFor()
        await page
          .getByLabel('添加文件')
          .first()
          .waitFor({ state: 'attached' })
      }
      const overflow = await page.evaluate(() =>
        Math.max(
          document.documentElement.scrollWidth - innerWidth,
          ...Array.from(
            document.querySelectorAll('.conversation-scroll'),
            (e) => e.scrollWidth - e.clientWidth,
          ),
        ),
      )
      if (overflow > 0)
        throw Error(name + ' ' + width + ' overflow ' + overflow)
      if (name === '主对话') {
        const box = await page.getByLabel('输入消息').boundingBox()
        if (!box || box.x < 0 || box.x + box.width > width || box.y < 0 || box.y + box.height > height)
          throw Error('输入框超出视口 ' + width)
        if (i === 0 || i === 2)
          await page.screenshot({
            path: join(evidenceDir, 'conversation-' + width + '.png'),
          })
      }
      results.push({ name, width, height, overflow })
    }
  }
  return results
}
