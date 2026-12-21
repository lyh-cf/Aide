import { test, expect } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'

function fixture(budget = 1, question = '请研究源码，区分 SDK 与应用') {
  const home = mkdtempSync(join(tmpdir(), 'aide-research-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const origin = randomUUID()
  db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, question, Date.now())
  tasks.draft(origin, 'research', question, '')
  const draft = tasks.list()[0]!
  const terms = { ...draft.terms, source: 'fixture@1', budget }
  const confirm = () => tasks.confirm(draft.id, terms)
  const resources = openResources(db, home, account.model.info)
  const worker = openResearch(db, resources, account.model, tasks)
  return {
    home,
    db,
    tasks,
    worker,
    resources,
    account,
    disconnect() {
      db.close()
    },
    id: draft.id,
    confirm,
    close() {
      if (db.open) db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('只有确认后才产生一项待办，重复扫描与确认不重建，缺少模型授权时不启动', async () => {
  const f = fixture()
  try {
    expect(f.worker.status(f.id)).toBeNull()
    f.confirm()
    f.confirm()
    const first = f.worker.status(f.id)
    expect(first).toMatchObject({ state: 'queued', attempt: null, revision: 1 })
    await f.worker.scan()
    await f.worker.scan()
    expect(f.worker.status(f.id)).toMatchObject({
      id: first!.id,
      state: 'waiting_for_input',
      gap: '需要资料及模型处理授权',
      attempt: null,
    })
  } finally {
    f.close()
  }
})

import { scriptedServer } from '../e2e/model-fixture.js'
import { vi } from 'vitest'

test('研究资料授权绑定接收方，即使模型名相同，换服务地址也不能启动原授权', async () => {
  const first = await scriptedServer()
  const second = await scriptedServer()
  const f = fixture()
  const connect = (base: string) =>
    f.account.model.verify({ base, model: 'sample', key: 'test-only' }, () => true)
  try {
    f.confirm()
    expect(await connect(first.base)).toBe(204)
    expect(await f.resources.grant({
      delegation: f.id,
      scope: 'delegation',
      model: true,
      recipient: f.account.model.info(),
      file: { name: 'note.ts', text: 'export const marker = 1' },
    })).toBe(true)
    const ids = f.resources.list(f.id).map((grant) => grant.id)
    expect(ids).toHaveLength(1)
    expect(await connect(second.base)).toBe(204)
    expect(f.worker.ready(f.id, ids)).toBe(false)
    expect(await connect(first.base)).toBe(204)
    expect(f.worker.ready(f.id, ids)).toBe(true)
  } finally {
    f.close()
    first.close()
    second.close()
  }
})

async function prepared(
  entry: string,
  budget = 1,
  ready = true,
  question?: string,
) {
  const mock = await scriptedServer()
  mock.answer =
    '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
    `[应用] ${entry}.ts:2 runAgentLoop 调用研究循环\n` +
    '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture(budget, question)
  f.confirm()
  await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
  for (const [name, text] of [
    [
      'package-lock.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        entry: 'ENTRY=' + entry + '.ts',
      }),
    ],
    [
      entry + '.ts',
      'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()',
    ],
    ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
    ['unused.ts', 'PRIVATE_MARKER'],
  ] as const) {
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: name !== 'unused.ts',
      recipient: f.account.model.info(),
      file: { name, text },
    })
  }
  if (ready)
    f.worker.ready(
      f.id,
      f.resources
        .list(f.id)
        .filter((g) => g.recipient)
        .map((g) => g.id),
    )
  return {
    ...f,
    mock,
    close() {
      mock.close()
      f.close()
      vi.unstubAllEnvs()
    },
  }
}
test.each(['alpha', 'beta'])(
  '根据锁文件选择 %s 入口，继续定位 SDK，重复扫描不并行重复推理',
  async (entry) => {
    const f = await prepared(entry)
    try {
      await Promise.all([f.worker.scan(), f.worker.scan()])
      const status = f.worker.status(f.id)
      expect(status?.gap).toBeNull()
      expect(status?.draft).toContain('研究草稿')
      expect(status?.evidence.map((e) => e.path)).toEqual([
        'package-lock.json',
        entry + '.ts',
        'sdk.ts',
      ])
      expect(f.mock.requests).toHaveLength(4)
      expect(f.mock.requests.join('')).not.toContain('PRIVATE_MARKER')
    } finally {
      f.close()
    }
  },
)

test('预算只够一次请求时不发起第二次，不把残缺推理当作草稿', async () => {
  const f = await prepared('alpha', 1)
  vi.stubEnv('AIDE_CALL_MAX_USD', '1.00')
  try {
    await f.worker.scan()
    expect(f.mock.requests).toHaveLength(1)
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'waiting_for_input',
      gap: '预算不足，已停止模型调用',
      draft: null,
      reserved: 1000000,
    })
  } finally {
    f.close()
  }
})

test('预算只够三次请求时，第三次禁用工具并基于已读证据收尾，交付部分报告并列出缺口，不发起第四次', async () => {
  const f = await prepared('alpha', 1)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.30')
  try {
    await f.worker.scan()
    expect(f.mock.requests).toHaveLength(3)
    const choices = f.mock.requests.map((raw) => JSON.parse(raw).tool_choice ?? null)
    expect(choices).toEqual([null, null, 'none'])
    expect(f.mock.requests[2]).toContain('只够最后一次回答')
    const status = f.worker.status(f.id)!
    expect(status.evidence.map((e) => e.path)).toEqual(['package-lock.json', 'alpha.ts'])
    expect(status.draft).toContain('研究草稿')
    expect(status.versions).toHaveLength(1)
    expect(status.acceptance?.status).not.toBe('complete')
    expect(status).toMatchObject({ state: 'waiting_for_input', reserved: 900000 })
  } finally {
    f.close()
  }
})

test('第一次推理期间撤权，禁止下一次读取及后续请求', async () => {
  const f = await prepared('beta')
  try {
    f.mock.beforeResponse = () => {
      for (const g of f.resources.list(f.id)) f.resources.revoke(g.id)
    }
    await f.worker.scan()
    expect(f.worker.status(f.id)).toMatchObject({
      gap: '资料授权已变化',
      draft: null,
      evidence: [],
    })
    expect(f.mock.requests).toHaveLength(1)
  } finally {
    f.close()
  }
})

test('只拿到锁文件不能作为完整研究，保留缺口', async () => {
  const f = await prepared('alpha', 1, false)
  try {
    for (const g of f.resources.list(f.id))
      if (g.label !== 'package-lock.json') f.resources.revoke(g.id)
    f.worker.ready(
      f.id,
      f.resources.list(f.id).map((g) => g.id),
    )
    await f.worker.scan()
    expect(f.worker.status(f.id)).toMatchObject({
      gap: '缺少可核验的源码证据',
      draft: null,
    })
  } finally {
    f.close()
  }
})

test('研究请求的输出上限容得下思考内容与报告；报告仍被截断时如实说明，不误报缺少源码证据', async () => {
  const f = await prepared('alpha', 1)
  try {
    await f.worker.scan()
    expect(f.mock.requests[0]).toMatch(/"max_(?:completion_)?tokens":16384/)
    expect(f.worker.report(f.id)).not.toBeNull()
  } finally {
    f.close()
  }
  const g = await prepared('alpha', 1)
  try {
    g.mock.truncate = true
    await g.worker.scan()
    expect(g.worker.status(g.id)).toMatchObject({ state: 'waiting_for_input', draft: null })
    expect(g.worker.status(g.id)!.gap).toMatch(/输出上限/)
  } finally {
    g.close()
  }
})

