import { expect, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { downloadFeishuResource, downloadTelegramFile, fetchFeishuWsEndpoint, openChannels } from '../apps/server/src/modules/channels/index.js'
import { formatClarificationForChannel, openChat, type MainDeliveryEvent } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { resolveChromeBinary, readRawBody, startScriptedSseModel } from './channels-fixture.js'
import { startMockTelegramServer, startMockFeishuServer } from './channels-mocks.js'

test.skipIf(process.platform !== 'darwin')('Chromium 包缺少框架或框架目录为空时直接回退系统浏览器', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-chrome-'))
  const contents = join(root, 'Chromium.app/Contents')
  const binary = join(contents, 'MacOS/Chromium')
  const bundled = vi.spyOn(chromium, 'executablePath').mockReturnValue(binary)
  try {
    const fallback = resolveChromeBinary()
    expect(fallback).not.toBe(binary)
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    writeFileSync(binary, '')
    expect(resolveChromeBinary()).toBe(fallback)
    mkdirSync(join(contents, 'Frameworks'))
    expect(resolveChromeBinary()).toBe(fallback)
    writeFileSync(join(contents, 'Frameworks/Chromium.framework'), '')
    expect(resolveChromeBinary()).toBe(binary)
  } finally {
    bundled.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Telegram 和飞书逐字投递澄清卡，长卡分片后仍保留价格区间和标点', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-im-clarification-'))
  const db = openDatabase(home)
  const tg = await startMockTelegramServer()
  const feishu = await startMockFeishuServer()
  const intro = '按 *预算* _范围_ 选择 `代码` [A]'
  const options = Array.from({ length: 6 }, (_, i) => ({
    label: `${(i + 1) * 100}~${(i + 2) * 100}元`,
    description: '含税及配送费用'.repeat(28),
  }))
  const questions = ['餐费', '交通', '住宿'].map(name => ({
    question: name + '预算？' + '按人均金额计算。'.repeat(16), options,
  }))
  const model = await startScriptedSseModel(() => ({ tool: 'ask_user', args: { intro, questions } }))
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.origin + '/v1', model: 'sample', key: 'sk-test' }))
  const attachments = openAttachments(db, home)
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { home, attachments })
  const channels = openChannels(db, home, chat, { attachments, telegramPollTimeoutSeconds: 0 })
  try {
    await channels.configureTelegram({
      enabled: true, apiBase: tg.origin, botToken: tg.validToken, allowedChatIds: ['701'],
    })
    await channels.configureFeishu({
      enabled: true, apiBase: feishu.origin, appId: feishu.validAppId, appSecret: feishu.validAppSecret,
      allowedOpenIds: ['ou_1'],
    })
    for (const [channel, chatId] of [['telegram', '701'], ['feishu', 'ou_1']] as const) {
      channels.enqueueInbound(channel, {
        externalMessageId: randomUUID(), senderId: chatId, chatId, payload: { text: '安排周末出行', media: [] },
      })
      await channels.waitForIdle()
    }
    const prompt = formatClarificationForChannel(chat.timeline().at(-1)!.clarification!)
    expect(prompt).toContain(intro)
    expect(prompt).toContain('A. 100~200元')
    expect(prompt).toContain('B. 200~300元')
    expect(tg.sentMessages.length).toBeGreaterThan(1)
    for (const part of tg.sentMessages) {
      expect(part.entities).toBeUndefined()
      expect(part.parseMode).toBeUndefined()
      expect(part.text.length).toBeLessThanOrEqual(4096)
    }
    expect(tg.sentMessages.map(m => m.text).join('')).toBe(prompt)
    expect(feishu.sentMessages.length).toBeGreaterThan(1)
    for (const part of feishu.sentMessages) expect(part.msgType).toBe('text')
    expect(feishu.sentMessages.map(m => m.content.text).join('')).toBe(prompt)
  } finally {
    await channels.shutdown()
    await model.close()
    await tg.close()
    await feishu.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test(
  '主动委托跨端推送与 session:main 串行 FIFO：周期委托新发现双端推送、NO_REPLY 严格 0 外发、免打扰安静时段延后投递与三端并发保序',
  { timeout: 30_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-proactive-push-'))
    const tg = await startMockTelegramServer()
    const feishu = await startMockFeishuServer()
    const clock = { now: Date.parse('2026-12-20T09:00:00+08:00') }

    const db = openDatabase(home)
    const attachments = openAttachments(db, home)
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const notifications = openNotifications(db)
    const delegations = openDelegations(db)
    const scheduler = openScheduler(db, { clock: () => clock.now })

    let patrolRunCount = 0
    const model = await startScriptedSseModel(({ prompt, toolOutputs }) => {
      if (prompt.includes('现在执行委托「周末演出盯盘」')) {
        if (toolOutputs.length === 0 && patrolRunCount === 0) {
          return {
            tool: 'create_artifact',
            args: {
              title: '本周演出速递.md',
              content: '# 本周演出速递\n\n周六晚大剧院交响乐加场开票。',
              summary: '周六晚交响乐加场开票',
            },
          }
        }
        patrolRunCount += 1
        if (patrolRunCount === 1) {
          return { answer: () => '发现周六交响乐新加场开票，已附上速递报告。' }
        }
        if (patrolRunCount === 2) {
          return { answer: () => 'NO_REPLY' }
        }
        return { answer: () => '深夜巡检发现周日室内弦乐四重奏余票释放。' }
      }
      return {
        answer: () => `顺序回答(${prompt.slice(-12)})`,
      }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const chat = openChat(db, account.model, delegations, undefined, () => null, {
      home,
      clock: () => clock.now,
      attachments,
      artifacts,
      notify: (input) => notifications.enqueue(input, clock.now),
      configureSchedule: (d, p) => scheduler.configure(d, p),
    })
    scheduler.register('agent', (d, at) => chat.runDelegation(d, at))

    const channels = openChannels(db, home, chat, {
      attachments,
      artifacts,
      notifications,
      clock: () => clock.now,
      telegramPollTimeoutSeconds: 0,
      retryDelayMs: 50,
    })

    try {
      const tgCfg = await channels.configureTelegram({
        enabled: true,
        apiBase: tg.origin,
        botToken: tg.validToken,
        allowedChatIds: ['88001'],
      })
      expect(tgCfg.status).toBe(200)

      const fsCfg = await channels.configureFeishu({
        enabled: true,
        apiBase: feishu.origin,
        appId: feishu.validAppId,
        appSecret: feishu.validAppSecret,
        allowedOpenIds: ['ou_owner_001'],
      })
      expect(fsCfg.status).toBe(200)

      const originTurn = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(
        originTurn,
        '盯紧周末音乐会开票',
        clock.now,
      )
      const sub = delegations.createScheduled(
        originTurn,
        {
          goal: '周末演出盯盘',
          source: '公开票务',
          budget: 0,
          deliverable: '发现新场次开票时汇总通知',
          acceptance: '无新变化时静默',
          stop: '取消时停止',
        },
        {
          purpose: 'agent',
          kind: 'fixed_interval',
          timezone: 'Asia/Shanghai',
          everyMs: 3_600_000,
          at: clock.now + 3_600_000,
          firstBehavior: 'notify',
        },
        clock.now,
      )!

      clock.now += 3_600_000 + 100
      await scheduler.tick()

      await expect.poll(() => tg.sentMessages.length, { timeout: 6_000 }).toBe(1)
      await expect.poll(() => tg.sentDocuments.length, { timeout: 6_000 }).toBe(1)
      await expect
        .poll(() => feishu.sentMessages.filter((m) => m.msgType === 'interactive').length, {
          timeout: 6_000,
        })
        .toBe(1)
      await expect
        .poll(() => feishu.sentMessages.filter((m) => m.msgType === 'file').length, {
          timeout: 6_000,
        })
        .toBe(1)

      expect(tg.sentMessages[0]!.text).toContain('周六交响乐新加场开票')
      expect(feishu.sentMessages[0]?.content).toMatchObject({
        schema: '2.0',
        config: { wide_screen_mode: true, width_mode: 'fill' },
        body: { elements: [{ tag: 'markdown', content: expect.stringContaining('周六交响乐新加场开票') }] },
      })
      expect(tg.sentDocuments[0]!.filename).toContain('本周演出速递')

      clock.now += 3_600_000 + 100
      await scheduler.tick()
      await new Promise((r) => setTimeout(r, 150))

      expect(tg.sentMessages).toHaveLength(1)
      expect(tg.sentDocuments).toHaveLength(1)
      expect(feishu.sentMessages).toHaveLength(2)

      clock.now = Date.parse('2026-12-20T23:30:00+08:00')
      await chat.runDelegation(sub.id, clock.now)
      await new Promise((r) => setTimeout(r, 120))
      expect(tg.sentMessages).toHaveLength(1)
      expect(feishu.sentMessages).toHaveLength(2)

      clock.now = Date.parse('2026-12-21T07:05:00+08:00')
      const flushed = await channels.flushDeferred(clock.now)
      expect(flushed).toBe(1)
      expect(tg.sentMessages).toHaveLength(2)
      expect(tg.sentMessages[1]!.text).toContain('弦乐四重奏')
      expect(feishu.sentMessages).toHaveLength(3)

      const webTurnId = randomUUID()
      expect(
        chat.ask({
          id: webTurnId,
          topic: MAIN_TOPIC_ID,
          question: '第一条来自桌面Web',
        }),
      ).toBe(202)
      channels.enqueueInbound('telegram', {
        externalMessageId: '88001:501',
        senderId: '88001',
        chatId: '88001',
        payload: { text: '第二条来自Telegram', media: [] },
      })
      channels.enqueueInbound('feishu', {
        externalMessageId: 'om_seq_502',
        senderId: 'ou_owner_001',
        chatId: 'ou_owner_001',
        payload: { text: '第三条来自飞书', media: [] },
      })

      await channels.waitForIdle()
      await expect
        .poll(() => chat.timeline(MAIN_TOPIC_ID).every((t) => t.state === 'done'), {
          timeout: 8_000,
        })
        .toBe(true)

      const chatOnly = chat
        .timeline(MAIN_TOPIC_ID)
        .filter((t) => t.kind === 'chat' && t.id !== originTurn)
      expect(chatOnly.map((t) => [t.sourceChannel, t.question])).toEqual([
        ['web', '第一条来自桌面Web'],
        ['telegram', '第二条来自Telegram'],
        ['feishu', '第三条来自飞书'],
      ])
      expect(tg.sentMessages).toHaveLength(3)
      expect(feishu.sentMessages.filter((m) => m.msgType === 'interactive')).toHaveLength(2)
      expect(feishu.sentMessages.filter((m) => m.msgType === 'text')).toHaveLength(1)
    } finally {
      await channels.shutdown()
      await model.close()
      await tg.close()
      await feishu.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  '真实 Chromium 端到端 Web UI 闭环：在「设置 → 双向消息通道」配置测试飞书与 Telegram，手机端发消息实时在 Web 主对话呈现「来自飞书 / 来自 Telegram」徽标与产物预览',
  { timeout: 45_000 },
  async () => {
    const serverEntry = fileURLToPath(
      new URL('../apps/server/dist/main.js', import.meta.url),
    )
    const webIndex = fileURLToPath(
      new URL('../apps/web/dist/index.html', import.meta.url),
    )
    expect(existsSync(serverEntry)).toBe(true)
    expect(existsSync(webIndex)).toBe(true)

    const tg = await startMockTelegramServer()
    const feishu = await startMockFeishuServer()

    const model = await startScriptedSseModel(({ prompt, toolOutputs }) => {
      if (prompt.includes('Telegram手机端发来的周末攻略请求')) {
        if (toolOutputs.length === 0) {
          return {
            tool: 'create_artifact',
            args: {
              title: '手机跨端同步攻略.md',
              content:
                '# 手机跨端同步攻略\n\n## 行程亮点\n\n飞书与 Telegram 双向消息实时汇聚到桌面主对话。',
              summary: '手机与桌面主对话实时同步攻略',
            },
          }
        }
        return {
          answer: () => '已从 Telegram 收到你的请求，生成《手机跨端同步攻略.md》并同步到主对话。',
        }
      }
      return {
        answer: () => '已收到你在飞书手机端发来的消息，桌面主对话已同步记录。',
      }
    })

    const homeDir = mkdtempSync(join(tmpdir(), 'aide-live-ui-channels-'))
    writeFileSync(
      join(homeDir, 'model.secret'),
      JSON.stringify({
        base: `${model.origin}/v1`,
        model: 'sample',
        key: 'sk-test',
      }),
      { mode: 0o600 },
    )

    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        PORT: '0',
        AIDE_HOME: homeDir,
        AIDE_MODEL_BASE: `${model.origin}/v1`,
        AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const address = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()),
      once(child, 'exit').then(() => {
        throw Error('Aide server exited during startup')
      }),
    ])
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(address).not.toContain(':3765')

    const executablePath = resolveChromeBinary()
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    })

    try {
      const context = await browser.newContext({ viewport: { width: 1380, height: 900 } })
      const page = await context.newPage()
      await page.goto(address)

      await page.getByLabel('密码').fill('test-only-passphrase')
      await page.getByRole('button', { name: '创建账户' }).click()
      await page.getByLabel('助手名称').waitFor({ state: 'visible', timeout: 5_000 })

      await page.getByRole('button', { name: '双向消息通道' }).click()
      await page
        .getByRole('heading', { name: '双向消息通道（飞书 / Telegram）' })
        .waitFor({ state: 'visible', timeout: 5_000 })

      const feishuPanel = page.getByRole('form', { name: '飞书机器人配置' })
      await feishuPanel.getByLabel('飞书服务地址').fill(feishu.origin)
      await feishuPanel.getByLabel('飞书 App ID').fill(feishu.validAppId)
      await feishuPanel.getByLabel('飞书 App Secret').fill(feishu.validAppSecret)
      await feishuPanel.getByRole('button', { name: '测试飞书连接' }).click()
      await feishuPanel
        .getByText(`飞书应用鉴权验证成功（${feishu.validAppId}）`)
        .waitFor({ state: 'visible', timeout: 5_000 })
      await feishuPanel.getByRole('button', { name: '启用并保存飞书' }).click()

      await expect
        .poll(
          async () =>
            (await feishuPanel.getByLabel('飞书通道状态').textContent().catch(() => '')) ?? '',
          { timeout: 8_000 },
        )
        .toContain('长连接在线')

      const tgPanel = page.getByRole('form', { name: 'Telegram Bot 配置' })
      await tgPanel.getByLabel('Telegram 服务地址').fill(tg.origin)
      await tgPanel.getByLabel('Telegram Bot Token').fill(tg.validToken)
      await tgPanel.getByRole('button', { name: '测试 Telegram 连接' }).click()
      await tgPanel
        .getByText('Telegram 连通验证成功（@aide_personal_bot）')
        .waitFor({ state: 'visible', timeout: 5_000 })
      await tgPanel.getByRole('button', { name: '启用并保存 Telegram' }).click()

      await expect
        .poll(
          async () =>
            (await tgPanel.getByLabel('Telegram 通道状态').textContent().catch(() => '')) ?? '',
          { timeout: 8_000 },
        )
        .toContain('轮询在线 (@aide_personal_bot)')

      const initialUiCode = (await page.getByLabel('通道配对码').textContent())?.trim() ?? ''
      expect(initialUiCode).toMatch(/^\d{6}$/)
      await page.getByRole('button', { name: '刷新配对码' }).click()
      await expect
        .poll(
          async () => ((await page.getByLabel('通道配对码').textContent().catch(() => '')) ?? '').trim(),
          { timeout: 5_000 },
        )
        .not.toBe(initialUiCode)
      const uiPairingCode = ((await page.getByLabel('通道配对码').textContent()) ?? '').trim()
      expect(uiPairingCode).toMatch(/^\d{6}$/)

      await page.getByRole('button', { name: '主对话', exact: true }).click()

      feishu.sendReceiveMessageEvent({
        seqId: 501n,
        messageId: 'om_live_ui_1',
        openId: 'ou_live_owner',
        chatType: 'p2p',
        messageType: 'text',
        content: { text: `/pair ${uiPairingCode} 飞书手机端发来的实时问候` },
        gzip: true,
      })

      const feishuTurn = page
        .getByRole('article')
        .filter({ hasText: '飞书手机端发来的实时问候' })
      await feishuTurn.waitFor({ state: 'visible', timeout: 10_000 })
      await feishuTurn.getByText('来自飞书').waitFor({ state: 'visible', timeout: 5_000 })
      await feishuTurn
        .getByText('已收到你在飞书手机端发来的消息')
        .waitFor({ state: 'visible', timeout: 8_000 })

      tg.pushMessage({
        message_id: 801,
        chat: { id: 66001, type: 'private' },
        from: { id: 66001, is_bot: false },
        text: `/pair ${uiPairingCode} Telegram手机端发来的周末攻略请求`,
      })

      const tgTurn = page
        .getByRole('article')
        .filter({ hasText: 'Telegram手机端发来的周末攻略请求' })
      await tgTurn.waitFor({ state: 'visible', timeout: 10_000 })
      await tgTurn.getByText('来自 Telegram').waitFor({ state: 'visible', timeout: 5_000 })

      const artifactBtn = tgTurn.getByRole('button', {
        name: '打开产物 手机跨端同步攻略.md',
      })
      await artifactBtn.waitFor({ state: 'visible', timeout: 8_000 })
      await artifactBtn.click()

      const drawer = page.getByRole('complementary', { name: '产物预览' })
      await drawer.waitFor({ state: 'visible', timeout: 5_000 })
      await expect
        .poll(async () => (await drawer.textContent().catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('飞书与 Telegram 双向消息实时汇聚到桌面主对话')

      await expect
        .poll(() => tg.sentDocuments.length, { timeout: 6_000 })
        .toBe(1)
      expect(tg.sentDocuments[0]!.filename).toContain('手机跨端同步攻略')
    } finally {
      await browser.close().catch(() => {})
      if (child.exitCode === null && !child.signalCode) {
        child.kill()
        await once(child, 'exit').catch(() => {})
      }
      await model.close()
      await tg.close()
      await feishu.close()
      rmSync(homeDir, { recursive: true, force: true })
    }
  },
)

test('飞书 WS 节点获取默认请求 /callback/ws/endpoint（仅 HTTP 404 回退嵌套路径），且 IM 大附件流式直写磁盘并在超限时立即清理临时文件', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'aide-im-stream-'))
  const seenWsPaths: string[] = []
  let mode: 'primary' | 'nested-only' | 'primary-500' = 'primary'

  const stubServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    await readRawBody(req)

    if (url.pathname === '/callback/ws/endpoint') {
      seenWsPaths.push(url.pathname)
      if (mode === 'nested-only') {
        res.writeHead(404)
        res.end('not found')
        return
      }
      if (mode === 'primary-500') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 500, msg: 'upstream error' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { URL: 'wss://primary.feishu.test/ws' } }))
      return
    }

    if (url.pathname === '/open-apis/callback/ws/endpoint') {
      seenWsPaths.push(url.pathname)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { URL: 'wss://fallback.feishu.test/ws' } }))
      return
    }

    if (url.pathname.endsWith('/getFile')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { file_path: 'videos/sample.mp4' } }))
      return
    }

    if (url.pathname.startsWith('/file/bot') || url.pathname.includes('/resources/')) {
      const overflow = url.pathname.includes('overflow') || url.searchParams.get('type') === 'file'
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const chunk = Buffer.alloc(64 * 1024, 0x41)
      const count = overflow ? 20 : 4
      for (let i = 0; i < count; i++) {
        if (res.destroyed) break
        res.write(chunk)
      }
      res.end()
      return
    }

    res.writeHead(404)
    res.end()
  })

  stubServer.listen(0, '127.0.0.1')
  await once(stubServer, 'listening')
  const origin = `http://127.0.0.1:${(stubServer.address() as { port: number }).port}`

  try {
    const primary = await fetchFeishuWsEndpoint({
      apiBase: origin,
      appId: 'cli_1',
      appSecret: 'sec_1',
    })
    expect(primary.wsUrl).toBe('wss://primary.feishu.test/ws')
    expect(seenWsPaths).toEqual(['/callback/ws/endpoint'])

    seenWsPaths.length = 0
    mode = 'nested-only'
    const fallback = await fetchFeishuWsEndpoint({
      apiBase: origin,
      appId: 'cli_1',
      appSecret: 'sec_1',
    })
    expect(fallback.wsUrl).toBe('wss://fallback.feishu.test/ws')
    expect(seenWsPaths).toEqual(['/callback/ws/endpoint', '/open-apis/callback/ws/endpoint'])

    seenWsPaths.length = 0
    mode = 'primary-500'
    await expect(
      fetchFeishuWsEndpoint({
        apiBase: origin,
        appId: 'cli_1',
        appSecret: 'sec_1',
      }),
    ).rejects.toThrow()
    expect(seenWsPaths).toEqual(['/callback/ws/endpoint'])

    const okFeishu = await downloadFeishuResource({
      apiBase: origin,
      getToken: async () => 't-ok',
      messageId: 'om_1',
      resourceKey: 'img_1',
      resourceType: 'image',
      tempDir,
      maxBytes: 512 * 1024,
    })
    expect(okFeishu.bytes).toBe(256 * 1024)
    expect(existsSync(okFeishu.tempPath)).toBe(true)
    await okFeishu.cleanup()
    expect(existsSync(okFeishu.tempPath)).toBe(false)

    await expect(
      downloadFeishuResource({
        apiBase: origin,
        getToken: async () => 't-ok',
        messageId: 'om_2',
        resourceKey: 'big_1',
        resourceType: 'file',
        tempDir,
        maxBytes: 512 * 1024,
      }),
    ).rejects.toThrow(/超过 256 MiB 上限/)
    expect(readdirSync(tempDir)).toEqual([])

    const okTg = await downloadTelegramFile({
      apiBase: origin,
      botToken: '123:ABC',
      fileId: 'fid_1',
      tempDir,
      maxBytes: 512 * 1024,
    })
    expect(okTg.bytes).toBe(256 * 1024)
    expect(existsSync(okTg.tempPath)).toBe(true)
    await okTg.cleanup()
    expect(readdirSync(tempDir)).toEqual([])
  } finally {
    stubServer.closeAllConnections()
    stubServer.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('交互式长耗时 sandbox_exec 转入后台完成后，无 delegationId 也能将结果与 /outputs 产物主动推送到已配对的 Telegram 渠道', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-bg-im-push-'))
  const tg = await startMockTelegramServer()
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const account = openAccount(home, db)
  const artifacts = openArtifacts(db, home, { model: account.model, attachments })
  const delegations = openDelegations(db)
  const notifications = openNotifications(db)

  let deliverHook: (ev: MainDeliveryEvent) => void = () => {}
  const baseChat = openChat(db, account.model, delegations, undefined, undefined, {
    home,
    attachments,
    artifacts,
    onMainDelivery: (ev) => deliverHook(ev),
  })
  const chatWithHook = {
    ...baseChat,
    onMainDelivery: (fn: (ev: MainDeliveryEvent) => void | Promise<void>) => {
      deliverHook = (ev) => {
        void fn(ev)
      }
      return () => {
        deliverHook = () => {}
      }
    },
  }
  const channels = openChannels(db, home, chatWithHook, {
    attachments,
    artifacts,
    notifications,
    telegramPollTimeoutSeconds: 0,
    retryDelayMs: 50,
  })

  try {
    await channels.configureTelegram({
      apiBase: tg.origin,
      botToken: tg.validToken,
      allowedChatIds: ['778899'],
      enabled: true,
    })
    const { ref } = artifacts.createText({
      kind: 'data',
      title: '后台沙盒汇总.csv',
      content: 'item,count\nwidgets,128\n',
    })
    deliverHook({
      turnId: randomUUID(),
      question: '后台沙盒任务（python）',
      answer: '长耗时脚本执行完毕，已输出《后台沙盒汇总.csv》。',
      artifacts: [ref],
      backgroundJobId: 'bg-job-01',
      sourceChannel: 'telegram',
      at: Date.now(),
    })

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (tg.sentMessages.length === 0 || tg.sentDocuments.length === 0)) {
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(tg.sentMessages.length).toBeGreaterThanOrEqual(1)
    expect(tg.sentMessages[0]?.text).toContain('长耗时脚本执行完毕')
    expect(tg.sentDocuments.length).toBe(1)
    expect(tg.sentDocuments[0]?.filename).toContain('后台沙盒汇总')
  } finally {
    await channels.shutdown()
    db.close()
    await tg.close()
    rmSync(home, { recursive: true, force: true })
  }
})
