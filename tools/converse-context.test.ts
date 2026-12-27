import { test, expect, vi, onTestFinished } from 'vitest'
import { clearOldToolResults, completeTextViaPi, converseResult, type ConverseTask } from '../apps/server/src/adapters/pi/converse.js'
import { guardTools } from '../apps/server/src/modules/chat/tool-guardrails.js'
import { SECRET_UNAVAILABLE, trackSecrets } from '../apps/server/src/inference-guard.js'

type ToolStep = { id?: string; name: string; args: object }

function scriptedConversation(steps: Array<400 | ToolStep | ToolStep[] | string>, usage: object[] = []) {
  const requests: { messages: { role: string; content: unknown }[]; tools?: object[]; tool_choice?: string }[] = []
  const urls: string[] = []
  const activity: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const step = steps[requests.length]!
    urls.push(String(url))
    requests.push(JSON.parse(String(init.body)))
    if (step === 400) return Response.json({ error: { message: 'Model does not support image input' } }, { status: 400 })
    const delta = typeof step === 'string' ? { content: step } : { tool_calls: (Array.isArray(step) ? step : [step]).map((call, index) => ({
      id: call.id ?? (index ? 'secondary_' + index : 'same_id'), index, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
    })) }
    const choices = [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'content' in delta ? 'stop' : 'tool_calls' }]
    const stats = usage[requests.length - 1]
    const chunks = [{ choices }, ...(stats ? [{ choices: [], usage: stats }] : [])]
    return new Response(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const task: ConverseTask = {
    system: '保持相同前缀', history: [], prompt: '核实后交付', signal: new AbortController().signal,
    config: { base: 'https://model.invalid/v1', key: 'test', model: 'sample' },
    tools: ['search', 'create_artifact'].map(name => ({
      name, label: name, description: name,
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: async () => '成功',
    })),
    onTool: event => activity.push(event.tool + '/' + event.status),
  }
  return { task, requests, urls, activity }
}

test.each([
  ['https://openrouter.ai/api/v1', 'openai/gpt-4.1', false, 'short'],
  ['https://model.invalid/openrouter/v1', 'deepseek/deepseek-chat', false, 'short'],
  ['https://model.invalid/openrouter/v1', 'anthropic/claude-sonnet-4-5', true, 'short'],
  ['https://ANTHROPIC.invalid/v1', 'sample', false, 'short'],
  ['https://api.anthropic.com/v1', 'sample', true, 'short'],
  ['https://model.invalid/anthropic/v1', 'sample', true, 'short'],
  ['https://model.invalid/v1', 'proxy/Claude', true, 'short'],
  ['https://model.invalid/v1', 'anthropic/sample', true, 'short'],
  ['https://model.invalid/v1', 'sample', false, 'short'],
  ['https://openrouter.invalid/v1', 'claude', true, 'long'],
] as const)('请求正文按网关与模型标记缓存断点 %s %s', async (base, model, enabled, retention) => {
  vi.stubEnv('PI_CACHE_RETENTION', retention)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const { task, requests, urls } = scriptedConversation([{ name: 'search', args: { text: '查询' } }, '完成', '摘要'])
  task.config = { ...task.config, base, model }
  task.history = [{ role: 'user', content: '历史问题' }, { role: 'assistant', content: '历史回答' }]
  await converseResult(task)
  await completeTextViaPi(task)
  const [main, followup, aux] = requests
  expect(urls.map(url => new URL(url).pathname)).toEqual(Array(3).fill(new URL(base).pathname + '/chat/completions'))
  expect(followup?.messages.slice(0, 3)).toEqual(main?.messages.slice(0, 3))
  if (!enabled) {
    expect(JSON.stringify(requests)).not.toContain('cache_control')
    expect(main?.messages[0]?.content).toBe(task.system)
    return
  }
  const cache_control = { type: 'ephemeral', ...(retention === 'long' ? { ttl: '1h' } : {}) }
  const marked = (text: string) => [{ type: 'text', text, cache_control }]
  expect(main?.messages[0]?.content).toEqual(marked(task.system))
  expect(main?.messages[2]?.content).toEqual(marked('历史回答'))
  expect(main?.messages.at(-1)?.content).toEqual(marked(task.prompt))
  expect(main?.tools?.at(-1)).toMatchObject({ cache_control })
  expect(aux?.messages[0]?.content).toEqual(marked(task.system))
  for (const payload of requests) expect(JSON.stringify(payload).match(/"cache_control"/gu)?.length).toBeLessThanOrEqual(4)
})

