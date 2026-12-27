import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DAwMAAAhEBAf6L9sQAAAAASUVORK5CYII=',
  'base64',
)

async function assertNoHorizontalOverflow(page: Page) {
  const docOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(docOverflow).toBeLessThanOrEqual(1)
  const drawer = page.locator('.artifact-drawer')
  if (await drawer.isVisible().catch(() => false)) {
    const drawerOverflow = await drawer.evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(drawerOverflow).toBeLessThanOrEqual(1)
  }
}

async function configureModel(page: Page) {
  await page.getByLabel('模型名称', { exact: true }).fill('test')
  await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
  await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
  await expect(page.getByText('已验证 · test')).toBeVisible()
}

test('SVG 产物在卡片和阅读器都能显示，直接打开预览也禁止脚本和外链', async ({ page }) => {
  const title = '趋势图.svg'
  const mock = await scriptedServer(results => results.length ? undefined : {
    name: 'create_artifact', args: { title, mimeType: 'image/svg+xml', content, summary: '趋势图' },
  })
  const external = new URL(mock.base + '/forbidden-image.png')
  const content: string = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160">
    <rect width="100" height="100" fill="navy"/>
    <script>document.documentElement.setAttribute('data-executed','yes')</script>
    <image href="${external.href}" width="1" height="1"/>
  </svg>`
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await configureModel(page)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).fill('生成趋势图')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const card = page.getByRole('button', { name: '打开产物 ' + title, exact: true })
    await expect(card.locator('img')).toHaveJSProperty('naturalWidth', 320)
    await card.click()
    const preview = page.locator('.artifact-image-preview img')
    await expect(preview).toHaveJSProperty('naturalWidth', 320)
    const url = await preview.evaluate((img: HTMLImageElement) => img.src)
    await page.goto(url)
    await expect(page.locator('svg')).toHaveAttribute('width', '320')
    await expect(page.locator('svg image')).toHaveAttribute('href', external.href)
    expect(await page.evaluate(() => document.documentElement.hasAttribute('data-executed'))).toBe(false)
    // Chromium emits a request event even for resources that CSP blocks before transport.
    expect(mock.resourceRequests).not.toContain(external.pathname)
  } finally {
    await server.stop()
    mock.close()
  }
})

test('对话生成 Artifact 卡片与右侧分栏阅读器：动态标题目录、图片渲染、免划词多轮追问与 v1/v2 修订切换、产物库预览下载及双宽无横向溢出', async ({
  page,
}) => {
  let chartAttachmentId = ''

  const mock = await scriptedServer((results, raw): { name: string; args: Record<string, string | number> } | undefined => {
    const parsed = JSON.parse(raw) as { messages?: { role: string; content: unknown }[] }
    const lastUser = String([...(parsed.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '')
    if (
      lastUser.includes('围绕产物《') ||
      lastUser.includes('按用户要求修订并输出完整的新版正文')
    ) {
      return undefined
    }
    if (lastUser.includes('规划莫干山周末攻略') && results.length === 0) {
      return {
        name: 'create_artifact',
        args: {
          title: '莫干山周末徒步攻略',
          summary: '含路线海拔图、首日行程与预算表的周末方案',
          content: [
            '# 莫干山周末徒步攻略',
            '',
            '## 第一天行程',
            '',
            '上午从杭州出发抵达庾村文化市集。',
            '',
            '### 剑池竹海环线',
            '',
            `![海拔示意图](/api/private/attachments/${chartAttachmentId})`,
            '',
            '```python',
            '# 代码块内的注释不应进入目录',
            'distance_km = 8.4',
            '```',
            '',
            '## 装备与预算表',
            '',
            '| 项目 | 预算 |',
            '|---|---|',
            '| 交通往返 | 160 元 |',
            '| 民宿露营 | 380 元 |',
          ].join('\n'),
        },
      }
    }
    if (lastUser.includes('统计月度开销表格') && results.length === 0) {
      return {
        name: 'create_artifact',
        args: {
          title: '月度开销汇总.csv',
          kind: 'data',
          mimeType: 'text/csv',
          content: '类别,金额,占比\n餐饮,1850,42%\n出行,620,14%\n住宿,1930,44%\n',
        },
      }
    }
    return undefined
  })

  mock.answerFor = (raw) => {
    const parsed = JSON.parse(raw) as { messages?: { role: string; content: unknown }[] }
    const lastUser = String([...(parsed.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '')
    if (lastUser.includes('围绕产物《')) {
      return '推荐携带 **防滑徒步鞋** 与轻便雨衣：\n\n- 全程竹林石阶约 `8.4 km`\n- 补给点位于剑池入口'
    }
    if (lastUser.includes('按用户要求修订并输出完整的新版正文')) {
      return [
        '# 莫干山周末徒步攻略',
        '',
        '## 第一天行程',
        '',
        '上午从杭州出发抵达庾村文化市集。',
        '',
        '### 剑池竹海环线',
        '',
        `![海拔示意图](/api/private/attachments/${chartAttachmentId})`,
        '',
        '## 第二天雨天备选',
        '',
        '若遇降雨改逛庾村钟楼书店与手作烘焙坊。',
        '',
        '## 装备与预算表',
        '',
        '| 项目 | 预算 |',
        '|---|---|',
        '| 交通往返 | 160 元 |',
        '| 民宿露营 | 520 元 |',
      ].join('\n')
    }
    if (lastUser.includes('统计月度开销表格')) {
      return '已整理好月度开销 CSV 表格。'
    }
    if (lastUser.includes('抽屉打开时继续对话')) {
      return '收到，抽屉开启期间主对话依然实时响应。'
    }
    return '已为你整理好《莫干山周末徒步攻略》，点击下方卡片即可在右侧阅读和修订。'
  }

  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await page.setViewportSize({ width: 1280, height: 820 })
    await setup(page, server.address)
    await configureModel(page)

    const uploadRes = await page.request.post(server.address + '/api/private/attachments', {
      headers: {
        origin: server.address,
        'content-type': 'image/png',
        'x-aide-filename': encodeURIComponent('elevation.png'),
        'content-length': String(TINY_PNG.byteLength),
      },
      data: TINY_PNG,
    })
    expect(uploadRes.status()).toBe(201)
    chartAttachmentId = ((await uploadRes.json()) as { id: string }).id

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).fill('帮我规划莫干山周末攻略')
    await page.getByRole('button', { name: '发送', exact: true }).click()

    const openCardBtn = page.getByRole('button', { exact: true, name: '打开产物 莫干山周末徒步攻略' })
    await expect(openCardBtn).toBeVisible({ timeout: 10000 })
    await openCardBtn.click()

    const drawer = page.getByRole('complementary', { exact: true, name: '产物预览' })
    await expect(drawer).toBeVisible()
    await expect(page.getByLabel('输入消息', { exact: true })).toBeVisible()
    await assertNoHorizontalOverflow(page)

    const toc = drawer.getByRole('navigation', { exact: true, name: '目录' })
    await expect(toc).toBeVisible()
    await expect(toc.getByRole('button', { exact: true, name: '第一天行程' })).toBeVisible()
    await expect(toc.getByRole('button', { exact: true, name: '剑池竹海环线' })).toBeVisible()
    await expect(toc.getByRole('button', { exact: true, name: '装备与预算表' })).toBeVisible()
    await expect(toc.getByRole('button', { name: '代码块内的注释', exact: true })).toHaveCount(0)
    await expect(toc.getByRole('button', { exact: true, name: '来源事实' })).toHaveCount(0)

    await toc.getByRole('button', { exact: true, name: '装备与预算表' }).click()
    await expect(drawer.getByRole('heading', { exact: true, name: '装备与预算表' })).toBeFocused()

    const embeddedImg = drawer.locator('img[alt="海拔示意图"]')
    await expect(embeddedImg).toBeVisible()
    await expect
      .poll(() =>
        embeddedImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true)

    await page.getByLabel('输入消息', { exact: true }).fill('抽屉打开时继续对话')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('收到，抽屉开启期间主对话依然实时响应。')).toBeVisible()
    await expect(drawer).toBeVisible()

    const followupPanel = drawer.getByRole('region', { exact: true, name: '产物追问与修订' })
    const askBtn = followupPanel.getByRole('button', { name: '追问', exact: true })
    const reviseBtn = followupPanel.getByRole('button', { name: '修订生成新版', exact: true })
    await followupPanel.getByLabel('追问或修订要求', { exact: true }).fill('需要准备什么鞋子？')
    await expect(askBtn).toBeEnabled()
    await expect(reviseBtn).toBeEnabled()
    await askBtn.click()

    const answerRegion = drawer.getByRole('region', { exact: true, name: '追问回答' })
    await expect(answerRegion).toBeVisible()
    await expect(answerRegion.locator('strong')).toHaveText('防滑徒步鞋')
    await expect(answerRegion.locator('li')).toHaveCount(2)
    expect(await answerRegion.evaluate((el) => el.tagName)).not.toBe('PRE')
    await expect(drawer.locator('.artifact-drawer-footer')).not.toContainText('SHA-256')

    await followupPanel.getByLabel('追问或修订要求', { exact: true }).fill('增加第二天雨天备选方案')
    await reviseBtn.click()
    await expect(followupPanel.getByRole('status')).toContainText('已生成 v2')
    await expect(drawer.getByRole('heading', { exact: true, name: '第二天雨天备选' })).toBeVisible()

    const versionGroup = drawer.getByRole('group', { exact: true, name: '产物版本' })
    await expect(versionGroup.getByRole('button')).toHaveText(['v1', 'v2 · 最新'])
    await expect(versionGroup.getByRole('button', { exact: true, name: 'v2 · 最新' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    await versionGroup.getByRole('button', { exact: true, name: 'v1' }).click()
    await expect(drawer.getByRole('heading', { exact: true, name: '第二天雨天备选' })).toHaveCount(0)
    await versionGroup.getByRole('button', { exact: true, name: 'v2 · 最新' }).click()
    await expect(drawer.getByRole('heading', { exact: true, name: '第二天雨天备选' })).toBeVisible()

    await drawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()
    await expect(drawer).toHaveCount(0)

    await page.getByLabel('输入消息', { exact: true }).fill('帮我统计月度开销表格')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const openCsvBtn = page.getByRole('button', { exact: true, name: '打开产物 月度开销汇总.csv' })
    await expect(openCsvBtn).toBeVisible({ timeout: 10000 })
    await openCsvBtn.click()
    await expect(drawer.getByRole('table', { exact: true, name: '数据表格预览' })).toContainText('1850')
    await drawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()

    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const library = page.getByRole('region', { exact: true, name: '产物库' })
    await expect(library).toBeVisible()
    await expect(library).toContainText('莫干山周末徒步攻略')
    await expect(library).toContainText('v2 · 最新')
    await assertNoHorizontalOverflow(page)

    const guideCard = library.locator('.artifact-library-card').filter({ hasText: '莫干山周末徒步攻略' })
    const downloadPromise = page.waitForEvent('download')
    await guideCard.getByRole('link', { exact: true, name: '下载' }).click()
    const downloaded = await downloadPromise
    const downloadedText = readFileSync(await downloaded.path(), 'utf8')
    expect(downloadedText).toContain('## 第二天雨天备选')

    await guideCard.getByRole('button', { exact: true, name: '预览 莫干山周末徒步攻略' }).click()
    await expect(drawer).toBeVisible()
    await assertNoHorizontalOverflow(page)

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(drawer).toBeVisible()
    await assertNoHorizontalOverflow(page)
    await drawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()
    await assertNoHorizontalOverflow(page)
    const url = await guideCard.getByRole('link', { name: '下载', exact: true }).getAttribute('href')
    expect(url).toMatch(/^\/api\/private\/artifacts\/[^/]+\/download$/)
    page.once('dialog', (prompt) => prompt.accept())
    await guideCard.getByRole('button', { name: '删除产物 莫干山周末徒步攻略', exact: true }).click()
    await expect(guideCard).toHaveCount(0)
    await expect(library).toContainText('已删除产物「莫干山周末徒步攻略」')
    await expect(library).toContainText('月度开销汇总.csv')
    expect((await page.request.get(server.address + url)).status()).toBe(404)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await assertNoHorizontalOverflow(page)
  } finally {
    await server.stop()
    mock.close()
  }
})
