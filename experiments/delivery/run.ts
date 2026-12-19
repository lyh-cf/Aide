/**
 * 真实模型评测：周期委托的一次后台交付写多长、用掉多少轮工具、带不带原始链接。
 * 搜索与读网页用合成的新闻库替身（约 200 条，三分之一是旧闻），不消耗搜索额度、可复跑；只有模型是真实的。
 * 每次运行在独立临时目录里起应用模块，复制本机模型配置；不连 3765 实例，不写入用户数据。
 * 用法：npm run eval:delivery -- [每组跑几次，默认 2] [标签，默认 run]
 * 模型配置默认读 ~/.aide/model.secret，可用 AIDE_EVAL_MODEL_SECRET 指向别的文件；只复制，不读出内容。
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { useEnvProxy } from '../../apps/server/src/proxy.js'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openChat } from '../../apps/server/src/modules/chat/index.js'
import { openMemory } from '../../apps/server/src/modules/memory/index.js'
import { openMaterials } from '../../apps/server/src/modules/materials/index.js'
import { openHistory } from '../../apps/server/src/modules/history/index.js'
import { openResources } from '../../apps/server/src/modules/resources/index.js'
import { openResearch } from '../../apps/server/src/modules/research/index.js'
import type { SearchHit, SearchService } from '../../apps/server/src/modules/search/index.js'

const runs = Number(process.argv[2] ?? 2)
const label = process.argv[3] ?? 'run'
const secret = process.env.AIDE_EVAL_MODEL_SECRET ?? join(homedir(), '.aide', 'model.secret')
useEnvProxy()

/** 合成动态：五类、约 200 条，三分之二是前一天的，其余是几天前的旧闻；标题由主体与事件组合，各不相同。 */
const SUBJECTS = ['某实验室', '一家初创公司', '高校团队', '社区开发者', '一家大厂', '研究机构', '海外团队', '开源基金会']
const TOPICS: [string, string[]][] = [
  ['开源模型', ['发布 70B 开源权重模型', '开源 8B 小模型并追平上一代 70B', '开源支持长视频理解的多模态模型', '开源代码模型并公布训练数据清单', '把模型许可证改为更宽松的条款', '开源中文推理模型', '开源实时双工语音模型', '开源刷新检索榜单的嵌入模型', '复现闭源模型的长上下文方法', '公布 MoE 模型的专家路由细节', '发布单卡可跑的量化版本', '开源模型权重一天下载破十万']],
  ['推理框架', ['发布推理框架新版本，吞吐提升三成', '在框架中默认开启投机解码', '让本地运行工具支持新的量化格式', '给推理服务加入多租户限流', '把 KV 缓存压缩合入主干', '让端侧推理库支持新一代手机芯片']],
  ['行业', ['下调大模型 API 价格', '发布面向企业的智能体平台', '公布大模型应用月活', '宣布与另一家公司的模型合作', '完成新一轮融资', '公布智能体在客服场景的效果数据']],
  ['政策', ['解读生成式内容标识细则', '申请到一地的算力补贴', '回应数据跨境新规征求意见']],
  ['硬件', ['发布新一代加速卡', '公布国产推理卡参数', '推出搭载本地 AI 算力的笔记本']],
]
const day = (offset: number) => new Date(Date.now() - offset * 86400_000).toISOString().slice(0, 10)
const CORPUS: (SearchHit & { body: string; tags: string })[] = TOPICS.flatMap(([topic, events], t) =>
  events.flatMap((event, e) =>
    SUBJECTS.slice(0, t === 0 ? 8 : 6).map((subject, k) => {
      const date = (e + k) % 3 === 2 ? day(4 + ((e + k) % 5)) : day(1)
      const title = subject + event
      const url = `https://news.example.com/${date}/${t + 1}-${e + 1}-${k + 1}`
      const content = `${title}。这项进展发生在 ${date}，属于${topic}方向；文章介绍了背景、关键数字与业内看法，并给出了项目或公告的原始地址。`
      const body = Array.from({ length: 40 }, (_, n) => `${title}（第 ${n + 1} 段）：${content}相关团队表示后续会继续公开更多细节，社区反馈总体积极，也有人对成本与可复现性提出了疑问。`).join('\n')
      return { title, url, content, published: date, body, tags: topic + title }
    }),
  ),
)

/** 按检索词与标题、类别的字重合度排序，同分时按检索词散列打乱，换个说法就能搜到别的条目；结果只取决于检索词。 */
function rank(query: string, max: number): SearchHit[] {
  const chars = new Set([...query.replace(/\s+/g, '')])
  const hash = (text: string) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
  return CORPUS.map((item) => ({ item, score: [...item.tags].filter((c) => chars.has(c)).length, tie: hash(query + item.url) }))
    .sort((a, b) => b.score - a.score || a.tie - b.tie)
    .slice(0, max)
    .map(({ item: { body: _body, tags: _tags, ...hit } }) => hit)
}