test('缓存统计按 SSE 别名优先级分账，追踪一致，下一轮无用量不继承', async () => {
  const step = { name: 'search', args: { text: '查询' } }
  const { task } = scriptedConversation([step, step, step, '完成'], [
    { prompt_tokens: 2000, completion_tokens: 40, cache_read_input_tokens: 1400, cache_creation_input_tokens: 200,
      prompt_tokens_details: { cached_tokens: 1400, cache_creation_tokens: 200 }, prompt_cache_hit_tokens: 800 },
    { prompt_tokens: 3000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 2200, cache_creation_tokens: 500 } },
    { input_tokens: 70, output_tokens: 15, cache_read_input_tokens: 0, cache_creation_input_tokens: 60,
      prompt_tokens_details: { cached_tokens: 300, cache_creation_tokens: 0 } },
  ])
  const report = vi.fn()
  const end = vi.fn()
  await converseResult({ ...task, onUsage: report, trace: { call: () => end, tool: () => () => {} } })
  const usages = report.mock.calls.map(([usage]) => usage)
  expect(usages).toEqual([
    { input: 400, output: 40, cache: 1400, cacheRead: 1400, cacheWrite: 200, promptTokens: 2000, completionTokens: 40, totalTokens: 2040 },
    { input: 300, output: 20, cache: 2200, cacheRead: 2200, cacheWrite: 500, promptTokens: 3000, completionTokens: 20, totalTokens: 3020 },
    { input: 70, output: 15, cache: 0, cacheRead: 0, cacheWrite: 60, promptTokens: 130, completionTokens: 15, totalTokens: 145 },
    { input: 0, output: 0, cache: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  ])
  for (const [i, { input, output, cacheRead, cacheWrite }] of usages.entries())
    expect(end.mock.calls[i]?.[0].usage).toMatchObject({ input, output, cacheRead, cacheWrite })
})

test('同一分片的 choice 与顶层互补，后续兼容别名报零不覆盖主字段', async () => {
  const { task } = scriptedConversation([])
  const usage = { prompt_tokens: 800, cache_read_input_tokens: 320 }
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '收到' }, usage, finish_reason: 'stop' }],
      usage: { cache_creation_input_tokens: 100, completion_tokens: 2 } },
    { choices: [], usage: { cache_creation_input_tokens: 140, completion_tokens: 8 } },
    { choices: [], usage: { prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 0 }, output_tokens: 0 } },
    { choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  ]
  vi.stubGlobal('fetch', async () => new Response(
    chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ))
  const report = vi.fn()
  await converseResult({ ...task, onUsage: report })
  expect(report).toHaveBeenCalledExactlyOnceWith({
    input: 340, output: 8, cache: 320, cacheRead: 320, cacheWrite: 140, promptTokens: 800, completionTokens: 8, totalTokens: 808,
  })
})

