import { expect, onTestFinished, test, vi } from 'vitest'
import { converseResult, type ConverseTask } from '../apps/server/src/adapters/pi/converse.js'
import { SECRET_TRIPWIRE } from '../apps/server/src/inference-guard.js'

const frame = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
const headers = { 'content-type': 'text/event-stream' }
const success = () => new Response(frame({ content: '完成' }, 'stop') + 'data: [DONE]\n\n', { headers })
const call = { tool_calls: [{ index: 0, id: 'first', type: 'function', function: { name: 'write', arguments: '{}' } }] }
const rejected = (status: number, after = '0', message = 'busy') =>
  Response.json({ error: { message } }, { status, headers: { 'retry-after': after } })

function fixture(...responses: (() => Response | Promise<Response>)[]) {
  const controller = new AbortController()
  const bodies: string[] = []
  const execute = vi.fn(async () => '已写入')
  const onText = vi.fn()
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    bodies.push(String(init?.body))
    return (responses.shift() ?? success)()
  })
  onTestFinished(() => { transport.mockRestore() })
  const task: ConverseTask = {
    system: '稳定系统', history: [{ role: 'user', content: '历史' }, { role: 'assistant', content: '原答' }],
    sessionId: 'sample-topic', prompt: '整理', signal: controller.signal, onText, onTool() {},
    config: { base: 'https://model.invalid/v1', key: 'test', model: 'claude' },
    tools: [{ name: 'write', label: '写', description: '写', parameters: { type: 'object', properties: {} }, execute }],
  }
  return { task, execute, bodies, controller, onText }
}

test.each([429, 502, 503, 529])('首个 HTTP %i 在原请求内恢复，前缀及缓存断点字节相同', async status => {
  const { task, bodies } = fixture(() => rejected(status))
  expect(await converseResult(task)).toMatchObject({ text: '完成' })
  expect(bodies).toHaveLength(2)
  expect(bodies[1]).toBe(bodies[0])
  expect(bodies[0]?.match(/"cache_control"/g)).toHaveLength(4)
})

test('第二次请求 503 只重发已含工具结果的请求', async () => {
  const { task, bodies, execute } = fixture(
    () => new Response(frame(call, 'tool_calls') + 'data: [DONE]\n\n', { headers }),
    () => rejected(503),
  )
  expect(await converseResult(task)).toMatchObject({ text: '完成' })
  expect(bodies).toHaveLength(3)
  expect(bodies[2]).toBe(bodies[1])
  expect(bodies[2]).toContain('已写入')
  expect(execute).toHaveBeenCalledOnce()
})

test.each(['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'fetch failed', 'terminated', 'premature close',
  'premature stream termination', 'socket cause', 'EOF'])(
  '模型首个增量前断开 %s 可恢复', async reason => {
    const { task, bodies } = fixture(() => {
      if (reason === 'EOF') return new Response(frame({ role: 'assistant', content: '' }), { headers })
      if (reason === 'terminated') return new Response(new ReadableStream({
        start(controller) { controller.error(Error(reason)) },
      }), { headers })
      if (reason === 'socket cause') throw Error('connection lost', { cause: Object.assign(Error('reset'), { code: 'ECONNRESET' }) })
      throw Error(reason)
    })
    expect(await converseResult(task)).toMatchObject({ text: '完成' })
    expect(bodies).toEqual([bodies[0], bodies[0]])
  },
)

test.each([{ content: '部分' }, { reasoning_content: '思考' }, call])('已有模型增量 %j 后断流不重放', async delta => {
  const { task, execute, bodies, onText } = fixture(() => new Response(frame(delta), { headers }))
  await expect(converseResult(task)).rejects.toThrow()
  expect(bodies).toHaveLength(1)
  expect(execute).not.toHaveBeenCalled()
  if ('content' in delta) expect(onText).toHaveBeenCalledExactlyOnceWith('部分')
})

test.each([400, 401, 403, 404, 422, 500])('HTTP %i 即使带网络错误字样也不重试', async status => {
  const { task, bodies } = fixture(() => rejected(status, '0', 'fetch failed'))
  await expect(converseResult(task)).rejects.toThrow()
  expect(bodies).toHaveLength(1)
})

test.each(['context_length_exceeded', 'budget exceeded', 'insufficient_quota', 'request aborted', SECRET_TRIPWIRE])(
  '即使返回 429 也不重发 %s', async message => {
    const { task, bodies } = fixture(() => rejected(429, '0', message))
    await expect(converseResult(task)).rejects.toThrow()
    expect(bodies).toHaveLength(1)
  },
)

