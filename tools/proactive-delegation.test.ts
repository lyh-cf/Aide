import { expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { chromium } from 'playwright-core'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import {
  isNoReplyToken,
  openChat,
  type MainDeliveryEvent,
} from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'
import { delegationRoutes } from '../apps/server/src/routes/delegations.js'

type ScriptedStep =
  | { tool: string; args: Record<string, unknown>; say?: string }
  | { answer: (toolOutputs: string[]) => string }

function resolveChromeBinary(): string | undefined {
  const bundled = chromium.executablePath()
  if (bundled && existsSync(bundled)) return bundled
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
        ]
  return candidates.find((item) => existsSync(item))
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to bind server')
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}

async function startScriptedSseModel(
  decide: (ctx: {
    prompt: string
    system: string
    tools: string[]
    toolOutputs: string[]
    messages: { role: string; content: unknown }[]
  }) => ScriptedStep,
) {
  const requests: {
    prompt: string
    system: string
    tools: string[]
    messages: { role: string; content: unknown }[]
  }[] = []

  const srv = await startHttpServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages = (body.messages ?? []) as { role: string; content: unknown }[]
    const tools = (body.tools ?? []).map(
      (item: { function: { name: string } }) => item.function.name,
    )
    const system = String(messages.find((m) => m.role === 'system')?.content ?? '')
    const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
    const prompt = String(lastUserIdx >= 0 ? messages[lastUserIdx]?.content ?? '' : '')
    const toolOutputs = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages)
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content ?? ''))

    requests.push({ prompt, system, tools, messages })

    const step =
      body.tool_choice === 'none'
        ? { answer: (outs: string[]) => `收尾：${outs.length}` }
        : decide({ prompt, system, tools, toolOutputs, messages })

    const delta =
      'tool' in step
        ? {
            role: 'assistant',
            ...(step.say ? { content: step.say } : {}),
            tool_calls: [
              {
                index: 0,
                id: `call_${requests.length}_${toolOutputs.length}`,
                type: 'function',
                function: {
                  name: step.tool,
                  arguments: JSON.stringify(step.args),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: step.answer(toolOutputs),
          }

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta,
              finish_reason: 'tool' in step ? 'tool_calls' : 'stop',
            },
          ],
        }) +
        '\n\n' +
        'data: ' +
        JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 800,
            completion_tokens: 120,
            prompt_cache_hit_tokens: 200,
          },
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })

  return { ...srv, requests }
}

test('isNoReplyToken 识别空白与标点包裹的精确 NO_REPLY 且不误伤正常正文', () => {
  expect(isNoReplyToken('NO_REPLY')).toBe(true)
  expect(isNoReplyToken('  NO_REPLY. \n')).toBe(true)
  expect(isNoReplyToken('`NO_REPLY`')).toBe(true)
  expect(isNoReplyToken('NO_REPLY。')).toBe(true)
  expect(isNoReplyToken('今日有新变化，不是 NO_REPLY')).toBe(false)
  expect(isNoReplyToken('')).toBe(false)
})