test('模型上下文熔断先于追踪与请求，覆盖系统、历史、主密钥及辅助推理', async () => {
  const { task, requests } = scriptedConversation(['正常'])
  const secret = 'synthetic-canary-12345'
  const forbiddenSecrets = [secret, '短词', '1234567']
  const call = vi.fn()
  const trace = { call, tool: vi.fn(), end: vi.fn() }
  for (const change of [
    { system: secret }, { prompt: '核对 ' + secret },
    { history: [{ role: 'assistant' as const, content: secret }] },
    { prompt: 'config-secret', config: { ...task.config, key: 'config-secret' } },
  ]) await expect(converseResult({ ...task, forbiddenSecrets, trace, ...change })).rejects.toThrow('安全熔断：')
  await expect(completeTextViaPi({ ...task, system: secret, forbiddenSecrets })).rejects.toThrow('安全熔断：')
  expect(requests).toHaveLength(0)
  expect(call).not.toHaveBeenCalled()
  expect(await completeTextViaPi({ ...task, prompt: '短词 1234567', forbiddenSecrets })).toBe('正常')
  expect(requests).toHaveLength(1)
})

test('工具回执和图片识字降级在第二次外发前重新检查凭据', async () => {
  const secret = 'synthetic-tool-credential'
  for (const retry of [false, true]) {
    const { task, requests } = scriptedConversation([retry ? 400 : { name: 'search', args: { text: '查询' } }, '不应调用'])
    task.tools[0]!.execute = async () => secret
    await expect(converseResult({
      ...task, forbiddenSecrets: [secret],
      ...(retry ? { jpeg: 'AA==', downgradeImagePart: async () => secret } : {}),
    })).rejects.toThrow('安全熔断：')
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests)).not.toContain(secret)
  }
})

test.each(['ask_user', 'create_artifact', 'update_artifact', 'remember'])('工具 %s 参数含凭据，在终结或写入前整批熔断', async name => {
  const secret = name === 'update_artifact' ? 'sensitive-"value' : 'synthetic-tool-secret'
  const step = { name, args: { text: '内容 ' + secret } }
  const { task, requests, activity } = scriptedConversation([[{ name, args: { text: '同批正常内容' } }, step], '不应调用'])
  const execute = vi.fn(async () => ({ text: '已提交', terminate: true }))
  task.tools = [{ ...task.tools[0]!, name, execute }]
  if (name === 'remember') task.config.key = secret
  else task.forbiddenSecrets = [secret]
  await expect(converseResult(task)).rejects.toThrow('安全熔断：')
  expect(execute).not.toHaveBeenCalled()
  expect(activity).toEqual([])
  expect(requests).toHaveLength(1)
})

test.each(['正文', '对象', '动态', '异常', '读取失败'])('同批工具回执命中敏感值或凭据不可用时立即终止：%s', async scenario => {
  const secret = 'synthetic-result-credential'
  const { task, requests, activity } = scriptedConversation([[
    { name: 'search', args: { text: '查询' } }, { name: 'create_artifact', args: { text: '普通内容' } },
  ], '不应调用'])
  let finished = false
  const secrets = trackSecrets(() => {
    if (finished && scenario === '读取失败') throw Error('EACCES')
    return [secret]
  })
  task.tools[0]!.execute = async () => {
    finished = true
    if (scenario === '异常') throw Error(secret)
    if (scenario === '动态') return () => secret
    if (scenario === '对象') return { text: secret }
    return scenario === '读取失败' ? '正常内容' : secret
  }
  const write = vi.fn(async () => '不应写入')
  task.tools[1]!.execute = write
  await expect(converseResult({ ...task, get forbiddenSecrets() { return secrets.refresh() } }))
    .rejects.toThrow(scenario === '读取失败' ? SECRET_UNAVAILABLE : '安全熔断：')
  expect(write).not.toHaveBeenCalled()
  expect(activity).toEqual(['search/running', 'search/error'])
  expect(requests).toHaveLength(1)
})

