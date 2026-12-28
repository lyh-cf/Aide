import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { SECRET_TRIPWIRE } from '../apps/server/src/inference-guard.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { beginArtifactAttempt } from '../apps/server/src/modules/chat/artifact-attempt.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { checkSandboxFiles, openSandboxRecovery, saveSandboxCompletion, submitSandboxCompletion, type SandboxCompletion } from '../apps/server/src/modules/chat/sandbox-settlement.js'
import { openSandboxTool } from '../apps/server/src/modules/chat/sandbox-tool.js'
import { turnUsage } from '../apps/server/src/modules/chat/turn-output.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'

const credential = 'synthetic-rotated-value'
type Output = SandboxCompletion['outputs'][number]

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-sandbox-settlement-'))
  const db = openDatabase(home)
  db.exec("UPDATE notification_preferences SET dndEnd=dndStart")
  const attachments = openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { attachments })
  const options = { home, attachments, artifacts }
  const model = openAccount(home, db).model
  const delegations = openDelegations(db)
  const chat = openChat(db, model, delegations, undefined, undefined, options)
  const rotate = (key: string) => writeFileSync(join(home, 'search.secret'), JSON.stringify({ key }))
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'test-token', allowedChatIds: ['owner'] },
  }))
  const sent: string[] = []
  const channels = openChannels(db, home, chat, {
    ...options,
    fetchImpl: async (_, init) => {
      const body = init?.body
      sent.push(body instanceof FormData ? String(body.get('caption')) : JSON.parse(String(body)).text)
      return Response.json({ ok: true, result: { message_id: 1 } })
    },
  })
  onTestFinished(async () => {
    await channels.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  async function output(content: string, name = 'result.md'): Promise<Output> {
    const source = join(home, 'source')
    writeFileSync(source, content)
    const file = (await attachments.saveFromPath(source, name))!
    return { attachmentId: file.id, title: file.name, artifactId: randomUUID(), created: file.createdByAttempt }
  }
  const result = (outputs: Output[], answer = '检查已完成', topic = 1): SandboxCompletion => ({
    turnId: randomUUID(), topic, outputs, jobId: randomUUID(), question: '后台任务完成', answer,
    failure: null, memoryDisabled: 0, totals: turnUsage().totals,
  })
  function stage(completion: SandboxCompletion) {
    saveSandboxCompletion(createChatRuntime(db, model, delegations, undefined, undefined, options), completion)
  }
  const pending = () => JSON.parse(db.prepare('SELECT payload FROM sandbox_completions').pluck().get() as string)
  const path = (file: Output) => join(home, 'attachments', file.attachmentId)
  async function recover() {
    await chat.recoverSandboxCompletions()
    await channels.waitForIdle()
  }
  return { db, artifacts, attachments, options, chat, model, delegations, sent, path, rotate, output, result, stage, pending, recover }
}

test.each(['前台', '委托', '取消', '登记失败'])('沙盒异步复查前保留共享原件并在结束后释放 %s', async mode => {
  const f = fixture()
  const runtime = createChatRuntime(f.db, f.model, f.delegations, undefined, undefined, f.options)
  const size = 512 * 1024 + 1
  const file = await f.output('x'.repeat(size))
  const other = beginArtifactAttempt(f.artifacts)
  other.reserveAttachment(file.attachmentId, true)
  const attempt = mode === '委托' ? beginArtifactAttempt(f.artifacts) : undefined
  const controller = new AbortController()
  const download = f.attachments.download
  vi.spyOn(f.attachments, 'download').mockImplementationOnce(async (...args) => {
    await Promise.resolve()
    if (mode !== '登记失败') other.discard()
    if (mode === '取消') controller.abort()
    return download(...args)
  })
  if (mode === '登记失败') vi.spyOn(f.artifacts, 'registerAttachment').mockReturnValueOnce(null)
  const tool = openSandboxTool(runtime, openResponder(runtime))({
    exec: async () => ({ ok: true, degraded: false, timedOut: false, exitCode: 0, stdout: '', stderr: '',
      outputs: [{ id: file.attachmentId, name: file.title, size, mime: 'text/markdown', url: '/file', createdByAttempt: false }] }),
    status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
  }, 1, undefined, { attempt })
  try {
    const pending = tool.execute({ language: 'sh', code: 'true' }, controller.signal)
    if (mode === '取消') await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    else if (mode === '登记失败') await expect(pending).rejects.toThrow(/产物/)
    else {
      await expect(pending).resolves.toMatchObject({ text: expect.stringContaining('artifact_id=') })
      attempt?.publish()
    }
  } finally {
    other.discard()
    attempt?.discard()
  }
  const published = mode === '前台' || mode === '委托'
  expect(f.artifacts.list()).toHaveLength(published ? 1 : 0)
  expect(existsSync(f.path(file))).toBe(published)
})

test('沙盒复查中止时附件摘要只读首块，后续普通下载仍可验证', async () => {
  const f = fixture()
  const runtime = createChatRuntime(f.db, f.model, f.delegations, undefined, undefined, f.options)
  const size = 2 * 1024 * 1024
  const file = await f.output('x'.repeat(size))
  const probe = await open(f.path(file), 'r')
  const prototype = Object.getPrototypeOf(probe) as FileHandle
  await probe.close()
  const controller = new AbortController()
  const originalRead = prototype.read
  let chunks = 0
  const read = vi.spyOn(prototype, 'read').mockImplementation(async function (this: FileHandle, ...args) {
    const result = await originalRead.apply(this, args)
    if (result.bytesRead > 0) {
      chunks++
      if (chunks === 1) controller.abort()
    }
    return result
  })
  try {
    await expect(checkSandboxFiles(runtime, [file], [], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(chunks).toBe(1)
  } finally {
    read.mockRestore()
  }
  const next = await f.attachments.download(file.attachmentId, { start: 0, end: 1 })
  expect((await next!.stream.toArray()).join('')).toBe('xx')
})

test.each(['正文', '文件名', '文件第二行', '大文件跨块', '派生摘要'])('沙盒恢复在发布前拦截%s中的新凭据', async source => {
  const f = fixture()
  const content = source === '派生摘要' ? '**synthetic-**rotated-value'
    : source === '大文件跨块' ? 'x'.repeat(512 * 1024 - 5) + credential
    : source === '文件第二行' ? '安全的摘要\n' + credential : '安全样本'
  const file = await f.output(content, source === '文件名' ? credential + '.md' : 'result.md')
  f.stage(f.result([file], source === '正文' ? credential : '完成'))
  f.rotate(credential)
  await f.recover()
  expect(f.sent).toEqual([expect.stringContaining(SECRET_TRIPWIRE)])
  expect(f.db.prepare('SELECT answer,artifacts FROM turns').all()).toEqual([{ answer: SECRET_TRIPWIRE, artifacts: '[]' }])
  expect(f.artifacts.list()).toEqual([])
  expect(existsSync(f.path(file))).toBe(false)
})

test.each([
  ['下载名', 'synthetic rotated value.md', '完成'],
  ['ASCII 下载名', 'synthetic-示例rotated-value.md', '完成'],
  ['加粗正文', 'result.md', 'synthetic-**rotated**-value'],
  ['链接正文', 'result.md', 'synthetic-[rotated](https://example.invalid)-value'],
])('沙盒发布前拦截仅在%s中还原的新凭据', async (_, name, answer) => {
  const f = fixture()
  const file = await f.output('安全样本', name)
  expect([file.title, answer].join('\n')).not.toContain(credential)
  f.stage(f.result([file], answer))
  f.rotate(credential)
  await f.recover()
  expect(f.sent).toEqual([expect.stringContaining(SECRET_TRIPWIRE)])
  expect(f.db.prepare('SELECT answer,artifacts FROM turns').all()).toEqual([{ answer: SECRET_TRIPWIRE, artifacts: '[]' }])
  expect(f.artifacts.list()).toEqual([])
  expect(existsSync(f.path(file))).toBe(false)
})

test('沙盒脱敏写入失败后换钥，同进程恢复仍只提交熔断提示', async () => {
  const f = fixture()
  const file = await f.output('安全样本')
  f.stage(f.result([file], credential))
  f.rotate(credential)
  f.db.exec("CREATE TEMP TRIGGER block_redaction BEFORE UPDATE ON sandbox_completions BEGIN SELECT RAISE(ABORT,'模拟脱敏写入失败'); END")
  await expect(f.recover()).rejects.toThrow('模拟脱敏写入失败')
  expect(f.pending().answer).toBe(credential)
  expect(f.sent).toEqual([])
  f.rotate('synthetic-next-value')
  f.db.exec('DROP TRIGGER block_redaction')
  await f.recover()
  await f.recover()
  expect(f.sent).toEqual([expect.stringContaining(SECRET_TRIPWIRE)])
  expect(f.db.prepare('SELECT answer,artifacts FROM turns').all()).toEqual([{ answer: SECRET_TRIPWIRE, artifacts: '[]' }])
  expect(f.db.prepare('SELECT turnId FROM sandbox_completions').all()).toEqual([])
  expect(existsSync(f.path(file))).toBe(false)
})

test.each(['正常', '暂存失败'])('沙盒报告首次检查与结算保持话题顺序，只有退避才释放队列（%s）', async mode => {
  const f = fixture()
  const events: string[] = []
  const runtime = createChatRuntime(f.db, f.model, f.delegations, undefined, undefined, {
    ...f.options, onMainDelivery: () => { events.push('报告') },
  })
  const size = 512 * 1024 + 1
  const file = await f.output('x'.repeat(size))
  const download = f.attachments.download
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const reading = vi.spyOn(f.attachments, 'download').mockImplementationOnce(async id => {
    await gate
    return download(id)
  })
  const completed = { ok: true, timedOut: false, exitCode: 0, stdout: 'done', stderr: '',
    outputs: [{ id: file.attachmentId, name: file.title, size, mime: 'text/markdown', url: '/file', createdByAttempt: true }] }
  const tool = openSandboxTool(runtime, openResponder(runtime))({
    exec: async () => ({ ...completed, degraded: false, backgrounded: true, completion: Promise.resolve(completed) }),
    status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
  }, 1)
  if (mode === '暂存失败') {
    f.db.exec("CREATE TEMP TRIGGER refuse_stage BEFORE INSERT ON sandbox_completions BEGIN SELECT RAISE(ABORT,'存储暂时不可用'); END")
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => { events.push('退避') })
    onTestFinished(() => { diagnostic.mockRestore() })
  }
  await tool.execute({ language: 'sh', code: 'true', background: true }, new AbortController().signal)
  await expect.poll(() => reading.mock.calls.length).toBe(1)
  const next = runtime.enqueueTopicTask(1, null, async () => { events.push('追问') })
  release()
  await expect.poll(() => events.length).toBe(2)
  await next
  expect(events).toEqual([mode === '正常' ? '报告' : '退避', '追问'])
  if (mode === '暂存失败') {
    f.db.exec('DROP TRIGGER refuse_stage')
    await expect.poll(() => f.db.prepare('SELECT COUNT(*) FROM sandbox_completions').pluck().get()).toBe(1)
    await f.recover()
    expect(f.artifacts.list()).toHaveLength(1)
  }
})

test.each(['首次暂存', '恢复正文', '恢复原件'])('沙盒%s熔断后入箱回滚，换钥也不能恢复被拒绝的内容', async phase => {
  const f = fixture()
  const file = await f.output(phase === '恢复正文' ? '可见文件' : '安全的摘要\n' + credential)
  const result = f.result([file], phase === '恢复正文' ? credential : '旧结果')
  f.rotate(credential)
  if (phase === '首次暂存') {
    const runtime = createChatRuntime(f.db, f.model, f.delegations, undefined, undefined, f.options)
    const drafts = beginArtifactAttempt(f.artifacts)
    drafts.registerAttachment({ ...file, turnId: result.turnId }, true)
    runtime.onMainDeliveryInTx(() => { throw Error('模拟入箱失败') })
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await submitSandboxCompletion(runtime, result, drafts)
    } finally {
      drafts.discard()
      diagnostic.mockRestore()
    }
  } else {
    f.stage(result)
    f.db.exec("CREATE TEMP TRIGGER block_send BEFORE INSERT ON outbox WHEN NEW.surface!='web' BEGIN SELECT RAISE(ABORT,'模拟入箱失败'); END")
    await expect(f.recover()).rejects.toThrow('通道消息入队失败')
    f.db.exec('DROP TRIGGER block_send')
  }
  expect(f.pending()).toMatchObject({ answer: '', failure: SECRET_TRIPWIRE, outputs: [] })
  expect(JSON.stringify(f.pending())).not.toContain(credential)
  expect(f.db.prepare('SELECT id FROM turns').all()).toEqual([])
  expect(existsSync(f.path(file))).toBe(false)
  f.rotate('synthetic-next-value')
  await f.recover()
  expect(f.sent).toEqual([expect.stringContaining(SECRET_TRIPWIRE)])
  expect(f.artifacts.list()).toEqual([])
  expect(f.db.prepare('SELECT turnId FROM sandbox_completions').all()).toEqual([])
})

test('沙盒汇报期间删除已复用的资料库原件，恢复时交付一次明确失败并结束重试', async () => {
  const f = fixture()
  await f.attachments.createNote({ title: 'result', content: '共享资料' })
  const shared = await f.output('共享资料')
  expect(shared.created).toBe(false)
  expect(f.attachments.remove(shared.attachmentId)).toBe(true)
  f.stage(f.result([shared]))
  await f.recover()
  await f.recover()
  expect(f.db.prepare('SELECT turnId FROM sandbox_completions').all()).toEqual([])
  expect(f.db.prepare('SELECT failure,artifacts FROM turns').all())
    .toEqual([{ failure: expect.stringContaining('不可用'), artifacts: '[]' }])
  expect(f.sent).toEqual([expect.stringContaining('不可用')])
})

test('删除话题立即回收待交付原件，保护其他待交付引用和去重命中的用户文件', async () => {
  const f = fixture()
  const a = f.chat.createTopic('临时结果').id
  const b = f.chat.createTopic('其他任务').id
  const own = await f.output('临时文件', 'only.md')
  const shared = await f.output('两份任务共用', 'shared.md')
  await f.attachments.createNote({ title: 'result', content: '用户文件' })
  const library = await f.output('用户文件')
  expect(library.created).toBe(false)
  f.stage(f.result([own, shared, library], '临时', a))
  f.stage(f.result([{ ...shared, created: false }], '共用', b))
  expect(f.chat.deleteTopic(a)).toBe(204)
  expect(f.attachments.find(own.attachmentId)).toBeNull()
  expect(existsSync(f.path(own))).toBe(false)
  expect(existsSync(f.path(shared))).toBe(true)
  expect(f.chat.deleteTopic(b)).toBe(204)
  expect(existsSync(f.path(shared))).toBe(false)
  expect(f.attachments.find(library.attachmentId)?.inLibrary).toBe(true)
  expect(existsSync(f.path(library))).toBe(true)
  expect(f.db.prepare('SELECT turnId FROM sandbox_completions').all()).toEqual([])
})

test('关停不启动排队中的匿名话题任务，已落库沙盒结果留给重启', async () => {
  const f = fixture()
  const runtime = createChatRuntime(f.db, f.model, f.delegations, undefined, undefined, f.options)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const running = runtime.enqueueTopicTask(1, 'active', () => hold)
  const work = vi.fn(async () => {})
  const queued = runtime.enqueueTopicTask(1, null, work)
  f.stage(f.result([]))
  const recovery = openSandboxRecovery(runtime)()
  await runtime.shutdown(5)
  release()
  await Promise.all([running, queued, recovery, runtime.enqueueTopicTask(1, null, work)])
  expect(work).not.toHaveBeenCalled()
  expect(f.pending().answer).toBe('检查已完成')
  await f.recover()
  expect(f.sent).toHaveLength(1)
})

test('匿名沙盒恢复正在读文件时关停，超时后中止读取，迟到结果不能发布或删除原件', async () => {
  const f = fixture()
  const file = await f.output('x'.repeat(512 * 1024 + 1))
  const result = f.result([file])
  f.stage(result)
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const download = vi.spyOn(f.attachments, 'download').mockImplementationOnce(async (_, range) => {
    await blocked
    range?.signal?.throwIfAborted()
    return null
  })
  const recovery = f.chat.recoverSandboxCompletions()
  await expect.poll(() => download.mock.calls.length).toBe(1)
  try {
    await f.chat.shutdown(5)
    expect(download.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  } finally {
    release()
    await recovery
  }
  expect(f.pending().outputs).toEqual([file])
  expect(existsSync(f.path(file))).toBe(true)
  expect(f.chat.get(result.turnId)).toBeUndefined()
  expect(f.sent).toHaveLength(0)
  const reopened = openChat(f.db, f.model, f.delegations, undefined, undefined, f.options)
  await reopened.recoverSandboxCompletions()
  expect(reopened.get(result.turnId)).toMatchObject({ state: 'done', answer: result.answer })
})

test('沙盒已完成但首次发布仍在等待队首时关停，原件及待交付记录可恢复一次', async () => {
  const f = fixture()
  writeFileSync(join(f.options.home, 'model.secret'), JSON.stringify({
    base: 'https://example.invalid/v1', model: 'sample', key: 'synthetic-key',
  }))
  const runtime = createChatRuntime(f.db, f.model, f.delegations, undefined, undefined, f.options)
  const file = await f.output('可恢复的文件内容')
  const completed = { ok: true, timedOut: false, exitCode: 0, stdout: '已生成报告', stderr: '',
    outputs: [{ id: file.attachmentId, name: file.title, size: 24, mime: 'text/markdown', url: '/file', createdByAttempt: true }] }
  const responder = openResponder(runtime)
  const respond = vi.spyOn(responder, 'respond').mockRejectedValue(Error('关停后禁止模型调用'))
  const tool = openSandboxTool(runtime, responder)({
    exec: async () => ({ ...completed, degraded: false, backgrounded: true, completion: Promise.resolve(completed) }),
    status: vi.fn(), reapIdle: vi.fn(), reconcileOrphans: vi.fn(), waitForBackgroundJobs: vi.fn(), shutdown: vi.fn(), stagingRoot: '',
  }, 1)
  let release!: () => void
  const head = runtime.enqueueTopicTask(1, 'active', () => new Promise<void>(resolve => { release = resolve }))
  await tool.execute({ language: 'sh', code: 'true', background: true }, new AbortController().signal)
  await new Promise(resolve => setImmediate(resolve))
  await runtime.shutdown(5)
  release()
  await head
  await new Promise(resolve => setImmediate(resolve))
  expect(respond).not.toHaveBeenCalled()
  expect(f.artifacts.list()).toHaveLength(0)
  expect(existsSync(f.path(file))).toBe(true)
  expect(f.pending().outputs[0]).toMatchObject({ attachmentId: file.attachmentId })
  const reopened = openDatabase(f.options.home)
  try {
    expect(openAttachments(reopened, f.options.home).verifiedPath(file.attachmentId)).toBeTruthy()
  } finally {
    reopened.close()
  }
  await f.recover()
  await f.recover()
  expect(f.artifacts.list()).toHaveLength(1)
  expect(f.db.prepare('SELECT COUNT(*) FROM sandbox_completions').pluck().get()).toBe(0)
  expect(f.db.prepare('SELECT COUNT(*) FROM turns').pluck().get()).toBe(1)
  expect(f.sent[0]).toContain('已生成报告')
  expect(f.sent).toHaveLength(2)
})
