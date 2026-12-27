// 宿主机手动运行 node --import tsx experiments/compaction-cache/run.ts [组数] [历史轮数]
// 每组只预热一次。冷组从同一份 SQLite 快照重开，热组沿用发出父请求的聊天实例。
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openDatabase } from '../../apps/server/src/database.js'
import { useEnvProxy } from '../../apps/server/src/proxy.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openChat, parseCheckpointSections, type CheckpointAttempt } from '../../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'

const anchors = [
  'https://summit.example.invalid/travel/guide', 'docs/event/plan.md', 'v3.8.4', 'EVT-20261228-96',
  '¥36,800', '绝不安排夜间接驳',
]
const venues = ['湖滨会场', '北区展馆', '南侧报告厅', '东区酒店', '城西会议中心', '临江工作室']
const tasks = [
  ['抵达签到', '班次调整造成多人同时到场', '设置按姓氏分流的登记点'],
  ['同声传译', '演讲资料未及时同步', '准备双语提纲并现场核对术语'],
  ['餐饮过敏原', '临时换菜的配料不明', '由餐饮负责人逐项签字并分区摆放'],
  ['无障碍通道', '布展时临时占用通道', '保留独立路线并安排志愿者引导'],
  ['高铁接驳', '场馆散场和交通高峰重叠', '分批离场并在站外设置集合点'],
  ['住宿发票', '集中退房时酒店窗口拥堵', '提前核验开票抬头和房费归属'],
  ['直播连线', '无线网络繁忙导致画面卡顿', '彩排时实测有线线路并保留录制副本'],
  ['资料分发', '现场听众拿到过期议程', '按会场核对变更记录并撤下旧版'],
] as const

function seed(db: ReturnType<typeof openDatabase>, count: number) {
  const add = db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)")
  const batch = randomUUID()
  const now = Date.now()
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const venue = venues[i % venues.length]
      const task = tasks[Math.floor(i / venues.length) % tasks.length]![0]
      const question = [
        i === 0 ? `筹备冬季技术峰会，合成批次 ${batch}。手册与约定如下。\n${anchors.join('；')}。` : '',
        `第 ${i + 1} 轮，复核${venue}的${task}方案。请根据现场情况补齐其他环节的风险与交接安排，标明仍待场地方确认的事项。`,
      ].filter(Boolean).join('\n')
      const checklist = tasks.map((_, j) => {
        const [item, risk, action] = tasks[(i + j) % tasks.length]!
        const group = venues[(i + j + 1) % venues.length]
        return `- ${item}可能遇到${risk}。建议${action}。先请${venue}值班组核实现场条件，再与${group}协调人员调度。收到双方书面回复前保留备选方案。`
      })
      add.run(randomUUID(), question, [`### ${venue}执行清单（修订 ${i + 1}）`, ...checklist,
        `本次重点是${task}。前述安排都在待确认清单内，尚未对外发出通知。`].join('\n'), now - (count - i) * 60_000)
    }
  })()
}

function counters({ path, accepted, usage }: CheckpointAttempt) {
  return {
    path, accepted,
    cache_read_tokens: usage?.cacheRead ?? null,
    cache_write_tokens: usage?.cacheWrite ?? null,
    input_tokens: usage?.input ?? null,
    prompt_tokens: usage?.promptTokens ?? null,
    output_tokens: usage?.output ?? null,
  }
}

function subject(db: ReturnType<typeof openDatabase>, account: ReturnType<typeof openAccount>, home: string) {
  const attempts: ReturnType<typeof counters>[] = []
  // Keep automatic compaction out of the warm-up. Neither instance has a scheduler, memory flush or external tools.
  const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
    home, compactionBudget: 256_000, compactionTailTokens: 16_000,
    onCheckpointAttempt: attempt => attempts.push(counters(attempt)),
  })
  async function measure(expected: CheckpointAttempt['path']) {
    const start = performance.now()
    const checkpoint = await chat.compactTopic()
    const lines = parseCheckpointSections(checkpoint?.checkpointSummary ?? '').anchorLines
    const retained = anchors.filter(value => lines.some(line => line.includes(value))).length
    return {
      latency_ms: Math.round(performance.now() - start),
      archived_turns: checkpoint?.compactedTurns ?? 0,
      anchors_retained: retained, anchors_expected: anchors.length,
      comparable: attempts.length === 1 && attempts[0]?.path === expected && attempts[0].accepted &&
        Boolean(checkpoint) && attempts[0].input_tokens !== null && attempts[0].cache_read_tokens !== null,
      attempts,
    }
  }
  return { chat, measure }
}

export async function compare(secret: string, count: number, coldFirst: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'aide-compaction-cache-'))
  try {
    const copy = join(home, 'model.secret')
    copyFileSync(secret, copy)
    chmodSync(copy, 0o600)
    const db = openDatabase(home)
    try {
      const account = openAccount(home, db)
      if (!account.model.connection()) throw Error('模型配置不可用')
      seed(db, count)
      const warm = subject(db, account, home)
      const id = randomUUID()
      const { turn } = await warm.chat.askAndWait({ id, question: '到此为止。只回答“已核对”，禁止调用工具。' })
      if (turn?.state !== 'done' || turn.activity.length || warm.chat.topicStatus()?.compactionCount) throw Error('预热失败')
      const parent = db.prepare('SELECT prompt_tokens,input_tokens,cache_read_tokens,cache_write_tokens FROM turns WHERE id=?').get(id)
      const snapshot = join(home, 'cold')
      mkdirSync(snapshot, { mode: 0o700 })
      await db.backup(join(snapshot, 'aide.sqlite'))
      const clone = openDatabase(snapshot)
      try {
        const cold = subject(clone, account, home)
        const order = coldFirst ? ['cold', 'fork'] as const : ['fork', 'cold'] as const
        const run = (arm: typeof order[number]) => arm === 'cold' ? cold.measure('standalone') : warm.measure('fork')
        const first = await run(order[0])
        const second = await run(order[1])
        const [standalone, fork] = coldFirst ? [first, second] : [second, first]
        const comparable = standalone.comparable && fork.comparable && standalone.archived_turns === fork.archived_turns
        return {
          history_turns: count, order, parent, cold: standalone, fork, comparable,
          net_input_saved: comparable ? standalone.attempts[0]!.input_tokens! - fork.attempts[0]!.input_tokens! : null,
          latency_saved_ms: comparable ? standalone.latency_ms - fork.latency_ms : null,
        }
      } finally {
        clone.close()
      }
    } finally {
      db.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function main() {
  const runs = Number(process.argv[2] ?? 1)
  const count = Number(process.argv[3] ?? 96)
  if (!Number.isSafeInteger(runs) || runs < 1 || !Number.isSafeInteger(count) || count < 5)
    throw Error('参数无效')
  const secret = process.env.AIDE_EVAL_MODEL_SECRET ?? join(homedir(), '.aide', 'model.secret')
  useEnvProxy()
  for (let i = 0; i < runs; i++) {
    const result = await compare(secret, count, i % 2 === 0)
    console.log(JSON.stringify({ run: i + 1, ...result }))
    if (!result.comparable || [result.cold, result.fork].some(arm => arm.anchors_retained !== anchors.length))
      process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('未能完成缓存对照。请检查组数、历史轮数、模型配置、上下文窗口与网关连通性。')
    process.exitCode = 1
  })
}
