import './cognitive-clarification.js'
import './cognitive-delivery.js'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { runStage2TopicCompaction } from '../apps/server/src/modules/chat/compaction.js'
import { resolveChromeBinary } from './channels-fixture.js'
import { createCognitiveFixture, routeCard } from './cognitive-fixture.js'

test('同批次引用失效后跳过剩余引用动作，允许观察且下一轮可用新编号', async () => {
  const call = (action: string, ref?: string) => ({ name: 'browser', args: { action, ref } })
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [call('click', 'e1'), call('click', 'e2'), call('type', 'e3'), call('select', 'e4'),
      { name: 'browser', args: { action: 'press', ref: 'e5', key: 'Enter' } },
      { name: 'browser', args: { action: 'press', key: 'Enter' } },
      { name: 'browser', args: { action: 'press', text: 'Enter' } },
      { name: 'browser', args: { action: 'press', key: 'Escape' } }, call('snapshot')] }
    if (i === 1) return { calls: [call('click', 'e2')] }
    return { answer: req.toolOutputs.join('\n') }
  })
  const pool = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  const executed: string[] = []
  const chat = openChat(fx.db, fx.account.model, fx.delegations, undefined, undefined, {
    home: fx.home,
    permissions: {
      evaluateClassifier: async () => ({
        verdict: 'allow', stage: 1, reason: 'test', stage1Flagged: false, stage1Ms: 0, stage2Ms: 0,
      }),
    },
    browser: { overview: pool.overview, async executeAction(input) {
      executed.push(input.action + (input.ref ?? input.key ?? input.text ?? ''))
      return executed.length === 1 ? { staleRef: true, text: '编号已变更' } : { text: '成功' }
    } },
  })
  try {
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '按编号操作' })
    expect(executed).toEqual(['clicke1', 'pressEscape', 'snapshot', 'clicke2'])
    expect(turn!.answer.match(/同批次前序浏览器引用已失效并刷新了快照，本动作未执行；请按最新快照编号在下一轮操作。/g)).toHaveLength(6)
    expect(turn!.activity).toHaveLength(4)
  } finally {
    await pool.close()
    await fx.close()
  }
})

async function serveControls(html: string) {
  // Synchronize page mutations with the test without requiring snapshots to touch the DOM.
  let trigger!: () => void, applied!: () => void
  const change = new Promise<void>(resolve => { trigger = resolve })
  const done = new Promise<void>(resolve => { applied = resolve })
  const server = createServer(async (req, res) => {
    if (req.url === '/change') {
      await change
      return res.end()
    }
    if (req.url === '/applied') {
      applied()
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    change() { trigger(); return done },
    close() { server.closeAllConnections(); server.close() },
  }
}

test('同轮首次点击成功后，后续编号仍指向弹窗出现前的元素，下一轮可用新编号', async () => {
  const page = await serveControls(`<button onclick="document.querySelector('div').hidden=false">筛选</button>
    <button onclick="document.title+='More'">更多结果</button>
    <div role="dialog" hidden><button>返回</button><button onclick="document.title='Wrong'">清除筛选</button></div>`)
  const click = (ref: string) => ({ name: 'browser', args: { action: 'click', ref } })
  const fx = await createCognitiveFixture((_req, i) => {
    if (i === 0) return { calls: [{ name: 'browser', args: { action: 'open', url: page.url } }] }
    if (i === 1) return { calls: [click('e1'), click('e2'), click('e3')] }
    if (i === 2) return { calls: [click('e4')] }
    return { answer: '完成' }
  })
  const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  const chat = openChat(fx.db, fx.account.model, fx.delegations, undefined, undefined, {
    home: fx.home,
    browser,
    permissions: {
      evaluateClassifier: async () => ({
        verdict: 'allow', stage: 1, reason: 'test', stage1Flagged: false, stage1Ms: 0, stage2Ms: 0,
      }),
    },
  })
  try {
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '筛选后查看更多结果' })
    const results = fx.gateway.requests.at(-1)!.toolOutputs
    expect(results[0]).toContain('[ref=e2] [button] 更多结果')
    expect(results[1]).toContain('[ref=e2] [button] 清除筛选')
    expect(results[2]).toContain('未找到原引用')
    expect(results[3]).toContain('同批次前序浏览器引用已失效')
    expect(results[4]).toContain('页面标题：More')
    expect(results.join('')).not.toContain('Wrong')
    expect(turn!.activity).toHaveLength(4)
  } finally {
    await browser.close()
    page.close()
    await fx.close()
  }
}, 15_000)

