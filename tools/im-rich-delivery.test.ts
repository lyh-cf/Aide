import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { startScriptedSseModel } from './channels-fixture.js'
import { startMockFeishuServer, startMockTelegramServer } from './channels-mocks.js'

function countMarkdownTables(md: string): number {
  const lines = md.split('\n')
  let count = 0
  let inFence = false
  for (let i = 0; i < lines.length - 1; i++) {
    if (/^\s*```/.test(lines[i]!)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (/^\|.+\|/.test(lines[i]!.trim()) && /^\|\s*[-:]+[-|\s:]*\|/.test(lines[i + 1]!.trim())) {
      count++
    }
  }
  return count
}

test(
  '飞书出站含 Markdown 回复与主动巡检早报统一渲染为飞书交互卡片 2.0（宽屏填满、单卡<=30KB且<=5表），Telegram 出站渲染安全富文本且不裸露 ** 符号，超长代码块跨分片保留缩进并在明确 400 拒绝时单分片降级干净纯文本',
  { timeout: 25_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-im-rich-'))
    const db = openDatabase(home)
    const tg = await startMockTelegramServer()
    const feishu = await startMockFeishuServer()

    const richMarkdownReply = [
      '已开启 **技术文章早报** 巡检（每天 **08:00**）。',
      '',
      '- 来源：[官方文章列表](https://example.com/articles)',
      '- 规则：有新文章才提醒你，无更新不打扰',
      '',
      '| 日期 | 标题 |',
      '|---|---|',
      '| 12/22 | Building reliable background agents & `<safe>` |',
      '',
      '```python',
      'def check():',
      '    return "indented_4_spaces"',
      '```',
    ].join('\n')

    const sixTablesAndLongCode = [
      ...Array.from({ length: 6 }, (_, i) =>
        [
          `### 分组 ${i + 1}`,
          '| 项目 | 状态 |',
          '|---|---|',
          `| 模块 ${i + 1} | **正常** |`,
        ].join('\n'),
      ),
      '```ts',
      ...Array.from({ length: 140 }, (_, i) => `function step_${i}() {\n    return ${i} < ${i + 1} && true\n}`),
      '```',
    ].join('\n\n')

    let nextReply = richMarkdownReply
    const model = await startScriptedSseModel(({ prompt }) => {
      if (prompt.includes('来自飞书的提问')) {
        expect(prompt).toMatch(/feishu|飞书/i)
      }
      return { answer: () => nextReply }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'test-rich-im', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const clock = { now: Date.parse('2026-12-22T09:00:00+08:00') }
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { attachments, model: account.model })
    const delegations = openDelegations(db)
    const notifications = openNotifications(db)
    const scheduler = openScheduler(db, { clock: () => clock.now })
    const chat = openChat(db, account.model, delegations, undefined, () => null, {
      home,
      attachments,
      artifacts,
      notify: (event) => notifications.enqueue(event, clock.now),
      configureSchedule: (d, p) => scheduler.configure(d, p),
      clock: () => clock.now,
    })
    const channels = openChannels(db, home, chat, {
      attachments,
      artifacts,
      notifications,
      clock: () => clock.now,
      telegramPollTimeoutSeconds: 0,
      retryDelayMs: 50,
    })
    scheduler.register('agent', (id, at) => chat.runDelegation(id, at))

    try {
      const feishuSave = await channels.configureFeishu({
        appId: feishu.validAppId,
        appSecret: feishu.validAppSecret,
        enabled: true,
        apiBase: feishu.origin,
        allowedOpenIds: ['ou_rich_1'],
      })
      expect(feishuSave.status).toBe(200)
      const tgSave = await channels.configureTelegram({
        botToken: tg.validToken,
        enabled: true,
        apiBase: tg.origin,
        allowedChatIds: ['99001'],
      })
      expect(tgSave.status).toBe(200)
      feishu.sentMessages.length = 0
      tg.sentMessages.length = 0

      // 1. Feishu Markdown reply -> unified Card 2.0 (interactive, schema 2.0, width_mode fill)
      channels.enqueueInbound('feishu', {
        externalMessageId: 'om_ask_rich_1',
        senderId: 'ou_rich_1',
        chatId: 'ou_rich_1',
        payload: { text: '来自飞书的提问：帮我确认巡检规则', media: [] },
      })
      await channels.waitForIdle()

      expect(feishu.sentMessages.length).toBeGreaterThanOrEqual(1)
      const cardMsg = feishu.sentMessages[0]!
      expect(cardMsg.msgType).toBe('interactive')
      expect(cardMsg.rawBytes).toBeLessThanOrEqual(30_000)
      expect(cardMsg.content).toMatchObject({
        schema: '2.0',
        config: expect.objectContaining({ width_mode: 'fill' }),
        body: {
          elements: expect.arrayContaining([
            expect.objectContaining({ tag: 'markdown' }),
          ]),
        },
      })

      // 2. Telegram Markdown reply -> rich HTML or explicit entities, zero raw ** markers, 4-space indent preserved
      channels.enqueueInbound('telegram', {
        externalMessageId: '99001:2',
        senderId: '99001',
        chatId: '99001',
        payload: { text: '来自 Telegram 的提问', media: [] },
      })
      await channels.waitForIdle()
      expect(tg.sentMessages.length).toBeGreaterThanOrEqual(1)
      const tgMsg = tg.sentMessages[0]!
      expect(Boolean(tgMsg.parseMode || (tgMsg.entities && tgMsg.entities.length > 0))).toBe(true)
      expect(tgMsg.text).not.toContain('**技术文章早报**')
      expect(tgMsg.text).toContain('    return "indented_4_spaces"')

      // 3. Multi-table (>5 tables) + >4000-char code block chunking preserves indentation and keeps <=5 tables per Feishu Card 2.0
      feishu.sentMessages.length = 0
      tg.sentMessages.length = 0
      nextReply = sixTablesAndLongCode
      channels.enqueueInbound('feishu', {
        externalMessageId: 'om_ask_huge_1',
        senderId: 'ou_rich_1',
        chatId: 'ou_rich_1',
        payload: { text: '发一份含 6 张表和长代码的报告', media: [] },
      })
      channels.enqueueInbound('telegram', {
        externalMessageId: '99001:3',
        senderId: '99001',
        chatId: '99001',
        payload: { text: '发一份含 6 张表和长代码的报告', media: [] },
      })
      await channels.waitForIdle()

      expect(feishu.sentMessages.length).toBeGreaterThanOrEqual(2)
      for (const m of feishu.sentMessages) {
        expect(m.msgType).toBe('interactive')
        expect(m.rawBytes).toBeLessThanOrEqual(30_000)
        const elements = ((m.content.body as { elements?: { content?: string }[] })?.elements ?? [])
        const mdText = elements.map((e) => e.content ?? '').join('\n')
        expect(countMarkdownTables(mdText)).toBeLessThanOrEqual(5)
      }
      expect(tg.sentMessages.length).toBeGreaterThanOrEqual(2)
      for (const m of tg.sentMessages) {
        expect(m.text.length).toBeLessThanOrEqual(4096)
      }
      const joinedTg = tg.sentMessages.map((m) => m.text).join('\n')
      expect(joinedTg).toContain('    return 139 < 140')

      // 4. Explicit HTTP 400 parse rejection degrades cleanly to stripped plain text without raw **
      tg.sentMessages.length = 0
      nextReply = '降级测试：**加粗标题** 与 `inline_code`'
      tg.rejectNextRichMessages(1)
      channels.enqueueInbound('telegram', {
        externalMessageId: '99001:4',
        senderId: '99001',
        chatId: '99001',
        payload: { text: '测试富文本被拒降级', media: [] },
      })
      await channels.waitForIdle()
      expect(tg.sentMessages).toHaveLength(1)
      expect(tg.sentMessages[0]!.parseMode).toBeUndefined()
      expect(tg.sentMessages[0]!.text).not.toContain('**')
      expect(tg.sentMessages[0]!.text).toContain('加粗标题')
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