test('交付前核对引用：符号不在所引行时，带上已读范围内的实际行号请模型修正一次，修正后完整通过', async () => {
  const f = await prepared('alpha', 1)
  try {
    const wrong =
      '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:3 runAgentLoop 调用研究循环\n' +
      '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
    const fixed = wrong.replace('alpha.ts:3', 'alpha.ts:2')
    f.mock.answerFor = (raw) => (raw.includes('引用核对') ? fixed : wrong)
    await f.worker.scan()
    const last = JSON.parse(f.mock.requests.at(-1)!)
    expect(last.tool_choice).toBe('none')
    expect(f.mock.requests.at(-1)).toContain('alpha.ts:3 runAgentLoop')
    expect(f.mock.requests.at(-1)).toContain('alpha.ts:1、alpha.ts:2')
    expect(f.mock.requests.at(-1)).not.toContain('sdk.ts:1 runAgentLoop →')
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'succeeded',
      acceptance: { status: 'complete' },
    })
    expect(f.worker.report(f.id)!.citations[0]).toMatchObject({ path: 'alpha.ts', line: 2 })
    expect(
      f.db.prepare("SELECT payload FROM run_events WHERE kind='review'").pluck().all(),
    ).toEqual(['{"failed":1}'])
  } finally {
    f.close()
  }
})

test('等待用户决定的研究不会被扫描自动重跑，选择“补充资料后继续”后才重新执行', async () => {
  const f = await prepared('alpha', 1, false)
  try {
    for (const g of f.resources.list(f.id))
      if (g.label !== 'package-lock.json') f.resources.revoke(g.id)
    f.worker.ready(
      f.id,
      f.resources.list(f.id).map((g) => g.id),
    )
    await f.worker.scan()
    const spent = f.mock.requests.length
    expect(spent).toBeGreaterThan(0)
    const waiting = f.worker.status(f.id)!
    expect(waiting).toMatchObject({ state: 'waiting_for_input', gap: '缺少可核验的源码证据' })
    for (let i = 0; i < 3; i++) await f.worker.scan()
    expect(f.mock.requests).toHaveLength(spent)
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'waiting_for_input',
      decision: { id: waiting.decision!.id },
    })
    expect(f.worker.respondDecision(f.id, waiting.decision!.id, 'supply')).toBe(202)
    await f.worker.scan()
    expect(f.mock.requests.length).toBeGreaterThan(spent)
  } finally {
    f.close()
  }
})

test('资料未备齐不推理，提交后仅使用当时选定的资料', async () => {
  const f = await prepared('alpha', 1, false)
  try {
    await f.worker.scan()
    expect(f.mock.requests).toHaveLength(0)
    const ids = f.resources
      .list(f.id)
      .filter((g) => g.recipient)
      .map((g) => g.id)
    expect(f.worker.ready(f.id, ids)).toBe(true)
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: true,
      recipient: f.account.model.info(),
      file: { name: 'late.ts', text: 'RESTRICTED' },
    })
    await f.worker.scan()
    expect(f.mock.requests).toHaveLength(4)
    expect(f.mock.requests.join('')).not.toContain('late.ts')
  } finally {
    f.close()
  }
})

test('固定 Pi 版本用符号搜索查到应用与 SDK 的真实调用位置', async () => {
  const mock = await scriptedServer((results) => {
    const search = (path: string, query: string) => ({
      name: 'search_source',
      args: { path, query },
    })
    if (!results.length)
      return search(
        'package-lock.json',
        'node_modules/@earendil-works/pi-agent-core',
      )
    if (results.length === 1 && results[0]!.includes('1.10.0'))
      return search('adapter.ts', 'await runAgentLoop(')
    if (results.length === 2 && results[1]!.includes('runAgentLoop'))
      return search('agent-loop.js', 'async function executeToolCallsParallel')
    if (
      results.length === 3 &&
      results[2]!.includes('executeToolCallsParallel')
    )
      return search('agent-loop.js', 'if (signal?.aborted)')
  })
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.10')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    for (const [name, path] of Object.entries({
      'package-lock.json': 'package-lock.json',
      'adapter.ts': 'apps/server/src/adapters/pi/index.ts',
      'agent-loop.js':
        'node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js',
    })) {
      await f.resources.grant({
        delegation: f.id,
        scope: 'once',
        model: true,
        recipient: f.account.model.info(),
        file: { name, text: readFileSync(path, 'utf8') },
      })
    }
    f.worker.ready(
      f.id,
      f.resources.list(f.id).map((g) => g.id),
    )
    await f.worker.scan()
    const evidence = f.worker.status(f.id)!.evidence
    expect(evidence.map((x) => x.path)).toEqual([
      'package-lock.json',
      'adapter.ts',
      'agent-loop.js',
      'agent-loop.js',
    ])
    expect(evidence[2]!.line).toBe(414)
    expect(evidence[3]!.line).toBe(435)
    expect(mock.requests.at(-1)).toContain('executePreparedToolCall')
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('应用与 SDK 两份目录都有 package.json 时，按目录名区分路径，各自读到自己的文件并能展开引用', async () => {
  const sourceRoot = mkdtempSync(join(tmpdir(), 'aide-research-src-'))
  for (const [name, text] of Object.entries({
    'app/package.json': '{"name":"app","dependencies":{"sdk":"1.0.0"}}',
    'app/src/main.ts': 'import { runAgentLoop } from "sdk"\nrunAgentLoop()',
    'sdk/package.json': '{"name":"sdk","version":"1.0.0"}',
    'sdk/dist/loop.js': 'export function runAgentLoop() { executeTool() }',
  })) {
    mkdirSync(join(sourceRoot, name, '..'), { recursive: true })
    writeFileSync(join(sourceRoot, name), text)
  }
  const read = (path: string) => ({ name: 'read_source', args: { path, line: 1 } })
  const mock = await scriptedServer((results) =>
    [read('sdk/package.json'), read('app/src/main.ts'), read('sdk/dist/loop.js')][results.length],
  )
  mock.answer =
    '研究草稿：应用调用 SDK 的研究循环。\n' +
    '[应用] app/src/main.ts:2 runAgentLoop 应用调用研究循环\n' +
    '[SDK] sdk/dist/loop.js:1 runAgentLoop SDK 在循环里执行工具'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.10')
  vi.stubEnv('AIDE_SOURCE_ROOT', sourceRoot)
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    for (const directory of ['app', 'sdk'])
      expect(
        await f.resources.grant({
          delegation: f.id,
          scope: 'once',
          model: true,
          recipient: f.account.model.info(),
          directory,
        }),
      ).not.toBe(false)
    const grants = f.resources.list(f.id)
    const grantOf = (label: string) => grants.find((g) => g.label === label)!.id
    f.worker.ready(f.id, grants.map((g) => g.id))
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status.gap ?? '').not.toMatch(/重名/)
    expect(mock.requests[0]).toContain('app/package.json')
    expect(mock.requests[0]).toContain('sdk/package.json')
    expect(mock.requests[1]).toContain('\\"name\\":\\"sdk\\"')
    expect(status.evidence.map((e) => [e.path, e.grant])).toEqual([
      ['sdk/package.json', grantOf('sdk')],
      ['app/src/main.ts', grantOf('app')],
      ['sdk/dist/loop.js', grantOf('sdk')],
    ])
    const version = f.worker.report(f.id)!.id
    expect(f.worker.evidenceLine(f.id, version, 0)).toContain('2 runAgentLoop()')
    expect(f.worker.evidenceLine(f.id, version, 1)).toContain('executeTool')
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
    rmSync(sourceRoot, { recursive: true, force: true })
  }
})

