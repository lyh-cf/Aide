import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { openSandbox, type DockerRunner } from '../apps/server/src/modules/sandbox/index.js'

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
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, undefined, {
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
    const chat = openChat(db, account.model, delegations, undefined, undefined, undefined, {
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

test('sandbox_exec /outputs 输出文件自动注册为版本化 Artifact 并挂载到当前轮次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-artifacts-sandbox-'))
  const stagingRoot = mkdtempSync(join(tmpdir(), 'aide-artifacts-staging-'))
  const db = openDatabase(home)
  let currentOutputsDir = ''
  let execCalls = 0

  const fakeDocker: DockerRunner = async (args) => {
    if (args[0] === 'info') {
      return {
        code: 0,
        stdout: JSON.stringify({ ServerVersion: '27.1.0', OperatingSystem: 'OrbStack' }),
        stderr: '',
        timedOut: false,
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return { code: 0, stdout: 'sha256:fake', stderr: '', timedOut: false }
    }
    if (args[0] === 'create') {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--mount' && args[i + 1]?.includes('dst=/outputs')) {
          const m = /src=([^,]+)/.exec(args[i + 1]!)
          if (m) currentOutputsDir = m[1]!
        }
      }
      return { code: 0, stdout: 'aabbccddeeff001122334455', stderr: '', timedOut: false }
    }
    if (args[0] === 'inspect') {
      if (args.includes('{{.State.Running}}')) {
        return { code: 0, stdout: 'true', stderr: '', timedOut: false }
      }
      const inputsDir = currentOutputsDir.replace(/\/outputs$/, '/inputs')
      return {
        code: 0,
        stdout: JSON.stringify({
          NetworkMode: 'none',
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Binds: [],
          Mounts: [
            { Type: 'bind', Source: inputsDir, Target: '/inputs', ReadOnly: true },
            { Type: 'bind', Source: currentOutputsDir, Target: '/outputs', ReadOnly: false },
          ],
        }),
        stderr: '',
        timedOut: false,
      }
    }
    if (args[0] === 'start' || args[0] === 'container') {
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    if (args[0] === 'exec') {
      execCalls++
      if (execCalls === 1) {
        writeFileSync(join(currentOutputsDir, 'trend.png'), TINY_PNG)
        writeFileSync(join(currentOutputsDir, 'metrics.csv'), '月份,销量\n1月,120\n2月,185\n')
      } else {
        writeFileSync(join(currentOutputsDir, 'metrics.csv'), '月份,销量\n1月,120\n2月,185\n3月,240\n')
      }
      return { code: 0, stdout: 'done\n', stderr: '', timedOut: false }
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }

  const model = await startMockModel(({ messages }) => {
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (toolMsgs.length === 0) {
      return { tool: { name: 'sandbox_exec', args: { language: 'python', code: 'print(1)' } } }
    }
    if (toolMsgs.length === 1) {
      expect(toolMsgs[0]).toContain('artifact_id=')
      return { tool: { name: 'sandbox_exec', args: { language: 'python', code: 'print(2)' } } }
    }
    return { answer: '沙盒图表与数据表已生成并更新。' }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const sandbox = openSandbox(db, home, attachments, { runner: fakeDocker, stagingRoot })
    const artifacts = openArtifacts(db, home, { model: account.model, attachments })
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, undefined, {
      home,
      attachments,
      sandbox,
      artifacts,
    })

    const turnId = randomUUID()
    expect(chat.ask({ id: turnId, question: '用沙盒统计销量并画趋势图' })).toBe(202)
    const done = await waitForTurnDone(chat, turnId)
    expect(done.state).toBe('done')
    expect(done.artifacts).toHaveLength(2)

    const chartRef = done.artifacts.find((a) => a.title === 'trend.png')!
    const csvRef = done.artifacts.find((a) => a.title === 'metrics.csv')!
    expect(chartRef).toMatchObject({ kind: 'image', version: 1, mimeType: 'image/png' })
    expect(csvRef).toMatchObject({ kind: 'data', version: 2, mimeType: 'text/csv' })

    const csvArtifact = artifacts.get(csvRef.id)!
    expect(csvArtifact.versions).toHaveLength(2)
    expect(csvArtifact.versions[0]!.content).not.toContain('3月,240')
    expect(csvArtifact.versions[1]!.content).toContain('3月,240')

    await sandbox.shutdown()
  } finally {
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
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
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
    expect(verifySummary.databaseVersion).toBe(51)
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