const search = {
  info: () => ({ provider: 'tavily' as const, configured: true, last: null }),
  remove() {},
  async configure() {
    return 204 as const
  },
  async search(query: string, options: { maxResults?: number } = {}) {
    return rank(query, Math.min(Math.max(options.maxResults ?? 8, 1), 20))
  },
} as unknown as SearchService
async function fetchPage(url: string) {
  const item = CORPUS.find((c) => c.url === url)
  if (!item) throw Error('网页无法读取')
  return { url, html: false, body: item.body, truncated: false }
}

/** brief：委托没写篇幅；detailed：委托明确要求完整详细，用来确认默认篇幅不会盖过用户的要求。 */
type Scenario = 'brief' | 'detailed'
const DELIVERABLE: Record<Scenario, string> = {
  brief: '汇总过去一天科技圈动态，重点关注开源模型，附原始链接。',
  detailed: '完整、详细地汇总过去一天科技圈的全部动态，每条写清背景、关键数字和影响，重点关注开源模型，不限篇幅，附原始链接。',
}
type Outcome = { scenario: Scenario; state: string; chars: number; readable: number; links: number; calls: number; inputTokens: number; minutes: number; search: number; fetch: number; answer: string }

async function once(scenario: Scenario): Promise<Outcome> {
  const home = mkdtempSync(join(tmpdir(), 'aide-eval-delivery-'))
  copyFileSync(secret, join(home, 'model.secret'))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
    const materials = openMaterials(db, home)
    const memory = openMemory(db, (version) => materials.isAvailable(version))
    const history = openHistory(db, { delegations, materials, research, memory })
    const chat = openChat(db, account.model, delegations, memory, history, () => ({ name: 'Aide', avatar: '🌿', nickname: '' }), { search, fetchPage })
    const now = Date.now()
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)").run(
      origin,
      '每天早上给我推送科技圈的新动态，重点关注开源模型',
      '好的，已建好每天 08:00 的科技早报。',
      now - 60_000,
    )
    const id = delegations.createScheduled(
      origin,
      { goal: '每日科技早报（重点关注开源模型）', source: '联网搜索与已授权资料', budget: 0, deliverable: DELIVERABLE[scenario], acceptance: '附原始链接', stop: '用户取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      now - 60_000,
    )!.id
    await chat.runDelegation(id, now)
    const run = db.prepare('SELECT state,turn,calls,inputTokens,created,finished FROM task_runs WHERE delegation=?').get(id) as {
      state: string
      turn: string
      calls: number
      inputTokens: number
      created: number
      finished: number | null
    }
    const turn = chat.get(run.turn)!
    const tools = turn.activity.map((a) => a.tool)
    return {
      scenario,
      state: run.state,
      chars: turn.answer.length,
      // 去掉链接后的字数，更接近读完要花的时间
      readable: turn.answer.replace(/https?:\/\/[^\s)）\]>]+/g, '').length,
      links: new Set(turn.answer.match(/https?:\/\/[^\s)）\]>]+/g) ?? []).size,
      calls: run.calls,
      inputTokens: run.inputTokens,
      minutes: Number((((run.finished ?? Date.now()) - run.created) / 60000).toFixed(1)),
      search: tools.filter((t) => t === 'web_search').length,
      fetch: tools.filter((t) => t === 'fetch_page').length,
      answer: turn.answer,
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

// 同一组的几次并行跑，两组先后跑
const outcomes: Outcome[] = []
for (const scenario of ['brief', 'detailed'] as const) {
  const batch = await Promise.all(Array.from({ length: runs }, () => once(scenario)))
  for (const o of batch) console.log(JSON.stringify({ ...o, answer: undefined }))
  outcomes.push(...batch)
}
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : 0
}
const summarize = (scenario: Scenario) => {
  const list = outcomes.filter((o) => o.scenario === scenario)
  return {
    succeeded: `${list.filter((o) => o.state === 'succeeded').length}/${list.length}`,
    medianChars: median(list.map((o) => o.chars)),
    medianReadable: median(list.map((o) => o.readable)),
    minLinks: Math.min(...list.map((o) => o.links)),
    medianCalls: median(list.map((o) => o.calls)),
    hitToolCap: `${list.filter((o) => o.calls >= 17).length}/${list.length}`,
    medianInputTokens: median(list.map((o) => o.inputTokens)),
  }
}
const summary = { label, runs, brief: summarize('brief'), detailed: summarize('detailed') }
console.log(JSON.stringify(summary))
const out = join(tmpdir(), 'aide-eval-results')
mkdirSync(out, { recursive: true })
writeFileSync(join(out, `delivery-${label}.json`), JSON.stringify({ summary, outcomes }, null, 2))
console.log('结果写在 ' + join(out, `delivery-${label}.json`))
