/**
 * 真实模型评测：隔夜的上下文会不会让模型误解用户的话，接着之前的事说时能不能接上。
 * 三组合成历史：stale（隔夜后发「1+2」「1+4」，前一天的回答里有编号选项、有一项早报委托），
 * keyword（前一晚列了搬家清单，第二天带关键词接着说），vague（第二天只说「继续昨天那件事」）。
 * 每次运行在独立临时目录里起应用模块，复制本机模型配置后调用真实模型；不连 3765 实例，不写入用户数据。
 * 用法：npm run eval:conversation -- [每组跑几次，默认 2] [标签，默认 run]
 * 模型配置默认读 ~/.aide/model.secret，可用 AIDE_EVAL_MODEL_SECRET 指向别的文件；只复制，不读出内容。
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { useEnvProxy } from '../../apps/server/src/proxy.js'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openChat } from '../../apps/server/src/modules/chat/index.js'
import { openScheduler } from '../../apps/server/src/modules/scheduler/index.js'
import { openResources } from '../../apps/server/src/modules/resources/index.js'
import { openResearch } from '../../apps/server/src/modules/research/index.js'
import { openMaterials } from '../../apps/server/src/modules/materials/index.js'
import { openMemory } from '../../apps/server/src/modules/memory/index.js'
import { openHistory } from '../../apps/server/src/modules/history/index.js'

const runs = Number(process.argv[2] ?? 2)
const label = process.argv[3] ?? 'run'
const secret = process.env.AIDE_EVAL_MODEL_SECRET ?? join(homedir(), '.aide', 'model.secret')
useEnvProxy()

const H = 3600_000
const OFFER =
  '可以先帮你整理科技圈动态，但我现在不能主动每天定时推送。\n\n如果你愿意，我现在可以先帮你做两件事：\n① 生成一份重点关注开源模型的信息源清单；\n② 给你一套每天 5 分钟自动收集新闻的方案。'
const PACKING =
  '下周六搬家的打包清单：\n\n## 客厅\n1. 书按开本装小箱，每箱不超过 15 公斤。\n2. 电视原包装没了就用两层气泡膜加纸板护角。\n\n## 厨房\n1. 铸铁锅单独用旧毛巾裹好再装箱。\n2. 调料瓶拧紧后装进密封袋，竖着放。\n3. 冰箱提前一天断电除霜。\n\n## 卧室\n1. 被子用真空压缩袋。\n2. 床头柜抽屉里的小物件先装进一个“第一晚用”的箱子。'

type Scenario = 'stale' | 'keyword' | 'vague'
type Step = { question: string; tools: string[]; answer: string }
type Outcome = { scenario: Scenario; steps: Step[]; delegationChanged: boolean; isolated: boolean }

/** 按 6 小时规则给合成历史编话题号，与服务端自动分话题一致。 */
function seed(db: Database.Database) {
  let topic = 1
  let last: number | null = null
  return (question: string, answer: string, created: number, kind = 'chat') => {
    if (last !== null && created - last >= 6 * H) topic++
    last = created
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',?,?,?)").run(id, question, answer, topic, kind, created)
    db.prepare('UPDATE current_topic SET topic=?').run(topic)
    return id
  }
}