test(
  '周期订阅首轮交付生成 Artifact 并沉淀 Episodic 线索且不篡改 Core Profile；次轮无新变化返回 NO_REPLY 零打扰并更新巡检健康',
  { timeout: 30_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-proactive-noreply-'))
    const db = openDatabase(home)

    const searchServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="result web-result">
          <a class="result__a" href="https://outdoor.example/moganshan-trail">莫干山筏头乡新开竹林徒步栈道</a>
          <a class="result__snippet">全长 6 公里溪谷林荫步道，周末游客稀少，适合清静半日徒步。</a>
        </div>
      `)
    })

    const prevKeyless = process.env.AIDE_KEYLESS_SEARCH_URL
    process.env.AIDE_KEYLESS_SEARCH_URL = `${searchServer.origin}/html`

    let phase: 'run1' | 'run2' = 'run1'
    const model = await startScriptedSseModel(({ prompt, toolOutputs }) => {
      if (phase === 'run1') {
        expect(prompt).not.toContain('静默协议')
        if (toolOutputs.length === 0) {
          return {
            tool: 'web_search',
            args: { query: '莫干山 清静 溪边徒步 新路线', time_range: 'week' },
          }
        }
        if (toolOutputs.length === 1) {
          return {
            tool: 'create_artifact',
            args: {
              title: '莫干山清静徒步周报.md',
              content:
                '# 莫干山清静徒步周报\n\n## 新发现路线\n\n- 筏头乡竹林溪谷栈道（6km，人少安静）\n- 来源：https://outdoor.example/moganshan-trail',
              summary: '发现筏头乡 6 公里清静溪谷新步道',
            },
          }
        }
        if (toolOutputs.length === 2) {
          return {
            tool: 'remember',
            args: {
              text: '莫干山筏头乡新开 6 公里竹林溪谷徒步栈道，周末游客稀少',
              quote: '全长 6 公里溪谷林荫步道，周末游客稀少',
              triggers: ['莫干山徒步', '清静溪谷路线'],
              importance: 7,
            },
          }
        }
        if (toolOutputs.length === 3) {
          return {
            tool: 'notify_user',
            args: {
              worth_notifying: true,
              headline: '发现莫干山筏头乡 6 公里清静竹林新栈道',
            },
          }
        }
        return {
          answer: () =>
            '本周发现一条符合清静溪边偏好的新路线：莫干山筏头乡竹林栈道（https://outdoor.example/moganshan-trail），详情已整理为报告产物。',
        }
      }

      expect(prompt).toContain('上次交付')
      expect(prompt).toContain('静默协议')
      expect(prompt).toContain('NO_REPLY')
      if (toolOutputs.length === 0) {
        return {
          tool: 'web_search',
          args: { query: '莫干山 清静 溪边徒步 新路线', time_range: 'day' },
        }
      }
      return {
        answer: () => '  NO_REPLY.  ',
      }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const clock = { now: Date.parse('2026-12-20T00:30:00Z') }
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const notifications = openNotifications(db)
    const materials = openMaterials(db, home)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const browser = openBrowserPool(db, home, { allowLoopbackTest: true })
    const memory = openMemory(db, materials.isAvailable)
    const search = openSearch(home)
    const scheduler = openScheduler(db, { clock: () => clock.now })
    const mainDeliveries: MainDeliveryEvent[] = []

    const chat = openChat(db, account.model, delegations, memory, undefined, () => null, {
      home,
      clock: () => clock.now,
      search,
      attachments,
      artifacts,
      browser,
      fetchPage: async (url) => ({
        url,
        html: false,
        body: '莫干山徒步公开详情',
        truncated: false,
      }),
      materials: {
        list: () => materials.forModel(),
        read: (id) => materials.readForModel(id),
        withheld: () => materials.withheld(),
      },
      notify: (input) => notifications.enqueue(input),
      configureSchedule: (d, p) => scheduler.configure(d, p),
      onMainDelivery: (event) => {
        mainDeliveries.push(event)
      },
    })
    scheduler.register('agent', (delegation, at) => chat.runDelegation(delegation, at))

    try {
      const originTurn = randomUUID()
      db.prepare(
        "INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)",
      ).run(originTurn, '我平时周末最喜欢人少清静的溪边徒步', clock.now)

      const coreSeeded = memory.consider({
        text: '周末出行偏好：偏爱人少清静的溪边徒步，避开商业化景区',
        quote: '我平时周末最喜欢人少清静的溪边徒步',
        source: 'user',
        sourceTurn: originTurn,
        scope: 'global',
        tier: 'core',
        topicKey: 'weekend_style',
      })
      expect(coreSeeded.status).toBe('stored')
      const coreId = coreSeeded.memory!.id

      const subscription = delegations.createScheduled(
        originTurn,
        {
          goal: '莫干山徒步订阅',
          source: '联网搜索与受控浏览器',
          budget: 0,
          deliverable: '每天巡检莫干山周边新开的清静徒步路线并产出周报',
          acceptance: '附原始链接',
          stop: '取消时停止',
        },
        {
          purpose: 'agent',
          kind: 'calendar',
          timezone: 'Asia/Shanghai',
          timeOfDay: '09:00',
          firstBehavior: 'notify',
        },
        clock.now,
      )!

      clock.now = subscription.nextRun + 1_000
      const tick1 = await scheduler.tick()
      expect(tick1.triggered).toEqual([{ delegation: subscription.id, kind: 'agent' }])

      expect(model.requests[0]!.tools).toEqual([
        'web_search',
        'fetch_page',
        'browser',
        'list_materials',
        'read_material',
        'file_read',
        'create_artifact',
        'update_artifact',
        'remember',
        'notify_user',
      ])

      const taskTurnsAfterRun1 = chat.timeline().filter((t) => t.kind === 'task')
      expect(taskTurnsAfterRun1).toHaveLength(1)
      expect(taskTurnsAfterRun1[0]!.state).toBe('done')
      expect(taskTurnsAfterRun1[0]!.artifacts).toHaveLength(1)
      expect(taskTurnsAfterRun1[0]!.artifacts[0]!.title).toBe('莫干山清静徒步周报.md')

      expect(mainDeliveries).toHaveLength(1)
      expect(mainDeliveries[0]).toMatchObject({
        turnId: taskTurnsAfterRun1[0]!.id,
        delegationId: subscription.id,
      })
      expect(mainDeliveries[0]!.artifacts[0]!.title).toBe('莫干山清静徒步周报.md')

      const allMemories = memory.list()
      const coreAfterRun1 = allMemories.find((m) => m.id === coreId)
      expect(coreAfterRun1).toMatchObject({
        status: 'active',
        tier: 'core',
        origin: 'owner',
        topicKey: 'weekend_style',
        text: '周末出行偏好：偏爱人少清静的溪边徒步，避开商业化景区',
      })
      const episodicClue = allMemories.find((m) => m.text.includes('筏头乡新开'))
      expect(episodicClue).toBeDefined()
      expect(episodicClue).toMatchObject({
        status: 'active',
        tier: 'episodic',
        origin: 'external_untrusted',
      })

      const noticesAfterRun1 = db
        .prepare("SELECT title, body FROM notification_queue WHERE delegation=?")
        .all(subscription.id)
      expect(noticesAfterRun1).toEqual([
        {
          title: '莫干山徒步订阅 已完成',
          body: '发现莫干山筏头乡 6 公里清静竹林新栈道',
        },
      ])

      const delAfterRun1 = delegations.list().find((d) => d.id === subscription.id)!
      expect(delAfterRun1).toMatchObject({
        lastCheckAt: clock.now,
        lastCheckOutcome: 'delivered',
        silentChecksCount: 0,
        latestTurn: taskTurnsAfterRun1[0]!.id,
      })
      expect(delAfterRun1.latestArtifact?.title).toBe('莫干山清静徒步周报.md')

      phase = 'run2'
      const nextScheduled = delAfterRun1.schedule!.nextRun!
      clock.now = nextScheduled + 1_000
      const tick2 = await scheduler.tick()
      expect(tick2.triggered).toEqual([{ delegation: subscription.id, kind: 'agent' }])

      const taskTurnsAfterRun2 = chat.timeline().filter((t) => t.kind === 'task')
      expect(taskTurnsAfterRun2).toHaveLength(1)
      expect(
        chat.timeline().some((t) => t.answer.includes('NO_REPLY') || t.answer.includes('无新变化')),
      ).toBe(false)

      const noticesAfterRun2 = db
        .prepare("SELECT title, body FROM notification_queue WHERE delegation=?")
        .all(subscription.id)
      expect(noticesAfterRun2).toHaveLength(1)
      expect(mainDeliveries).toHaveLength(1)

      const delAfterRun2 = delegations.list().find((d) => d.id === subscription.id)!
      expect(delAfterRun2).toMatchObject({
        lastCheckAt: clock.now,
        lastCheckOutcome: 'no_change',
        silentChecksCount: 1,
        latestTurn: taskTurnsAfterRun1[0]!.id,
      })
    } finally {
      if (prevKeyless === undefined) delete process.env.AIDE_KEYLESS_SEARCH_URL
      else process.env.AIDE_KEYLESS_SEARCH_URL = prevKeyless
      await browser.shutdown()
      await model.close()
      await searchServer.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  '超过 AIDE_DAILY_BG_CALL_CAP 自动暂停周期计划并只发 1 条安全通知，后续自动巡检不再触发直至一键恢复',
  { timeout: 20_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-proactive-cap-'))
    const db = openDatabase(home)
    const prevCap = process.env.AIDE_DAILY_BG_CALL_CAP
    process.env.AIDE_DAILY_BG_CALL_CAP = '2'

    let runCounter = 0
    const model = await startScriptedSseModel(({ prompt }) => {
      runCounter += 1
      if (prompt.includes('上次交付') && runCounter === 2) {
        return { answer: () => 'NO_REPLY' }
      }
      return { answer: () => `第 ${runCounter} 次巡检发现重要新动态。` }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const clock = { now: Date.parse('2026-12-20T01:00:00Z') }
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const notifications = openNotifications(db)
    const scheduler = openScheduler(db, { clock: () => clock.now })
    const chat = openChat(db, account.model, delegations, undefined, undefined, () => null, {
      home,
      clock: () => clock.now,
      notify: (input) => notifications.enqueue(input),
      configureSchedule: (d, p) => scheduler.configure(d, p),
    })
    scheduler.register('agent', (delegation, at) => chat.runDelegation(delegation, at))

    try {
      const originId = randomUUID()
      db.prepare(
        "INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)",
      ).run(originId, '每半小时巡检开源仓库安全公告', clock.now)

      const intervalMs = 30 * 60_000
      const created = delegations.createScheduled(
        originId,
        {
          goal: '开源安全高频盯盘',
          source: '公开动态',
          budget: 0,
          deliverable: '检查最新安全公告',
          acceptance: '附链接',
          stop: '取消时停止',
        },
        {
          purpose: 'agent',
          kind: 'fixed_interval',
          timezone: 'Asia/Shanghai',
          everyMs: intervalMs,
          at: clock.now + intervalMs,
          firstBehavior: 'notify',
        },
        clock.now,
      )!

      clock.now += intervalMs + 100
      await scheduler.tick()
      expect(model.requests).toHaveLength(1)

      clock.now += intervalMs + 100
      await scheduler.tick()
      expect(model.requests).toHaveLength(2)
      expect(delegations.list().find((d) => d.id === created.id)).toMatchObject({
        state: 'Active',
        lastCheckOutcome: 'no_change',
        silentChecksCount: 1,
      })

      clock.now += intervalMs + 100
      await scheduler.tick()
      expect(model.requests).toHaveLength(2)

      const paused = delegations.list().find((d) => d.id === created.id)!
      expect(paused).toMatchObject({
        state: 'Paused',
        lastCheckOutcome: 'cap_paused',
        schedule: { status: 'paused' },
      })

      clock.now += intervalMs + 100
      const tickWhilePaused1 = await scheduler.tick()
      clock.now += intervalMs + 100
      const tickWhilePaused2 = await scheduler.tick()
      expect(tickWhilePaused1.triggered).toEqual([])
      expect(tickWhilePaused2.triggered).toEqual([])
      expect(model.requests).toHaveLength(2)

      const capNotices = db
        .prepare("SELECT title FROM notification_queue WHERE delegation=? AND title LIKE '%安全上限%'")
        .pluck()
        .all(created.id) as string[]
      expect(capNotices).toEqual([
        '周期委托「开源安全高频盯盘」今日后台调用已达安全上限，已自动暂停以防异常消耗',
      ])

      expect(chat.controlTask(created.id, 'resume', clock.now)).toBe(202)
      const resumed = delegations.list().find((d) => d.id === created.id)!
      expect(resumed).toMatchObject({
        state: 'Active',
        lastCheckOutcome: 'no_change',
        schedule: { status: 'active' },
      })

      clock.now = resumed.schedule!.nextRun! + 100
      const tickAfterResume = await scheduler.tick()
      expect(tickAfterResume.triggered).toEqual([{ delegation: created.id, kind: 'agent' }])
      expect(model.requests).toHaveLength(3)
      expect(delegations.list().find((d) => d.id === created.id)!.lastCheckOutcome).toBe('delivered')
    } finally {
      if (prevCap === undefined) delete process.env.AIDE_DAILY_BG_CALL_CAP
      else process.env.AIDE_DAILY_BG_CALL_CAP = prevCap
      await model.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  'POST /api/private/delegations/:id/run-now 支持生效中与已暂停委托按需立即执行一次',
  { timeout: 20_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-proactive-runnow-'))
    const db = openDatabase(home)

    let callNo = 0
    const model = await startScriptedSseModel(({ prompt }) => {
      callNo += 1
      if (prompt.includes('上次交付')) {
        return { answer: () => 'NO_REPLY' }
      }
      return { answer: () => '按需立即执行：已采集今日最新动态。' }
    })

    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: `${model.origin}/v1`, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )

    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const scheduler = openScheduler(db)
    const chat = openChat(db, account.model, delegations, undefined, undefined, () => null, {
      home,
      configureSchedule: (d, p) => scheduler.configure(d, p),
    })

    const app = new Hono()
    app.route('/api', accountRoutes(account))
    app.route('/api/private/chat', chatRoutes(chat, account.valid))
    app.route('/api/private/delegations', delegationRoutes(delegations, chat, () => 404))

    try {
      const setupRes = await app.request('http://127.0.0.1/api/setup', {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ password: 'test-only-passphrase' }),
      })
      expect(setupRes.status).toBe(204)
      const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''
      expect(cookie).toContain('aide=')

      const originTurn = randomUUID()
      const now = Date.now()
      db.prepare(
        "INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)",
      ).run(originTurn, '建立每日早报', now)
      const created = delegations.createScheduled(
        originTurn,
        {
          goal: '每日行业速递',
          source: '联网搜索',
          budget: 0,
          deliverable: '汇总行业重要进展',
          acceptance: '简洁准确',
          stop: '取消时停止',
        },
        {
          purpose: 'agent',
          kind: 'calendar',
          timezone: 'Asia/Shanghai',
          timeOfDay: '08:00',
          firstBehavior: 'notify',
        },
        now,
      )!

      const run1Res = await app.request(
        `http://127.0.0.1/api/private/delegations/${created.id}/run-now?wait=1`,
        {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            'content-type': 'application/json',
            cookie,
          },
          body: '{}',
        },
      )
      expect(run1Res.status).toBe(200)
      expect(callNo).toBe(1)
      expect(chat.timeline().filter((t) => t.kind === 'task')).toHaveLength(1)
      expect(delegations.list()[0]).toMatchObject({
        state: 'Active',
        lastCheckOutcome: 'delivered',
        silentChecksCount: 0,
      })

      const pauseRes = await app.request(
        `http://127.0.0.1/api/private/delegations/${created.id}/control`,
        {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            'content-type': 'application/json',
            cookie,
          },
          body: JSON.stringify({ action: 'pause' }),
        },
      )
      expect(pauseRes.status).toBe(202)

      const run2Res = await app.request(
        `http://127.0.0.1/api/private/delegations/${created.id}/run-now`,
        {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            'content-type': 'application/json',
            cookie,
          },
          body: '{}',
        },
      )
      expect(run2Res.status).toBe(202)
      await expect
        .poll(() => delegations.list()[0]?.silentChecksCount, { timeout: 3_000 })
        .toBe(1)
      expect(callNo).toBe(2)
      expect(delegations.list()[0]).toMatchObject({
        state: 'Paused',
        lastCheckOutcome: 'no_change',
        silentChecksCount: 1,
      })
      expect(chat.timeline().filter((t) => t.kind === 'task')).toHaveLength(1)
    } finally {
      await model.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  '真实 Chromium 端到端 Web UI 闭环：主对话一句话创建周期委托、委托与产物一键立即执行、ArtifactDrawer 预览与二次静默巡检徽标',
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

    const model = await startScriptedSseModel(({ prompt, tools, toolOutputs }) => {
      if (tools.includes('create_delegation')) {
        if (toolOutputs.length === 0) {
          return {
            tool: 'create_delegation',
            args: {
              title: '开源 Agent 每日巡检',
              instruction: '巡检开源 Agent 框架的重要版本发布并整理成报告产物',
              acceptance: '附来源链接，无新变化时保持静默',
              schedule: 'daily',
              time_of_day: '08:00',
            },
          }
        }
        return {
          answer: (outs) => `好的，已为你安排妥当。${outs[0] ?? ''}`,
        }
      }

      if (!prompt.includes('上次交付')) {
        if (toolOutputs.length === 0) {
          return {
            tool: 'create_artifact',
            args: {
              title: '开源 Agent 巡检报告.md',
              content:
                '# 开源 Agent 巡检报告\n\n## 核心新进展\n\n发现 Durable Queue 与静默巡检协议更新（https://agent.example/release-v2）。\n\n## 关注建议\n\n建议本周跟进双端投递压测。',
              summary: '发现 Durable Queue 与静默巡检协议更新',
            },
          }
        }
        return {
          answer: () =>
            '已完成首次巡检，整理出《开源 Agent 巡检报告.md》供右侧抽屉阅读。',
        }
      }

      return {
        answer: () => 'NO_REPLY',
      }
    })

    const homeDir = mkdtempSync(join(tmpdir(), 'aide-live-ui-m51-'))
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
      const context = await browser.newContext({ viewport: { width: 1360, height: 860 } })
      const page = await context.newPage()
      await page.goto(address)

      await page.getByLabel('密码').fill('test-only-passphrase')
      await page.getByRole('button', { name: '创建账户' }).click()
      await page.getByLabel('助手名称').waitFor({ state: 'visible', timeout: 5_000 })

      await page.getByRole('button', { name: '主对话', exact: true }).click()
      const composer = page.getByLabel('输入消息')
      await composer.fill('每天早上 8 点帮我巡检开源 Agent 框架新发布，生成整理报告')
      await composer.press('Enter')

      await page.getByText('✓ 建立委托：开源 Agent 每日巡检').waitFor({ timeout: 8_000 })
      await page.getByRole('heading', { name: '开源 Agent 每日巡检' }).waitFor({ timeout: 8_000 })

      await page.getByRole('button', { name: '委托与产物', exact: true }).click()
      const card = page.locator('.agreement').filter({ hasText: '开源 Agent 每日巡检' })
      await card.waitFor({ state: 'visible', timeout: 5_000 })

      const runNowBtn = card.getByRole('button', { name: '立即执行' })
      await runNowBtn.click()

      const healthBadge = card.getByLabel('巡检健康状态')
      await expect
        .poll(async () => (await healthBadge.textContent().catch(() => '')) ?? '', {
          timeout: 8_000,
        })
        .toContain('最近交付')

      const artifactChip = card.getByRole('button', {
        name: '打开产物 开源 Agent 巡检报告.md',
      })
      await artifactChip.waitFor({ state: 'visible', timeout: 5_000 })
      await artifactChip.click()

      const drawer = page.getByRole('complementary', { name: '产物预览' })
      await drawer.waitFor({ state: 'visible', timeout: 5_000 })
      await expect
        .poll(async () => (await drawer.textContent().catch(() => '')) ?? '', {
          timeout: 5_000,
        })
        .toContain('发现 Durable Queue 与静默巡检协议更新')
      expect(await drawer.textContent()).toContain('核心新进展')
      await drawer.getByRole('button', { name: '关闭产物预览' }).click()

      await card.getByRole('button', { name: '立即执行' }).click()
      await expect
        .poll(async () => (await healthBadge.textContent().catch(() => '')) ?? '', {
          timeout: 8_000,
        })
        .toContain('检查正常，暂无新变化（已静默检查 1 次）')

      await page.getByRole('button', { name: '主对话', exact: true }).click()
      const taskArticles = page
        .getByRole('article')
        .filter({ hasText: '委托「开源 Agent 每日巡检」' })
      await taskArticles.getByText('已完成首次巡检').waitFor({ state: 'visible', timeout: 5_000 })
      expect(await page.getByText('NO_REPLY').count()).toBe(0)
      expect(await taskArticles.count()).toBe(1)
    } finally {
      await browser.close().catch(() => {})
      if (child.exitCode === null && !child.signalCode) {
        child.kill()
        await once(child, 'exit').catch(() => {})
      }
      await model.close()
      rmSync(homeDir, { recursive: true, force: true })
    }
  },
)