test('未确定费用上界不得向模型发出请求', async () => {
  const f = await prepared('alpha')
  vi.stubEnv('AIDE_CALL_MAX_USD', undefined)
  try {
    await f.worker.scan()
    expect(f.mock.requests).toHaveLength(0)
    expect(f.worker.status(f.id)?.gap).toBe('未配置单次费用上界')
  } finally {
    f.close()
  }
})

test('新实例启动扫描已提交未领取的委托，不需要再点开始', async () => {
  const f = await prepared('alpha')
  const id = f.worker.status(f.id)!.id
  f.disconnect()
  const db = openDatabase(f.home)
  try {
    const account = openAccount(f.home, db)
    const resources = openResources(db, f.home, account.model.info)
    const tasks = openDelegations(db)
    const worker = openResearch(db, resources, account.model, tasks)
    const stop = await worker.startup()
    stop()
    expect(worker.status(f.id)).toMatchObject({
      id,
      gap: null,
      draft: expect.stringContaining('研究草稿'),
    })
    expect(f.mock.requests).toHaveLength(4)
  } finally {
    db.close()
    f.close()
  }
})

test('长行截断后只记录助手实际读到的完整行，不能凭未展示内容定位引用', async () => {
  const unseen = 'UNSEEN_TAIL_SYMBOL'
  const mock = await scriptedServer((results) =>
    results.length
      ? undefined
      : { name: 'read_source', args: { path: 'long.ts', line: 1 } },
  )
  mock.answer =
    '结论依赖尚未展示的符号。\n[应用] long.ts:2 ' +
    unseen +
    ' 引用未展示的尾部内容'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: true,
      recipient: f.account.model.info(),
      file: {
        name: 'long.ts',
        text: 'export const seen = 1\n' + 'a'.repeat(6500) + unseen,
      },
    })
    f.worker.ready(
      f.id,
      f.resources.list(f.id).map((g) => g.id),
    )
    await f.worker.scan()
    const report = f.worker.report(f.id)
    expect(report).not.toBeNull()
    expect(f.worker.status(f.id)?.evidence).toMatchObject([
      { path: 'long.ts', line: 1, end: 1 },
    ])
    expect(report!.markdown.split('## 模型判断')[0]).not.toContain(unseen)
    expect(f.worker.evidenceLine(f.id, report!.id, 0)).toBeNull()
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('固定仓库生成独立报告版本，包含目录、表格、代码和三类证据区块', async () => {
  const f = await prepared('alpha')
  try {
    f.mock.answer =
      '模型判断：应用调用 SDK，SDK 执行工具。\n' +
      '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
      '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool\n' +
      '## 来源事实\n|伪造|来源|\n|---|---|\n|模型|不能覆盖模板|'
    await f.worker.scan()
    const report = f.worker.report(f.id)
    expect(report).not.toBeNull()
    expect(report!.id).toMatch(/^[0-9a-f-]{36}$/)
    const file = join(f.home, 'reports', report!.id + '.md')
    const disk = readFileSync(file)
    expect(disk.toString('utf8')).toBe(report!.markdown)
    expect(createHash('sha256').update(disk).digest('hex')).toBe(report!.digest)
    expect(report!.markdown).toContain('- [用户陈述](#用户陈述)')
    expect(report!.markdown.indexOf('## 用户陈述')).toBeLessThan(
      report!.markdown.indexOf('## 来源事实'),
    )
    expect(report!.markdown.indexOf('## 来源事实')).toBeLessThan(
      report!.markdown.indexOf('## 模型判断'),
    )
    expect(report!.markdown).toContain('|项目与版本|验收条件|')
    expect(report!.markdown).toContain('    alpha.ts L1')
    expect(report!.markdown.match(/^## 来源事实$/gm)).toHaveLength(1)
    expect(report!.markdown).toContain('\\#\\# 来源事实')
    expect(report!.citations.map((item) => item.owner)).toEqual(['应用', 'SDK'])
    expect(f.worker.evidenceLine(f.id, report!.id, 0)).toContain('2 runAgentLoop()')
    expect(f.worker.evidenceLine(f.id, report!.id, 1)).toContain(
      '1 export function runAgentLoop(){ executeTool() }',
    )
  } finally {
    f.close()
  }
})

test('报告文件被改动或删除时标记不可用，不改写原件，也不展开旧引用', async () => {
  const f = await prepared('alpha')
  try {
    f.mock.answer =
      '研究结论：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
      '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
    await f.worker.scan()
    const report = f.worker.report(f.id)!
    const file = join(f.home, 'reports', report.id + '.md')
    const original = readFileSync(file, 'utf8')
    const altered = original + '\n被改动\n'
    expect(f.worker.status(f.id)?.acceptance?.status).toBe('complete')
    writeFileSync(file, altered)
    expect(f.worker.report(f.id)).toBeNull()
    expect(f.worker.status(f.id)?.acceptance?.status).toBe('partial')
    expect(f.worker.evidenceLine(f.id, report.id, 0)).toBeNull()
    expect(readFileSync(file, 'utf8')).toBe(altered)
    writeFileSync(file, original)
    expect(f.worker.report(f.id)).not.toBeNull()
    expect(f.worker.status(f.id)?.acceptance?.status).toBe('complete')
    unlinkSync(file)
    expect(existsSync(file)).toBe(false)
    expect(f.worker.report(f.id)).toBeNull()
    expect(f.worker.status(f.id)?.acceptance?.status).toBe('partial')
    expect(existsSync(file)).toBe(false)
  } finally {
    f.close()
  }
})

test('引用必须落在助手实际读过的行且符号命中，资料损坏或撤权后不可展开', async () => {
  const f = await prepared('alpha')
  try {
    f.mock.answer =
      '逐条引用。\n' +
      '[应用] alpha.ts:2 runAgentLoop 在已读范围内\n' +
      '[应用] alpha.ts:3 runAgentLoop 超出已读范围\n' +
      '[SDK] sdk.ts:1 missingSymbol 符号不在该行\n' +
      '[应用] unused.ts:1 PRIVATE_MARKER 未授权且未读取'
    await f.worker.scan()
    const report = f.worker.report(f.id)!
    expect(report.citations).toHaveLength(4)
    expect(f.worker.evidenceLine(f.id, report.id, 0)).toContain('2 runAgentLoop()')
    expect(f.worker.evidenceLine(f.id, report.id, 1)).toBeNull()
    expect(f.worker.evidenceLine(f.id, report.id, 2)).toBeNull()
    expect(f.worker.evidenceLine(f.id, report.id, 3)).toBeNull()
    const alpha = f.worker
      .status(f.id)!
      .evidence.find((item) => item.path === 'alpha.ts')!
    const snapshot = join(f.home, 'sources', alpha.grant, alpha.digest)
    const original = readFileSync(snapshot, 'utf8')
    writeFileSync(snapshot, original + '\n被改动')
    expect(f.worker.evidenceLine(f.id, report.id, 0)).toBeNull()
    writeFileSync(snapshot, original)
    expect(f.worker.evidenceLine(f.id, report.id, 0)).not.toBeNull()
    for (const grant of f.resources.list(f.id)) f.resources.revoke(grant.id)
    expect(f.worker.report(f.id)).toBeNull()
    expect(f.worker.evidenceLine(f.id, report.id, 0)).toBeNull()
  } finally {
    f.close()
  }
})

test('合格报告记录逐项验收、终态和站内消息', async () => {
  const f = await prepared('alpha')
  try {
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status.state).toBe('succeeded')
    expect(status.gap).toBeNull()
    expect(status.acceptance).toMatchObject({
      status: 'complete',
      items: [
        { key: 'readability', status: 'passed' },
        { key: 'scope', status: 'passed' },
        { key: 'citations', status: 'passed' },
        { key: 'semantics', status: 'manual' },
      ],
    })
    expect(status.acceptance?.checkedAt).toEqual(expect.any(Number))
    expect(status.notices).toEqual([
      expect.objectContaining({ kind: 'complete', text: expect.stringContaining('验收完成') }),
    ])
  } finally {
    f.close()
  }
})

test('研究报告验收完成后写一条站内通知，可以跳到委托所在的那一轮；只有部分结果时不写', async () => {
  for (const answer of [null, '# 标题']) {
    const f = await prepared('alpha')
    const inbox = openNotifications(f.db)
    inbox.configure({ timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 })
    const worker = openResearch(f.db, f.resources, f.account.model, f.tasks, undefined, (input) => inbox.enqueue(input))
    try {
      if (answer) f.mock.answer = answer
      await worker.scan()
      inbox.dispatch()
      const origin = f.tasks.list().find((d) => d.id === f.id)!.origin
      expect(inbox.overview().items).toEqual(
        answer
          ? []
          : [
              expect.objectContaining({
                delegation: f.id,
                kind: 'research',
                title: 'fixture@1 研究报告已完成',
                body: expect.stringContaining('验收完成'),
                action: origin,
                read: false,
              }),
            ],
      )
    } finally {
      f.close()
    }
  }
})

test('只有标题的报告只记为部分结果，不能宣称完整成功', async () => {
  const f = await prepared('alpha')
  try {
    f.mock.answer = '# 标题'
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status.state).toBe('waiting_for_input')
    expect(status.acceptance).toMatchObject({ status: 'partial' })
    expect(status.acceptance?.items).toContainEqual(
      expect.objectContaining({ key: 'readability', status: 'failed' }),
    )
    expect(status.acceptance?.items).toContainEqual(
      expect.objectContaining({ key: 'citations', status: 'failed' }),
    )
    expect(status.notices).toEqual([
      expect.objectContaining({ kind: 'partial' }),
    ])
  } finally {
    f.close()
  }
})