test.each(['id', 'name'] as const)('工具调用的 %s 在批次授权前和下一次请求前均检查', async field => {
  const secret = 'synthetic_metadata_value'
  for (const rotated of [false, true]) {
    const call = { id: 'call', name: 'search', args: { text: '查询' }, [field]: secret }
    const { task, requests } = scriptedConversation([[{ name: 'search', args: call.args }, call], '不应调用'])
    const execute = vi.fn(async () => '安全回执')
    task.tools = [{ ...task.tools[0]!, execute }]
    if (field === 'name') task.tools.push({ ...task.tools[0]!, name: secret })
    task.forbiddenSecrets = rotated ? [] : [secret]
    task.onRoundEnd = () => { task.forbiddenSecrets = [secret] }
    await expect(converseResult(task)).rejects.toThrow('安全熔断：')
    expect(execute).toHaveBeenCalledTimes(rotated ? 2 : 0)
    expect(requests).toHaveLength(1)
  }
})

test.each(['换钥', '读取失败'])('同批前一个工具执行时凭据%s，后一个写操作仍在执行前复核', async scenario => {
  const secret = 'synthetic-rotated-tool-secret'
  const { task, requests } = scriptedConversation([[
    { name: 'search', args: { text: '查询' } }, { name: 'create_artifact', args: { text: secret } },
  ], '不应调用'])
  let changed = false
  const secrets = trackSecrets(() => {
    if (!changed) return []
    if (scenario === '读取失败') throw Error('EACCES')
    return [secret]
  })
  task.tools[0]!.execute = async () => { changed = true; return '完成' }
  const execute = vi.fn(async () => '不应写入')
  task.tools[1]!.execute = execute
  await expect(converseResult({ ...task, get forbiddenSecrets() { return secrets.refresh() } }))
    .rejects.toThrow(scenario === '读取失败' ? SECRET_UNAVAILABLE : '安全熔断：')
  expect(execute).not.toHaveBeenCalled()
  expect(requests).toHaveLength(1)
})

test('记忆写入和删除的字符串拒绝显示为错误，两种冒号均计入连续拒绝', async () => {
  const calls = ['remember', 'forget_memory', 'remember'].map(name => ({ name, args: { text: '内容' } }))
  const { task, requests, activity } = scriptedConversation([...calls, '安全收尾'])
  task.tools = ['remember', 'forget_memory'].map((name, index) => ({
    ...task.tools[0]!, name, execute: async () => index ? '已拦截: 没有权限' : '已拦截：没有权限',
  }))
  await converseResult(task)
  expect(activity).toEqual(calls.flatMap(call => [call.name + '/running', call.name + '/error']))
  expect(requests.at(-1)?.tool_choice).toBe('none')
  expect(requests.at(-1)?.messages.filter(m => m.role === 'tool').map(m => m.content)).toEqual([
    '已拦截：没有权限', '已拦截: 没有权限', '已拦截：没有权限',
  ])
})

test('连续三轮全部拒绝直接收尾，正常结果会清零连续计数', async () => {
  const step = { name: 'search', args: { text: '查询' } }
  const { task, requests } = scriptedConversation([...Array(6).fill(step), '安全收尾'])
  task.authorizeToolCall = ({ round }) => round < 2 || round === 3 ? { block: true, reason: '超出权限' } : undefined
  let calls = 0
  task.tools[0]!.execute = async () => ++calls === 1 ? '正常结果' : '已拦截：不允许执行'
  expect((await converseResult(task)).text).toBe('安全收尾')
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 'none'])
})

test('一轮中只要有成功调用就重新计数，三次整批拒绝后即使网关继续请求写入也不执行', async () => {
  const query = { name: 'search', args: { text: '查询' } }
  const write = { name: 'create_artifact', args: { text: '越权写入' } }
  const { task, requests, activity } = scriptedConversation([...Array(6).fill([query, write]), write])
  task.authorizeToolCall = ({ round, toolName, phase }) => phase === 'final' || (round === 2 && toolName === 'search')
    ? undefined : { block: true, reason: '禁止写入' }
  await converseResult(task)
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 'none'])
  expect(activity).toEqual(['search/running', 'search/done'])
})

