import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function configureModel(page: Page) {
  await page.getByLabel('模型名称').fill('test')
  await page.getByLabel('API 密钥').fill('test-secret')
  await page.getByRole('button', { name: '验证并保存' }).click()
  await expect(page.getByText('已验证 · test')).toBeVisible()
}

async function researchFixture(
  page: Page,
  options: { budget?: string; gate?: boolean } = {},
) {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'main.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answerFor = (raw) =>
    raw.includes('只回答用户问题')
      ? '这是绑定报告版本的追问回答。'
      : '研究结论：应用调用 SDK，SDK 负责执行。\n' +
        '[应用] main.ts:2 runAgentLoop 调用研究循环\n' +
        '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  let release = () => {}
  if (options.gate) {
    mock.gate = new Promise<void>((resolve) => {
      release = resolve
    })
  }
  const root = mkdtempSync(join(tmpdir(), 'aide-delegation-research-e2e-'))
  const repo = join(root, 'sample')
  mkdirSync(repo)
  writeFileSync(
    join(repo, 'package-lock.json'),
    '{"version":"1.0.0","entry":"ENTRY=main.ts"}',
  )
  writeFileSync(
    join(repo, 'main.ts'),
    'import {runAgentLoop} from "./sdk" // ENTRY=sdk.ts\nrunAgentLoop()',
  )
  writeFileSync(
    join(repo, 'sdk.ts'),
    'export function runAgentLoop(){ executeTool() }',
  )
  const server = await start('0', {
    AIDE_MODEL_BASE: mock.base,
    AIDE_CALL_MAX_USD: '0.20',
    AIDE_SOURCE_ROOT: root,
  })
  await setup(page, server.address)
  await configureModel(page)
  await page.getByRole('button', { name: '助手', exact: true }).click()
  await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByLabel('项目与版本').fill('sample@1')
  await page.getByLabel('费用上限').fill(options.budget ?? '4')
  await page.getByRole('button', { name: '确认委托' }).click()
  await expect(page.getByText('约定已生效')).toBeVisible()
  const id = (await (
    await page.request.get(server.address + '/api/private/delegations')
  ).json())[0].id as string
  await page.getByLabel('资料来源').selectOption('directory')
  await page.getByLabel('主机子目录').fill('sample')
  await page.getByLabel('允许外部模型处理').check()
  await page.getByText('授予只读访问').click()
  await page.getByRole('button', { name: '资料已备齐，开始研究' }).click()
  return {
    mock,
    root,
    server,
    id,
    release,
    async stop() {
      await server.stop()
      mock.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('草稿边界：空目标与越界预算被明确阻止，输入限制在提交前生效', async ({
  page,
}) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('委托草稿')).toBeVisible()
    await expect(page.getByLabel('研究目标')).toHaveAttribute('maxlength', '16000')
    await expect(page.getByLabel('项目与版本')).toHaveAttribute('maxlength', '512')
    await expect(page.getByLabel('费用上限')).toHaveAttribute('max', '1000000')
    await page.getByLabel('项目与版本').fill('sample@1')
    await page.getByLabel('研究目标').fill('')
    await expect(page.getByRole('button', { name: '确认委托' })).toBeDisabled()
    await expect(page.getByText('请填写研究目标')).toBeVisible()
    await page.getByLabel('研究目标').fill('正常研究目标')
    await page.getByLabel('费用上限').fill('1000001')
    await expect(page.getByRole('button', { name: '确认委托' })).toBeDisabled()
    await expect(page.getByText(/费用上限需为 0–1000000 的整数美元/)).toBeVisible()
    await page.getByLabel('费用上限').fill('1')
    await expect(page.getByRole('button', { name: '确认委托' })).toBeEnabled()
  } finally {
    await server.stop()
  }
})