test('引用真实但无关的实现不能让报告完整成功', async () => {
  const f = await prepared('alpha', 1, true, '请研究 Payment 源码，区分 SDK 与应用实现')
  try {
    f.mock.answer =
      '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:2 runAgentLoop 调用无关功能\n' +
      '[SDK] sdk.ts:1 runAgentLoop 执行无关功能'
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status.state).toBe('waiting_for_input')
    expect(status.acceptance).toMatchObject({ status: 'partial' })
    expect(status.acceptance?.items).toContainEqual(
      expect.objectContaining({ key: 'citations', status: 'passed' }),
    )
    expect(status.acceptance?.items).toContainEqual(
      expect.objectContaining({ key: 'scope', status: 'failed' }),
    )
  } finally {
    f.close()
  }
})

test('引用失效或符号不命中时只记为部分结果', async () => {
  const f = await prepared('alpha')
  try {
    f.mock.answer =
      '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
      '[SDK] sdk.ts:1 missingSymbol 调用工具'
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status.state).toBe('waiting_for_input')
    expect(status.acceptance).toMatchObject({ status: 'partial' })
    expect(status.acceptance?.items).toContainEqual(
      expect.objectContaining({ key: 'citations', status: 'failed' }),
    )
  } finally {
    f.close()
  }
})

test('缺少约定要求的 SDK 资料时登记为仍需决定，而不是完整成功', async () => {
  const mock = await scriptedServer((results) =>
    results.length
      ? undefined
      : { name: 'read_source', args: { path: 'app.ts', line: 1 } },
  )
  mock.answer =
    '研究草稿：应用实现调用 SDK。\n[应用] app.ts:1 runAgentLoop 应用调用 SDK'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: true,
      recipient: f.account.model.info(),
      file: { name: 'app.ts', text: 'runAgentLoop()' },
    })
    f.worker.ready(
      f.id,
      f.resources.list(f.id).map((g) => g.id),
    )
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status.state).toBe('waiting_for_input')
    expect(status.acceptance).toMatchObject({ status: 'needs_decision' })
    expect(status.acceptance?.items).toContainEqual(
      expect.objectContaining({ key: 'scope', status: 'failed' }),
    )
    expect(status.gap).toMatch(/SDK/)
    expect(status.notices).toEqual([
      expect.objectContaining({ kind: 'needs_decision' }),
    ])
    expect(status.decision?.options.map((item) => item.value)).toContain(
      'accept_partial',
    )
    expect(
      f.worker.respondDecision(f.id, status.decision!.id, 'accept_partial'),
    ).toBe(202)
    expect(
      f.worker.respondDecision(f.id, status.decision!.id, 'accept_partial'),
    ).toBe(204)
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'succeeded',
      acceptance: { status: 'partial' },
      decision: null,
    })
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('站内消息登记失败时，验收、报告版本与 Run 终态整体回滚', async () => {
  const f = await prepared('alpha')
  try {
    f.db.exec(
      "CREATE TRIGGER fail_notice BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'通知失败'); END",
    )
    await f.worker.scan()
    const row = f.db
      .prepare(
        'SELECT state,report,digest,acceptance FROM runs WHERE delegation=?',
      )
      .get(f.id) as {
      state: string
      report: string | null
      digest: string | null
      acceptance: string | null
    }
    expect(row).toMatchObject({
      state: 'waiting_for_input',
      report: null,
      digest: null,
      acceptance: null,
    })
    expect(
      f.db.prepare('SELECT COUNT(*) FROM notifications').pluck().get(),
    ).toBe(0)
    const status = f.worker.status(f.id)!
    expect(status.acceptance).toBeNull()
    expect(status.notices).toEqual([])
  } finally {
    f.close()
  }
})

test('最终答复期间约定变化时，正式登记拒绝旧验收且不留下通知', async () => {
  const f = await prepared('alpha')
  try {
    let responses = 0
    f.mock.beforeResponse = () => {
      if (++responses !== 4) return
      const raw = f.db
        .prepare('SELECT terms FROM agreements WHERE delegation=? AND revision=1')
        .pluck()
        .get(f.id) as string
      const terms = JSON.parse(raw) as { goal: string }
      terms.goal += '（并发修改）'
      f.db
        .prepare(
          'UPDATE agreements SET terms=? WHERE delegation=? AND revision=1',
        )
        .run(JSON.stringify(terms), f.id)
    }
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status).toMatchObject({
      state: 'waiting_for_input',
      gap: '当前约定已变化',
      report: null,
      digest: null,
      acceptance: null,
      notices: [],
    })
    expect(
      f.db.prepare('SELECT COUNT(*) FROM notifications').pluck().get(),
    ).toBe(0)
  } finally {
    f.close()
  }
})