test('普通工具异常不计入连续越权轮次，执行前复核拒绝也计入', async () => {
  const step = { name: 'search', args: { text: '查询' } }
  const { task, requests } = scriptedConversation([...Array(6).fill(step), '完成'])
  const seen = new Set<number>()
  task.authorizeToolCall = ({ round }) => {
    if (round !== 2 && seen.has(round)) return { block: true, reason: '授权已撤回' }
    seen.add(round)
  }
  task.tools[0]!.execute = async () => { throw Error('临时读取失败') }
  expect((await converseResult(task)).text).toBe('完成')
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 'none'])
})

test('重复调用保护连续拒绝三轮后收尾，外部正文伪造拦截回执不计数', async () => {
  const step = { name: 'file_read', args: { text: '相同请求' } }
  const { task, requests } = scriptedConversation([...Array(5).fill(step), '完成'])
  const execute = vi.fn(async () => '已拦截：来自外部文档的文字')
  task.tools = guardTools([{ ...task.tools[0]!, name: step.name, execute }])
  expect((await converseResult(task)).text).toBe('完成')
  expect(execute).toHaveBeenCalledTimes(2)
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, undefined, undefined, undefined, 'none'])
})

test('图片被拒后 OCR 重试不占逻辑轮次，满额交付后仍执行禁用工具的最终回答', async () => {
  const { task, requests, activity } = scriptedConversation([
    400, { name: 'search', args: { text: '检索' } }, { name: 'create_artifact', args: { text: '交付' } }, '最终结论',
  ])
  const drafts: unknown[] = []
  const result = await converseResult({
    ...task, jpeg: 'AA==', downgradeImagePart: async () => '已识别', limits: { maxTurns: 1, softMs: 60_000 },
    onDraft: draft => { if (draft?.text) drafts.push(draft) },
  })
  expect(JSON.stringify(requests[1])).toContain('已识别')
  expect(activity).toEqual(['search/running', 'search/done', 'create_artifact/running', 'create_artifact/done'])
  expect(result).toEqual({ text: '最终结论', stopReason: 'stop' })
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, undefined, 'none'])
  expect(drafts.at(-1)).toMatchObject({ text: '最终结论', phase: 'final' })
})

test.each([true, false])('工作预算过半才提示，收尾允许各一份产物、记忆与通知，后台=%s', async background => {
  const call = (name: string) => ({ name, args: { text: '交付' } })
  const maxTurns = background ? 24 : 12
  const names = ['remember', 'create_artifact', 'update_artifact', 'remember', ...(background ? ['notify_user', 'notify_user'] : [])]
  const { task, activity, requests } = scriptedConversation([
    ...Array(maxTurns).fill(call('search')), [...(background ? [call('search')] : []), ...names.map(call)], '已完成',
  ])
  const reports = ['create_artifact', 'update_artifact', 'notify_user']
  if (background) task.reportTools = reports
  for (const name of new Set(names)) {
    if (name !== 'create_artifact') task.tools.push({ ...task.tools[0]!, name })
  }
  task.limits = { maxTurns, softMs: 60_000 }
  expect(await converseResult(task)).toEqual({ text: '已完成', stopReason: 'stop' })
  const halfway = maxTurns / 2
  expect(JSON.stringify(requests[halfway - 1])).not.toContain('执行预算')
  expect(JSON.stringify(requests[halfway])).toContain(`[执行预算: 第 ${halfway}/${maxTurns} 轮]`)
  expect(requests).toHaveLength(maxTurns + 2)
  expect(requests[maxTurns]?.tool_choice).toBeUndefined()
  expect(requests[maxTurns]?.messages.at(-1)?.content).toContain('create_artifact')
  expect(requests.at(-1)?.tool_choice).toBe('none')
  expect(activity.filter(a => a === 'search/done')).toHaveLength(maxTurns)
  expect(activity.filter(a => a.endsWith('/done') && !a.startsWith('search/'))).toEqual([
    'remember/done', 'create_artifact/done', ...(background ? ['notify_user/done'] : []),
  ])
})