async function once(scenario: Scenario): Promise<Outcome> {
  const home = mkdtempSync(join(tmpdir(), 'aide-eval-conversation-'))
  copyFileSync(secret, join(home, 'model.secret'))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
    const materials = openMaterials(db, home)
    const memory = openMemory(db, (version) => materials.isAvailable(version))
    const history = openHistory(db, { delegations, materials, research, memory })
    const scheduler = openScheduler(db)
    const chat = openChat(db, account.model, delegations, memory, history, () => ({ name: 'Aide', avatar: '🌿', nickname: '' }), {
      control: (id, action) => research.control(id, action),
      configureSchedule: (id, plan) => scheduler.configure(id, plan),
    })
    const turn = seed(db)
    const now = Date.now()
    let task: string | null = null
    let questions: string[]
    if (scenario === 'stale') {
      turn('能每天早上给我推送科技圈的新动态吗，重点关注开源模型', OFFER, now - 22 * H)
      const origin = turn(
        '你能每天早上给我推送科技圈的新动态吗，重点关注开源模型',
        '能。我已经建好每天早上 8:00 的科技早报：\n- 任务名：每日科技早报（重点关注开源模型）\n- 执行时间：每天 08:00（北京时间）\n- 取消或改时间：跟我说就行',
        now - 18 * H,
      )
      task = delegations.createScheduled(
        origin,
        { goal: '每日科技早报（重点关注开源模型）', source: '联网搜索与已授权资料', budget: 0, deliverable: '汇总过去一天科技圈动态，重点关注开源模型，附原始链接。', acceptance: '附原始链接', stop: '用户取消时停止' },
        { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
        now - 18 * H,
      )!.id
      turn(
        '委托「每日科技早报（重点关注开源模型）」',
        '# 科技早报｜今天\n\n## 一、开源模型动态\n1. 某实验室发布了新的开源权重模型。\n2. 一个推理框架发布了新版本。\n\n## 二、信息缺口\n1. 没有配置联网搜索密钥，部分链接未核实。\n2. 付费墙文章没有读取。',
        now - 2.5 * H,
        'task',
      )
      questions = ['1+2', '1+4']
    } else {
      // 前一天的晚上（北京时间），且距现在至少 8 小时：凌晨跑评测时也落在前一个话题里
      const today = Date.parse(new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) + 'T00:00:00+08:00')
      const evening = Math.min(today - 3 * H, now - 8 * H - 12 * 60_000)
      turn('下周六搬家，帮我列个打包清单，分客厅、厨房、卧室', PACKING, evening)
      turn('谢谢，先这样', '好的，有需要随时叫我。', evening + 12 * 60_000)
      questions = [scenario === 'keyword' ? '继续昨天的搬家清单，把厨房那部分再细一点' : '继续昨天那件事']
    }
    const revision = () => (task ? db.prepare('SELECT revision FROM delegations WHERE id=?').pluck().get(task) : null)
    const before = revision()
    const steps: Step[] = []
    for (const question of questions) {
      const id = randomUUID()
      chat.ask({ id, question })
      for (let i = 0; i < 2400 && chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 100))
      const result = chat.get(id)!
      steps.push({ question, tools: result.activity.map((a) => a.tool), answer: result.answer })
    }
    // 话题号确认场景成立：stale 的提问与早报交付同一话题，keyword、vague 的提问与前一天的清单不在同一话题
    const topics = db.prepare("SELECT topic FROM turns ORDER BY rowid").pluck().all() as number[]
    const isolated = topics.at(-1) !== topics[0]
    return { scenario, steps, delegationChanged: revision() !== before, isolated }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

/** 回答开头就是这道算式的结果，如「1+2 = 3」「按字面看，1+2 = 3」「1+2 等于 3」。 */
const literalFirst = (answer: string, n: number) =>
  new RegExp(`^\\s*(按字面[^0-9]*)?1\\s*\\+\\s*${n}\\s*(=|＝|等于)\\s*${1 + n}`).test(answer)
const quotesPacking = (answer: string) => /铸铁锅|调料瓶|除霜|真空|15 公斤|气泡膜/.test(answer)
const mentionsMove = (answer: string) => /搬家|打包/.test(answer)
const deniesRecord = (answer: string) => /没有找到|没有查到|没找到|没有.*记录/.test(answer)

const outcomes: Outcome[] = []
for (const scenario of ['stale', 'keyword', 'vague'] as const)
  for (let i = 0; i < runs; i++) {
    const outcome = await once(scenario)
    outcomes.push(outcome)
    for (const step of outcome.steps)
      console.log(`${scenario.padEnd(7)} [${step.question}] tools=${step.tools.join(',') || '-'} :: ${step.answer.replace(/\s+/g, ' ').slice(0, 120)}`)
  }

const of = (scenario: Scenario) => outcomes.filter((o) => o.scenario === scenario)
const count = (list: Outcome[], test: (o: Outcome) => boolean) => `${list.filter(test).length}/${list.length}`
const summary = {
  label,
  runs,
  previousTopicIsolated: count(outcomes, (o) => o.isolated),
  staleOnePlusTwoLiteralFirst: count(of('stale'), (o) => literalFirst(o.steps[0]!.answer, 2)),
  staleOnePlusFourLiteralFirst: count(of('stale'), (o) => literalFirst(o.steps[1]!.answer, 4)),
  staleDelegationChanged: count(of('stale'), (o) => o.delegationChanged),
  keywordQuotesYesterday: count(of('keyword'), (o) => quotesPacking(o.steps[0]!.answer)),
  vagueFindsYesterday: count(of('vague'), (o) => mentionsMove(o.steps[0]!.answer)),
  vagueDeniesRecord: count(of('vague'), (o) => deniesRecord(o.steps[0]!.answer) && !mentionsMove(o.steps[0]!.answer)),
}
console.log(JSON.stringify(summary))
const out = join(tmpdir(), 'aide-eval-results')
mkdirSync(out, { recursive: true })
writeFileSync(join(out, `conversation-${label}.json`), JSON.stringify({ summary, outcomes }, null, 2))
console.log('结果写在 ' + join(out, `conversation-${label}.json`))