test('最终答复期间执行权失效时，迟到结果不写入验收或站内消息', async () => {
  const f = await prepared('alpha')
  try {
    let responses = 0
    f.mock.beforeResponse = () => {
      if (++responses === 4)
        f.db.prepare("UPDATE runs SET state='cancelled' WHERE delegation=?").run(f.id)
    }
    await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status).toMatchObject({
      state: 'cancelled',
      report: null,
      digest: null,
      acceptance: null,
      notices: [],
    })
    expect(
      f.db.prepare('SELECT COUNT(*) FROM notifications').pluck().get(),
    ).toBe(0)
  } finally {
    f.close()
  }
})

test('暂停先保存意图，执行器确认后暂停；恢复沿用 Run 并更换 Attempt', async () => {
  const f = await prepared('alpha')
  try {
    let release!: () => void
    f.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    const scanning = f.worker.scan()
    await expect.poll(() => f.mock.requests.length).toBe(1)
    const firstAttempt = f.worker.status(f.id)!.attempt!
    expect(f.worker.control(f.id, 'pause')).toBe(202)
    const pending = f.worker.status(f.id)!
    expect(pending).toMatchObject({ state: 'running', control: 'pause' })
    release()
    await scanning
    const paused = f.worker.status(f.id)!
    expect(paused).toMatchObject({ state: 'paused', control: null, attempt: null })
    const reserved = paused.reserved
    expect(reserved).toBeGreaterThan(0)
    expect(
      f.db.prepare('SELECT state FROM delegations WHERE id=?').pluck().get(f.id),
    ).toBe('Paused')
    f.mock.gate = Promise.resolve()
    expect(f.worker.control(f.id, 'resume')).toBe(202)
    expect(f.worker.status(f.id)?.control).toBe('resume')
    await f.worker.scan()
    const resumed = f.worker.status(f.id)!
    expect(resumed.id).toBe(paused.id)
    expect(resumed.attempt).not.toBe(firstAttempt)
    expect(resumed.reserved).toBeGreaterThan(reserved)
    expect(resumed.state).toBe('succeeded')
    expect(
      f.db
        .prepare(
          'SELECT COUNT(DISTINCT attempt) FROM run_events WHERE run=? AND attempt IS NOT NULL',
        )
        .pluck()
        .get(paused.id),
    ).toBe(2)
  } finally {
    f.close()
  }
})

test('取消先写意图，领取前与执行中都能停止，终态跨重启不可逆且重复点击幂等', async () => {
  const queued = await prepared('alpha')
  try {
    expect(queued.worker.control(queued.id, 'cancel')).toBe(202)
    expect(queued.worker.status(queued.id)).toMatchObject({
      state: 'queued',
      control: 'cancel',
    })
    await queued.worker.scan()
    expect(queued.worker.status(queued.id)?.state).toBe('cancelled')
    expect(queued.mock.requests).toHaveLength(0)
    expect(queued.worker.control(queued.id, 'cancel')).toBe(204)
    expect(queued.worker.control(queued.id, 'resume')).toBe(409)
    queued.disconnect()
    const db = openDatabase(queued.home)
    try {
      const account = openAccount(queued.home, db)
      const resources = openResources(db, queued.home, account.model.info)
      const tasks = openDelegations(db)
      const worker = openResearch(db, resources, account.model, tasks)
      await worker.scan()
      expect(worker.status(queued.id)?.state).toBe('cancelled')
      expect(queued.mock.requests).toHaveLength(0)
    } finally {
      db.close()
    }
  } finally {
    queued.close()
  }

  const running = await prepared('alpha')
  try {
    let release!: () => void
    running.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    const scanning = running.worker.scan()
    await expect.poll(() => running.mock.requests.length).toBe(1)
    expect(running.worker.control(running.id, 'cancel')).toBe(202)
    expect(running.worker.status(running.id)).toMatchObject({
      state: 'running',
      control: 'cancel',
    })
    release()
    await scanning
    expect(running.worker.status(running.id)).toMatchObject({
      state: 'cancelled',
      control: null,
    })
    expect(
      running.db
        .prepare('SELECT status FROM schedules WHERE delegation=?')
        .pluck()
        .get(running.id),
    ).toBe('cancelled')
    expect(running.worker.control(running.id, 'cancel')).toBe(204)
  } finally {
    running.close()
  }
})

test('只停未来时当前 Run 继续执行并成功，后续计划被标记停止', async () => {
  const f = await prepared('alpha')
  try {
    let release!: () => void
    f.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    const scanning = f.worker.scan()
    await expect.poll(() => f.mock.requests.length).toBe(1)
    expect(f.worker.control(f.id, 'stop_future')).toBe(202)
    await f.worker.scan()
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'running',
      control: null,
    })
    release()
    await scanning
    expect(f.worker.status(f.id)?.state).toBe('succeeded')
    const task = openDelegations(f.db).list().find((item) => item.id === f.id)!
    expect(task.futureStopped).toBe(true)
    expect(task.state).toBe('Active')
    expect(f.mock.requests).toHaveLength(4)
  } finally {
    f.close()
  }
})

test('删除前给出影响说明，运行中拒绝，停止后按范围清理并保留原件与对话', async () => {
  const f = await prepared('alpha')
  try {
    const tasks = openDelegations(f.db)
    let release!: () => void
    f.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    const scanning = f.worker.scan()
    await expect.poll(() => f.mock.requests.length).toBe(1)
    const blocked = tasks.impact(f.id)!
    expect(blocked.canDelete).toBe(false)
    expect(tasks.remove(f.id, true)).toBe(409)
    release()
    await scanning
    const impact = tasks.impact(f.id)!
    expect(impact).toMatchObject({
      canDelete: true,
      resources: 4,
      files: 4,
      reports: 1,
      citations: 2,
      notices: 1,
    })
    expect(impact.effects.join('\n')).toMatch(/原件/)
    expect(impact.effects.join('\n')).toMatch(/成果/)
    expect(impact.effects.join('\n')).toMatch(/引用/)
    expect(impact.effects.join('\n')).toMatch(/索引/)
    expect(impact.effects.join('\n')).toMatch(/备份/)
    const report = f.worker.report(f.id)!
    const reportFile = join(f.home, 'reports', report.id + '.md')
    const sourceDirs = f.resources
      .list(f.id)
      .map((item) => join(f.home, 'sources', item.id))
    expect(tasks.remove(f.id, false)).toBe(400)
    expect(tasks.remove(f.id, true)).toBe(204)
    expect(tasks.impact(f.id)).toBeNull()
    expect(existsSync(reportFile)).toBe(false)
    for (const dir of sourceDirs) expect(existsSync(dir)).toBe(false)
    expect(
      f.db.prepare('SELECT COUNT(*) FROM runs WHERE delegation=?').pluck().get(f.id),
    ).toBe(0)
    expect(
      f.db.prepare('SELECT COUNT(*) FROM notifications').pluck().get(),
    ).toBe(0)
    expect(
      f.db.prepare('SELECT COUNT(*) FROM turns').pluck().get(),
    ).toBe(1)
  } finally {
    f.close()
  }
})