test.each([
  { message: 'You exceeded your current quota, please check your plan.' },
  { message: 'Billing hard limit reached' },
  { message: 'busy', code: 'insufficient_quota' },
  { message: 'rate limited', type: 'insufficient_quota' },
  { message: 'busy', code: 'billing_hard_limit_reached' },
  { message: 'busy', code: 'context_length_exceeded' },
])('HTTP 429 的永久错误优先于状态码 %j', async error => {
  const { task, bodies } = fixture(() => Response.json({ error }, { status: 429, headers: { 'retry-after': '0' } }))
  await expect(converseResult(task)).rejects.toThrow()
  expect(bodies).toHaveLength(1)
})

test('网关把永久错误码放在顶层时不依赖 SDK 的错误摘要', async () => {
  const { task, bodies } = fixture(() => Response.json({ message: 'busy'.repeat(1500), code: 'insufficient_quota' },
    { status: 429, headers: { 'retry-after': '0' } }))
  await expect(converseResult(task)).rejects.toThrow()
  expect(bodies).toHaveLength(1)
})

test('普通限流仍然可以重试', async () => {
  const error = { code: 'rate_limit_exceeded', message: 'Too many requests' }
  const { task, bodies } = fixture(() => Response.json({ error }, { status: 429, headers: { 'retry-after': '0' } }))
  expect(await converseResult(task)).toMatchObject({ text: '完成' })
  expect(bodies).toHaveLength(2)
})

test.each(['CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'])(
  'fetch failed 的内层证书错误 %s 不重试', async code => {
    const { task, bodies } = fixture(() => {
      const tls = Object.assign(Error('handshake failed'), { code })
      throw new TypeError('fetch failed', { cause: Error('connection lost', { cause: tls }) })
    })
    await expect(converseResult(task)).rejects.toThrow()
    expect(bodies).toHaveLength(1)
  },
)

test('聚合连接错误中的永久证书原因优先于同一请求的瞬时网络错误', async () => {
  const { task, bodies } = fixture(() => {
    const cause = new AggregateError([{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, Error('ECONNRESET')])
    throw new TypeError('fetch failed', { cause })
  })
  await expect(converseResult(task)).rejects.toThrow()
  expect(bodies).toHaveLength(1)
})

test('过大的网关错误体读到上限就取消，保留限流以外的永久错误诊断', async () => {
  const cancel = vi.fn()
  const { task, bodies } = fixture(() => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Buffer.from('insufficient_quota ' + ' '.repeat(64 * 1024))) }, cancel,
  }), { status: 429, headers: { 'retry-after': '0' } }))
  await expect(converseResult(task)).rejects.toThrow()
  expect(cancel).toHaveBeenCalledOnce()
  expect(bodies).toHaveLength(1)
})

test.each(['首次响应', '重试响应', '主动停止'])('503 错误响应体停滞时按响应头起算期限并取消读取，%s', async mode => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const cancel = vi.fn()
  const stalled = () => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Buffer.from('{"error":')) }, cancel,
  }), { status: 503, headers: { 'retry-after': '0' } })
  const retry = mode === '重试响应'
  const { task, bodies, controller } = retry
    ? fixture(() => rejected(503), () => new Promise(resolve => setTimeout(() => resolve(stalled()), 3000)))
    : fixture(stalled)
  const settled = vi.fn()
  const done = converseResult(task).then(settled, settled)
  try {
    await vi.advanceTimersByTimeAsync(1)
    expect(bodies).toHaveLength(retry ? 2 : 1)
    if (mode === '主动停止') controller.abort()
    else {
      await vi.advanceTimersByTimeAsync(9_998)
      expect(settled).not.toHaveBeenCalled()
    }
    await vi.advanceTimersByTimeAsync(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(settled).toHaveBeenCalledOnce()
    expect(String(settled.mock.calls[0]![0])).toMatch(mode === '主动停止' ? /abort/i : /timeout/i)
    expect(bodies).toHaveLength(retry ? 2 : 1)
  } finally {
    controller.abort()
    vi.useRealTimers()
    await done
  }
})

test('连续失败最多重试两次，Retry-After 为零时不等待', async () => {
  const { task, bodies } = fixture(...Array.from({ length: 4 }, () => () => rejected(503)))
  await expect(converseResult(task)).rejects.toThrow(/503/)
  expect(bodies).toHaveLength(3)
})

test.each(['seconds', 'date'])('遵守 Retry-After %s 的等待时间', async format => {
  const after = format === 'date' ? new Date(Date.now() + 1500).toUTCString() : '1'
  const deadline = format === 'date' ? Date.parse(after) : Date.now() + 1000
  const { task } = fixture(() => rejected(429, after))
  expect(await converseResult(task)).toMatchObject({ text: '完成' })
  expect(Date.now()).toBeGreaterThanOrEqual(deadline - 5)
})

test('停止立即打断退避，不能再请求', async () => {
  const { task, bodies, controller } = fixture(() => rejected(429, '60'))
  const pending = converseResult(task)
  const done = expect(pending).rejects.toThrow(/abort/i)
  await vi.waitFor(() => expect(bodies).toHaveLength(1))
  controller.abort()
  await done
  expect(bodies).toHaveLength(1)
}, 1000)