test('报告选区可填入；追问保持原版；两版下载各自匹配摘要；含追问返工的委托可删除', async ({
  page,
}) => {
  const f = await researchFixture(page)
  try {
    await expect(
      page.getByRole('heading', { name: '验收完成' }),
    ).toBeVisible({ timeout: 10000 })
    const v1 = await (
      await page.request.get(f.server.address + '/api/private/research/' + f.id + '/report')
    ).json()
    await page.getByRole('button', { name: '阅读报告' }).click()
    const reader = page.getByRole('dialog', { name: '研究报告' })
    await expect(reader).toBeVisible()
    const selected = await page.evaluate(() => {
      const scope = document.querySelector('dialog.reader')
      const el = [...(scope?.querySelectorAll('p,li,td') ?? [])].find((node) =>
        (node.textContent ?? '').includes('研究结论'),
      )
      if (!el) return ''
      const range = document.createRange()
      range.selectNodeContents(el)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return selection?.toString().trim() ?? ''
    })
    expect(selected).toContain('研究结论')
    await reader.getByRole('button', { name: '填入页面选区' }).click()
    await expect(reader.getByLabel('选中内容')).toHaveValue(/研究结论/)

    const follow = reader.getByRole('region', { name: '报告追问与返工' })
    await follow.getByLabel('选中内容').fill('[SDK] sdk.ts:1 runAgentLoop')
    await follow.getByLabel('追问或修订要求').fill('请解释 SDK 的职责')
    await follow.getByRole('button', { name: '追问此版本' }).click()
    await expect(reader.getByLabel('追问回答')).toContainText('这是绑定报告版本')
    const beforeRework = await (
      await page.request.get(f.server.address + '/api/private/research/' + f.id)
    ).json()
    expect(beforeRework.versions).toHaveLength(1)

    await follow.getByLabel('追问或修订要求').fill('补充工具调用说明')
    await follow.getByRole('button', { name: '要求返工' }).click()
    await expect(follow.getByRole('status')).toContainText('新建返工 Run')
    await reader.getByText('关闭报告').click()
    await expect(page.getByRole('button', { name: '报告 v2' })).toBeVisible({
      timeout: 10000,
    })
    const versions = await (
      await page.request.get(f.server.address + '/api/private/research/' + f.id)
    ).json()
    const v2 = versions.versions.find((item: { id: string }) => item.id !== v1.id)
    expect(v2).toBeTruthy()

    await page.getByRole('button', { name: '报告 v1' }).click()
    await page.getByRole('button', { name: '阅读报告' }).click()
    await expect(reader).toContainText('报告版本 ' + v1.id)
    let downloadPromise = page.waitForEvent('download')
    await reader.getByText('下载 Markdown').click()
    let download = await downloadPromise
    let bytes = readFileSync(await download.path())
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(v1.digest)
    expect(bytes.toString('utf8')).not.toContain('修订依据')
    expect(download.suggestedFilename()).toBe('aide-' + v1.id + '.md')
    expect(await download.failure()).toBeNull()
    const directV1 = await page.request.get(
      f.server.address +
        '/api/private/research/' +
        f.id +
        '/report/' +
        v1.id +
        '/download',
    )
    expect(directV1.status()).toBe(200)
    expect(
      createHash('sha256').update(await directV1.body()).digest('hex'),
    ).toBe(v1.digest)
    await reader.getByText('关闭报告').click()

    await page.getByRole('button', { name: '报告 v2' }).click()
    await page.getByRole('button', { name: '阅读报告' }).click()
    await expect(reader).toContainText('报告版本 ' + v2.id)
    downloadPromise = page.waitForEvent('download')
    await reader.getByText('下载 Markdown').click()
    download = await downloadPromise
    bytes = readFileSync(await download.path())
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(v2.digest)
    expect(bytes.toString('utf8')).toContain('修订依据')
    expect(download.suggestedFilename()).toBe('aide-' + v2.id + '.md')
    expect(await download.failure()).toBeNull()
    await reader.getByText('关闭报告').click()

    await page.getByRole('button', { name: '删除委托' }).click()
    const dialog = page.getByRole('dialog', { name: '删除委托确认' })
    await expect(dialog).toContainText('报告追问')
    await expect(dialog).toContainText('返工请求')
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect
      .poll(async () => {
        const list = await (
          await page.request.get(f.server.address + '/api/private/delegations')
        ).json()
        return list.length
      })
      .toBe(0)
  } finally {
    await f.stop()
  }
})