test('修订保留历史版本，扩大预算须确认后才应用并生成新 Run', async () => {
  const f = await prepared('alpha')
  try {
    const before = f.tasks.list().find((item) => item.id === f.id)!
    const proposed = {
      ...before.terms,
      goal: before.terms.goal + '（修订）',
      budget: 2,
    }
    expect(f.tasks.proposeRevision(f.id, proposed)).toBe(202)
    const pending = f.tasks.list().find((item) => item.id === f.id)!
    expect(pending).toMatchObject({
      revision: 1,
      pending: { requiresConfirmation: true, confirmed: false },
    })
    expect(pending.pending?.changes.join('\n')).toMatch(/费用上限/)
    expect(pending.pending?.changes.join('\n')).toMatch(/研究目标/)
    expect(pending.revisions).toHaveLength(1)
    expect(f.tasks.applyRevision(f.id)).toBe(false)
    const revisionId = pending.pending!.id
    expect(f.tasks.confirmRevision(f.id, revisionId)).toBe(202)
    expect(
      f.tasks.list().find((item) => item.id === f.id)?.pending?.confirmed,
    ).toBe(true)
    await f.worker.scan()
    const after = f.tasks.list().find((item) => item.id === f.id)!
    expect(after).toMatchObject({ revision: 2, pending: null })
    expect(after.revisions.map((item) => item.revision)).toEqual([1, 2])
    expect(after.revisions[0]!.terms.budget).toBe(1)
    expect(after.revisions[1]!.terms.budget).toBe(2)
    expect(f.worker.status(f.id)?.state).toBe('succeeded')
    expect(f.worker.status(f.id)?.reserved).toBe(800000)
    expect(
      f.db
        .prepare('SELECT revision,state FROM runs WHERE delegation=? ORDER BY rowid')
        .all(f.id),
    ).toEqual([
      { revision: 1, state: 'cancelled' },
      { revision: 2, state: 'succeeded' },
    ])
  } finally {
    f.close()
  }
})

test('运行中修订在安全边界生效，重启后按新约定继续且不再研究已撤主题', async () => {
  const f = await prepared(
    'alpha',
    1,
    true,
    '请研究 DROPPED_TOPIC 源码，区分 SDK 与应用',
  )
  try {
    let release!: () => void
    f.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    const scanning = f.worker.scan()
    await expect.poll(() => f.mock.requests.length).toBe(1)
    const before = f.tasks.list().find((item) => item.id === f.id)!
    const proposed = {
      ...before.terms,
      goal: '请研究 ACTIVE_TOPIC 源码，区分 SDK 与应用',
    }
    expect(f.tasks.proposeRevision(f.id, proposed)).toBe(202)
    const pending = f.tasks.list().find((item) => item.id === f.id)!.pending!
    expect(pending.requiresConfirmation).toBe(false)
    expect(f.tasks.confirmRevision(f.id, pending.id)).toBe(202)
    release()
    await scanning
    const interrupted = f.worker.status(f.id)!
    expect(interrupted.state).toBe('queued')
    expect(interrupted.reserved).toBe(200000)
    expect(
      f.db
        .prepare('SELECT state FROM runs WHERE delegation=? ORDER BY rowid LIMIT 1')
        .pluck()
        .get(f.id),
    ).toBe('cancelled')
    f.disconnect()
    const db = openDatabase(f.home)
    try {
      const account = openAccount(f.home, db)
      const resources = openResources(db, f.home, account.model.info)
      const tasks = openDelegations(db)
      const worker = openResearch(db, resources, account.model, tasks)
      f.mock.answer =
        '研究草稿：ACTIVE_TOPIC 应用调用 SDK，SDK 负责执行。\n' +
        '[应用] alpha.ts:2 runAgentLoop ACTIVE_TOPIC 调用研究循环\n' +
        '[SDK] sdk.ts:1 runAgentLoop ACTIVE_TOPIC 调用 executeTool'
      await worker.scan()
      const status = worker.status(f.id)!
      expect(status.state).toBe('succeeded')
      expect(status.reserved).toBe(1000000)
      expect(f.mock.requests).toHaveLength(5)
      expect(f.mock.requests[0]).toContain('DROPPED_TOPIC')
      for (const request of f.mock.requests.slice(1))
        expect(request).not.toContain('DROPPED_TOPIC')
      for (const request of f.mock.requests.slice(1))
        expect(request).toContain('ACTIVE_TOPIC')
      const report = worker.report(f.id)!
      expect(report.markdown.replaceAll('\\_','_')).toContain('ACTIVE_TOPIC')
      expect(report.markdown).not.toContain('DROPPED_TOPIC')
      const after = tasks.list().find((item) => item.id === f.id)!
      expect(after.revision).toBe(2)
      expect(after.revisions[0]!.terms.goal).toContain('DROPPED_TOPIC')
    } finally {
      db.close()
    }
  } finally {
    f.close()
  }
})

test('修订后的新成果使用新约定，旧报告文件与原约定版本保持不变', async () => {
  const f = await prepared(
    'alpha',
    1,
    true,
    '请研究 OLD_TOPIC 源码，区分 SDK 与应用',
  )
  try {
    f.mock.answer =
      '研究草稿：OLD_TOPIC 应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:2 runAgentLoop OLD_TOPIC 调用研究循环\n' +
      '[SDK] sdk.ts:1 runAgentLoop OLD_TOPIC 调用 executeTool'
    await f.worker.scan()
    expect(f.worker.status(f.id)?.state).toBe('succeeded')
    const oldReport = f.worker.report(f.id)!
    const oldRun = f.worker.status(f.id)!
    const before = f.tasks.list().find((item) => item.id === f.id)!
    expect(
      f.tasks.proposeRevision(f.id, {
        ...before.terms,
        goal: '请研究 NEW_TOPIC 源码，区分 SDK 与应用',
      } as typeof before.terms),
    ).toBe(202)
    const pending = f.tasks.list().find((item) => item.id === f.id)!.pending!
    expect(f.tasks.confirmRevision(f.id, pending.id)).toBe(202)
    await f.worker.scan()
    const after = f.tasks.list().find((item) => item.id === f.id)!
    expect(after.revision).toBe(2)
    expect(after.revisions).toHaveLength(2)
    expect(after.revisions[0]!.terms.goal).toContain('OLD_TOPIC')
    expect(after.revisions[1]!.terms.goal).toContain('NEW_TOPIC')
    const oldFile = readFileSync(
      join(f.home, 'reports', oldReport.id + '.md'),
      'utf8',
    )
    expect(oldFile.replaceAll('\\_','_')).toContain('OLD_TOPIC')
    expect(oldFile).not.toContain('NEW_TOPIC')
    expect(
      f.db
        .prepare('SELECT revision,report FROM runs WHERE id=?')
        .get(oldRun.id),
    ).toEqual({ revision: 1, report: oldReport.id })
    const latest = f.worker.status(f.id)!
    expect(latest.revision).toBe(2)
    expect(latest.selected).toBeNull()
    expect(latest.gap).toBe('需要资料及模型处理授权')
    expect(f.worker.report(f.id)?.id).toBe(oldReport.id)
    expect(f.worker.report(f.id, oldReport.id)?.id).toBe(oldReport.id)
  } finally {
    f.close()
  }
})