test('重试尚未收到响应头时停止，不等网关结束', async () => {
  let release!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { release = resolve })
  const { task, bodies, controller } = fixture(() => rejected(502), () => delayed)
  const done = expect(converseResult(task)).rejects.toThrow(/abort/i)
  try {
    await vi.waitFor(() => expect(bodies).toHaveLength(2))
    controller.abort()
    await done
    expect(bodies).toHaveLength(2)
  } finally {
    release(success())
  }
}, 1000)

test('重试窗口计入首个增量前的等待，不能反复重置超时', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  let release!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { release = resolve })
  const { task, bodies } = fixture(() => rejected(503), () => delayed)
  try {
    const done = expect(converseResult(task)).rejects.toThrow(/timeout/i)
    await vi.advanceTimersByTimeAsync(1)
    expect(bodies).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(10_000)
    await done
    expect(bodies).toHaveLength(2)
  } finally {
    vi.useRealTimers()
    release(success())
  }
})

test('重试后视觉降级仍受同一超时限制，迟到的识字结果不能继续发送', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  let finish!: (value: string) => void
  const delayed = new Promise<string>(resolve => { finish = resolve })
  const { task, bodies } = fixture(() => rejected(503), () => rejected(400, '0', 'unsupported image content blocks'))
  const ocr = vi.fn(() => delayed)
  try {
    const done = expect(converseResult({ ...task, image: { data: 'aW1hZ2U=' }, downgradeImagePart: ocr }))
      .rejects.toThrow(/timeout/i)
    await vi.advanceTimersByTimeAsync(1)
    expect(ocr).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10_000)
    await done
    finish('迟到')
    await vi.advanceTimersByTimeAsync(1)
    expect(bodies).toHaveLength(2)
  } finally {
    vi.useRealTimers()
    finish('已结束')
  }
})

test('后台交付使用自己的尝试次数，前台适配器不追加请求', async () => {
  const { task, bodies } = fixture(() => rejected(503))
  await expect(converseResult({ ...task, reportTools: ['notify_user'] })).rejects.toThrow(/503/)
  expect(bodies).toHaveLength(1)
})

test('工具后的视觉降级和瞬时重发共用预算，每种载荷的原始字节不变', async () => {
  const { task, bodies, execute } = fixture(
    () => new Response(frame(call, 'tool_calls') + 'data: [DONE]\n\n', { headers }),
    () => rejected(503), () => rejected(422, '0', 'only accepts text'), () => rejected(502), () => rejected(529),
  )
  const ocr = vi.fn(async () => '合成识字')
  await expect(converseResult({ ...task, image: { data: 'aW1hZ2U=' }, downgradeImagePart: ocr })).rejects.toThrow(/529/)
  expect(execute).toHaveBeenCalledOnce()
  expect(ocr).toHaveBeenCalledOnce()
  expect(bodies).toHaveLength(5)
  expect(bodies[1]).toBe(bodies[2])
  expect(bodies[1]).toContain('image_url')
  expect(bodies[3]).toBe(bodies[4])
  expect(bodies[3]).toContain('合成识字')
  expect(bodies[3]).toContain('已写入')
  expect(bodies[3]).not.toContain('image_url')
})

test.each([400, 415, 422])('HTTP %i 明确拒绝图片时降级一次，仍可在文本请求首包前恢复', async status => {
  const { task, bodies } = fixture(() => rejected(status, '0', 'unsupported image content blocks'), () => rejected(503))
  const ocr = vi.fn(async () => '合成识字')
  expect(await converseResult({ ...task, image: { data: 'aW1hZ2U=' }, downgradeImagePart: ocr })).toMatchObject({ text: '完成' })
  expect(ocr).toHaveBeenCalledOnce()
  expect(bodies).toHaveLength(3)
  expect(bodies[1]).toBe(bodies[2])
  expect(bodies[2]).toContain('合成识字')
})

test.each([[404, 'unsupported image content blocks'], [400, 'image_url exceeds context length']] as const)(
  'HTTP %i 的模型和上下文错误不触发图片降级', async (status, detail) => {
    const { task, bodies } = fixture(() => rejected(status, '0', detail))
    const ocr = vi.fn(async () => '合成识字')
    await expect(converseResult({ ...task, image: { data: 'aW1hZ2U=' }, downgradeImagePart: ocr })).rejects.toThrow()
    expect(bodies).toHaveLength(1)
    expect(ocr).not.toHaveBeenCalled()
  },
)

test('重发前复查新生效的凭据熔断', async () => {
  const secret = 'sample-rotation-test'
  const { task, bodies } = fixture(() => {
    task.forbiddenSecrets = [secret]
    return rejected(503)
  })
  task.prompt = secret
  await expect(converseResult(task)).rejects.toThrow(SECRET_TRIPWIRE)
  expect(bodies).toHaveLength(1)
})
