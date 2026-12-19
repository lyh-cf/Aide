import { join } from 'node:path'

export async function auditLayout(page, evidenceDir) {
  const results = []
  let seed = 1216
  const random = (n) => (seed = (seed * 16807) % 2147483647) % n
  for (let i = 0; i < 16; i++) {
    const width = [1280, 320, 390, 900, 901][i] ?? 320 + random(1200)
    const height = i === 0 ? 850 : 568 + random(500)
    await page.setViewportSize({ width, height })
    for (const name of ['助手', '我的委托', '设置']) {
      await page.getByRole('button', { name, exact: true }).click()
      if (name === '设置') await page.getByLabel('模型名称').waitFor()
      if (name === '我的委托') await page.getByLabel('委托筛选').waitFor()
      if (name === '助手') {
        await page.getByRole('article').first().waitFor()
        await page
          .getByLabel('上传文本文件')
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
      if (name === '助手') {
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