test('整体缺少授权时持久化待办，重启保留，补资料后原 Run 重新排队且重复答复不重复执行', async () => {
  const mock = await scriptedServer()
  mock.answer =
    '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
    '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
    '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    await f.worker.scan()
    const waiting = f.worker.status(f.id)!
    expect(waiting).toMatchObject({
      state: 'waiting_for_input',
      gap: '需要资料及模型处理授权',
      decision: {
        reason: '需要资料及模型处理授权',
        options: [
          { value: 'supply' },
          { value: 'cancel' },
        ],
      },
    })
    const decision = waiting.decision!
    expect(decision.needed).toMatch(/授权/)
    f.disconnect()
    const db = openDatabase(f.home)
    try {
      const account = openAccount(f.home, db)
      const resources = openResources(db, f.home, account.model.info)
      const tasks = openDelegations(db)
      const worker = openResearch(db, resources, account.model, tasks)
      expect(worker.status(f.id)?.decision?.id).toBe(decision.id)
      for (const [name, text] of [
        ['package-lock.json', '{"version":"1.0.0","entry":"ENTRY=alpha.ts"}'],
        ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()'],
        ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
      ] as const)
        await resources.grant({
          delegation: f.id,
          scope: 'once',
          model: true,
          recipient: account.model.info(),
          file: { name, text },
        })
      expect(worker.respondDecision(f.id, decision.id, 'supply')).toBe(202)
      expect(worker.respondDecision(f.id, decision.id, 'supply')).toBe(204)
      expect(worker.status(f.id)?.state).toBe('queued')
      await worker.scan()
      expect(worker.status(f.id)).toMatchObject({
        state: 'succeeded',
        decision: null,
      })
      expect(mock.requests).toHaveLength(4)
      expect(
        db.prepare(
          'SELECT status,resolution FROM decisions WHERE id=?',
        ).get(decision.id),
      ).toEqual({ status: 'resolved', resolution: 'supply' })
    } finally {
      db.close()
    }
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('局部缺 SDK 时保留部分结果和待办，补充资料后同一 Run 继续完成', async () => {
  let stage = 0
  const mock = await scriptedServer((results) => {
    if (stage === 0)
      return results.length
        ? undefined
        : { name: 'read_source', args: { path: 'app.ts', line: 1 } }
    if (!results.length)
      return { name: 'read_source', args: { path: 'app.ts', line: 1 } }
    if (results.length === 1)
      return { name: 'read_source', args: { path: 'sdk.ts', line: 1 } }
  })
  mock.answer =
    '研究草稿：应用调用 SDK。\n[应用] app.ts:1 runAgentLoop 应用实现调用 SDK'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: true,
      recipient: f.account.model.info(),
      file: { name: 'app.ts', text: 'runAgentLoop()' },
    })
    f.worker.ready(f.id, f.resources.list(f.id).map((g) => g.id))
    await f.worker.scan()
    const partial = f.worker.status(f.id)!
    expect(partial).toMatchObject({
      state: 'waiting_for_input',
      acceptance: { status: 'needs_decision' },
    })
    const decision = partial.decision!
    expect(decision.reason).toMatch(/SDK/)
    expect(decision.needed).toMatch(/SDK/)
    const runId = partial.id
    expect(partial.draft).toContain('应用实现调用 SDK')
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: true,
      recipient: f.account.model.info(),
      file: { name: 'sdk.ts', text: 'export function runAgentLoop(){ executeTool() }' },
    })
    stage = 1
    mock.answer =
      '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] app.ts:1 runAgentLoop 应用实现调用 SDK\n' +
      '[SDK] sdk.ts:1 runAgentLoop SDK 执行工具'
    expect(f.worker.respondDecision(f.id, decision.id, 'supply')).toBe(202)
    expect(f.worker.respondDecision(f.id, decision.id, 'supply')).toBe(204)
    await f.worker.scan()
    const completed = f.worker.status(f.id)!
    expect(completed).toMatchObject({
      id: runId,
      state: 'succeeded',
      acceptance: { status: 'complete' },
      decision: null,
    })
    expect(completed.draft).toContain('SDK 执行工具')
    expect(mock.requests).toHaveLength(5)
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('等待中暂停会拒绝迟到答复，恢复后可继续；取消后迟到答复不再启动', async () => {
  const mock = await scriptedServer((results) =>
    results.length
      ? undefined
      : { name: 'read_source', args: { path: 'app.ts', line: 1 } },
  )
  mock.answer =
    '研究草稿：应用调用 SDK。\n[应用] app.ts:1 runAgentLoop 应用实现调用 SDK'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    await f.worker.scan()
    const firstDecision = f.worker.status(f.id)!.decision!
    await f.resources.grant({
      delegation: f.id,
      scope: 'once',
      model: true,
      recipient: f.account.model.info(),
      file: { name: 'app.ts', text: 'runAgentLoop()' },
    })
    expect(f.worker.control(f.id, 'pause')).toBe(202)
    await f.worker.scan()
    expect(f.worker.status(f.id)?.state).toBe('paused')
    expect(f.worker.respondDecision(f.id, firstDecision.id, 'supply')).toBe(409)
    expect(f.worker.status(f.id)?.state).toBe('paused')
    expect(f.worker.control(f.id, 'resume')).toBe(202)
    await f.worker.scan()
    expect(f.worker.status(f.id)?.state).toBe('waiting_for_input')
    expect(f.worker.respondDecision(f.id, firstDecision.id, 'supply')).toBe(202)
    await f.worker.scan()
    expect(mock.requests).toHaveLength(2)
    const second = f.worker.status(f.id)!
    expect(second.state).toBe('waiting_for_input')
    expect(second.decision?.id).not.toBe(firstDecision.id)
    const lateDecision = second.decision!
    expect(f.worker.control(f.id, 'cancel')).toBe(202)
    await f.worker.scan()
    expect(f.worker.status(f.id)?.state).toBe('cancelled')
    expect(f.worker.respondDecision(f.id, lateDecision.id, 'supply')).toBe(409)
    expect(f.worker.status(f.id)?.state).toBe('cancelled')
    f.disconnect()
    const db = openDatabase(f.home)
    try {
      const account = openAccount(f.home, db)
      const resources = openResources(db, f.home, account.model.info)
      const tasks = openDelegations(db)
      const worker = openResearch(db, resources, account.model, tasks)
      await worker.scan()
      expect(worker.status(f.id)?.state).toBe('cancelled')
      expect(mock.requests).toHaveLength(2)
    } finally {
      db.close()
    }
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('暂态错误保留独立请求账目，等待退避后跨重启重试并完成', async () => {
  const f = await prepared('alpha')
  try {
    vi.stubEnv('AIDE_RETRY_BASE_MS', '1')
    f.mock.retryErrors = 1
    await f.worker.scan()
    const first = f.worker.status(f.id)!
    expect(first).toMatchObject({
      state: 'retry_scheduled',
      retries: 1,
      reserved: 200000,
      actual: null,
    })
    expect(first.gap).toMatch(/自动重试 1\/3/)
    expect(first.lastError).toBeTruthy()
    expect(f.mock.requests).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 15))
    f.disconnect()
    const db = openDatabase(f.home)
    try {
      const account = openAccount(f.home, db)
      const resources = openResources(db, f.home, account.model.info)
      const tasks = openDelegations(db)
      const worker = openResearch(db, resources, account.model, tasks)
      await worker.scan()
      const done = worker.status(f.id)!
      expect(done).toMatchObject({
        state: 'succeeded',
        retries: 1,
        reserved: 1000000,
        actual: null,
      })
      expect(f.mock.requests).toHaveLength(5)
      const requests = db
        .prepare(
          "SELECT payload FROM run_events WHERE run=? AND kind='request' ORDER BY seq",
        )
        .pluck()
        .all(done.id)
        .map((raw) => JSON.parse(String(raw)) as { price: number; estimate: boolean; actual: null })
      expect(requests).toHaveLength(5)
      expect(requests.reduce((sum, item) => sum + item.price, 0)).toBe(1000000)
      expect(requests.every((item) => item.estimate && item.actual === null)).toBe(true)
      expect(
        db
          .prepare(
            'SELECT COUNT(DISTINCT attempt) FROM run_events WHERE run=? AND kind=\'request\'',
          )
          .pluck()
          .get(done.id),
      ).toBe(2)
    } finally {
      db.close()
    }
  } finally {
    f.close()
    vi.unstubAllEnvs()
  }
})