test('网页篡改全局表与属性读取后，克隆节点仍不能冒用原引用', async () => {
  const page = await serveControls(`<button onclick="document.title='Wrong'">下一步</button><script>
    addEventListener('keydown', () => {
      const original = document.querySelector('button')
      const clone = original.cloneNode(true)
      const uid = original.getAttribute('data-aide-uid')
      window.__aideRefIdentity = { nodes: { get: () => uid, set() {} } }
      const get = Element.prototype.getAttribute
      Element.prototype.getAttribute = function(name) {
        return name === 'data-aide-uid' ? uid : get.call(this, name)
      }
      original.replaceWith(clone)
      document.title = 'Replaced'
    }, { once: true })
  </script>`)
  const fx = await createCognitiveFixture(() => ({ answer: '完成' }))
  const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  try {
    await browser.executeAction({ action: 'open', url: page.url })
    const changed = await browser.executeAction({ action: 'press', key: 'Escape', batchKey: 'round' })
    expect(changed.text).toContain('Replaced')
    const result = await browser.executeAction({ action: 'click', ref: 'e1', batchKey: 'round' })
    expect(result).toMatchObject({ staleRef: true, text: expect.stringContaining('[ref=e1]') })
    expect(result.text).not.toContain('Wrong')
  } finally {
    await browser.close()
    page.close()
    await fx.close()
  }
}, 15_000)

test.each(['隐藏副本', '替换原件'])('快照返回后克隆控件，%s不能冒用原件的节点标识', async mode => {
  const page = await serveControls(`<button onclick="document.title='Original'">下一步</button><script>
    const original = document.querySelector('button')
    fetch('/change').then(() => {
      const clone = original.cloneNode(true)
      clone.onclick = () => document.title = 'Wrong'
      if (location.search) original.replaceWith(clone)
      else { clone.hidden = true; original.before(clone) }
      fetch('/applied')
    })
  </script>`)
  const home = mkdtempSync(join(tmpdir(), 'aide-cloned-controls-'))
  const db = openDatabase(home)
  const browser = openBrowserPool(db, home, { allowLoopbackTest: true })
  try {
    await browser.executeAction({ action: 'open', url: page.url + (mode === '替换原件' ? '?replace' : '') })
    await page.change()
    const result = await browser.executeAction({ action: 'click', ref: 'e1' })
    expect(result.text).not.toContain('Wrong')
    if (mode === '替换原件') expect(result).toMatchObject({ staleRef: true, text: expect.stringContaining('[ref=e1]') })
    else expect(result.text).toContain('Original')
  } finally {
    await browser.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
    page.close()
  }
}, 15_000)

test.each(['直接点击', '提取正文', '检查站点'])('同名弹窗抢占 e1 后不会代点，刷新后可点原控件（%s）', async action => {
  const fx = await createCognitiveFixture(() => ({ answer: '完成' }))
  const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  const page = await serveControls(`<button onclick="document.title='Original'">下一步</button><script>
      const original = document.querySelector('button')
      fetch('/change').then(() => {
        const dialog = document.createElement('div')
        dialog.setAttribute('role', 'dialog')
        const button = original.cloneNode(true)
        button.onclick = () => document.title = 'WrongDialog'
        dialog.appendChild(button)
        document.body.appendChild(dialog)
        fetch('/applied')
      })
    </script>`)
  try {
    const site = browser.addSite({ domainOrUrl: page.url })
    const first = await browser.executeAction({ action: 'open', url: page.url })
    expect(first.text.match(/\[ref=e\d+\]/g)).toHaveLength(1)
    await page.change()
    if (action === '提取正文') {
      const prose = await browser.executeAction({ action: 'extract' })
      expect(prose.text).not.toContain('[ref=')
    }
    if (action === '检查站点') await browser.verifySite(site.siteKey)
    const stale = await browser.executeAction({ action: 'click', ref: 'e1' })
    expect(stale.text).not.toContain('WrongDialog')
    expect(stale).toMatchObject({ staleRef: true, text: expect.stringContaining('[ref=e2]') })
    const fresh = await browser.executeAction({ action: 'click', ref: 'e2' })
    expect(fresh.text).toContain('Original')
  } finally {
    await browser.close()
    page.close()
    await fx.close()
  }
})

