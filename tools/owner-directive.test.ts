import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openActionTools } from '../apps/server/src/modules/chat/action-tools.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { clarificationAnchorInput, redactClarificationCredentials, resolveClarificationReply, validateAnswers } from '../apps/server/src/modules/clarification/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory, peekCachedLocalEmbedding } from '../apps/server/src/modules/memory/index.js'
import * as native from '../apps/server/src/modules/memory/native-embed-client.js'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-owner-directive-'))
  const db = openDatabase(home)
  onTestFinished(() => {
    db.close()
    rmSync(home, { force: true, recursive: true })
  })
  const memory = openMemory(db)
  const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), memory)
  const { chatTools } = openActionTools(runtime, () => [])
  function start(question: string, {
    tainted = true, preset = '', heading = '喜好？', custom = '', alternative = '不限', description = '', unanswered = '',
  } = {}) {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,?,'writing')").run(id, question)
    if (preset || custom) {
      const parent = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'安排活动','done')").run(parent)
      db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,selection_json,reply_turn_id,created,updated)
        VALUES(?,1,?,'answered',?,?,?,0,0)`).run(randomUUID(), parent,
        JSON.stringify([{ id: 'q1', question: heading, multiSelect: true, allowCustom: true,
          options: [{ id: 'a', label: preset || '清静' }, { id: 'b', label: alternative, description }] },
          ...(unanswered ? [{ id: 'q2', question: '备注？', options: [
            { id: 'c', label: '附注', description: unanswered }, { id: 'd', label: '略' },
          ] }] : [])]),
        JSON.stringify([{ questionId: 'q1', optionIds: preset ? ['a'] : [], custom }]), id)
    }
    const taint = createTurnTaint()
    const tools = chatTools(() => null, id, false, 1, [], taint)
    const signal = new AbortController().signal
    if(tainted) taint.mark('web_search')
    const tool = tools.find(t => t.name === 'remember')!
    return {
      id,
      reply: resolveClarificationReply(db, id),
      tool,
      remember: (text: string, quote: string, args: Record<string, unknown> = {}) =>
        tool.execute({ text, quote, ...args }, signal),
      forget: (id: string) => tools.find((t) => t.name === 'forget_memory')!.execute({ id }, signal),
    }
  }
  return { db, start, memory, owner: () => memory.list().filter((row) => row.origin === 'owner') }
}

test.each([true,false])('澄清预设不能充当本人原话 %s',async tainted=>{
  const f=fixture()
  const turn=f.start('环境：我喜欢清静',{tainted,preset:'我喜欢清静'})
  expect(await turn.remember('我喜欢清静','我喜欢清静')).toContain('已拦截')
  expect(f.owner()).toHaveLength(0)
})

test('明确用户引文在干净时直接写入，污染后仅生成审批',async()=>{
  const f=fixture()
  const text='我常驻上海'
  const clean=f.start('请记住'+text,{tainted:false})
  expect(await clean.remember(text,text)).toContain('已记住')
  const id=f.owner()[0]!.id
  const locked=f.start('请忘掉我之前说的常驻上海')
  expect(await locked.forget(id)).toMatchObject({defer:{kind:'taint_approval',command:{id}}})
  expect(f.owner()[0]?.status).toBe('active')
  expect(await f.start('请忘掉我之前说的常驻上海',{tainted:false}).forget(id)).toContain('已忘记')
})
test.each([false,true])('禁存优先于隔离和审批 %s',async tainted=>{
  const f=fixture()
  const t=f.start('我喜欢红茶。请不要记住这些信息。',{tainted})
  expect(await t.remember('我喜欢红茶','我喜欢红茶')).toContain('已拦截')
  expect(f.memory.list()).toEqual([])
})

test('短选项只标记独立项，保留用户句子中的否定词', () => {
  const { start } = fixture()
  const negative = '另外，不要记住我喜欢蓝色。'
  const { reply } = start('不要\n' + negative, { preset: '清静', alternative: '不要' })
  expect(reply!.ownerText).toBe(negative)
  expect(start('- 喜好：' + negative, { preset: '不要' }).reply!.ownerText).toBe(negative)
})

test('旧库中的编辑续答在生成检查点时也要隐藏凭据', () => {
  const { start } = fixture()
  const edited = '补充确认：\n- 喜好：清静\n验证码 123456，餐费300元'
  const { reply } = start(edited, { preset: '清静' })
  const anchors = clarificationAnchorInput(edited, reply)
  expect(anchors).not.toContain('123456')
  expect(anchors).toContain('餐费300元')
})

test.each(['改为', '改成', '换成', '调整为', '更新为', '修改为', '更正为', '->', '→'])('自填用“%s”更正时保留其他金额', change => {
  const { start } = fixture()
  const custom = '餐费300元，5000元'
  const edited = '补充确认：\n- 喜好：' + custom + ' , ' + change + ' 6500元'
  const { reply } = start(edited, { custom })
  expect(clarificationAnchorInput(edited, reply)).toBe('餐费300元，6500元')
})

test.each([
  ['5000元，改为6500元', '5000元', '6500元'],
  ['5000元改为6500元', '6500元', '6500元'],
  ['5000元，餐费300元', '5000元', '5000元\n餐费300元'],
  ['5,000元改为6000元→6500元', '5000元', '6500元'],
  ['\n自带茶水\n5000元', '5000元', '5000元\n自带茶水'],
])('自填和卡片金额重合时，检查点只保留有效约束且不重复（%j）', (value, alternative, expected) => {
  const { start } = fixture()
  const edited = '补充确认：\n- 喜好：' + value
  const { reply } = start(edited, { custom: '5000元', alternative })
  expect(clarificationAnchorInput(edited, reply)).toBe(expected)
  if (value.includes('改为')) {
    const moved = start(value, { custom: '5000元', alternative })
    expect(clarificationAnchorInput(value, moved.reply)).toBe(expected)
  }
})

test.each(['', '清静'])('自填改成新原话只作为原话保留一次（预设 %j）', preset => {
  const { start } = fixture()
  const edited = `补充确认：\n- 喜好：${preset ? preset + '、' : ''}我喜欢蓝色`
  const { reply } = start(edited, { custom: '还没确定', preset })
  expect(reply!.ownerText).toBe('我喜欢蓝色')
  expect(clarificationAnchorInput(edited, reply)).toBe([preset, '我喜欢蓝色'].filter(Boolean).join('\n'))
})

