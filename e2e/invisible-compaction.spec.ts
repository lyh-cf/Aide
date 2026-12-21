import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { setup, start } from './fixture.js'

type StreamMsg = {
  role: string
  content: unknown
  tool_calls?: { id: string; function?: { name?: string } }[]
}

async function createCompactionProvider() {
  const streamRequests: { tools: string[]; messages: StreamMsg[] }[] = []

  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const input = JSON.parse(raw || '{}')

    if (!input.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }

    const tools = (input.tools ?? []).map(
      (t: { function?: { name?: string } }) => t.function?.name ?? '',
    )
    const messages: StreamMsg[] = input.messages ?? []
    streamRequests.push({ tools, messages })

    const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
    const question = String(lastUserIdx >= 0 ? messages[lastUserIdx]?.content ?? '' : '')
    const toolResults =
      lastUserIdx >= 0
        ? messages
            .slice(lastUserIdx)
            .filter((m) => m.role === 'tool')
            .map((m) => String(m.content))
        : []

    let toolCall: { name: string; args: Record<string, unknown> } | null = null
    let answer = ''

    if (question.includes('参考出行页 https://westlake-trip.example.com/plan/v1.8.0')) {
      answer =
        '已为您登记首轮行程：西溪湿地摇橹船确认码 XW-5519，上船点为周家村主码头三号泊位，凭码提前十五分钟登船。'
    } else if (question.includes('第一轮提到的摇橹船确认码、具体上船泊位')) {
      if (toolResults.length === 0) {
        toolCall = {
          name: 'session_search',
          args: { query: '摇橹船 泊位', scope: 'topic' },
        }
      } else if (toolResults.length === 1) {
        const hitId = /turn_id=([0-9a-f-]{36})/.exec(toolResults[0]!)?.[1] ?? ''
        toolCall = {
          name: 'session_search',
          args: { around_turn_id: hitId, window: 1 },
        }
      } else {
        const windowText = toolResults[1] ?? ''
        const hasPier = windowText.includes('周家村主码头三号泊位')
        const hasCode = windowText.includes('XW-5519')
        const allPromptText = JSON.stringify(messages)
        const hasHotelRule = allPromptText.includes('绝对不要推荐民宿，只住酒店')
        const hasBudget = allPromptText.includes('¥2,400')
        answer = `经回查首轮对话原文：摇橹船确认码为 ${hasCode ? 'XW-5519' : '未知'}，上船泊位为${hasPier ? '周家村主码头三号泊位' : '未知'}；同时严格保留预算 ${hasBudget ? '¥2,400' : '未知'} 与禁忌要求（${hasHotelRule ? '绝对不要推荐民宿，只住酒店' : '未知'}）。`
      }
    } else {
      answer =
        '已同步更新本阶段杭州行程餐饮动线、博物馆预约时段、晚间散步路线及雨天备选室内展馆安排，各项衔接预留充足时间。'.repeat(
          4,
        )
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = {
      id: `e2e-compact-${streamRequests.length}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'sample',
      choices: [
        toolCall
          ? {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${toolResults.length}`,
                    type: 'function',
                    function: {
                      name: toolCall.name,
                      arguments: JSON.stringify(toolCall.args),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            }
          : {
              index: 0,
              delta: { role: 'assistant', content: answer },
              finish_reason: 'stop',
            },
      ],
    }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to start provider')
  return {
    base: `http://127.0.0.1:${addr.port}/v1`,
    streamRequests,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('长对话触发无感压缩后网页无打断且可平滑上滚浏览全部原始轮次，追问首轮细节时通过 session_search 精准答出', async ({
  page,
}) => {
  const provider = await createCompactionProvider()
  const server = await start('0', {
    AIDE_MODEL_BASE: provider.base,
    AIDE_TOPIC_CONTEXT_TOKENS: '2800',
  })

  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('sk-test')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const input = page.getByLabel('输入消息', { exact: true })

    async function sendTurn(text: string, expectedSnippet: string) {
      const beforeCount = await page.locator('.chat-turn').count()
      await input.fill(text)
      await input.press('Enter')
      await expect(page.locator('.chat-turn')).toHaveCount(beforeCount + 1, { timeout: 10_000 })
      const currentTurn = page.locator('.chat-turn').nth(beforeCount)
      await expect(currentTurn).toContainText(expectedSnippet, { timeout: 10_000 })
      await expect(currentTurn.getByRole('button', { exact: true, name: '复制回答' })).toBeVisible()
    }

    await sendTurn(
      '帮我规划杭州周末行程，参考出行页 https://westlake-trip.example.com/plan/v1.8.0 ，住宿预算 ¥2,400，以后出差绝对不要推荐民宿，只住酒店。',
      '周家村主码头三号泊位',
    )

    for (let round = 2; round <= 8; round++) {
      await sendTurn(
        `第${round}轮行程细化：请继续补充第${round}个半日景点的步行接驳方案、茶室休息点、周边无障碍通道与摄影机位建议，保证节奏舒缓不赶路。`,
        '各项衔接预留充足时间',
      )
    }

    await expect
      .poll(() => {
        const db = new Database(join(server.dir, 'aide.sqlite'), { readonly: true })
        try {
          const row = db
            .prepare('SELECT compaction_count, compacted_through_rowid FROM chat_topics WHERE id = 1')
            .get() as { compaction_count: number; compacted_through_rowid: number }
          return row.compaction_count
        } finally {
          db.close()
        }
      })
      .toBeGreaterThanOrEqual(1)

    await expect(page.getByText('上下文已重置')).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.chat-turn')).toHaveCount(8)

    const scrollArea = page.locator('.conversation-scroll')
    await scrollArea.evaluate((el) => {
      el.scrollTop = 0
    })
    const firstArticle = page.locator('.chat-turn').first()
    await expect(firstArticle).toBeInViewport()
    await expect(firstArticle).toContainText('周家村主码头三号泊位')
    await expect(firstArticle).toContainText('XW-5519')

    await scrollArea.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })

    const requestCountBeforeRecall = provider.streamRequests.length
    await sendTurn(
      '第一轮提到的摇橹船确认码、具体上船泊位以及我的住宿禁忌是什么？',
      '摇橹船确认码为 XW-5519，上船泊位为周家村主码头三号泊位',
    )

    const firstRecallRequest = provider.streamRequests[requestCountBeforeRecall]!
    const activeHistoryBeforeTool = JSON.stringify(firstRecallRequest.messages.slice(1, -1))
    expect(activeHistoryBeforeTool).toContain('历史对话压缩检查点')
    expect(activeHistoryBeforeTool).not.toContain('周家村主码头三号泊位')

    const finalTurn = page.locator('.chat-turn').last()
    await expect(finalTurn).toContainText('¥2,400')
    await expect(finalTurn).toContainText('绝对不要推荐民宿，只住酒店')
    await expect(finalTurn).toContainText('回查会话原文')
    await expect(page.locator('.chat-turn')).toHaveCount(9)
  } finally {
    await server.stop()
    provider.close()
  }
})