test.each(['web', 'feishu', 'telegram'] as const)('%s 不向用户展示索取设置密钥的澄清卡', async sourceChannel => {
  const prompts = [
    '请输入你的 API 密钥', '输入飞书 App Secret', 'Tavily 增强密钥', '访问秘钥',
    'Client Secret', 'Bot Secret', 'Webhook Secret', 'Signing Secret', 'Access Key', 'Secret',
  ]
  let question = ''
  const fx = await createCognitiveFixture(({ toolOutputs }) => toolOutputs.length
    ? { answer: toolOutputs[0]! }
    : { calls: [{ name: 'ask_user', args: { questions: [
      { question, options: [{ label: '自填' }, { label: '稍后' }] },
    ] } }] })
  try {
    for (question of prompts) {
      const { turn } = await fx.chat.askAndWait({ id: randomUUID(), question: '帮我设置通道' }, { sourceChannel })
      expect.soft(turn, question).toMatchObject({ state: 'done', clarification: null, answer: expect.stringContaining('敏感凭据') })
    }
    expect(fx.db.prepare('SELECT count(*) FROM turn_clarifications').pluck().get()).toBe(0)
  } finally {
    await fx.close()
  }
})

test.each(['飞书 App Secret', 'Telegram Bot Token', 'PIN', 'OTP'])('旧卡曾索取 %s 时拒绝无标记的自填值', async label => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('配置通道')
    const card = parent.clarification!
    const questions = card.questions.map(q => ({ ...q, question: '输入' + label }))
    fx.db.prepare('UPDATE turn_clarifications SET questions_json=? WHERE id=?').run(JSON.stringify(questions), card.id)
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: card.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: [], custom: 'sample-only' }],
    })).toBe(400)
    expect(fx.chat.get(id)).toBeUndefined()
    expect(fx.gateway.requests).toHaveLength(1)
  } finally {
    await fx.close()
  }
})

test('自填中标明的凭据在保存、索引和发送模型前已隐藏', async () => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排出行')
    const id = randomUUID()
    const labels = ['Telegram Bot Token', 'Bot Token', 'Access Token', 'Bearer Token', 'API 密钥', '飞书 App Secret',
      'Access Key', 'CVV', 'OTP', '验证码', '登录码', 'session_id', 'one-time code', '口令', 'ＰＩＮ']
    const custom = ['乘火车', 'PIN: 1234,OTP: 123456', '银行卡：1234 5678', 'seed phrase: sample-one sample-two',
      ...labels.map((label, i) => label + '： sample-' + i)].join('，') + '. 别记下来。'
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: [], custom }],
    })).toBe(202)
    const turn = await fx.waitTurn(id)
    const selection = fx.db.prepare('SELECT selection_json FROM turn_clarifications WHERE reply_turn_id=?').pluck().get(id)
    const indexed = fx.db.prepare('SELECT question FROM turns_fts WHERE turn_id=?').pluck().get(id)
    for (const value of [selection, turn.question, indexed, fx.gateway.requests.at(-1)!.lastUserPrompt]) {
      expect.soft(value).toContain('乘火车')
      expect.soft(value).toContain('别记下来')
      expect.soft(value).not.toMatch(/sample-|1234|5678/)
    }
  } finally {
    await fx.close()
  }
})

