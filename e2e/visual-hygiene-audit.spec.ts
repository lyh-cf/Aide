import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { openDatabase } from '../apps/server/src/database.js'
import { auditLayout } from '../.agents/skills/verify-aide/scripts/layout-audit.mjs'
import { setup, startWithDelegationModel } from './fixture.js'

test('全站展开态与滚中态视觉卫生硬约束（桌面/窄屏、明暗主题、全部 <details> 展开、内联重命名与滚中态零违规）', async ({
  page,
}) => {
  test.setTimeout(90_000)
  const server = await startWithDelegationModel()
  const evidenceDir = mkdtempSync(join(tmpdir(), 'aide-e2e-hygiene-'))
  try {
    await setup(page, server.address)

    // Seed representative multi-turn, side-thread, delegation, artifact, memory, and library states
    const db = openDatabase(server.dir)
    try {
      const now = Date.now()
      const threadId = Number(
        db
          .prepare(
            "INSERT INTO chat_topics(kind, title, created, updated) VALUES('thread', '你是否已经连接我的飞书', ?, ?)",
          )
          .run(now - 3600_000, now - 1800_000).lastInsertRowid,
      )
      const longAnswer = Array.from(
        { length: 18 },
        (_, i) => `${i + 1}. **检查项 ${i + 1}**：确认长连接事件订阅与权限发布均已生效。`,
      ).join('\n\n')

      const artId = randomUUID()
      const artVerId = randomUUID()
      const artText = '# 周末徒步路线\n\n## 装备清单\n\n- 防滑徒步鞋\n- 保温水壶'
      mkdirSync(join(server.dir, 'artifacts'), { recursive: true })
      writeFileSync(join(server.dir, 'artifacts', artVerId), artText)
      const artSha = createHash('sha256').update(artText).digest('hex')

      const turn1 = randomUUID()
      const mem1 = randomUUID()
      const memOld = randomUUID()
      const activities = JSON.stringify([
        { tool: 'list_library', label: '查看个人资料', status: 'done' },
        { tool: 'web_search', label: '联网搜索：清静徒步路线', status: 'done' },
        { tool: 'fetch_page', label: '读取网页：https://example.com/trail', status: 'done' },
        { tool: 'remember', label: '记住：喜欢溪谷徒步', status: 'done' },
        { tool: 'create_artifact', label: '生成产物：周末徒步路线', status: 'done' },
      ])
      const artRefs = JSON.stringify([
        {
          id: artId,
          kind: 'markdown',
          title: '周末徒步路线.md',
          version: 1,
          mimeType: 'text/markdown',
          size: Buffer.byteLength(artText),
          summary: '周末清静溪谷路线与装备',
          attachmentId: null,
        },
      ])

      db.prepare(
        `INSERT INTO turns(id, topic, kind, sourceChannel, question, answer, state, created, activity, memories, artifacts)
         VALUES(?, 1, 'chat', 'web', '帮我整理周末清静徒步方案', ?, 'done', ?, ?, ?, ?)`,
      ).run(turn1, longAnswer, now - 3000_000, activities, JSON.stringify([mem1]), artRefs)

      const calls = JSON.parse(activities)
      db.prepare('INSERT INTO turn_output(turn_id,progress_json) VALUES(?,?)').run(turn1, JSON.stringify([
        { round: 0, narration: '查找适合周末的清静路线', thinking: '先结合已有的偏好缩小范围。', thinkingMs: 860, toolCalls: calls.slice(0, 2) },
        { round: 1, narration: '核对开放时间，整理路线和装备', thinking: '核实路线信息与装备要求。', thinkingMs: 1280, toolCalls: calls.slice(2) },
      ]))

      db.prepare(
        `INSERT INTO turns(id, topic, kind, sourceChannel, question, answer, state, created, activity, memories, artifacts)
         VALUES(?, ?, 'chat', 'web', '你是否已经连接我的飞书', ?, 'done', ?, '[]', '[]', '[]')`,
      ).run(randomUUID(), threadId, longAnswer, now - 2000_000)

      db.prepare(
        `INSERT INTO artifacts(id, kind, title, currentVersion, turnId, delegationId, createdAt, updatedAt)
         VALUES(?, 'markdown', '周末徒步路线.md', 1, ?, NULL, ?, ?)`,
      ).run(artId, turn1, now - 3000_000, now - 3000_000)
      db.prepare(
        `INSERT INTO artifact_versions(id, artifactId, version, mimeType, content, size, digest, summary, turnId, createdAt)
         VALUES(?, ?, 1, 'text/markdown', ?, ?, ?, '周末清静溪谷路线与装备', ?, ?)`,
      ).run(artVerId, artId, artText, Buffer.byteLength(artText), artSha, turn1, now - 3000_000)

      db.prepare(
        `INSERT INTO memories(id, scope, text, quote, source, sourceTurn, status, created, validFrom, tier, origin, topicKey, importance)
         VALUES(?, 'global', '常住杭州，偏爱清静溪谷徒步', '喜欢清静溪谷徒步', 'user', ?, 'active', ?, ?, 'core', 'owner', 'hiking', 8)`,
      ).run(mem1, turn1, now - 3000_000, now - 3000_000)
      db.prepare(
        `INSERT INTO memories(id, scope, text, quote, source, sourceTurn, status, supersedes, supersededBy, created, validFrom, tier, origin, topicKey, importance)
         VALUES(?, 'global', '周末喜欢逛商场', '以前逛商场', 'user', NULL, 'superseded', NULL, ?, ?, ?, 'core', 'owner', 'hiking', 4)`,
      ).run(memOld, mem1, now - 6000_000, now - 6000_000)

      const delOrigin = randomUUID()
      db.prepare(
        `INSERT INTO turns(id, topic, kind, sourceChannel, question, answer, state, created, activity, memories, artifacts)
         VALUES(?, 1, 'chat', 'feishu', '每天早上关注文章更新', '已建立每日早报委托。', 'done', ?, '[]', '[]', '[]')`,
      ).run(delOrigin, now - 2500_000)
      const delId = randomUUID()
      const terms = JSON.stringify({
        goal: '技术文章每日早报',
        source: '联网搜索与已授权资料',
        budget: 0,
        deliverable: '检查官方页面是否有新发布文章并整理摘要与原文链接。',
        acceptance: '附原文链接与发布日期',
        stop: '结束或删除时停止',
      })
      db.prepare(
        `INSERT INTO delegations(id, origin, state, terms, revision, lastCheckAt, lastCheckOutcome, silentChecksCount)
         VALUES(?, ?, 'Active', ?, 1, ?, 'no_change', 1)`,
      ).run(delId, delOrigin, terms, now - 600_000)
      db.prepare(
        `INSERT INTO delegation_revisions(delegation, revision, terms, created, tainted)
         VALUES(?, 1, ?, ?, 0)`,
      ).run(delId, terms, now - 2500_000)
      const plan = JSON.stringify({
        purpose: 'agent',
        kind: 'calendar',
        timezone: 'Asia/Shanghai',
        timeOfDay: '08:00',
        weekdays: null,
        firstBehavior: 'notify',
      })
      db.prepare(
        `INSERT INTO schedules(delegation, revision, status, plan, nextRun, lastRun, missed, schedule_version)
         VALUES(?, 1, 'active', ?, ?, ?, 0, 1)`,
      ).run(delId, plan, now + 43200_000, now - 600_000)

      const questions = JSON.stringify([
        { id: 'q1', question: '这次想走多久？', options: [
          { id: 'a', label: '半天', description: '上午出发，午后返回', recommended: true },
          { id: 'b', label: '一整天' },
        ] },
        { id: 'q2', question: '希望沿途有哪些体验？', multiSelect: true, options: [
          { id: 'a', label: '溪边散步' }, { id: 'b', label: '林间野餐' },
        ] },
      ])
      const insert = db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)")
      const card = db.prepare(`INSERT INTO turn_clarifications
        (id,topic,parent_turn_id,status,intro,questions_json,selection_json,reply_turn_id,created,updated)
        VALUES(?,1,?,?,'确认这两项后，我会调整路线。',?,?,?,?,?)`)
      const answered = randomUUID()
      const reply = randomUUID()
      const pending = randomUUID()
      insert.run(answered, '换一条适合全家出发的路线', '', now - 3000)
      insert.run(reply, '半天，沿途想在溪边散步和观鸟', '已把观鸟点安排在回程前。', now - 2000)
      insert.run(pending, '再帮我给同事设计一条团建路线', '', now - 1000)
      card.run(randomUUID(), answered, 'answered', questions, JSON.stringify([
        { questionId: 'q1', optionIds: ['a'] }, { questionId: 'q2', optionIds: ['a'], custom: '观鸟' },
      ]), reply, now - 3000, now - 2000)
      card.run(randomUUID(), pending, 'pending', questions, '[]', null, now - 1000, now - 1000)
    } finally {
      db.close()
    }

    await page.reload()
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.locator('.clarification-card')).toHaveCount(2)
    await expect(page.locator('.cognitive-trajectory')).toHaveCount(1)
    const results = await auditLayout(page, evidenceDir, { strict: true })
    expect(results.length).toBeGreaterThan(0)
  } finally {
    rmSync(evidenceDir, { recursive: true, force: true })
    await server.stop()
  }
})
