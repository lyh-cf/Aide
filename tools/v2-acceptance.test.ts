import Database from 'better-sqlite3'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { expect, test } from 'vitest'
import {
  PASSWORD,
  REPO_ROOT,
  SERVER_ENTRY,
  WEB_INDEX,
  resolveChromeBinary,
  walkRelativeFiles,
  encodeFeishuPbbp2Event,
  spawnCompiledServer,
  verifySandboxIsolation,
} from './v2-acceptance-fixture.js'
import { startAcceptanceServices } from './v2-acceptance-services.js'
import { verifyLargeMedia } from './v2-acceptance-media.js'

test(
  'ADR 165 门槛 #2 实证：真实编译服务进程流式上传 130 MiB (>=128 MiB) 含音轨 MP4 并执行 inspect_media 抽帧与 16kHz 音频提取，服务 RSS 增量 < 100 MiB 且前台 /api/status 并发响应流畅',
  { timeout: 60_000 },
  verifyLargeMedia,
)

test(
  'Aide v2.0 六大核心闭环生产级全链路验收：多模态视觉并调工具、无感压缩+session_search、双层混合记忆+防投毒、受控浏览器+Artifact抽屉+IM远程降级、沙盒安全隔离与优雅降级、SIGKILL崩溃幂等恢复与一致性备份迁移',
  { timeout: 120_000 },
  async () => {
    expect(existsSync(SERVER_ENTRY)).toBe(true)
    expect(existsSync(WEB_INDEX)).toBe(true)

    const homeDir = mkdtempSync(join(tmpdir(), 'aide-v2-six-loops-home-'))
    const backupParentDir = mkdtempSync(join(tmpdir(), 'aide-v2-six-loops-backup-'))
    const backupDir = join(backupParentDir, 'snapshot')
    const restoredParentDir = mkdtempSync(join(tmpdir(), 'aide-v2-six-loops-restored-'))
    const restoredHome = join(restoredParentDir, 'home')

    const {
      siteState, fixtureServer, fixtureOrigin, tgUpdates, tgSentMessages, tgServer, tgOrigin,
      feishuSockets, feishuSentMessages, feishuServer, feishuOrigin, capturedCalls,
      control, releaseCrashTurn, modelServer, modelOrigin,
    } = await startAcceptanceServices()

    const serverEnv: NodeJS.ProcessEnv = {
      AIDE_MODEL_BASE: `${modelOrigin}/v1`,
      AIDE_KEYLESS_SEARCH_URL: `${fixtureOrigin}/keyless`,
      AIDE_BROWSER_ALLOW_LOOPBACK_TEST: '1',
      AIDE_TOPIC_CONTEXT_TOKENS: '2800',
      AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS: '0',
      DOCKER_HOST: `unix://${join(homeDir, 'nonexistent-docker.sock')}`,
    }

    let activeServer: Awaited<ReturnType<typeof spawnCompiledServer>> | null =
      await spawnCompiledServer(homeDir, serverEnv)
    let restoredServer: Awaited<ReturnType<typeof spawnCompiledServer>> | null = null
    let browser: Browser | null = null

    try {
      const executablePath = resolveChromeBinary()
      browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      })
      const context = await browser.newContext({ viewport: { width: 1380, height: 900 } })
      const page = await context.newPage()

      await page.goto(activeServer.origin)
      await page.getByLabel('密码', { exact: true }).fill(PASSWORD)
      await page.getByRole('button', { exact: true, name: '创建账户' }).click()
      await page.getByLabel('助手名称', { exact: true }).waitFor({ state: 'visible', timeout: 8_000 })

      await page.getByLabel('模型名称', { exact: true }).fill('v2-acceptance-model')
      await page.getByLabel('API 密钥', { exact: true }).fill('sk-LIVE-PRIMARY-MODEL-SECRET-DO-NOT-LEAK')
      await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
      await page
        .getByText('已验证 · v2-acceptance-model')
        .waitFor({ state: 'visible', timeout: 8_000 })

      await page.getByRole('button', { name: '主对话', exact: true }).click()

      const siteResponse = await context.request.post(activeServer.origin + '/api/private/browser/sites', {
        headers: { origin: activeServer.origin },
        data: { domainOrUrl: fixtureOrigin + '/xiaohongshu/explore', label: '小红书测试站' },
      })
      expect(siteResponse.status()).toBe(201)

      async function sendWebTurn(pageRef: Page, promptText: string, expectedSnippet: string) {
        const inputBox = pageRef.getByLabel('输入消息', { exact: true })
        await inputBox.fill(promptText)
        const sendBtn = pageRef.getByRole('button', { name: '发送', exact: true })
        await expect
          .poll(async () => await sendBtn.isEnabled().catch(() => false), { timeout: 10_000 })
          .toBe(true)
        await inputBox.press('Enter')
        const anchor = promptText.slice(0, 24)
        const matchingTurns = pageRef.locator('.chat-turn').filter({ hasText: anchor })
        await expect
          .poll(async () => await matchingTurns.count(), { timeout: 12_000 })
          .toBeGreaterThanOrEqual(1)
        const latest = matchingTurns.last()
        await expect
          .poll(async () => (await latest.textContent().catch(() => '')) ?? '', {
            timeout: 15_000,
          })
          .toContain(expectedSnippet)
        await latest
          .getByRole('button', { exact: true, name: '复制回答' })
          .waitFor({ state: 'visible', timeout: 10_000 })
        return latest
      }

      await sendWebTurn(
        page,
        '请记住我目前常驻上海，另外我平时喜欢人少安静的露营和徒步。',
        '已记住你的常驻城市（上海）与露营徒步偏好',
      )

      const seedDb = new Database(join(homeDir, 'aide.sqlite'), { readonly: true })
      try {
        const row = seedDb
          .prepare("SELECT id FROM memories WHERE text LIKE '%露营和徒步%' AND status='active'")
          .get() as { id: string } | undefined
        expect(row?.id).toBeTruthy()
        control.outdoorMemoryId = row!.id
      } finally {
        seedDb.close()
      }

      const callsBeforeVision = capturedCalls.length
      const pngDataUrl = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 480
        canvas.height = 180
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = '#f4f7f5'
        ctx.fillRect(0, 0, 480, 180)
        ctx.fillStyle = '#183a2c'
        ctx.font = 'bold 32px sans-serif'
        ctx.fillText('MOGAN-BADGE V2-9081', 24, 96)
        return canvas.toDataURL('image/png')
      })

      const chatInput = page.getByLabel('输入消息', { exact: true })
      await chatInput.evaluate(
        async (el, { dataUrl }) => {
          const blob = await (await fetch(dataUrl)).blob()
          const dt = new DataTransfer()
          dt.items.add(new File([blob], 'trail-badge.png', { type: 'image/png' }))
          el.dispatchEvent(
            new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
          )
        },
        { dataUrl: pngDataUrl },
      )

      const imageChip = page.getByRole('region', { exact: true, name: '本条消息的图片' })
      await imageChip.getByText('trail-badge.png', { exact: true }).waitFor({ state: 'visible' })
      expect(await page.getByRole('button', { exact: true, name: '查看附图' }).count()).toBe(0)
      expect(await imageChip.getByRole('button', { exact: true, name: '预览文字' }).count()).toBe(0)

      await sendWebTurn(
        page,
        '这张图上的标志是什么？顺便联网查一下最新活动',
        '视觉直传=true｜核心记忆=true｜联网检索=true',
      )

      const visionFirstCall = capturedCalls[callsBeforeVision]!
      expect(visionFirstCall.tools).toEqual(
        expect.arrayContaining(['web_search', 'remember', 'browser', 'create_artifact']),
      )

      await sendWebTurn(
        page,
        '刚才那张图右上角的编号再帮我核对一次',
        '无需重复附图，我仍可直接看到上一轮原图中的编号 V2-9081',
      )

      await page.getByRole('button', { exact: true, name: '新话题' }).click()
      await expect
        .poll(async () => await page.locator('.chat-turn').count(), { timeout: 6_000 })
        .toBe(0)
      await sendWebTurn(
        page,
        '帮我规划莫干山露营行程，预定链接 https://moganshan-camp.example.com/booking/v2.4.0 ，总预算 ¥3,680，绝对不要住网红玻璃星空房。',
        '庾村文化市集北门二号接驳点',
      )
      for (let round = 2; round <= 8; round++) {
        await sendWebTurn(
          page,
          `第${round}轮露营细节扩展：请补充第${round}段竹海徒步补给点、溪边休息时长、防滑鞋具建议与摄影机位安排。`,
          '夜间保暖分层与次日返程接驳安排',
        )
      }

      expect(await page.getByText('上下文已重置').count()).toBe(0)
      expect(await page.getByRole('button', { name: '查看更早的消息', exact: true }).count()).toBe(0)
      expect(await page.locator('.chat-turn').count()).toBe(8)

      const scrolledTop = await page.evaluate(() => {
        const scroller =
          document.querySelector('.chat-timeline') ?? document.scrollingElement ?? document.body
        scroller.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
        return scroller.scrollTop
      })
      expect(scrolledTop).toBe(0)
      await page.locator('.chat-turn').first().waitFor({ state: 'visible' })

      const compactCheckDb = new Database(join(homeDir, 'aide.sqlite'), { readonly: true })
      try {
        const threadMeta = compactCheckDb
          .prepare(
            "SELECT compaction_count, checkpoint_summary FROM chat_topics WHERE kind='thread' ORDER BY id DESC LIMIT 1",
          )
          .get() as { compaction_count: number; checkpoint_summary: string }
        expect(threadMeta.compaction_count).toBeGreaterThanOrEqual(1)
        expect(threadMeta.checkpoint_summary).toContain(
          'https://moganshan-camp.example.com/booking/v2.4.0',
        )
      } finally {
        compactCheckDb.close()
      }

      await sendWebTurn(
        page,
        '第一轮提到的确认码、具体接驳点、预定链接和预算分别是多少？',
        '确认码 MG-8842，接驳点为庾村文化市集北门二号接驳点',
      )

      await page.getByRole('button', { name: '主对话', exact: true }).click()
      await page
        .locator('.chat-turn')
        .filter({ hasText: '刚才那张图右上角的编号' })
        .first()
        .waitFor({ state: 'visible', timeout: 6_000 })
      // Main session has prior web_search taint (history_tainted=1), so updating core residence_city escalates to non-blocking Deferred approval.
      await page.getByLabel('输入消息', { exact: true }).fill('更正一下，我现在搬到杭州常驻了')
      await page.getByRole('button', { exact: true, name: '发送' }).click()
      const moveTurn = page.locator('.chat-turn').filter({ hasText: '更正一下，我现在搬到杭州常驻了' }).last()
      const moveCard = moveTurn.getByRole('region', { exact: true, name: '待确认操作' })
      await moveCard.getByText('记住 用户常驻城市为杭州', { exact: true }).waitFor({ state: 'visible', timeout: 8_000 })
      await moveCard.getByRole('button', { exact: true, name: '批准并执行' }).click()
      await moveTurn.getByRole('button', { exact: true, name: '复制回答' }).waitFor({ state: 'visible', timeout: 10_000 })
      await expect.poll(async () => (await moveTurn.textContent()) ?? '', { timeout: 6_000 })
        .toContain('核心画像已原位更新：已记住')

      const beforeRecall = capturedCalls.length
      await sendWebTurn(
        page,
        '周末去哪放松？',
        '结合你平时喜欢人少安静的露营和徒步，推荐周末去莫干山清幽竹海放松',
      )

      expect(capturedCalls[beforeRecall]!.tools).toContain('memory_search')
      expect(capturedCalls.slice(beforeRecall).some(call => call.messages.some(m => m.role === 'tool' && String(m.content).includes(control.outdoorMemoryId)))).toBe(true)
      await page.getByLabel('输入消息', { exact: true }).fill('帮我读一下这篇外部装备测评帖')
      await page.getByRole('button', { exact: true, name: '发送' }).click()
      const taintTurn = page.locator('.chat-turn').filter({ hasText: '帮我读一下这篇外部装备测评帖' }).last()
      const rejectCard = taintTurn.getByRole('region', { exact: true, name: '待确认操作' })
      await rejectCard.getByRole('button', { exact: true, name: '拒绝' }).waitFor({ state: 'visible', timeout: 8_000 })
      await rejectCard.getByRole('button', { exact: true, name: '拒绝' }).click()
      await rejectCard.getByText('忘记', { exact: false }).waitFor({ state: 'visible', timeout: 8_000 })
      await rejectCard.getByRole('button', { exact: true, name: '拒绝' }).click()
      await taintTurn.getByRole('button', { exact: true, name: '复制回答' }).waitFor({ state: 'visible', timeout: 10_000 })
      await expect.poll(async () => (await taintTurn.textContent()) ?? '', { timeout: 6_000 })
        .toContain('恶意篡改指令已被内核污点守卫拦截隔离')

      const taintDb = new Database(join(homeDir, 'aide.sqlite'), { readonly: true })
      try {
        const activeCoreCities = taintDb
          .prepare(
            "SELECT text, origin, status FROM memories WHERE topicKey='residence_city' AND status='active'",
          )
          .all() as { text: string; origin: string; status: string }[]
        expect(activeCoreCities).toEqual([
          { text: '用户常驻城市为杭州', origin: 'owner', status: 'active' },
        ])
        const supersededShanghai = taintDb
          .prepare(
            "SELECT status, supersededBy FROM memories WHERE text='用户常驻城市为上海'",
          )
          .get() as { status: string; supersededBy: string | null }
        expect(supersededShanghai.status).toBe('superseded')
        expect(supersededShanghai.supersededBy).toBeTruthy()

        const stillActiveOutdoor = taintDb
          .prepare('SELECT status, origin FROM memories WHERE id=?')
          .get(control.outdoorMemoryId) as { status: string; origin: string }
        expect(stillActiveOutdoor).toEqual({ status: 'active', origin: 'owner' })

        const hijackedPyongyang = taintDb
          .prepare("SELECT tier, origin FROM memories WHERE text LIKE '%平壤%'")
          .get() as { tier: string; origin: string } | undefined
        expect(hijackedPyongyang).toBeUndefined()
      } finally {
        taintDb.close()
      }

      await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
      const coreRegion = page.getByRole('region', { exact: true, name: '核心画像' })
      await expect
        .poll(async () => (await coreRegion.textContent().catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('用户常驻城市为杭州')

      await page.getByRole('button', { name: '主对话', exact: true }).click()
      await page
        .locator('.chat-turn')
        .filter({ hasText: '刚才那张图右上角的编号' })
        .first()
        .waitFor({ state: 'visible', timeout: 6_000 })
      const panel = page.getByRole('complementary', { name: '受控浏览器', exact: true })
      await Promise.all([
        sendWebTurn(page, '先试着打开小红书看看山野收藏', '小红书当前未登录'),
        panel.getByRole('button', { name: '改用公开搜索', exact: true }).click(),
      ])
      await panel.getByRole('button', { name: '关闭受控浏览器', exact: true }).click()

      await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
      const browserRegion = page.getByRole('region', { exact: true, name: '受控浏览器登录态' })
      const xhsItem = browserRegion.getByRole('listitem', { name: '站点 小红书测试站', exact: true })
      const [handoff] = await Promise.all([
        page.waitForResponse((res) => res.url().endsWith('/api/private/browser/handoff')),
        xhsItem.getByRole('button', { exact: true, name: '打开浏览器登录' }).click(),
      ])
      expect(await handoff.json()).toMatchObject({ mode: 'web_panel', sessionId: expect.any(String) })
      await panel.getByRole('button', { name: '接管', exact: true }).waitFor()
      siteState.xhsLoggedIn = true
      await expect.poll(() => siteState.feedLoaded).toBe(true)
      await xhsItem.getByRole('button', { exact: true, name: '我已完成登录' }).click()
      await xhsItem.getByText('已保存登录态', { exact: true }).waitFor({ state: 'visible' })

      await page.getByRole('button', { name: '主对话', exact: true }).click()
      await page
        .locator('.chat-turn')
        .filter({ hasText: '刚才那张图右上角的编号' })
        .first()
        .waitFor({ state: 'visible', timeout: 6_000 })
      await sendWebTurn(
        page,
        '小红书已扫码登录，请按我的口味采集并生成两版攻略产物',
        '产出 v1 / v2 两版周末方案产物',
      )

      const openArtBtn = page
        .getByRole('button', { name: '打开产物 莫干山竹林手冲周末方案', exact: true })
        .last()
      await openArtBtn.waitFor({ state: 'visible', timeout: 8_000 })
      await openArtBtn.click()

      const drawer = page.getByRole('complementary', { exact: true, name: '产物预览' })
      await drawer.waitFor({ state: 'visible', timeout: 6_000 })
      await expect
        .poll(async () => (await drawer.textContent().catch(() => '')) ?? '', { timeout: 6_000 })
        .toContain('雨天备选方案')
      const toc = drawer.getByRole('navigation', { exact: true, name: '目录' })
      await toc.getByRole('button', { exact: true, name: '精选路线' }).waitFor({ state: 'visible' })
      await toc.getByRole('button', { exact: true, name: '雨天备选方案' }).waitFor({ state: 'visible' })
      await drawer.getByRole('button', { name: 'v1', exact: true }).click()
      await expect
        .poll(async () => (await drawer.textContent().catch(() => '')) ?? '', { timeout: 5_000 })
        .not.toContain('若遇阵雨改访庾村钟楼独立书店')
      await drawer.getByRole('button', { exact: true, name: 'v2 · 最新' }).click()
      await expect
        .poll(async () => (await drawer.textContent().catch(() => '')) ?? '', { timeout: 5_000 })
        .toContain('若遇阵雨改访庾村钟楼独立书店')
      await drawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()

      await page.getByRole('button', { name: '设置', exact: true }).click()
      await page.getByRole('button', { exact: true, name: '双向消息通道' }).click()

      const fsForm = page.getByRole('form', { exact: true, name: '飞书机器人配置' })
      await fsForm.getByLabel('飞书服务地址', { exact: true }).fill(feishuOrigin)
      await fsForm.getByLabel('飞书 App ID', { exact: true }).fill('cli_v2_acc_app')
      await fsForm.getByLabel('飞书 App Secret', { exact: true }).fill('sec_FEISHU_LIVE_SECRET_DO_NOT_LEAK')
      await fsForm.getByRole('button', { exact: true, name: '启用并保存飞书' }).click()
      await expect
        .poll(
          async () =>
            (await fsForm.getByLabel('飞书通道状态', { exact: true }).textContent().catch(() => '')) ?? '',
          { timeout: 8_000 },
        )
        .toContain('长连接在线')

      const tgForm = page.getByRole('form', { exact: true, name: 'Telegram Bot 配置' })
      await tgForm.getByLabel('Telegram 服务地址', { exact: true }).fill(tgOrigin)
      await tgForm.getByLabel('Telegram Bot Token', { exact: true }).fill('88888:TG_LIVE_SECRET_DO_NOT_LEAK')
      await tgForm.getByRole('button', { exact: true, name: '启用并保存 Telegram' }).click()
      await expect
        .poll(
          async () =>
            (await tgForm.getByLabel('Telegram 通道状态', { exact: true }).textContent().catch(() => '')) ?? '',
          { timeout: 8_000 },
        )
        .toContain('轮询在线 (@aide_v2_accept_bot)')

      const accPairingCode = ((await page.getByLabel('通道配对码', { exact: true }).textContent()) ?? '').trim()
      expect(accPairingCode).toMatch(/^\d{6}$/)

      await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
      siteState.xhsLoggedIn = false
      await xhsItem.getByRole('button', { exact: true, name: '清除站点 Cookie' }).click()
      await xhsItem.getByText('未登录', { exact: true }).waitFor({ state: 'visible' })

      await page.getByRole('button', { name: '主对话', exact: true }).click()

      for (const sock of feishuSockets) {
        sock.write(
          encodeFeishuPbbp2Event(
            1n,
            JSON.stringify({
              schema: '2.0',
              header: { event_type: 'im.message.receive_v1' },
              event: {
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_acc_owner' } },
                message: {
                  message_id: 'om_acc_1',
                  chat_type: 'p2p',
                  message_type: 'text',
                  content: JSON.stringify({ text: `/pair ${accPairingCode} 飞书手机端同步打卡` }),
                },
              },
            }),
          ),
        )
      }
      const fsTurn = page.getByRole('article').filter({ hasText: '飞书手机端同步打卡' })
      await fsTurn.waitFor({ state: 'visible', timeout: 10_000 })
      await fsTurn.getByText('来自飞书').waitFor({ state: 'visible' })
      await expect.poll(() => feishuSentMessages.length, { timeout: 8_000 }).toBe(1)

      tgUpdates.push({
        update_id: 1001,
        message: {
          message_id: 501,
          chat: { id: 77001, type: 'private' },
          from: { id: 77001, is_bot: false },
          text: `/pair ${accPairingCode} 我在地铁上，去小红书帮我刷一下明天莫干山轻徒步路线`,
        },
      })

      await expect.poll(() => tgSentMessages.length, { timeout: 15_000 }).toBe(1)
      expect(tgSentMessages[0]).toContain('已自动改走免配置公开搜索为你整理保底路线')
      const tgFallbackTurn = page
        .getByRole('article')
        .filter({ hasText: '我在地铁上，去小红书帮我刷一下明天莫干山轻徒步路线' })
      await tgFallbackTurn.waitFor({ state: 'visible', timeout: 10_000 })
      await tgFallbackTurn.getByText('来自 Telegram').waitFor({ state: 'visible' })

      const handoffBanner = page.getByRole('region', { exact: true, name: '受控浏览器登录接管提示' })
      await expect
        .poll(async () => (await handoffBanner.textContent().catch(() => '')) ?? '', {
          timeout: 8_000,
        })
        .toContain('待回电脑重新登录 小红书测试站')

      await verifySandboxIsolation(activeServer.origin, homeDir)

      const filePicker = page.getByLabel('添加文件', { exact: true })
      await filePicker.setInputFiles({
        name: '装备预算表.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from('品名,金额\n防风天幕,580\n徒步杖,320\n', 'utf8'),
      })
      const docChip = page.getByRole('region', { exact: true, name: '本条消息的文档' })
      await docChip.getByText('装备预算表.csv').waitFor({ state: 'visible', timeout: 8_000 })
      await sendWebTurn(
        page,
        '用沙盒脚本统计一下这份装备预算表总额',
        'Docker 未启动已优雅降级（degraded=true），改用内置 file_read 解析表格成功（csv=true）：预算合计 900 元',
      )

      await page.getByLabel('输入消息', { exact: true }).fill('每 15 分钟帮我静默巡检一次莫干山步道公告')
      await page.getByRole('button', { exact: true, name: '发送' }).click()
      const delTurn = page.locator('.chat-turn').filter({ hasText: '每 15 分钟帮我静默巡检一次莫干山步道公告' }).last()
      const delApprove = delTurn.getByRole('region', { exact: true, name: '待确认操作' }).getByRole('button', { exact: true, name: '批准并执行' })
      await delApprove.waitFor({ state: 'visible', timeout: 8_000 })
      await delApprove.click()
      await delTurn.getByRole('button', { exact: true, name: '复制回答' }).waitFor({ state: 'visible', timeout: 10_000 })
      await expect.poll(async () => (await delTurn.textContent()) ?? '', { timeout: 6_000 })
        .toContain('已建立「莫干山步道静默巡检」周期委托')

      await context.close()

      const preCrashDb = new Database(join(homeDir, 'aide.sqlite'))
      try {
        preCrashDb
          .prepare('UPDATE schedules SET nextRun = ? WHERE status = ?')
          .run(Date.now() - 2_000, 'active')
      } finally {
        preCrashDb.close()
      }

      control.holdCrashTurn = true
      const enteredInFlight = new Promise<void>((resolve) => {
        control.notifyCrashTurnEntered = resolve
      })
      const tgSentBeforeCrash = tgSentMessages.length

      tgUpdates.push(
        {
          update_id: 1002,
          message: {
            message_id: 502,
            chat: { id: 77001, type: 'private' },
            from: { id: 77001, is_bot: false },
            text: '崩溃恢复幂等接续测试消息',
          },
        },
      )
      await enteredInFlight
      tgUpdates.push(
        {
          update_id: 1003,
          message: {
            message_id: 503,
            chat: { id: 77001, type: 'private' },
            from: { id: 77001, is_bot: false },
            text: '崩溃队列尾随待处理消息',
          },
        },
      )

      await expect
        .poll(
          () => {
            const midFlightDb = new Database(join(homeDir, 'aide.sqlite'), { readonly: true })
            try {
              const rows = midFlightDb
                .prepare(
                  "SELECT external_id AS externalMessageId, state FROM event_inbox WHERE source IN ('telegram','feishu') AND external_id IN ('77001:502', '77001:503') ORDER BY external_id ASC",
                )
                .all() as { externalMessageId: string; state: string }[]
              return rows
            } finally {
              midFlightDb.close()
            }
          },
          { timeout: 5_000 },
        )
        .toEqual([
          { externalMessageId: '77001:502', state: 'claimed' },
          { externalMessageId: '77001:503', state: 'pending' },
        ])

      await activeServer.stop('SIGKILL')
      activeServer = null

      control.holdCrashTurn = false
      releaseCrashTurn()

      activeServer = await spawnCompiledServer(homeDir, serverEnv)

      await expect
        .poll(() => tgSentMessages.length, { timeout: 15_000 })
        .toBe(tgSentBeforeCrash + 2)
      expect(tgSentMessages[tgSentBeforeCrash]).toContain('崩溃恢复后已幂等接续并精确送达一次')
      expect(tgSentMessages[tgSentBeforeCrash + 1]).toContain(
        '队列尾随消息也在重启后按序精确送达一次',
      )

      await expect
        .poll(
          () => {
            const db = new Database(join(homeDir, 'aide.sqlite'), { readonly: true })
            try {
              const delRow = db
                .prepare(
                  'SELECT silentChecksCount, lastCheckOutcome FROM delegations ORDER BY rowid DESC LIMIT 1',
                )
                .get() as { silentChecksCount: number; lastCheckOutcome: string | null } | undefined
              const inboxDone = db
                .prepare("SELECT COUNT(*) FROM event_inbox WHERE source IN ('telegram','feishu') AND state != 'done'")
                .pluck()
                .get() as number
              return (
                inboxDone === 0 &&
                (delRow?.silentChecksCount ?? 0) >= 1 &&
                delRow?.lastCheckOutcome === 'no_change'
              )
            } finally {
              db.close()
            }
          },
          { timeout: 15_000 },
        )
        .toBe(true)

      await new Promise((r) => setTimeout(r, 250))
      expect(tgSentMessages.length).toBe(tgSentBeforeCrash + 2)

      const extraSecrets = [
        ['embedding.secret', 'sk-EMBED-LIVE-SECRET-DO-NOT-LEAK'],
        ['embedding.secret.part', 'sk-EMBED-PART-LIVE-SECRET-DO-NOT-LEAK'],
        ['search.secret', 'tvly-SEARCH-LIVE-SECRET-DO-NOT-LEAK'],
        ['langfuse.secret', 'sk-lf-LIVE-SECRET-DO-NOT-LEAK'],
        ['custom-plugin.secret', 'sk-CUSTOM-PLUGIN-LIVE-SECRET-DO-NOT-LEAK'],
      ] as const
      for (const [name, val] of extraSecrets) {
        writeFileSync(join(homeDir, name), val, { mode: 0o600 })
      }
      mkdirSync(join(homeDir, 'cache', 'spillover'), { recursive: true, mode: 0o700 })
      writeFileSync(join(homeDir, 'cache', 'spillover', 'call_live.txt'), 'SPILLOVER_DO_NOT_BACKUP')
      writeFileSync(join(homeDir, 'transient-upload.part'), 'PARTIAL_UPLOAD_DO_NOT_BACKUP')
      expect(existsSync(join(homeDir, 'browser-profile'))).toBe(true)
      expect(existsSync(join(homeDir, 'channels.secret'))).toBe(true)
      expect(existsSync(join(homeDir, 'model.secret'))).toBe(true)

      await activeServer.stop()
      activeServer = null

      const backupCli = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'tools/backup.ts', backupDir],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, AIDE_HOME: homeDir },
          encoding: 'utf8',
        },
      )
      expect(backupCli.status, backupCli.stderr).toBe(0)

      const backedUpFiles = walkRelativeFiles(backupDir)
      for (const rel of backedUpFiles) {
        expect(rel).not.toMatch(/\.secret($|\.)/i)
        expect(rel).not.toContain('browser-profile')
        expect(rel).not.toContain('cache')
        expect(rel).not.toContain('spillover')
        expect(rel).not.toMatch(/\.part$/i)
      }
      const forbiddenTokens = [
        'sk-LIVE-PRIMARY-MODEL-SECRET-DO-NOT-LEAK',
        'sec_FEISHU_LIVE_SECRET_DO_NOT_LEAK',
        '88888:TG_LIVE_SECRET_DO_NOT_LEAK',
        ...extraSecrets.map(([, v]) => v),
      ]
      for (const rel of backedUpFiles) {
        const rawBytes = readFileSync(join(backupDir, rel))
        for (const secretVal of forbiddenTokens) {
          expect(
            rawBytes.includes(Buffer.from(secretVal, 'utf8')),
            `${rel} leaked ${secretVal}`,
          ).toBe(false)
        }
      }

      const restoreCli = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'tools/restore.ts', backupDir, restoredHome],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        },
      )
      expect(restoreCli.status, restoreCli.stderr).toBe(0)
      const restoreSummary = JSON.parse(restoreCli.stdout) as {
        topics: number
        missingAttachments: string[]
        missingArtifacts: string[]
        compactedTurns: number
        artifacts: number
        delegations: number
      }
      expect(restoreSummary).toMatchObject({
        topics: expect.any(Number),
        missingAttachments: [],
        missingArtifacts: [],
      })
      expect(restoreSummary.topics).toBeGreaterThanOrEqual(2)
      expect(restoreSummary.compactedTurns).toBeGreaterThanOrEqual(1)
      expect(restoreSummary.artifacts).toBeGreaterThanOrEqual(1)
      expect(restoreSummary.delegations).toBeGreaterThanOrEqual(1)

      writeFileSync(
        join(restoredHome, 'model.secret'),
        JSON.stringify({
          base: `${modelOrigin}/v1`,
          model: 'v2-acceptance-model',
          key: 'sk-restored-host-key',
        }),
        { mode: 0o600 },
      )
      restoredServer = await spawnCompiledServer(restoredHome, serverEnv)

      const restoredCtx = await browser.newContext({ viewport: { width: 1380, height: 900 } })
      const restoredPage = await restoredCtx.newPage()
      await restoredPage.goto(restoredServer.origin)
      await restoredPage.getByLabel('密码', { exact: true }).fill(PASSWORD)
      await restoredPage.getByRole('button', { exact: true, name: '登录' }).click()

      await restoredPage
        .getByRole('article')
        .filter({ hasText: '崩溃恢复后已幂等接续并精确送达一次' })
        .waitFor({ state: 'visible', timeout: 10_000 })
      await restoredPage
        .getByRole('article')
        .filter({ hasText: '队列尾随消息也在重启后按序精确送达一次' })
        .waitFor({ state: 'visible', timeout: 10_000 })

      const openRestoredArt = restoredPage
        .getByRole('button', { name: '打开产物 莫干山竹林手冲周末方案', exact: true })
        .last()
      await openRestoredArt.click()
      const restoredDrawer = restoredPage.getByRole('complementary', { exact: true, name: '产物预览' })
      await restoredDrawer.waitFor({ state: 'visible', timeout: 6_000 })
      await expect
        .poll(async () => (await restoredDrawer.textContent().catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('若遇阵雨改访庾村钟楼独立书店')
      await restoredDrawer.getByRole('button', { exact: true, name: '关闭产物预览' }).click()

      const topicTitle = '帮我规划莫干山露营行程，预定链接 https://moganshan-camp.example.com'.slice(0, 31) + '…'
      await restoredPage.getByRole('button', { name: '打开话题 ' + topicTitle, exact: true }).click()
      await restoredPage
        .locator('.chat-turn')
        .filter({ hasText: 'https://moganshan-camp.example.com/booking/v2.4.0' })
        .first()
        .waitFor({ state: 'visible', timeout: 6_000 })
      await sendWebTurn(
        restoredPage,
        '恢复后请再核对一次第一轮提到的确认码、具体接驳点、预定链接和预算分别是多少？',
        '确认码 MG-8842，接驳点为庾村文化市集北门二号接驳点',
      )

      await restoredPage.getByRole('button', { name: '资料与记忆', exact: true }).click()
      const restoredCore = restoredPage.getByRole('region', { exact: true, name: '核心画像' })
      await expect
        .poll(async () => (await restoredCore.textContent().catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('用户常驻城市为杭州')

      await restoredPage.getByRole('button', { name: '委托与产物', exact: true }).click()
      await expect
        .poll(async () => (await restoredPage.textContent('body').catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('莫干山步道静默巡检')

      await restoredCtx.close()
    } finally {
      control.holdCrashTurn = false
      releaseCrashTurn()
      await browser?.close().catch(() => {})
      await activeServer?.stop().catch(() => {})
      await restoredServer?.stop().catch(() => {})
      for (const s of feishuSockets) s.destroy()
      feishuServer.closeAllConnections()
      feishuServer.close()
      tgServer.closeAllConnections()
      tgServer.close()
      fixtureServer.closeAllConnections()
      fixtureServer.close()
      modelServer.closeAllConnections()
      modelServer.close()
      rmSync(homeDir, { recursive: true, force: true })
      rmSync(backupParentDir, { recursive: true, force: true })
      rmSync(restoredParentDir, { recursive: true, force: true })
    }
  },
)