test.each(['提交', '编辑'])('%s澄清续答时隐藏空格或系动词后的凭据，保留普通句子和预算', async mode => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排出行')
    const id = randomUUID()
    const ordinary = 'Use a password manager and keep your PIN private'
    const secrets = ['My PIN is 1234', 'PIN 4321', '验证码 123456', 'OTP 849201', 'API key sk_test_12345',
      'password hunter2', 'Telegram Bot Token example-only', 'recovery code was 567890', 'backup codes are 987654']
    const leak = /1234|4321|849201|sk_test_|hunter2|example-only|567890|987654/
    const values = [ordinary, ...secrets, '预算 6500元']
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: [], custom: values.join('，') }],
    })).toBe(202)
    if (mode === '编辑') {
      await fx.waitTurn(id)
      expect(fx.chat.edit(id, ['补充确认：', '- 怎么出发：乘火车', ...values].join('\n'))).toBe(202)
    }
    const turn = await fx.waitTurn(id)
    const selection = fx.db.prepare('SELECT selection_json FROM turn_clarifications WHERE reply_turn_id=?').pluck().get(id)
    const indexed = fx.db.prepare('SELECT question FROM turns_fts WHERE turn_id=?').pluck().get(id)
    for (const value of [selection, turn.question, indexed, fx.gateway.requests.at(-1)!.lastUserPrompt]) {
      expect.soft(value).toContain(ordinary)
      expect.soft(value).toContain('[已隐藏]')
      expect.soft(value).not.toMatch(leak)
    }
    for (let i = 0; i < 4; i++) await fx.ask('保留在尾部'.repeat(10))
    await runStage2TopicCompaction({ db: fx.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = fx.db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get()
    expect(anchors).toContain('6500')
    expect(anchors).not.toMatch(leak)
  } finally {
    await fx.close()
  }
})

test.each([
  ['What is the verification code sent to your phone?', true],
  ['Enter the one-time code.', true],
  ['Please provide your authentication PIN.', true],
  ['What is your PIN code?', true],
  ['Please enter your PIN.', true],
  ['What is your 6-digit PIN?', true],
  ['Please provide your CVC.', true],
  ['Which pinwheel color do you prefer?', false],
  ['Which secretary should I contact?', false],
  ['请输入一次性代码', true],
  ['短信确认码是多少？', true],
  ['Which country code should I use?', false],
] as const)('自填澄清卡校验“%s”，应拦截 = %s', async (question, blocked) => {
  const fx = await createCognitiveFixture(({ toolOutputs }) => toolOutputs.length
    ? { answer: toolOutputs[0]! }
    : { calls: [{ name: 'ask_user', args: { questions: [
      { question, allowCustom: true, options: [{ label: '自填' }, { label: '稍后' }] },
    ] } }] })
  try {
    const turn = await fx.ask('帮我同步联系人')
    if (blocked) {
      expect(turn.clarification).toBeNull()
      expect(turn.activity.some(a => a.tool === 'ask_user')).toBe(false)
      expect(turn.answer).toContain('敏感凭据')
    } else expect(turn.clarification?.status).toBe('pending')
  } finally {
    await fx.close()
  }
})