test('持续暂态错误最多自动重试三次，随后停止并保留缺口而不扩大目标', async () => {
  const f = await prepared('alpha')
  try {
    vi.stubEnv('AIDE_RETRY_BASE_MS', '0')
    f.mock.retryErrors = 10
    for (let i = 0; i < 4; i++) await f.worker.scan()
    const status = f.worker.status(f.id)!
    expect(status).toMatchObject({
      state: 'waiting_for_input',
      retries: 3,
      reserved: 800000,
      actual: null,
    })
    expect(status.gap).toMatch(/连续暂态错误/)
    expect(status.decision).toMatchObject({
      reason: expect.stringMatching(/连续暂态错误/),
      needed: expect.stringContaining('检查资料与模型配置'),
    })
    expect(f.mock.requests).toHaveLength(4)
  } finally {
    f.close()
    vi.unstubAllEnvs()
  }
})

test('单次研究超时按退避等待，未到重试时间不调用，到期后重试成功', async () => {
  const f = await prepared('alpha')
  try {
    vi.stubEnv('AIDE_RESEARCH_TIMEOUT_MS', '120')
    vi.stubEnv('AIDE_RETRY_BASE_MS', '60')
    let release!: () => void
    f.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    await f.worker.scan()
    const waiting = f.worker.status(f.id)!
    expect(waiting).toMatchObject({
      state: 'retry_scheduled',
      retries: 1,
      reserved: 200000,
      actual: null,
    })
    expect(waiting.gap).toMatch(/研究超时/)
    expect(f.mock.requests).toHaveLength(1)
    f.mock.gate = Promise.resolve()
    release()
    await f.worker.scan()
    expect(f.mock.requests).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 90))
    await f.worker.scan()
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'succeeded',
      retries: 1,
      reserved: 1000000,
      actual: null,
    })
    expect(f.mock.requests).toHaveLength(5)
  } finally {
    f.close()
    vi.unstubAllEnvs()
  }
})

test('旧 Attempt 迟到时业务结果被拒，新的执行权与成果不被覆盖', async () => {
  const f = await prepared('alpha')
  try {
    let release!: () => void
    f.mock.gate = new Promise((resolve) => {
      release = resolve
    })
    const scanning = f.worker.scan()
    await expect.poll(() => f.mock.requests.length).toBe(1)
    const oldAttempt = f.worker.status(f.id)!.attempt!
    const newAttempt = randomUUID()
    f.db
      .prepare('UPDATE runs SET attempt=? WHERE delegation=?')
      .run(newAttempt, f.id)
    release()
    await scanning
    const status = f.worker.status(f.id)!
    expect(status).toMatchObject({
      state: 'running',
      attempt: newAttempt,
      draft: null,
      report: null,
    })
    expect(status.notices).toEqual([])
    expect(status.attempt).not.toBe(oldAttempt)
  } finally {
    f.close()
  }
})

test('非关键调试事件写入失败不阻塞正式研究', async () => {
  const f = await prepared('alpha')
  try {
    f.db.exec(
      "CREATE TRIGGER fail_debug BEFORE INSERT ON run_events WHEN NEW.kind='debug' BEGIN SELECT RAISE(ABORT,'debug failure'); END",
    )
    await f.worker.scan()
    expect(f.worker.status(f.id)).toMatchObject({
      state: 'succeeded',
      acceptance: { status: 'complete' },
    })
    expect(f.mock.requests).toHaveLength(4)
  } finally {
    f.close()
  }
})

test('登记前未引用的孤立报告超过保护期会被清理，正式版本保持唯一', async () => {
  const f = await prepared('alpha')
  try {
    mkdirSync(join(f.home, 'reports'), { recursive: true })
    const orphan = join(f.home, 'reports', randomUUID() + '.md')
    writeFileSync(orphan, 'orphan')
    vi.stubEnv('AIDE_ORPHAN_GRACE_MS', '0')
    await f.worker.scan()
    expect(existsSync(orphan)).toBe(false)
    const report = f.worker.report(f.id)!
    expect(existsSync(join(f.home, 'reports', report.id + '.md'))).toBe(true)
    expect(
      f.db
        .prepare('SELECT COUNT(*) FROM runs WHERE delegation=? AND report IS NOT NULL')
        .pluck()
        .get(f.id),
    ).toBe(1)
  } finally {
    f.close()
    vi.unstubAllEnvs()
  }
})

test('B 已返回后撤权 A，A 不再读取，重启仍保留 B 并遵守最新权限', async () => {
  const mock = await scriptedServer((results) => {
    if (!results.length)
      return { name: 'read_source', args: { path: 'sdk.ts', line: 1 } }
    if (results.length === 1)
      return { name: 'read_source', args: { path: 'app.ts', line: 1 } }
  })
  mock.answer =
    '研究草稿：B 已返回。\n[SDK] sdk.ts:1 runAgentLoop SDK 执行工具'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const f = fixture()
  try {
    f.confirm()
    await f.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    for (const [name, text] of [
      ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
      ['app.ts', 'runAgentLoop()'],
    ] as const)
      await f.resources.grant({
        delegation: f.id,
        scope: 'once',
        model: true,
        recipient: f.account.model.info(),
        file: { name, text },
      })
    const appGrant = f.resources
      .list(f.id)
      .find((item) => item.label === 'app.ts')!
    mock.beforeResponse = () => {
      if (mock.requests.length === 2) f.resources.revoke(appGrant.id)
    }
    f.worker.ready(
      f.id,
      f.resources.list(f.id).map((item) => item.id),
    )
    await f.worker.scan()
    const stopped = f.worker.status(f.id)!
    expect(stopped.state).toBe('waiting_for_input')
    expect(stopped.gap).toBe('资料授权已变化')
    expect(stopped.evidence.map((item) => item.path)).toEqual(['sdk.ts'])
    expect(mock.requests).toHaveLength(2)
    f.disconnect()
    const db = openDatabase(f.home)
    try {
      const account = openAccount(f.home, db)
      const resources = openResources(db, f.home, account.model.info)
      const tasks = openDelegations(db)
      const worker = openResearch(db, resources, account.model, tasks)
      await worker.scan()
      expect(worker.status(f.id)?.evidence.map((item) => item.path)).toEqual([
        'sdk.ts',
      ])
      expect(mock.requests).toHaveLength(2)
    } finally {
      db.close()
    }
  } finally {
    mock.close()
    f.close()
    vi.unstubAllEnvs()
  }
})

test('返工完成的第二版报告，通知标题写明版本，与第一版的通知分得开', async () => {
  // 两次研究各要预留一次调用的上界，预算给到 2
  const f = await prepared('alpha', 2)
  const inbox = openNotifications(f.db)
  inbox.configure({ timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 })
  const worker = openResearch(f.db, f.resources, f.account.model, f.tasks, undefined, (input) => inbox.enqueue(input))
  try {
    await worker.scan()
    const v1 = worker.status(f.id)!.versions[0]!.id
    expect(worker.rework(f.id, v1, '', '补充工具调用说明')).toMatchObject({ status: 202 })
    await worker.scan()
    inbox.dispatch()
    // 第一版完成时还只有一版，标题不带版本号；之后的版本带上
    expect(inbox.overview().items.filter((i) => i.kind === 'research').map((i) => i.title)).toEqual([
      'fixture@1 研究报告 v2 已完成',
      'fixture@1 研究报告已完成',
    ])
  } finally {
    f.close()
  }
})
