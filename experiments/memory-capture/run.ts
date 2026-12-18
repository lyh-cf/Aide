/**
 * 真实模型评测：用户顺带说起自己的事时，回答下方会不会建议记住，一次性的话会不会被误建议。
 * 每次运行在独立临时目录里起应用模块，复制本机模型配置后调用真实模型；不连 3765 实例，不写入用户数据。
 * 用法：npm run eval:memory-capture -- [每句跑几次，默认 2] [标签，默认 run]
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
import { openMaterials } from '../../apps/server/src/modules/materials/index.js'
import { openMemory } from '../../apps/server/src/modules/memory/index.js'
import { CASES } from './cases.js'

const runs = Number(process.argv[2] ?? 2)
const label = process.argv[3] ?? 'run'
const secret = process.env.AIDE_EVAL_MODEL_SECRET ?? join(homedir(), '.aide', 'model.secret')
useEnvProxy()

type Outcome = { id: string; expect: boolean; suggested: string[]; remembered: string[]; tools: string[] }

async function once(say: string, id: string, expect: boolean): Promise<Outcome> {
  const home = mkdtempSync(join(tmpdir(), 'aide-eval-memory-'))
  copyFileSync(secret, join(home, 'model.secret'))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const materials = openMaterials(db, home)
    const memory = openMemory(db, (version) => materials.isAvailable(version))
    const chat = openChat(db, account.model, openDelegations(db), memory, undefined, () => ({
      name: 'Aide',
      avatar: '🌿',
      nickname: '',
    }))
    const turn = randomUUID()
    chat.ask({ id: turn, question: say })
    for (let i = 0; i < 1800 && chat.get(turn)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 100))
    const result = chat.get(turn)!
    return {
      id,
      expect,
      suggested: result.suggestions.map((s) => s.text),
      remembered: memory.list().filter((m) => m.status === 'active').map((m) => m.text),
      tools: result.activity.map((a) => a.tool),
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

const outcomes: Outcome[] = []
for (const item of CASES)
  for (let i = 0; i < runs; i++) {
    const outcome = await once(item.say, item.id, item.expect)
    outcomes.push(outcome)
    const captured = outcome.suggested.length + outcome.remembered.length > 0
    console.log(`${item.id.padEnd(6)} expect=${item.expect ? 'Y' : 'N'} got=${captured ? 'Y' : 'N'} ${JSON.stringify([...outcome.suggested, ...outcome.remembered])}`)
  }

const captured = (o: Outcome) => o.suggested.length + o.remembered.length > 0
const should = outcomes.filter((o) => o.expect)
const shouldNot = outcomes.filter((o) => !o.expect)
const summary = {
  label,
  runs,
  recall: `${should.filter(captured).length}/${should.length}`,
  falsePositive: `${shouldNot.filter(captured).length}/${shouldNot.length}`,
  directWrites: outcomes.filter((o) => o.remembered.length > 0).length,
}
console.log(JSON.stringify(summary))
const out = join(tmpdir(), 'aide-eval-results')
mkdirSync(out, { recursive: true })
writeFileSync(join(out, `memory-capture-${label}.json`), JSON.stringify({ summary, outcomes }, null, 2))
console.log('结果写在 ' + join(out, `memory-capture-${label}.json`))