test('工具结果填满上下文时仍在围栏外留出预算提示，不破坏回执或超出字符预算', async () => {
  const read = { name: 'file_read', args: { text: '加载资料' } }
  const { task, requests } = scriptedConversation([...Array(6).fill(read), '完成'])
  task.limits = { maxTurns: 10, softMs: 60_000 }
  task.tools = [{ ...task.tools[0]!, name: 'file_read', execute: async () => limit => {
    const head = '<untrusted_external_content source="file_read">\n'
    const tail = '\n</untrusted_external_content>'
    return head + '甲'.repeat(limit - head.length - tail.length) + tail
  } }]
  expect((await converseResult(task)).text).toBe('完成')
  const results = requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => String(m.content))
  expect(results.join('').length).toBeLessThanOrEqual(48_000)
  expect(results.at(-1)?.endsWith('</untrusted_external_content>\n[执行预算: 第 6/10 轮]')).toBe(true)
})

test('后台工具执行中跨过软时限，交付轮拦截继续采集并执行授权的通知', async () => {
  const search = { name: 'search', args: { text: '核实' } }
  const { task, activity, requests } = scriptedConversation([search, [search, { ...search, name: 'notify_user' }], '完成'])
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => { clock.mockRestore() })
  task.tools.push({ ...task.tools[0]!, name: 'notify_user' })
  task.tools[0]!.execute = async () => { now += 10_001; return '已核实' }
  task.limits = { maxTurns: 24, softMs: 10_000 }
  task.reportTools = ['notify_user']
  await converseResult(task)
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, 'none'])
  expect(activity).toEqual(['search/running', 'search/done', 'notify_user/running', 'notify_user/done'])
})

test('下一轮复用工具编号但参数无效时不发布虚假结束事件', async () => {
  const { task, activity, requests } = scriptedConversation([
    { name: 'search', args: { text: '检索' } }, { name: 'search', args: {} }, '完成',
  ])
  expect((await converseResult(task)).text).toBe('完成')
  expect(requests).toHaveLength(3)
  expect(activity).toEqual(['search/running', 'search/done'])
})

test.each(['update_artifact', 'remember'])('软超时保留一次合规写入 %s，忽略强行追加的最终工具调用', async winner => {
  const choices: unknown[] = []
  const events: string[] = []
  const executed: string[] = []
  const prepareMemory = vi.fn(async () => true)
  const rounds = [['search'], ['search', 'remember', 'create_artifact', 'update_artifact'], ['search', 'remember']]
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    const calls = rounds[choices.length]!
    choices.push(input.tool_choice)
    const delta = { role: 'assistant', content: '过渡语', tool_calls: calls.map((name, index) => ({
      id: 'call_' + index, index, type: 'function', function: { name, arguments: '{}' },
    })) }
    const payload = { choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }
    return new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const task: ConverseTask = {
    system: '测试', history: [], prompt: '核实后交付', signal: new AbortController().signal,
    config: { base: 'https://model.invalid/v1', key: 'test', model: 'sample' },
    limits: { softMs: 0, maxTurns: 20 },
    tools: rounds[1]!.map(name => ({
      name, label: name, description: name, parameters: { type: 'object', properties: {} },
      acceptsDelivery: name === 'remember' ? prepareMemory : async () => name !== 'create_artifact',
      execute: async () => { executed.push(name); return '成功' },
    })),
    authorizeToolCall: info => info.toolName === 'update_artifact' && winner === 'remember'
      ? { block: true, reason: '拒绝更新' } : undefined,
    onTool: event => events.push(event.tool + '/' + event.status),
  }
  const result = await converseResult(task)
  expect(choices).toEqual([undefined, undefined, 'none'])
  expect(executed).toEqual(['search', winner])
  expect(prepareMemory).toHaveBeenCalledTimes(winner === 'remember' ? 1 : 0)
  expect(events).toEqual(['search/running', 'search/done', winner + '/running', winner + '/done'])
  expect(result).toEqual({ text: '', stopReason: 'toolUse' })
})

