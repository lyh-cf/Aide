import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import {
  buildSystemPrompt,
  collectRuntimeCapabilities,
  openChat,
  resolveActiveTools,
} from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { scriptedServer } from '../e2e/model-fixture.js'
import { expect, test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, dirname, join } from 'node:path'
import { runArchitectureCheck } from './check-architecture.mjs'

function writeFixtureFiles(root: string, files: Record<string, string>) {
  for (const [path, source] of Object.entries(files)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
}

test('工程检查能逐条定位绕过模块入口、循环、路由直连库、宿主子进程和泄漏的 SDK 类型', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-imports-'))
  try {
    writeFixtureFiles(root, {
      'apps/server/src/modules/chat/index.ts': "import '../media/private.js'",
      'apps/server/src/modules/media/private.ts': "import '../chat/index.js'",
      'apps/server/src/routes/media.ts':
        "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('a.db').exec('DELETE FROM media')",
      'apps/server/src/routes/bad.ts': "import 'node:child_process'",
      'apps/server/src/modules/chat/bad.ts': "import 'child_process'",
      'packages/contracts/src/index.ts':
        "export type { Agent } from '@earendil-works/pi-agent-core'",
    })
    const result = spawnSync(
      resolve('node_modules/.bin/depcruise'),
      ['--config', resolve('.dependency-cruiser.cjs'), 'apps', 'packages'],
      { cwd: root, encoding: 'utf8' },
    )
    const output = result.stdout + result.stderr
    for (const rule of ['module-entry', 'cycle', 'route-db', 'pi-isolation']) {
      expect(output).toContain(rule)
    }
    expect(output.match(/host-subprocess-allowlist/g)).toHaveLength(2)
    expect(result.status).toBeGreaterThan(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('仅可信入口可标记主人记忆，类型声明、注释和字符串不算赋值', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-boundaries-'))
  try {
    const owner = "save({ origin: 'owner' })"
    const route = 'apps/server/src/routes/bad.tsx'
    writeFixtureFiles(root, {
      'apps/server/src/routes/memory.ts': owner,
      'apps/server/src/modules/memory/index.ts': owner,
      'apps/server/src/modules/chat/memory-flush.ts': owner,
      'apps/server/src/modules/chat/capability-registry.ts': '',
      'apps/server/src/routes/types.ts': `type T = { origin: 'owner' }\n// ${owner}\nconst sample = "${owner}"`,
      [route]: "save({ origin: 'external_untrusted' })",
    })
    const check = () => runArchitectureCheck({ root, skipDepcruise: true }).violations
    expect(check()).toEqual([])
    for (const code of [
      owner,
      "save({ 'origin': 'owner' })",
      "save({ ['origin']: `owner` })",
      'save({ [`origin`]: "owner" })',
      "save({ origin: 'owner' as const })",
    ]) {
      writeFileSync(join(root, route), code)
      expect(check()).toEqual([expect.objectContaining({ rule: 'unapproved-owner-memory-origin', file: route })])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('服务端、Web 和契约按语法节点拒绝显式 any，忽略文案、注释和属性名', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-any-'))
  try {
    const web = 'apps/web/src/page.tsx'
    const route = 'apps/server/src/routes/nested/api.ts'
    writeFixtureFiles(root, {
      [web]: 'const node = <span>text: any</span> // as any',
      [route]: 'const value: { any: string } = { any: "as any" }',
      'apps/server/src/modules/sample/index.ts': 'const signal = AbortSignal.any([])',
      'packages/contracts/src/sample.ts': 'type Name = "any"',
      'packages/contracts/test/fixture.ts': 'type Fixture = any',
    })
    const check = () => runArchitectureCheck({ root, skipDepcruise: true }).violations
    expect(check()).toEqual([])
    const unsafe = {
      [web]: 'function render(data: /* unsafe */ any) { return <span>{data}</span> }',
      [route]: 'const payload = request.body as\n any',
      'apps/server/src/modules/sample/index.ts': 'function parse(row: any) {}',
      'apps/server/src/adapters/sample/index.tsx': 'type Tool = AgentTool<any>',
      'apps/server/src/modules/sample/worker.mts': 'export const parse = (row: any) => row',
      'apps/server/src/adapters/sample/bridge.cts': 'const payload = input as any',
      'apps/web/src/.nested/sample.d.ts': 'declare const value: any',
      'packages/contracts/src/sample.ts': 'export type Values = any[]',
      'packages/contracts/src/sample.d.mts': 'export declare function parse(input: any): string',
      'packages/contracts/src/sample.d.cts': 'export type Value = Promise<any>',
      'packages/contracts/src/dist/schema.tsx': 'export type Schema = { value: any }',
    }
    writeFixtureFiles(root, unsafe)
    const violations = check()
    expect(violations).toHaveLength(Object.keys(unsafe).length)
    for (const file of Object.keys(unsafe))
      expect(violations).toContainEqual(expect.objectContaining({ file, rule: 'no-explicit-any' }))
    expect(violations.find(v => v.file === route)?.detail).toContain('Line 2 ')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('调度模型指纹变化、文件缺失、路径越界及符号链接越界均须报告', () => {
  const work = mkdtempSync(join(tmpdir(), 'aide-formal-'))
  const root = join(work, 'root')
  try {
    const tracked = 'apps/server/src/modules/scheduler/index.ts'
    const source = 'export const version = 1'
    const hash = createHash('sha256').update(source).digest('hex')
    writeFixtureFiles(root, {
      [tracked]: source,
      'formal/manifest.json': JSON.stringify({ [tracked]: hash }),
    })
    const check = () => runArchitectureCheck({ root, skipDepcruise: true }).violations
    expect(check()).toEqual([])
    writeFileSync(join(root, tracked), source + '\n')
    const violation = (file: string) => expect.objectContaining({ rule: 'formal-model-unsynced', file })
    expect(check()).toEqual([violation(tracked)])
    rmSync(join(root, tracked))
    writeFileSync(join(work, 'outside.ts'), source)
    symlinkSync('../outside.ts', join(root, 'linked.ts'))
    writeFileSync(join(root, 'formal/manifest.json'), JSON.stringify({
      [tracked]: hash, '../outside.ts': hash, 'linked.ts': hash,
    }))
    expect(check()).toEqual([violation(tracked), violation('../outside.ts'), violation('linked.ts')])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('结构收窄护栏：100% 拦截超大上帝文件、v1 遗留模块、旧提示词自知性否定、假浏览器接管与话题委托混写', () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-narrowing-'))
  try {
    const oversized = Array.from({ length: 781 }, (_, i) => `export const x${i} = ${i}`).join('\n')
    writeFixtureFiles(root, {
      'apps/web/src/AuthScreen.tsx': 'const row = 1\n'.repeat(221),
      'apps/web/src/Chat.tsx': 'const row = 1\n'.repeat(700),
      'apps/web/src/chat-view.css': '.row {}\n'.repeat(1001),
      'apps/web/src/unlisted.css': '.row {}\n'.repeat(1151),
      'apps/server/src/modules/research/index.ts': 'export const legacy = true\n',
      'apps/server/src/database.ts':
        "if (version < 44) { db.pragma('user_version = 44'); db.exec('INSERT INTO chat_topics SELECT DISTINCT topic FROM turns') }\n",
      'apps/server/src/modules/chat/index.ts':
        oversized +
        "\nexport const deny = '结果只能投递到 Aide 站内，不能发邮件、微信、飞书或短信。'\n" +
        "const ep = `${base}/chat/completions`\n",
      'apps/server/src/modules/browser/index.ts':
        "if (process.env.AIDE_BROWSER_HANDOFF_MODE === 'mock') {}\nif (cookies.length > 0) { /* SET status = 'logged_in' */ }\n",
      'apps/server/src/modules/chat/recent-context.ts':
        "export const mid = '（回答中段已省略...）'\n",
    })

    const report = runArchitectureCheck({ root, skipDepcruise: true })
    expect(report.ok).toBe(false)
    const rules = new Set(report.violations.map((v) => v.rule))
    expect(rules.has('legacy-v1-module-retained')).toBe(true)
    const oversizedFiles = report.violations.filter((v) => v.rule.startsWith('max-')).map((v) => v.file)
    expect(oversizedFiles.sort()).toEqual([
      'apps/server/src/modules/chat/index.ts',
      'apps/web/src/AuthScreen.tsx',
      'apps/web/src/chat-view.css',
      'apps/web/src/unlisted.css',
    ])
    expect(rules.has('legacy-sqlite-migration-ladder')).toBe(true)
    expect(rules.has('task-turn-polluting-thread-topics')).toBe(true)
    expect(rules.has('legacy-system-prompt-channel-denial')).toBe(true)
    expect(rules.has('raw-chat-completions-bypass-pi')).toBe(true)
    expect(rules.has('browser-mock-handoff-smuggling')).toBe(true)
    expect(rules.has('browser-cookie-length-false-login')).toBe(true)
    expect(rules.has('dynamic-96k-mid-string-truncation')).toBe(true)
    expect(rules.has('missing-runtime-capability-registry')).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('当前仓库必须零违规通过结构收窄与历史清零门禁', () => {
  const report = runArchitectureCheck()
  expect(report.violations).toEqual([])
  expect(report.ok).toBe(true)
})

test('模型提示逐通道说明在线、配对、投递状态，并解释本轮所有可用工具', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-prompt-'))
  const db = openDatabase(home)
  const browser = openBrowserPool(db, home)
  try {
    const attachments = openAttachments(db, home)
    const artifacts = openArtifacts(db, home, { attachments })
    const libraryOnly = await collectRuntimeCapabilities({ attachments })
    expect(buildSystemPrompt(libraryOnly, { background: true })).not.toContain('update_artifact')
    const artifactsOnly = await collectRuntimeCapabilities({ artifacts })
    const artifactPrompt = buildSystemPrompt(artifactsOnly)
    expect(artifactPrompt).toMatch(/file_read.*attachment_id.*artifact_id/)
    expect(artifactPrompt).toContain('old_text')
    expect(artifactPrompt).not.toContain('list_library')
    const common = {
      enabled: true, configured: true, autoPairPending: false, state: 'online' as const,
      apiBase: 'https://example.invalid', lastConnectedAt: null, lastMessageAt: null, lastError: null,
    }
    for (const { feishu, telegram, targets } of [
      { feishu: true, telegram: true, targets: '飞书、Telegram' },
      { feishu: true, telegram: false, targets: '飞书' },
      { feishu: false, telegram: true, targets: 'Telegram' },
      { feishu: false, telegram: false, targets: '' },
    ]) {
      const snapshot = await collectRuntimeCapabilities({
        channels: {
          feishu: { ...common, appId: 'app-private', allowedOpenIds: feishu ? ['test-owner'] : [] },
          telegram: { ...common, botUsername: null, allowedChatIds: telegram ? ['test-owner'] : [] },
          pairingCode: '581407', queuedCount: 0,
        },
        browser, attachments, artifacts, memory: true, search: openSearch(home),
        fetchPage: async (url) => ({ url, body: 'sample', html: false, truncated: false }),
        sandbox: { status: async () => { throw Error('离线') } },
      })
      for (const context of [{}, { background: true }, { memoryDisabled: true }]) {
        const prompt = buildSystemPrompt(snapshot, context)
        const online = '已配置 / 已启用 / 在线 / online / '
        expect(prompt).toContain('飞书官方 WebSocket 长连接：' + online + (feishu ? '已配对' : '未配对'))
        expect(prompt).toContain('Telegram Bot 长轮询：' + online + (telegram ? '已配对' : '未配对'))
        expect(prompt).toContain(feishu && telegram ? '当前没有等待配对的通道' : '已开启，等待配对。6 位配对码可用')
        expect(prompt).toContain(targets ? '同时向已配对的 ' + targets + ' 同步摘要和产物文件' : '尚无启用且配对的 IM 投递目标')
        expect(prompt).not.toMatch(/不能发飞书|581407|app-private|test-owner/)
        const active = resolveActiveTools(snapshot, context)
        expect(active).toEqual(expect.arrayContaining(['browser', 'sandbox_exec', 'create_artifact', 'file_read']))
        for (const tool of active) expect(prompt, tool).toMatch(new RegExp('\\b' + tool + '\\b'))
      }
    }
  } finally {
    await browser.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('单轮、整条时间线与分页返回相同的通道、澄清卡和附件指针，排除原始工具轨迹', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-turn-row-'))
  const db = openDatabase(home)
  try {
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
    const id = randomUUID()
    const card = randomUUID()
    const files = [{ id: randomUUID(), name: 'sample.mp4', mime: 'video/mp4', size: 12 }]
    const questions = [{ id: 'q', question: '选择范围', options: [{ id: 'a', label: '全部' }, { id: 'b', label: '首段' }] }]
    db.prepare(`INSERT INTO turns(id,state,question,files,sourceChannel,tainted,tool_trace)
      VALUES (?,'done','整理片段',?,'telegram',1,'["PRIVATE_TRACE"]')`).run(id, JSON.stringify(files))
    db.prepare('INSERT INTO turn_output(turn_id,generation,seq) VALUES (?,2,7)').run(id)
    db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,parent_generation,status,questions_json,created,updated)
      VALUES (?,1,?,2,'pending',?,1,1)`).run(card, id, JSON.stringify(questions))
    const turn = chat.get(id)
    expect(turn).toMatchObject({
      id, sourceChannel: 'telegram', tainted: true, files, generation: 2, seq: 7, delivery: null,
      clarification: { id: card, status: 'pending', questions, answers: [], replyTurnId: null },
    })
    expect(JSON.stringify(turn)).not.toContain('PRIVATE_TRACE')
    expect(chat.timeline()).toEqual([turn])
    expect(chat.timeline(1)).toEqual([turn])
    expect(chat.page({ around: id })?.entries[0]?.turn).toEqual(turn)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('新建、领取和交付后台委托均不产生用户独立话题', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-task-topics-'))
  const db = openDatabase(home)
  const provider = await scriptedServer()
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: provider.base, model: 'test', key: 'fixture' }), { mode: 0o600 })
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const chat = openChat(db, account.model, delegations)
    const threads = () => db.prepare("SELECT id FROM chat_topics WHERE kind='thread'").all()
    const now = Date.now()
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,'整理要点','done',1,?)").run(origin, now)
    expect(threads()).toEqual([])
    const scheduled = delegations.createScheduled(
      origin,
      { goal: '整理要点', deliverable: '列出要点', acceptance: '按项列出', source: '对话', stop: '取消时停止', budget: 0 },
      { kind: 'at', purpose: 'agent', timezone: 'Asia/Shanghai', at: now + 1000, firstBehavior: 'notify' },
      now,
    )!
    expect(threads()).toEqual([])
    const during: unknown[][] = []
    provider.answerFor = () => {
      during.push(threads())
      return '整理出的第一项要点'
    }
    expect(await chat.runDelegation(scheduled.id, scheduled.nextRun!)).toBe(true)
    expect(during).toEqual([[]])
    expect(threads()).toEqual([])
    expect(chat.timeline().find((turn) => turn.kind === 'task')).toMatchObject({
      state: 'done', topic: 1, answer: '整理出的第一项要点',
    })
  } finally {
    provider.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('openDatabase 启用 WAL，新增和修改附件时允许合法文件名并拒绝内联数据、无效结构和超过 64 KiB 的元数据', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-turn-files-'))
  const db = openDatabase(home)
  try {
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(db.pragma('synchronous', { simple: true })).toBe(1)
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000)
    const insert = db.prepare("INSERT INTO turns(id,question,state,files) VALUES(?,'附件','done',?)")
    const update = db.prepare("UPDATE turns SET files=? WHERE id='valid'")
    const ref = { id: randomUUID(), name: 'report;base64,examples.csv', mime: 'text/csv', size: 1 }
    const valid = JSON.stringify([ref])
    insert.run('valid', valid)
    const localized = JSON.stringify([{ ...ref, name: '图.csv' }])
    const boundary = localized + ' '.repeat(65536 - Buffer.byteLength(localized))
    expect(Buffer.byteLength(boundary)).toBe(65536)
    update.run(boundary)
    update.run(valid)
    const reason = 'inline base64 or oversized files metadata forbidden in turns'
    for (const files of [
      boundary + ' ', '[', '{}', '[null]', '[123]', '["text"]', '[[]]',
      '[{"data":"AA=="}]', '[{"base64":"AA=="}]', '[{"url":"data:image/png;base64,AA=="}]',
      '[{"id":"DATA:text/plain,hello"}]', '[{"localPath":"data:,hello"}]',
    ]) {
      expect(() => insert.run('bad', files)).toThrow(reason)
      expect(() => update.run(files)).toThrow(reason)
    }
    expect(db.prepare('SELECT files FROM turns').pluck().all()).toEqual([valid])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('openDatabase 对不兼容旧版 v1 自动删库重建 v4（保留 *.secret），对核验与未知高版本仍严格拒绝', () => {
  const v1Home = mkdtempSync(join(tmpdir(), 'aide-v1-incompatible-'))
  const futureHome = mkdtempSync(join(tmpdir(), 'aide-future-incompatible-'))
  try {
    const legacyDb = new Database(join(v1Home, 'aide.sqlite'))
    legacyDb.exec('CREATE TABLE attachments(id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, bytes INTEGER NOT NULL, digest TEXT NOT NULL, created INTEGER NOT NULL)')
    legacyDb.close()
    writeFileSync(join(v1Home, 'model.secret'), 'synthetic-secret')
    const legacyBytes = readFileSync(join(v1Home, 'aide.sqlite'))
    expect(() => openDatabase(v1Home, { verifyExisting: true })).toThrow(/schema_meta/)
    expect(readFileSync(join(v1Home, 'aide.sqlite')).equals(legacyBytes)).toBe(true)

    const rebuilt = openDatabase(v1Home)
    try {
      expect(rebuilt.prepare('SELECT schema_version FROM schema_meta WHERE id = 1').pluck().get()).toBe(4)
    } finally {
      rebuilt.close()
    }
    expect(readFileSync(join(v1Home, 'model.secret'), 'utf8')).toBe('synthetic-secret')

    const validV4 = openDatabase(futureHome)
    validV4.prepare('UPDATE schema_meta SET schema_version = 99 WHERE id = 1').run()
    validV4.pragma('journal_mode = DELETE')
    validV4.close()
    const futureBytes = readFileSync(join(futureHome, 'aide.sqlite'))
    expect(() => openDatabase(futureHome)).toThrow(/高于当前 Aide v4 支持的版本/)
    expect(readFileSync(join(futureHome, 'aide.sqlite')).equals(futureBytes)).toBe(true)
  } finally {
    rmSync(v1Home, { recursive: true, force: true })
    rmSync(futureHome, { recursive: true, force: true })
  }
})
