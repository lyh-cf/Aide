import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openSandbox } from '../apps/server/src/modules/sandbox/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

async function waitForTurnDone(chat: ReturnType<typeof openChat>, id: string) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const turn = chat.get(id)
    if (turn && turn.state !== 'writing') return turn
    await new Promise((r) => setTimeout(r, 20))
  }
  throw Error(`等待轮次 ${id} 超时`)
}

async function startMockModel(
  responder: (body: {
    messages: { role: string; content: unknown; tool_call_id?: string }[]
    tools: string[]
    raw: string
  }) => { tool?: { name: string; args: Record<string, unknown> }; answer?: string },
) {
  const requests: {
    messages: { role: string; content: unknown; tool_call_id?: string }[]
    tools: string[]
    raw: string
  }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) raw += part
    const parsed = JSON.parse(raw)
    if (!parsed.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const tools = (parsed.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
    requests.push({ messages: parsed.messages, tools, raw })
    const step =
      parsed.tool_choice === 'none'
        ? { answer: '工具预算收尾' }
        : responder({ messages: parsed.messages, tools, raw })
    const toolCount = parsed.messages.filter((m: { role: string }) => m.role === 'tool').length
    const delta = step.tool
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${toolCount}`,
              type: 'function',
              function: {
                name: step.tool.name,
                arguments: JSON.stringify(step.tool.args),
              },
            },
          ],
        }
      : { role: 'assistant', content: step.answer ?? '已完成' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({
        id: 'mock',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'sample',
        choices: [{ index: 0, delta, finish_reason: step.tool ? 'tool_calls' : 'stop' }],
      })}\n\ndata: [DONE]\n\n`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('模型端口无效')
  return {
    base: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

test('对话中 create_artifact 与跨轮 update_artifact 生成 v1 -> v2，并关联到对应对话轮次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-chat-'))
  const db = openDatabase(home)
  let capturedArtifactId = ''

  const model = await startMockModel(({ messages, tools }) => {
    expect(tools).toContain('create_artifact')
    expect(tools).toContain('update_artifact')
    const lastUser = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const allHistoryText = messages.map((m) => String(m.content ?? '')).join('\n')
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (lastUser.includes('改成两天一夜')) {
      if (toolMsgs.length === 0) {
        const fromHistory = /artifact_id=([0-9a-f-]{36})/i.exec(allHistoryText)?.[1] ?? ''
        expect(fromHistory).toBe(capturedArtifactId)
        return {
          tool: {
            name: 'update_artifact',
            args: {
              id: fromHistory,
              content:
                '# 莫干山周末露营攻略\n\n## 第一天行程\n\n上午出发前往营地。\n\n## 第二天行程\n\n竹海日出与返程美食。',
              summary: '扩展为两天一夜并增加返程美食',
            },
          },
        }
      }
      return { answer: '已将攻略升级到 v2（两天一夜版）。' }
    }
    if (lastUser.includes('规划周末露营')) {
      if (toolMsgs.length === 0) {
        return {
          tool: {
            name: 'create_artifact',
            args: {
              title: '莫干山周末露营攻略',
              content: '# 莫干山周末露营攻略\n\n## 第一天行程\n\n上午出发前往营地。',
              summary: '莫干山一天一夜轻徒步与露营安排',
            },
          },
        }
      }
      const match = /artifact_id=([0-9a-f-]{36})/i.exec(toolMsgs[0]!)
      capturedArtifactId = match?.[1] ?? ''
      return { answer: '已为你生成《莫干山周末露营攻略》初稿。' }
    }
    return { answer: '好的' }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
      home,
      attachments,
      artifacts,
    })

    const turn1Id = randomUUID()
    expect(chat.ask({ id: turn1Id, question: '帮我规划周末露营攻略' })).toBe(202)
    const turn1 = await waitForTurnDone(chat, turn1Id)
    expect(turn1.state).toBe('done')
    expect(turn1.artifacts).toHaveLength(1)
    expect(turn1.artifacts[0]).toMatchObject({
      id: capturedArtifactId,
      version: 1,
      kind: 'markdown',
      title: '莫干山周末露营攻略',
    })

    const turn2Id = randomUUID()
    expect(chat.ask({ id: turn2Id, question: '把刚才的攻略改成两天一夜' })).toBe(202)
    const turn2 = await waitForTurnDone(chat, turn2Id)
    expect(turn2.state).toBe('done')
    expect(turn2.artifacts).toHaveLength(1)
    expect(turn2.artifacts[0]).toMatchObject({
      id: capturedArtifactId,
      version: 2,
      kind: 'markdown',
      title: '莫干山周末露营攻略',
    })

    const stored = artifacts.get(capturedArtifactId)!
    expect(stored.currentVersion).toBe(2)
    expect(stored.versions).toHaveLength(2)
    expect(stored.versions[0]!.content).not.toContain('第二天行程')
    expect(stored.versions[1]!.content).toContain('第二天行程')
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('后台委托 runDelegation 支持 create_artifact 与跨周期 update_artifact 产出版本化报告', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-delegation-'))
  const db = openDatabase(home)
  let runIndex = 0

  const model = await startMockModel(({ messages, tools }) => {
    expect(tools).toContain('create_artifact')
    expect(tools).toContain('update_artifact')
    const lastUser = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (!lastUser.includes('上次交付（')) {
      if (toolMsgs.length === 0) {
        runIndex++
        return {
          tool: {
            name: 'create_artifact',
            args: {
              title: '每周笔记软件对比简报',
              content: '# 笔记软件对比\n\n| 软件 | 同步 |\n|---|---|\n| Obsidian | 本地优先 |',
            },
          },
        }
      }
      return { answer: '已完成首期简报并附上对比表产物。' }
    }
    if (toolMsgs.length === 0) {
      runIndex++
      const priorId = /上次交付产物: [^\n|]+ \| artifact_id=([0-9a-f-]{36})/i.exec(lastUser)?.[1]
      expect(priorId).toBeTruthy()
      return {
        tool: {
          name: 'update_artifact',
          args: {
            id: priorId,
            content:
              '# 笔记软件对比\n\n| 软件 | 同步 |\n|---|---|\n| Obsidian | 本地优先 |\n| Logseq | 大纲双链 |',
          },
        },
      }
    }
    return { answer: '已更新本周对比简报至 v2。' }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const delegations = openDelegations(db)
    const chat = openChat(db, account.model, delegations, undefined, undefined, {
      home,
      attachments,
      artifacts,
    })

    const originId = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(
      originId,
      '每周整理笔记软件对比',
      1000,
    )
    const created = delegations.createScheduled(
      originId,
      {
        goal: '笔记软件周报',
        source: '公开网页',
        budget: 0,
        deliverable: '生成并更新笔记软件对比表格产物',
        acceptance: '结构化表格',
        stop: '手动停止',
      },
      {
        purpose: 'agent',
        kind: 'calendar',
        timezone: 'Asia/Shanghai',
        timeOfDay: '09:00',
        firstBehavior: 'notify',
      },
      1000,
    )!

    expect(await chat.runDelegation(created.id, 10000)).toBe(true)
    expect(await chat.runDelegation(created.id, 20000)).toBe(true)
    expect(runIndex).toBe(2)

    const listed = artifacts.list({ delegationId: created.id })
    expect(listed).toHaveLength(1)
    expect(listed[0]!.currentVersion).toBe(2)
    const taskTurns = chat.timeline().filter((t) => t.kind === 'task')
    expect(taskTurns).toHaveLength(2)
    expect(taskTurns[0]!.artifacts[0]!.version).toBe(1)
    expect(taskTurns[1]!.artifacts[0]!.version).toBe(2)
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('sandbox_exec /outputs 输出文件自动注册为版本化 Artifact 并挂载到当前轮次', { timeout: 45000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-sandbox-'))
  const stagingRoot = mkdtempSync(join(tmpdir(), 'aide-artifacts-staging-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const sandbox = openSandbox(db, home, attachments, { stagingRoot })
  await attachments.createNote({ title: 'input', content: 'library-source' })
  const chart =
    "assert open('/inputs/input.md').read() == 'library-source'\nimport base64\nopen('/outputs/trend.png','wb').write(base64.b64decode('" +
    TINY_PNG.toString('base64') +
    "'))"
  const table = "open('/outputs/metrics.csv','w').write('月份,销量\\n1月,120\\n2月,185\\n')"

  const model = await startMockModel(({ messages }) => {
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (toolMsgs.length === 0) {
      return { tool: { name: 'sandbox_exec', args: { language: 'python', code: chart + '\n' + table } } }
    }
    if (toolMsgs.length === 1) {
      if (!toolMsgs[0]?.includes('artifact_id=')) return { answer: toolMsgs[0] }
      return {
        tool: {
          name: 'sandbox_exec',
          args: { language: 'python', code: "open('/outputs/metrics.csv','a').write('3月,240\\n')" },
        },
      }
    }
    if (toolMsgs.length === 2) {
      const attachment_id = /metrics\.csv[^\n]+attachment_id=([\w-]+)/.exec(toolMsgs[1]!)?.[1]
      return { tool: { name: 'file_read', args: { attachment_id } } }
    }
    return { answer: '沙盒图表与数据表已生成并更新。' }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), {
      mode: 0o600,
    })
    const account = openAccount(home, db)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
      home,
      attachments,
      sandbox,
      artifacts,
    })

    const turnId = randomUUID()
    expect(chat.ask({ id: turnId, question: '用沙盒统计销量并画趋势图' })).toBe(202)
    const done = await waitForTurnDone(chat, turnId)
    expect(done.state).toBe('done')
    expect(done.artifacts, done.answer).toHaveLength(2)
    expect(String(model.requests.at(-1)?.messages.at(-1)?.content)).toContain('3月,240')

    const chartRef = done.artifacts.find((a) => a.title === 'trend.png')!
    const csvRef = done.artifacts.find((a) => a.title === 'metrics.csv')!
    expect(chartRef).toMatchObject({ kind: 'image', version: 1, mimeType: 'image/png' })
    expect(csvRef).toMatchObject({ kind: 'data', version: 2, mimeType: 'text/csv' })

    const csvArtifact = artifacts.get(csvRef.id)!
    expect(csvArtifact.versions).toHaveLength(2)
    expect(csvArtifact.versions[0]!.content).not.toContain('3月,240')
    expect(csvArtifact.versions[1]!.content).toContain('3月,240')
  } finally {
    await sandbox.shutdown()
    await model.close()
    db.close()
    rmSync(stagingRoot, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('无需选区即可自由多轮追问与修订生成 v2（保留 v1），且一致性备份与恢复完整保留产物', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-revise-'))
  const backupDir = mkdtempSync(join(tmpdir(), 'aide-artifacts-backup-'))
  const restoredHome = join(mkdtempSync(join(tmpdir(), 'aide-artifacts-restored-')), 'home')
  const db = openDatabase(home)

  const model = await startMockModel(({ raw }) => {
    if (raw.includes('按用户要求修订并输出完整的新版正文')) {
      return {
        answer:
          '```markdown\n# 杭州徒步指南\n\n## 路线概览\n\n九溪十八涧至龙井村。\n\n## 雨天备选\n\n改走中国茶叶博物馆室内展厅。\n```',
      }
    }
    if (raw.includes('第二轮追问')) {
      expect(raw).toContain('全程约 6.5 公里')
      return { answer: '结合上一轮讨论，雨天备选点距离终点仅 **1.2 公里**。' }
    }
    return { answer: '这条路线全程约 6.5 公里，适合半日轻徒步。' }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), {
      mode: 0o600,
    })
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })

    const created = artifacts.createText({
      title: '杭州徒步指南',
      content: '# 杭州徒步指南\n\n## 路线概览\n\n九溪十八涧至龙井村。',
    })

    const ask1 = await artifacts.ask(created.artifact.id, {
      question: '全程大概多少公里？',
    })
    expect(ask1.status).toBe(200)
    if (ask1.status === 200) {
      expect(ask1.item.selection).toBe('')
      expect(ask1.item.answer).toContain('6.5 公里')
    }

    const ask2 = await artifacts.ask(created.artifact.id, {
      question: '第二轮追问：雨天备选离终点多远？',
    })
    expect(ask2.status).toBe(200)
    if (ask2.status === 200) {
      expect(ask2.item.answer).toContain('**1.2 公里**')
    }

    const revised = await artifacts.revise(created.artifact.id, {
      instruction: '增加一节雨天备选方案',
    })
    expect(revised.status).toBe(200)
    if (revised.status !== 200) throw Error('修订应成功')
    expect(revised.version.version).toBe(2)
    expect(revised.version.content).not.toContain('```markdown')
    expect(revised.version.content).toContain('## 雨天备选')
    expect(revised.artifact.versions).toHaveLength(2)
    expect(revised.artifact.versions[0]!.content).not.toContain('雨天备选')

    async function* pngStream() {
      yield TINY_PNG
    }
    const savedPng = await attachments.save(
      { name: 'elevation.png', type: 'image/png', bytes: TINY_PNG.byteLength },
      pngStream(),
      () => true,
    )
    if (typeof savedPng === 'string') throw Error(savedPng)
    const imgArtifact = artifacts.registerAttachment({
      attachmentId: savedPng.id,
      title: '海拔剖面图.png',
    })!

    const manifest = createBackup(db, home, backupDir)
    expect(manifest.files.some((f) => f.path === `artifacts/${created.version.id}`)).toBe(true)
    expect(manifest.files.some((f) => f.path === `artifacts/${revised.version.id}`)).toBe(true)
    expect(existsSync(join(backupDir, 'model.secret'))).toBe(false)

    const verifySummary = restoreBackup(backupDir, restoredHome)
    expect(verifySummary.missingArtifacts).toEqual([])
    expect(verifySummary.missingArtifacts).toEqual([])
    expect(verifySummary.missingAttachments).toEqual([])

    const restoredDb = openDatabase(restoredHome)
    try {
      const restoredAttachments = openAttachments(restoredDb, restoredHome)
      const restoredArtifacts = openArtifacts(restoredDb, restoredHome, {
        attachments: restoredAttachments,
      })
      const loadedText = restoredArtifacts.get(created.artifact.id)!
      expect(loadedText.currentVersion).toBe(2)
      expect(loadedText.versions).toHaveLength(2)
      expect(loadedText.followups).toHaveLength(2)
      const loadedImg = restoredArtifacts.get(imgArtifact.artifact.id)!
      expect(loadedImg.kind).toBe('image')
    } finally {
      restoredDb.close()
    }

    writeFileSync(join(restoredHome, 'artifacts', revised.version.id), 'tampered')
    expect(verifyHome(restoredHome).missingArtifacts).toEqual([revised.version.id])
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(backupDir, { recursive: true, force: true })
    rmSync(join(restoredHome, '..'), { recursive: true, force: true })
  }
})

test('仅存于资料库的图片支持在独立话题用 view_media 和 file_read 查看，跨话题私有附件被拒绝', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-library-vision-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const source = join(home, 'sample.png')
  writeFileSync(source, TINY_PNG)
  const image = (await attachments.saveFromPath(source, 'sample.png'))!
  attachments.updateLibraryMeta(image.id, { inLibrary: true })
  const hidden = (await attachments.saveFromPath(source, 'hidden.png'))!
  db.prepare("INSERT INTO turns(id,question,state,topic,image) VALUES(?,?,'done',1,?)").run(
    randomUUID(),
    'private',
    JSON.stringify({ id: hidden.id, mode: 'vision' }),
  )
  let target = image.id
  let tool = 'view_media'
  const model = await startMockModel(({ messages, raw }) => {
    if (!messages.some((m) => m.role === 'tool')) return { tool: { name: tool, args: { attachment_id: target } } }
    return { answer: raw.includes('image_url') ? '看到了' : '无画面' }
  })
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'vision', key: 'local' }), {
      mode: 0o600,
    })
    const chat = openChat({ db, account: openAccount(home, db), delegations: openDelegations(db), attachments })
    const topic = chat.createTopic().id
    for (tool of ['view_media', 'file_read']) {
      expect((await chat.ask({ topic, question: '看图库' })).answer).toBe('看到了')
    }
    target = hidden.id
    expect((await chat.ask({ topic, question: '检查未授权图片' })).answer).toBe('无画面')
    expect(model.requests.at(-1)!.raw).toContain('未找到该文件')
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test(
  '真实沙盒回到主话题与支线时保留问题格式；支线委托读取话题输入、资料库与刚生成的文件后仅在主话题交付',
  { timeout: 60000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-wake-'))
    const stagingRoot = mkdtempSync(join(tmpdir(), 'aide-wake-staging-'))
    const db = openDatabase(home)
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { attachments })
    const sandbox = openSandbox(db, home, attachments, { stagingRoot })
    const delegations = openDelegations(db)
    const wakeHistory: string[] = []
    const model = await startMockModel(({ messages }) => {
      const last = messages.map((m) => m.role).lastIndexOf('user')
      const question = String(messages[last]?.content)
      const results = messages
        .slice(last)
        .filter((m) => m.role === 'tool')
        .map((m) => String(m.content))
      if (question.includes('之前转为后台继续运行')) {
        const history = JSON.stringify(messages.slice(1, last))
        wakeHistory.push(history)
        return { answer: history.includes('格式甲') ? '甲 42' : history.includes('格式乙') ? '乙 42' : '丢失问题' }
      }
      if (question.includes('现在执行委托')) {
        if (!results.length)
          return {
            tool: {
              name: 'sandbox_exec',
              args: {
                language: 'python',
                code: "a=open('/inputs/topic.txt').read()\nb=open('/inputs/library.md').read()\nopen('/outputs/out.csv','w').write(a+'-'+b)",
              },
            },
          }
        if (results.length === 1)
          return { tool: { name: 'file_read', args: { attachment_id: /attachment_id=([\w-]+)/.exec(results[0]!)?.[1] } } }
        return { answer: results[1] }
      }
      if (!results.length)
        return { tool: { name: 'sandbox_exec', args: { language: 'python', code: 'print(42)', background: true } } }
      return { answer: '已转到后台' }
    })
    try {
      writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'local' }), {
        mode: 0o600,
      })
      const chat = openChat({ db, account: openAccount(home, db), attachments, artifacts, sandbox, delegations })
      await attachments.createNote({ title: 'library', content: 'LIB' })
      const path = join(home, 'topic.txt')
      writeFileSync(path, 'TOPIC')
      const file = (await attachments.saveFromPath(path, 'topic.txt'))!
      const side = chat.createTopic().id
      let origin = ''
      for (const [topic, format] of [
        [1, '甲'],
        [side, '乙'],
      ] as const) {
        const files = topic === side ? [{ id: file.id, name: file.name, size: file.bytes, mime: file.type }] : []
        const launch = await chat.ask({ topic, files, question: '运行脚本，按格式' + format + '回复' })
        origin = launch.id
        expect(launch.answer).toBe('已转到后台')
        await expect
          .poll(() => chat.timeline(topic).find((t) => t.kind === 'task')?.answer, { timeout: 10000 })
          .toBe(format + ' 42')
      }
      expect(wakeHistory).toHaveLength(2)
      expect(wakeHistory[1]).not.toContain('格式甲')
      const created = delegations.createScheduled(
        origin,
        { goal: '合并输入', source: '附件', budget: 0, deliverable: '生成 CSV', acceptance: '核对内容', stop: '手动停止' },
        { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
        1000,
      )!
      expect(await chat.runDelegation(created.id, 10000)).toBe(true)
      const delivery = chat.timeline(1).at(-1)!
      expect(delivery.answer).toContain('TOPIC-LIB')
      expect(delivery.artifacts).toHaveLength(1)
      expect(artifacts.get(delivery.artifacts[0]!.id)?.turnId).toBe(delivery.id)
      expect(chat.listTopics()).toHaveLength(2)
    } finally {
      await sandbox.shutdown()
      await model.close()
      db.close()
      rmSync(stagingRoot, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test.each(['pause', 'cancel', 'delivery_error'] as const)('后台委托在 %s 时不会发布草稿或留下悬空产物', async (action) => {
  const home = mkdtempSync(join(tmpdir(), 'aide-attempt-'))
  const db = openDatabase(home)
  const artifacts = openArtifacts(db, home)
  const delegations = openDelegations(db)
  let beforeDelivery = () => {}
  let unpublished = false
  const model = await startMockModel(({ messages }) => {
    if (!messages.some((m) => m.role === 'tool'))
      return { tool: { name: 'create_artifact', args: { title: '测试草稿', content: '草稿正文' } } }
    unpublished = artifacts.list().length === 0
    beforeDelivery()
    return { answer: '准备交付' }
  })
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'local' }), {
      mode: 0o600,
    })
    const chat = openChat({
      db,
      account: openAccount(home, db),
      artifacts,
      delegations,
      notify: () => {
        if (action === 'delivery_error') throw Error('模拟交付事务失败')
      },
    })
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '生成日报', 1000)
    const created = delegations.createScheduled(
      origin,
      { goal: '生成日报', source: '附件', budget: 0, deliverable: '日报', acceptance: '提供摘要', stop: '手动停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      1000,
    )!
    beforeDelivery = () => {
      if (action !== 'delivery_error') chat.controlTask(created.id, action)
    }
    expect(await chat.runDelegation(created.id, 10000)).toBe(false)
    expect(unpublished).toBe(true)
    expect(artifacts.list()).toHaveLength(0)
    expect(db.prepare('SELECT count(*) FROM artifact_versions').pluck().get()).toBe(0)
    expect(readdirSync(join(home, 'artifacts'))).toEqual([])
    expect(chat.timeline().filter((turn) => turn.kind === 'task')).toHaveLength(0)
    expect(db.prepare('SELECT state FROM task_runs').pluck().get()).toBe(
      { delivery_error: 'retry', pause: 'paused', cancel: 'cancelled' }[action],
    )
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