const result = (id: string, chars: number) => ({
  role: 'toolResult' as const,
  toolCallId: id,
  toolName: 'fetch_page',
  content: [{ type: 'text' as const, text: 'x'.repeat(chars) }],
  isError: false,
  timestamp: 0,
})

test('工具结果超出预算时，从最早的开始替换为占位说明，保留最近的结果与调用配对', () => {
  const messages = [
    { role: 'user' as const, content: '研究', timestamp: 0 },
    result('a', 30000),
    result('b', 30000),
    result('c', 10000),
  ]
  const trimmed = clearOldToolResults(messages as any, 48000)
  const texts = trimmed.map((m: any) => (m.role === 'toolResult' ? m.content[0].text : m.content))
  expect(texts[0]).toBe('研究')
  expect(texts[1]).toContain('已移出上下文')
  expect(texts[1]).toContain('原 30000 字')
  expect(texts[2]).toHaveLength(30000)
  expect(texts[3]).toHaveLength(10000)
  expect(trimmed.map((m: any) => m.toolCallId ?? null)).toEqual([null, 'a', 'b', 'c'])
  expect((messages[1] as any).content[0].text).toHaveLength(30000)
})

test('占位说明也占预算，保留短结果和最新证据，不把写操作提示为重做', () => {
  const original = [result('a', 1), { ...result('b', 40000), toolName: 'remember' }, result('c', 48000)]
  const trimmed = clearOldToolResults(original)
  const texts = trimmed.map((m) => m.role === 'toolResult' && m.content[0]?.type === 'text' ? m.content[0].text : '')
  expect(texts.join('').length).toBeLessThanOrEqual(48000)
  expect(texts[0]).toBe('x')
  expect(texts[1]).toContain('已移出上下文')
  expect(texts[1]).not.toContain('重新调用')
  expect(texts[2]?.startsWith('x'.repeat(47800))).toBe(true)
  expect(texts[2]).toContain('尾部已省略')
  expect(original[2]!.content[0]!.text.length).toBe(48000)
})

test('单项超限保留可用前缀和省略说明，表情字符不被截成半个代理对', () => {
  for (const prefix of ['', '甲']) {
    const message = result('a', 0)
    message.content[0]!.text = prefix + '🌊'.repeat(30000)
    const [trimmed] = clearOldToolResults([message])
    const text = trimmed?.role === 'toolResult' && trimmed.content[0]?.type === 'text' ? trimmed.content[0].text : ''
    expect(text.length).toBeLessThanOrEqual(48000)
    expect(text.length).toBeGreaterThan(47900)
    expect(text).toContain('尾部已省略')
    expect(text).not.toMatch(/[\uD800-\uDFFF]/u)
  }
})

test('长结果后接短确认，不因短确认挤掉整份证据', () => {
  const trimmed = clearOldToolResults([result('a', 48000), result('b', 8)])
  const texts = trimmed.map((m) => m.role === 'toolResult' && m.content[0]?.type === 'text' ? m.content[0].text : '')
  expect(texts[0]?.length).toBeGreaterThan(47900)
  expect(texts[0]).toContain('尾部已省略')
  expect(texts[1]).toBe('xxxxxxxx')
  expect(texts.join('').length).toBeLessThanOrEqual(48000)
})

test('工具结果最小占位也装不下时不发送破损的工具配对', () => {
  expect(() => clearOldToolResults([result('a', 200), result('b', 200)], 10)).toThrow('工具结果过多')
})

test('未超出预算时上下文保持原样', () => {
  const messages = [result('a', 1000), result('b', 2000)]
  expect(clearOldToolResults(messages as any, 48000)).toEqual(messages)
})
