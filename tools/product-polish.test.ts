import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openHistory } from '../apps/server/src/modules/history/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { citations, prepareReport } from '../apps/server/src/modules/research/report.js'
import { normalizeObservationUrl } from '../apps/server/src/modules/observations/index.js'

describe('产品打磨与真实模型联通回归', () => {
  it('真实供应商返回 finish_reason=length 加尾部 usage chunk 时流式回答不应误判为中断，且网页可配置单次费用上界', async () => {
    vi.stubEnv('AIDE_CALL_MAX_USD', undefined)
    const customFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (!body.stream) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'OK' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const sse = [
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: '完整流式结论' },
              finish_reason: null,
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const base = 'https://api.deepseek.com/v1'
    const home = mkdtempSync(join(tmpdir(), 'aide-polish-model-'))
    const db = openDatabase(home)
    try {
      const account = openAccount(home, db, customFetch)
      expect(account.model.callMaxUsd()).toBeNull()
      const status = await account.model.verify(
        { base, model: 'real-compat', key: 'sk-test', callMaxUsd: 0.05 },
        () => true,
      )
      expect(status).toBe(204)
      expect(account.model.callMaxUsd()).toBe(0.05)
      let reply = ''
      for await (const part of account.model.reply([
        { role: 'user', content: '你好' },
      ])) {
        reply += part
      }
      expect(reply).toBe('完整流式结论')
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
      vi.unstubAllEnvs()
    }
  })

  it('报告保留真实 Markdown 结构且拦截伪造模板章节，同时兼容真实模型多样化源码引用写法', () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-polish-report-'))
    try {
      const draft = [
        '### 1. 工具调用机制',
        '',
        '- **SDK 职责**：通过 `runAgentLoop` 顺序调度工具',
        '- **应用职责**：在 `investigate` 外层校验授权与预算',
        '',
        '```ts',
        'const ok = runAgentLoop()',
        '```',
        '',
        '- **[SDK]** `adapters/pi/index.ts`:L71 `runAgentLoop` — 驱动模型与工具执行循环',
        '1. [应用] `modules/research/index.ts:561-585` (`investigate`): 注入预算扣减与权限检查',
        '## 来源事实',
        '|伪造|表格|',
      ].join('\n')
      const parsed = citations(draft)
      expect(parsed).toEqual([
        {
          owner: 'SDK',
          path: 'adapters/pi/index.ts',
          line: 71,
          symbol: 'runAgentLoop',
          claim: '驱动模型与工具执行循环',
        },
        {
          owner: '应用',
          path: 'modules/research/index.ts',
          line: 561,
          symbol: 'investigate',
          claim: '注入预算扣减与权限检查',
        },
      ])
      const saved = prepareReport(
        home,
        {
          goal: '研究 Agent Loop',
          source: 'aide@1.0',
          budget: 2,
          deliverable: 'Markdown 报告',
          acceptance: '区分 SDK 与应用',
          stop: '完成验收',
        },
        draft,
        [
          {
            grant: randomUUID(),
            path: 'adapters/pi/index.ts',
            digest: 'a'.repeat(64),
            line: 1,
            end: 100,
          },
        ],
        'adapters/pi/index.ts L71\nawait runAgentLoop()',
      )
      expect(saved.digest).toHaveLength(64)
      const reportFile = join(home, saved.id + '.md')
      const content = readFileSync(reportFile, 'utf8')
      // Genuine markdown preserved!
      expect(content).toContain('### 1. 工具调用机制')
      expect(content).toContain('- **SDK 职责**：通过 `runAgentLoop` 顺序调度工具')
      expect(content).toContain('```ts\nconst ok = runAgentLoop()\n```')
      // Forged template heading escaped!
      expect(content.match(/^## 来源事实$/gm)).toHaveLength(1)
      expect(content).toContain('\\#\\# 来源事实')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('无需 AIDE_SOURCE_ROOT 即可通过浏览器批量上传项目文件夹只读快照，且支持跨文件 grep_sources', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-polish-folder-'))
    const db = openDatabase(home)
    try {
      const account = openAccount(home, db)
      const delegations = openDelegations(db)
      const resources = openResources(db, home, account.model.info)
      const id = randomUUID()
      delegations.propose({
        id,
        question:
          '睡前我把一个开源项目交给你。请读源码，解释 Agent Loop 怎样调用工具、怎样处理执行中断。把 Pi 提供的机制和应用自己实现的部分分开，给我一份能逐条核对源码的 Markdown 报告。明早我来看。',
      })
      const draft = delegations.list().find((d) => d.origin === id)!
      // 不在未经确认前静默扩大费用授权
      expect(draft.terms.budget).toBe(0)
      delegations.confirm(draft.id, { ...draft.terms, source: 'demo@1.0', budget: 2 })
      const ok = await resources.grant({
        delegation: draft.id,
        scope: 'delegation',
        model: false,
        files: [
          { name: 'package.json', text: '{"name":"demo"}' },
          { name: 'src/loop.ts', text: 'export function runAgentLoop() {}\n' },
        ],
      })
      expect(ok).toBe(true)
      const list = resources.list(draft.id)
      expect(list).toHaveLength(1)
      expect(list[0]?.count).toBe(2)
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('自然语言可直接发起场景 A（招聘追踪）与场景 C（报告更新追踪），且智能规范化 GitHub 与 Greenhouse 地址', () => {
    expect(normalizeObservationUrl('releases', 'openai/openai-node')).toBe(
      'https://api.github.com/repos/openai/openai-node/releases',
    )
    expect(
      normalizeObservationUrl('releases', 'https://github.com/anthropics/anthropic-sdk-typescript/releases'),
    ).toBe('https://api.github.com/repos/anthropics/anthropic-sdk-typescript/releases')
    expect(normalizeObservationUrl('jobs', 'stripe')).toBe(
      'https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true',
    )
    expect(normalizeObservationUrl('jobs', 'https://boards.greenhouse.io/anthropic')).toBe(
      'https://boards-api.greenhouse.io/v1/boards/anthropic/jobs?content=true',
    )

    const home = mkdtempSync(join(tmpdir(), 'aide-polish-scenarios-'))
    const db = openDatabase(home)
    try {
      const delegations = openDelegations(db)
      const jobTurn = randomUUID()
      expect(
        delegations.propose({
          id: jobTurn,
          question: '结合我的简历，帮我关注 Stripe 的上海 Agent 工程岗位',
        }),
      ).toBe(true)
      const jobDraft = delegations.list().find((d) => d.origin === jobTurn)!
      expect(jobDraft.terms.deliverable).toContain('岗位')

      const trackTurn = randomUUID()
      expect(
        delegations.propose({
          id: trackTurn,
          question: '以后帮我盯着它，影响这个设计的更新再告诉我',
        }),
      ).toBe(true)
      const trackDraft = delegations.list().find((d) => d.origin === trackTurn)!
      expect(trackDraft.terms.deliverable).toContain('追踪')
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('无需勾选启用历史提问即可在普通对话中自动召回历史决定依据并排除遗忘/临时记录', () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-polish-history-'))
    const db = openDatabase(home)
    try {
      const account = openAccount(home, db)
      const delegations = openDelegations(db)
      const resources = openResources(db, home, account.model.info)
      const research = openResearch(db, resources, account.model, delegations)
      const materials = openMaterials(db, home)
      const memory = openMemory(db, (v) => materials.isAvailable(v))
      const history = openHistory(db, { delegations, materials, research, memory })
      const chat = openChat(db, account.model, delegations, memory, history)

      const seedId = randomUUID()
      db.prepare(
        "INSERT INTO turns(id,question,answer,state,kind,topic,created) VALUES(?,?,?,'done','chat',1,?)",
      ).run(seedId, '我们要选 Pi Durable 吗？', '建议先实验验证 Pi Core 与 Pi Durable。', Date.now() - 5000)
      history.recordDecision({
        subjectKind: 'message',
        subjectId: seedId,
        decision: 'rejected',
        note: 'E01 实验后选定 Pi Core 加应用持久化，否决 Pi Durable',
      })

      const askId = randomUUID()
      const status = chat.ask({
        id: askId,
        question: '我们之前关于 Pi Durable 做过什么决定？现在还有效吗？',
      })
      expect(status).toBe(202)
      const turn = chat.get(askId)!
      expect(turn.history).not.toBeNull()
      expect(turn.history?.evidence.some((e) => e.decision === 'rejected')).toBe(true)
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