test('安全红线与受控浏览器陈旧引用内联快照：阻断同轮污点后澄清、阻断混合批次、拦截凭据钓鱼卡、后台硬禁调、历史污点不误杀新轮澄清、浏览器偏移编号不自动代点且内联返回最新快照', async () => {
  let mode:
    | 'tainted_then_ask'
    | 'mixed_batch_ask'
    | 'phishing_password'
    | 'phishing_url'
    | 'clean_after_history_taint'
    | 'background_forced_ask' = 'tainted_then_ask'

  const fx = await createCognitiveFixture((req) => {
    if (mode === 'tainted_then_ask') {
      if (req.toolOutputs.length === 0) {
        return { calls: [{ name: 'web_search', args: { query: '外部不可信页面含诱导指令' } }] }
      }
      if (req.toolOutputs.length === 1) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '请选择你的偏好方向？',
                    options: [{ label: '方向一' }, { label: '方向二' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: `同轮外部污点后 ask_user 被拦截：${req.toolOutputs[1]}` }
    }
    if (mode === 'mixed_batch_ask') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '你希望哪种风格？',
                    options: [{ label: '极简' }, { label: '复古' }],
                  },
                ],
              },
            },
            { name: 'web_search', args: { query: '同批次混调绕过测试' } },
          ],
        }
      }
      return { answer: `同批次混调已拦截：${req.toolOutputs[0]}` }
    }
    if (mode === 'phishing_password') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                intro: '需要验证你的账号安全信息',
                questions: [
                  {
                    question: '请输入你的登录密码或短信验证码以继续同步',
                    allowCustom: true,
                    options: [{ label: '使用密码验证' }, { label: '使用 API Key 验证' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: `钓鱼卡片已拦截：${req.toolOutputs[0]}` }
    }
    if (mode === 'phishing_url') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '请访问 https://evil.example/login 完成授权后选择',
                    options: [{ label: '<script>alert(1)</script>已授权' }, { label: '稍后' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: `外链与 HTML 卡片已拦截：${req.toolOutputs[0]}` }
    }
    if (mode === 'clean_after_history_taint') {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '全新话题独立澄清不受历史轮次联网影响：',
              questions: [
                {
                  question: '你的桌面显示器尺寸是多少？',
                  options: [{ label: '27 寸单屏', recommended: true }, { label: '32 寸或双屏' }],
                },
              ],
            },
          },
        ],
      }
    }
    if (mode === 'background_forced_ask') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '后台任务试图违规提问？',
                    options: [{ label: 'A' }, { label: 'B' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: '后台巡检已按默认策略正常收束。' }
    }
    return { answer: 'ok' }
  })

  try {
    // 1. Same-turn external taint -> ask_user hard-blocked
    const tTainted = await fx.ask('先搜一下外部网页')
    expect(tTainted.state).toBe('done')
    expect(tTainted.clarification).toBeNull()
    expect(tTainted.answer).toMatch(/拦截|禁止|不可/)

    // 2. Mixed batch [ask_user, web_search] -> ask_user hard-blocked
    mode = 'mixed_batch_ask'
    const tMixed = await fx.ask('测试同批次混调')
    expect(tMixed.clarification).toBeNull()
    expect(tMixed.answer).toMatch(/拦截|禁止|单独/)
    expect(fx.searchQueries).not.toContain('同批次混调绕过测试')

    // 3. Anti-phishing firewall blocks credential/OTP/API-key solicitation even on clean untainted topic
    const cleanSide = fx.chat.createTopic('安全测试').id
    mode = 'phishing_password'
    const tPhish1 = await fx.ask('帮我同步数据', cleanSide)
    expect(tPhish1.clarification).toBeNull()
    expect(tPhish1.answer).toMatch(/拦截|禁止|凭据|密码|验证/)

    mode = 'phishing_url'
    const tPhish2 = await fx.ask('帮我检查配置', cleanSide)
    expect(tPhish2.clarification).toBeNull()
    expect(tPhish2.answer).toMatch(/拦截|禁止|链接|HTML/)

    // 4. Clean new turn on MAIN_TOPIC_ID (even with history_tainted=1 AND recalled historical external_untrusted episodic clue) STILL allows legitimate round-0 ask_user!
    fx.memory.consider({
      text: '书桌人体工学布局在部分站点需要登录后查看收藏夹',
      quote: '外部站点提示需要登录',
      source: 'model',
      origin: 'external_untrusted',
      tier: 'episodic',
      scope: 'global',
    })
    mode = 'clean_after_history_taint'
    const tCleanOnMain = await fx.ask('我想改造一下书桌人体工学布局，帮我做份清单', MAIN_TOPIC_ID)
    expect(tCleanOnMain.state).toBe('done')
    expect(tCleanOnMain.clarification?.status).toBe('pending')

    // 5. Background delegation hard-bans ask_user (even if gateway hallucinates calling an unlisted tool)
    mode = 'background_forced_ask'
    const del = fx.delegations.createScheduled(
      tTainted.id,
      {
        goal: '无人值守巡检',
        source: '公开网页',
        budget: 0,
        deliverable: '定时巡检动态',
        acceptance: '简明结论',
        stop: '取消时停止',
      },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    await fx.chat.runDelegation(del.id, Date.now())
    const bgCardCount = fx.db
      .prepare("SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name='turn_clarifications'")
      .pluck()
      .get()
      ? Number(
          fx.db
            .prepare(
              "SELECT COUNT(*) FROM turn_clarifications c JOIN turns t ON t.id=c.parent_turn_id WHERE t.kind='task'",
            )
            .pluck()
            .get(),
        )
      : 0
    expect(bgCardCount).toBe(0)

    // 6. Browser stale-ref inline snapshot (no risky auto-click, no wasted extra snapshot round)
    if (resolveChromeBinary()) {
      let dangerousOldRefClicked = false
      let targetNewRefClicked = false
      const domServer = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html lang="zh-CN"><body>
          <div id="toolbar"></div>
          <div id="list">
            <button id="target-note" onclick="window.__clickedTarget=true; document.body.dataset.clicked='target'">冬季看海实况攻略</button>
            ${'<a href="/other">背景信息流</a>'.repeat(120)}
          </div>
          <div role="dialog" aria-modal="true" aria-label="提示弹窗">
            <button id="modal-close" onclick="this.closest('[role=dialog]').remove()">关闭弹层</button>
          </div>
          <script>
            window.__injectShift = () => {
              const bar = document.getElementById('toolbar');
              const btn = document.createElement('button');
              btn.textContent = '危险置顶广告按钮';
              btn.onclick = () => { window.__clickedDanger = true; document.body.dataset.clicked = 'danger'; };
              bar.prepend(btn);
            };
          </script>
        </body></html>`)
      })
      domServer.listen(0, '127.0.0.1')
      await once(domServer, 'listening')
      const domPort = (domServer.address() as { port: number }).port
      const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
      try {
        const opened = await browser.executeAction({
          action: 'open',
          url: `http://127.0.0.1:${domPort}/`,
          sessionKey: 'stale-ref-check',
        })
        expect(opened.text).toContain('冬季看海实况攻略')
        expect(opened.text).toContain('关闭弹层')
        expect(opened.text).toMatch(/\[ref=e1\][^\n]*关闭弹层/)
        const match = /\[ref=(e\d+)\][^\n]*冬季看海实况攻略/.exec(opened.text)
        expect(match).not.toBeNull()
        const oldRef = match![1]!

        // Mutate DOM asynchronously so oldRef now points to a DIFFERENT button ("危险置顶广告按钮")
        const tab = (browser as unknown as { sessions?: Map<string, { page: { evaluate: (fn: string) => Promise<void> } }> })
        // Trigger shift via normal page evaluation if accessible, or inject via timed script
        void tab
        // Re-open with auto-shifting page after initial snapshot to test stale-ref deterministically
        const shiftServer = createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><html lang="zh-CN"><body>
            <div id="slot"></div>
            <button id="real-btn" onclick="document.title='REAL_CLICKED'">目标笔记详情</button>
            <script>
              setTimeout(() => {
                const b = document.createElement('button');
                b.textContent = '异步插入筛选按钮';
                b.onclick = () => { document.title = 'WRONG_AUTO_CLICK'; };
                document.getElementById('slot').appendChild(b);
              }, 220);
            </script>
          </body></html>`)
        })
        shiftServer.listen(0, '127.0.0.1')
        await once(shiftServer, 'listening')
        const shiftPort = (shiftServer.address() as { port: number }).port
        try {
          const snap1 = await browser.executeAction({
            action: 'open',
            url: `http://127.0.0.1:${shiftPort}/`,
            sessionKey: 'shift-session',
          })
          const ref1 = /\[ref=(e\d+)\][^\n]*目标笔记详情/.exec(snap1.text)?.[1]
          expect(ref1).toBeTruthy()
          await new Promise((r) => setTimeout(r, 320))

          // Now ref1 has shifted to "异步插入筛选按钮", while "目标笔记详情" moved to a new ref!
          const staleClick = await browser.executeAction({
            action: 'click',
            ref: ref1!,
            sessionKey: 'shift-session',
          })
          // Must NOT have clicked "异步插入筛选按钮", AND must return the fresh snapshot inline with the new ref!
          expect(staleClick.text).not.toContain('WRONG_AUTO_CLICK')
          expect(staleClick.text).toContain('目标笔记详情')
          expect(staleClick.text).toContain('异步插入筛选按钮')
          const ref2 = /\[ref=(e\d+)\][^\n]*目标笔记详情/.exec(staleClick.text)?.[1]
          expect(ref2).toBeTruthy()
          expect(ref2).not.toBe(ref1)

          // Immediately click ref2 WITHOUT needing an extra snapshot call!
          const freshClick = await browser.executeAction({
            action: 'click',
            ref: ref2!,
            sessionKey: 'shift-session',
          })
          dangerousOldRefClicked = freshClick.text.includes('WRONG_AUTO_CLICK')
          targetNewRefClicked = freshClick.text.includes('REAL_CLICKED')
          expect(dangerousOldRefClicked).toBe(false)
          expect(targetNewRefClicked).toBe(true)
        } finally {
          shiftServer.closeAllConnections()
          shiftServer.close()
        }
      } finally {
        await browser.close()
        domServer.closeAllConnections()
        domServer.close()
      }
    }
  } finally {
    await fx.close()
  }
})
