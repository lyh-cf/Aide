import {createHash} from 'node:crypto'
import {readdirSync, readFileSync} from 'node:fs'
import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('研究在网页关闭后沿导入路径找到 SDK，重新打开看到草稿', async ({
  page,
  context,
}) => {
  const mock = await scriptedServer()
  mock.answer='研究草稿，应用调用 SDK，SDK 负责执行。\n[应用] main.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  let release!: () => void
  mock.gate = new Promise((resolve) => {
    release = resolve
  })
  const root = mkdtempSync(join(tmpdir(), 'aide-sample-'))
  const server = await start('0', {
    AIDE_MODEL_BASE: mock.base,
    AIDE_CALL_MAX_USD: '0.20',
    AIDE_SOURCE_ROOT: root,
  })
  try {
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
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
    await page.getByText('发送', { exact: true }).click()
    await page.getByLabel('项目与版本').fill('sample@1')
    await page.getByLabel('费用上限').fill('1')
    await page.getByText('确认委托').click()
    await page.getByLabel('资料来源').selectOption('directory')
    await page.getByLabel('主机子目录').fill('sample')
    await page.getByLabel('允许外部模型处理').check()
    await page.getByText('授予只读访问').click()
    await expect(page.getByText('sample', { exact: true })).toBeVisible()
    expect(mock.requests).toHaveLength(0)
    for (let attempt = 0; attempt < 5; attempt++) {
      const start = page.getByText('资料已备齐，开始研究')
      if (await start.isVisible().catch(() => false))
        await start.click({ timeout: 2000 }).catch(() => {})
      if (await page.getByText('已提交研究').isVisible().catch(() => false))
        break
      await page.waitForTimeout(200)
    }
    await expect(page.getByText('已提交研究')).toBeVisible({ timeout: 5000 })
    await expect(page.getByText('正在研究')).toBeVisible()
    await expect(page.getByText('历史消息')).toBeVisible({ timeout: 5000 })
    await page.close()
    release()
    await expect.poll(() => mock.requests.length, { timeout: 8000 }).toBe(4)
    const next = await context.newPage()
    await next.setViewportSize({ width: 390, height: 844 })
    await next.emulateMedia({ colorScheme: 'dark' })
    await next.goto(server.address + '/#delegations')
    await expect(next.getByText(/研究草稿，应用调用 SDK/)).toBeVisible()
    await expect(next.getByText(/sdk.ts L1/)).toBeVisible()
    await expect(next.getByText('已读取 3 个源码片段')).toBeVisible()
    const acceptance=next.getByRole('region',{name:'验收结果'})
    await expect(acceptance).toBeVisible()
    await expect(acceptance).toContainText('验收完成')
    for(const label of ['可读性 · 通过','范围 · 通过','引用存在性 · 通过','语义支撑 · 需人工核对']){
      await expect(acceptance).toContainText(label)
    }
    await expect(acceptance).toContainText('人工抽查')
    await expect(acceptance).toContainText('验收时间')
    await expect(next.getByRole('status').filter({hasText:'研究报告验收完成'})).toBeVisible()
    await next.getByText('执行记录').click()
    await expect(next.getByText(/模型请求 4 次/)).toBeVisible()
    await expect(next.getByText(/估算上界 0.80 美元/)).toBeVisible()
    await expect(next.getByText(/实际费用：未知/)).toBeVisible()
    await expect(next.getByText(/执行尝试 · /)).toBeVisible()
    await next.getByText('查看草稿').click()
    await expect(next.locator(':focus')).toContainText('研究草稿')
    await next.getByRole('button',{name:'阅读报告'}).click({timeout:1500})
    const reader=next.getByRole('dialog',{name:'研究报告'})
    await expect(reader.getByRole('navigation',{name:'目录'})).toBeVisible()
    for(const name of ['用户陈述','来源事实','模型判断']){
      await expect(reader.getByRole('heading',{name})).toBeVisible()
    }
    await expect(reader.getByRole('table').filter({hasText:'项目与版本'})).toContainText('sample@1')
    await expect(reader.locator('pre code').first()).toBeVisible()
    const href=await reader.getByText('下载 Markdown').getAttribute('href')
    if(!href)throw Error('缺少报告下载地址')
    const downloadHref=href
    const downloadUrl=server.address+downloadHref
    const pending=next.waitForEvent('download')
    await reader.getByText('下载 Markdown').click()
    const download=await pending
    const markdown=readFileSync(await download.path(),'utf8')
    expect(markdown).toContain('## 来源事实')
    expect(markdown).toContain('调用 executeTool')
    await expect(reader.getByText(createHash('sha256').update(markdown).digest('hex'))).toBeVisible()
    await reader.getByRole('navigation').getByText('模型判断').click()
    await expect(reader.getByRole('heading',{name:'模型判断'})).toBeFocused()
    await reader.getByRole('button',{name:/应用 · main.ts:2 · runAgentLoop/}).click({timeout:1500})
    await expect(reader.getByLabel('引用原文')).toContainText('2 runAgentLoop()')
    const source=next.waitForResponse(r=>r.url().includes('/evidence/'))
    await reader.getByRole('button',{name:/SDK · sdk.ts:1 · runAgentLoop/}).click()
    const url=(await source).url()
    await expect(reader.getByLabel('引用原文')).toContainText('1 export function runAgentLoop(){ executeTool() }')
    await reader.getByText('关闭报告').click()
    const reportUrl=server.address+downloadHref.replace(/\/[^/]+\/download$/,'')
    const report=await (await next.request.get(reportUrl)).json()
    const reportFile=join(server.dir,'reports',report.id+'.md')
    const original=readFileSync(reportFile,'utf8')
    const altered=original+'\n篡改\n'
    writeFileSync(reportFile,altered)
    await next.getByRole('button',{name:'阅读报告'}).click({timeout:1500})
    await expect(next.getByRole('alert')).toContainText('报告不可用')
    await expect(acceptance).toContainText('部分结果')
    expect(readFileSync(reportFile,'utf8')).toBe(altered)
    expect((await next.request.get(downloadUrl)).status()).toBe(404)
    writeFileSync(reportFile,original)
    await next.getByRole('button',{name:'阅读报告'}).click({timeout:1500})
    await expect(reader).toBeVisible()
    await expect(acceptance).toContainText('验收完成')
    await reader.getByText('关闭报告').click()
    await next.getByText('撤销授权').click()
    await expect(next.getByText('资料授权已变化')).toBeVisible()
    expect((await next.request.get(url)).status()).toBe(404)
    expect((await next.request.get(downloadUrl)).status()).toBe(404)
  } finally {
    release()
    await server.stop()
    mock.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('暂停先显示正在暂停，关闭网页重连后可恢复且预算不重置，随后可取消删除', async ({page,context}) => {
  const mock=await scriptedServer()
  mock.answer='研究草稿：应用调用 SDK，SDK 负责执行。\n[应用] main.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  let release!:()=>void
  mock.gate=new Promise(resolve=>{release=resolve})
  const root=mkdtempSync(join(tmpdir(),'aide-control-'))
  const server=await start('0',{AIDE_MODEL_BASE:mock.base,AIDE_CALL_MAX_USD:'0.20',AIDE_SOURCE_ROOT:root})
  try{
    const repo=join(root,'sample')
    mkdirSync(repo)
    writeFileSync(join(repo,'package-lock.json'),'{"version":"1.0.0","entry":"ENTRY=main.ts"}')
    writeFileSync(join(repo,'main.ts'),'import {runAgentLoop} from "./sdk" // ENTRY=sdk.ts\nrunAgentLoop()')
    writeFileSync(join(repo,'sdk.ts'),'export function runAgentLoop(){ executeTool() }')
    await setup(page,server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button',{name:'助手',exact:true}).click()
    await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
    await page.getByText('发送',{exact:true}).click()
    await page.getByLabel('项目与版本').fill('sample@1')
    await page.getByLabel('费用上限').fill('1')
    await page.getByText('确认委托').click()
    await page.getByLabel('资料来源').selectOption('directory')
    await page.getByLabel('主机子目录').fill('sample')
    await page.getByLabel('允许外部模型处理').check()
    await page.getByText('授予只读访问').click()
    await expect(page.getByText('sample',{exact:true})).toBeVisible()
    const startButton=page.getByText('资料已备齐，开始研究')
    const resumeDecision=page.getByRole('region',{name:'待决定'}).getByRole('button',{name:'补充资料后继续'})
    await expect.poll(async()=>await startButton.isVisible()||await resumeDecision.isVisible(),{timeout:3000}).toBe(true)
    if(await startButton.isVisible()) await startButton.click({timeout:1500}).catch(()=>resumeDecision.click())
    else await resumeDecision.click()
    await expect.poll(()=>mock.requests.length,{timeout:5000}).toBe(1)
    await page.getByRole('button',{name:'暂停',exact:true}).click()
    await expect(page.getByText('正在暂停').first()).toBeVisible()
    mock.gate=Promise.resolve()
    release()
    await expect(page.getByText('已暂停').first()).toBeVisible({timeout:5000})
    await page.close()
    const next=await context.newPage()
    await next.goto(server.address+'/#delegations')
    await expect(next.getByText('已暂停').first()).toBeVisible()
    await next.getByRole('button',{name:'恢复',exact:true}).click()
    await expect(next.getByRole('region',{name:'验收结果'})).toContainText('验收完成',{timeout:10000})
    await next.getByText('执行记录').click()
    await expect(next.getByText(/估算上界 1.00 美元/)).toBeVisible()
    expect(mock.requests.length).toBeGreaterThanOrEqual(1)
    await expect(next.getByText('持续观察来源')).toBeVisible()
    await next.getByRole('button',{name:'取消委托'}).click()
    await expect(next.getByText('已取消').first()).toBeVisible()
    await expect(next.getByText('持续观察来源')).toHaveCount(0)
    await next.getByRole('button',{name:'删除委托'}).click()
    const dialog=next.getByRole('dialog',{name:'删除委托确认'})
    await expect(dialog).toContainText('原件')
    await expect(dialog).toContainText('成果')
    await expect(dialog).toContainText('引用')
    await expect(dialog).toContainText('索引')
    await expect(dialog).toContainText('备份')
    await dialog.getByRole('button',{name:'确认删除'}).click()
    await expect(dialog).not.toBeVisible()
    await expect(next.getByRole('region',{name:'验收结果'})).not.toBeVisible()
    expect(readdirSync(join(server.dir,'sources'))).toEqual([])
    expect(readdirSync(join(server.dir,'reports'))).toEqual([])
  }finally{
    release()
    await server.stop()
    mock.close()
    rmSync(root,{recursive:true,force:true})
  }
})


test('整项研究缺资料时显示持久待办，补充授权后原 Run 重新排队并完成', async ({page}) => {
  const mock=await scriptedServer()
  mock.answer='研究草稿：应用调用 SDK，SDK 负责执行。\n[应用] main.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  const root=mkdtempSync(join(tmpdir(),'aide-decision-'))
  const server=await start('0',{AIDE_MODEL_BASE:mock.base,AIDE_CALL_MAX_USD:'0.20',AIDE_SOURCE_ROOT:root})
  try{
    const repo=join(root,'sample')
    mkdirSync(repo)
    writeFileSync(join(repo,'package-lock.json'),'{"version":"1.0.0","entry":"ENTRY=main.ts"}')
    writeFileSync(join(repo,'main.ts'),'import {runAgentLoop} from "./sdk" // ENTRY=sdk.ts\nrunAgentLoop()')
    writeFileSync(join(repo,'sdk.ts'),'export function runAgentLoop(){ executeTool() }')
    await setup(page,server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button',{name:'助手',exact:true}).click()
    await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
    await page.getByText('发送',{exact:true}).click()
    await page.getByLabel('项目与版本').fill('sample@1')
    await page.getByLabel('费用上限').fill('1')
    await page.getByText('确认委托').click()
    await page.getByRole('button',{name:'我的委托'}).click()
    const decision=page.getByRole('region',{name:'待决定'})
    await expect(decision).toBeVisible({timeout:4000})
    await expect(decision).toContainText('需要资料及模型处理授权')
    await expect(decision).toContainText(/所需/)
    await page.reload()
    await expect(decision).toBeVisible()
    await page.getByLabel('资料来源').selectOption('directory')
    await page.getByLabel('主机子目录').fill('sample')
    await page.getByLabel('允许外部模型处理').check()
    await page.getByText('授予只读访问').click()
    await expect(page.getByText('sample',{exact:true})).toBeVisible()
    await decision.getByRole('button',{name:'补充资料后继续'}).click()
    await expect(page.getByRole('region',{name:'验收结果'})).toContainText('验收完成',{timeout:10000})
    await expect(decision).toHaveCount(0)
    expect(mock.requests).toHaveLength(4)
  }finally{
    await server.stop()
    mock.close()
    rmSync(root,{recursive:true,force:true})
  }
})

test('报告选区追问不创建版本，返工成功后两版可分别打开并独立核验', async ({page}) => {
  const mock=await scriptedServer((results,raw)=>{
    if(raw.includes('只回答用户问题'))return undefined
    const path=['package-lock.json','alpha.ts','sdk.ts'][results.length]
    return path?{name:'read_source',args:{path,line:1}}:undefined
  })
  mock.answerFor=(raw)=>{
    if(raw.includes('只回答用户问题'))return '这是绑定 v1 选区的追问回答。'
    return '研究草稿：应用调用 SDK，SDK 负责执行。\n[应用] alpha.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  }
  const root=mkdtempSync(join(tmpdir(),'aide-rework-web-'))
  const server=await start('0',{AIDE_MODEL_BASE:mock.base,AIDE_CALL_MAX_USD:'0.20',AIDE_SOURCE_ROOT:root})
  try{
    const repo=join(root,'sample')
    mkdirSync(repo)
    writeFileSync(join(repo,'package-lock.json'),'{"version":"1.0.0","entry":"ENTRY=alpha.ts"}')
    writeFileSync(join(repo,'alpha.ts'),'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()')
    writeFileSync(join(repo,'sdk.ts'),'export function runAgentLoop(){ executeTool() }')
    await setup(page,server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button',{name:'助手',exact:true}).click()
    await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
    await page.getByText('发送',{exact:true}).click()
    await page.getByLabel('项目与版本').fill('sample@1')
    await page.getByLabel('费用上限').fill('2')
    await page.getByText('确认委托').click()
    await page.getByLabel('资料来源').selectOption('directory')
    await page.getByLabel('主机子目录').fill('sample')
    await page.getByLabel('允许外部模型处理').check()
    await page.getByText('授予只读访问').click()
    await expect(page.getByText('sample',{exact:true})).toBeVisible()
    const start=page.getByText('资料已备齐，开始研究')
    const decision=page.getByRole('region',{name:'待决定'}).getByRole('button',{name:'补充资料后继续'})
    await expect.poll(async()=>await start.isVisible()||await decision.isVisible(),{timeout:3000}).toBe(true)
    if(await start.isVisible())await start.click({timeout:1500}).catch(()=>decision.click())
    else await decision.click()
    await expect(page.getByRole('region',{name:'验收结果'})).toContainText('验收完成',{timeout:10000})
    await page.getByRole('button',{name:'阅读报告'}).click()
    const reader=page.getByRole('dialog',{name:'研究报告'})
    const follow=reader.getByRole('region',{name:'报告追问与返工'})
    await follow.getByLabel('选中内容').fill('[SDK] sdk.ts:1 runAgentLoop')
    await follow.getByLabel('追问或修订要求').fill('请补充这行工具调用的说明')
    await follow.getByRole('button',{name:'追问此版本'}).click()
    await expect(reader.getByLabel('追问回答')).toContainText('绑定 v1 选区')
    const delegations=await (await page.request.get(server.address+'/api/private/delegations')).json()
    const id=delegations[0].id
    const before=await (await page.request.get(server.address+'/api/private/research/'+id)).json()
    expect(before.versions).toHaveLength(1)
    await follow.getByLabel('选中内容').fill('[SDK] sdk.ts:1 runAgentLoop')
    await follow.getByLabel('追问或修订要求').fill('补充工具调用说明')
    await follow.getByRole('button',{name:'要求返工'}).click()
    await expect(follow.getByRole('status')).toContainText('新建返工 Run')
    await reader.getByText('关闭报告').click()
    await expect(page.getByRole('button',{name:'报告 v2'})).toBeVisible({timeout:10000})
    // 版本选择：最新一版写「· 最新」且默认选中，没有单独的「最新」按钮；选中状态用 aria-pressed，不用主按钮的样式
    const versions=page.getByRole('group',{name:'报告版本'})
    await expect(versions.getByRole('button')).toHaveText(['报告 v1','报告 v2 · 最新'])
    // 报告影响追踪默认追踪最新一版，下拉写法与版本按钮一致
    await page.getByText(/报告影响追踪/).first().click()
    const trackVersion=page.getByLabel('追踪报告版本').first()
    await expect(trackVersion.locator('option')).toHaveText(['报告 v2 · 最新','报告 v1'])
    expect(await trackVersion.evaluate((el)=>(el as HTMLSelectElement).selectedOptions[0]!.textContent)).toBe('报告 v2 · 最新')
    await expect(versions.getByRole('button',{name:'报告 v2'})).toHaveAttribute('aria-pressed','true')
    await expect(versions.getByRole('button',{name:'报告 v1'})).toHaveAttribute('aria-pressed','false')
    const primary=await page.getByRole('button',{name:'阅读报告'}).evaluate((el)=>getComputedStyle(el).backgroundColor)
    expect(await versions.getByRole('button',{name:'报告 v2'}).evaluate((el)=>getComputedStyle(el).backgroundColor)).not.toBe(primary)
    await page.getByRole('button',{name:'报告 v1'}).click()
    await expect(versions.getByRole('button',{name:'报告 v1'})).toHaveAttribute('aria-pressed','true')
    await page.getByRole('button',{name:'阅读报告'}).click()
    await expect(reader).toContainText('报告版本')
    await expect(reader.getByText(/Alpha|alpha\.ts/).first()).toBeVisible()
    await reader.getByText('关闭报告').click()
    await page.getByRole('button',{name:'报告 v2'}).click()
    await page.getByRole('button',{name:'阅读报告'}).click()
    await expect(reader).toContainText('修订依据')
    await expect(reader).toContainText('补充工具调用说明')
    const after=await (await page.request.get(server.address+'/api/private/research/'+id)).json()
    expect(after.versions).toHaveLength(2)
    expect(after.versions[0].id).not.toBe(after.versions[1].id)
    await reader.getByText('关闭报告').click()
    await page.getByLabel('启用历史提问').check()
    const reportV1=page.getByRole('combobox',{name:'引用对象'}).locator('option').filter({hasText:'报告 v1'})
    await expect(reportV1).toHaveCount(1)
    await page.getByRole('combobox',{name:'引用对象'}).selectOption(await reportV1.getAttribute('value') as string)
    await page.getByLabel('时间范围').selectOption('compare')
    await page.getByLabel('输入消息').fill('报告结论当时和现在有什么变化？')
    await page.getByRole('button',{name:'发送',exact:true}).click()
    const history=page.getByRole('article').filter({hasText:'当时报告 v1'})
    await expect(history).toContainText('补充工具调用说明')
    await history.getByRole('button',{name:'打开报告 v1'}).click()
    await expect(reader).toContainText('报告版本 '+before.versions[0].id)
    await expect(reader).not.toContainText('修订依据')
  }finally{
    await server.stop()
    mock.close()
    rmSync(root,{recursive:true,force:true})
  }
})