test('快速重复点击追问与另建委托只调用一次模型并只创建一个草稿', async ({
  page,
}) => {
  const f = await researchFixture(page, { budget: '4' })
  try {
    await expect(
      page.getByRole('heading', { name: '验收完成' }),
    ).toBeVisible({ timeout: 10000 })
    await page.getByRole('button', { name: '阅读报告' }).click()
    const reader = page.getByRole('dialog', { name: '研究报告' })
    const follow = reader.getByRole('region', { name: '报告追问与返工' })
    await follow.getByLabel('选中内容').fill('[SDK] sdk.ts:1 runAgentLoop')
    await follow.getByLabel('追问或修订要求').fill('请解释 SDK 的职责')
    let releaseAsk!: () => void
    const askGate = new Promise<void>((resolve) => {
      releaseAsk = resolve
    })
    f.mock.gateFor = (raw) =>
      raw.includes('只回答用户问题') ? askGate : Promise.resolve()
    const askButton = follow.getByRole('button', { name: '追问此版本' })
    await askButton.evaluate((button: HTMLButtonElement) => {
      button.click()
      button.click()
    })
    await expect
      .poll(
        () =>
          f.mock.requests.filter((raw) =>
            raw.includes('只回答用户问题'),
          ).length,
      )
      .toBe(1)
    releaseAsk()
    await expect(reader.getByLabel('追问回答')).toContainText(
      '这是绑定报告版本',
    )
    expect(
      f.mock.requests.filter((raw) => raw.includes('只回答用户问题')).length,
    ).toBe(1)

    await follow.getByLabel('追问或修订要求').fill('另建一个跟踪委托')
    await follow.getByLabel('修订目标').selectOption('new')
    const reworkButton = follow.getByRole('button', { name: '要求返工' })
    await expect(reworkButton).toBeEnabled()
    await reworkButton.evaluate((button: HTMLButtonElement) => {
      button.click()
      button.click()
    })
    await expect(follow.getByRole('status')).toContainText(
      '已另建依赖此版本的委托草稿',
    )
    await expect
      .poll(async () => {
        const list = await (
          await page.request.get(f.server.address + '/api/private/delegations')
        ).json()
        return list.filter((item: { state: string }) => item.state === 'Draft')
          .length
      })
      .toBe(1)
  } finally {
    await f.stop()
  }
})

test('暂停待确认时不显示只停未来；刷新恢复完成后周期计划可只停未来', async ({
  page,
  context,
}) => {
  const f = await researchFixture(page, { budget: '2', gate: true })
  try {
    await expect
      .poll(async () => {
        const status = await (
          await page.request.get(
            f.server.address + '/api/private/research/' + f.id,
          )
        ).json()
        return `${status.state}:${status.calls}`
      })
      .toBe('running:1')
    await page.getByRole('button', { name: '暂停', exact: true }).click()
    await expect(page.getByText('正在暂停').first()).toBeVisible()
    await expect(
      page.getByRole('button', { name: '只停未来' }),
    ).toHaveCount(0)
    f.mock.gate = Promise.resolve()
    f.release()
    await expect
      .poll(async () => {
        const status = await (
          await page.request.get(
            f.server.address + '/api/private/research/' + f.id,
          )
        ).json()
        return status.state
      })
      .toBe('paused')
    await page.close()
    const next = await context.newPage()
    await next.goto(f.server.address + '/#delegations')
    await expect(next.getByText('已暂停').first()).toBeVisible()
    await next.getByRole('button', { name: '恢复', exact: true }).click()
    await expect(
      next.getByRole('heading', { name: '验收完成' }),
    ).toBeVisible({ timeout: 10000 })
    const saved = await next.request.put(
      f.server.address + '/api/private/schedules/' + f.id,
      {
        headers: { origin: f.server.address },
        data: {
          plan: {
            purpose: 'research',
            kind: 'fixed_interval',
            timezone: 'Asia/Shanghai',
            at: null,
            everyMs: 3600000,
            timeOfDay: null,
            weekdays: null,
            expiresAt: null,
            firstBehavior: 'baseline',
          },
        },
      },
    )
    expect(saved.status()).toBe(204)
    await next.reload()
    await expect(next.getByText('约定已生效').first()).toBeVisible()
    await expect(
      next.getByRole('button', { name: '只停未来' }),
    ).toBeVisible()
    await next.getByRole('button', { name: '只停未来' }).click()
    await expect(
      next.getByText('约定已生效 · 仅未来已停止').first(),
    ).toBeVisible({ timeout: 5000 })
    const list = await (
      await next.request.get(f.server.address + '/api/private/delegations')
    ).json()
    expect(list[0].futureStopped).toBe(true)
    expect(list[0].schedule.status).toBe('future_stopped')
  } finally {
    await f.stop()
  }
})
