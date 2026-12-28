import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import {
  PBBP2_METHOD_DATA, decodePbbp2Frame, decodePbbp2PayloadJson, encodePbbp2Frame, getPbbp2Header, openChannels,
} from '../apps/server/src/modules/channels/index.js'
import { startFeishuLongConnection } from '../apps/server/src/modules/channels/feishu-proto.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'

function event(messageId: string) {
  return Buffer.from(JSON.stringify({
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
      message: { message_id: messageId, message_type: 'text', content: JSON.stringify({ text: '合成问题' }) },
    },
  }))
}

class Socket extends EventTarget {
  readyState: number = WebSocket.OPEN
  frames: { seq: bigint; code: number; at: number; durable: boolean; duration?: string }[] = []
  durable = () => false
  close() { this.readyState = WebSocket.CLOSED }
  send(bytes: Uint8Array) {
    const frame = decodePbbp2Frame(bytes)
    const code = decodePbbp2PayloadJson<{ code: number }>(frame)!.code
    this.frames.push({ seq: frame.seqId, code, at: performance.now(), durable: this.durable(),
      duration: getPbbp2Header(frame.headers, 'biz_rt') })
  }
  receive(seqId: bigint, payload: Uint8Array, part = 0, sum = 1) {
    const data = encodePbbp2Frame({
      method: PBBP2_METHOD_DATA, service: 42, seqId, logId: 21n, payload,
      headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'batch' },
        { key: 'sum', value: String(sum) }, { key: 'seq', value: String(part) }],
    })
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

function transport() {
  const socket = new Socket()
  const fetchImpl: typeof fetch = async url => {
    if (String(url).endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: 'sample' })
    if (String(url).endsWith('/endpoint')) return Response.json({ code: 0, data: { URL: 'wss://example.invalid/ws' } })
    return Response.json({ code: 0, data: { message_id: 'sent' } })
  }
  const createWebSocket = () => {
    queueMicrotask(() => socket.dispatchEvent(new Event('open')))
    return socket as unknown as WebSocket
  }
  return { socket, fetchImpl, createWebSocket }
}

function connection(onInbound: Parameters<typeof startFeishuLongConnection>[0]['onInbound']) {
  const { socket, ...io } = transport()
  const onState = vi.fn()
  const handle = startFeishuLongConnection({
    ...io, apiBase: 'https://example.invalid', appId: 'sample', appSecret: 'sample',
    authorizeSender: (_, __, payload) => ({ status: 'allow', payload }), onState, onInbound,
  })
  onTestFinished(() => handle.stop())
  return { socket, onState }
}

test('飞书乱序 gzip 分片只在完整载荷准入后确认，等待异步写入', async () => {
  let commit!: () => void
  const written = new Promise<void>(resolve => { commit = resolve })
  const onInbound = vi.fn(() => written)
  const { socket } = connection(onInbound)
  await setImmediate()
  const payload = gzipSync(event('segmented'))
  socket.receive(1n, payload.subarray(10), 1, 2)
  await setImmediate()
  expect(onInbound).not.toHaveBeenCalled()
  expect.soft(socket.frames).toEqual([])
  socket.receive(2n, payload.subarray(0, 10), 0, 2)
  await setImmediate()
  expect(onInbound).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalMessageId: 'segmented' }))
  expect.soft(socket.frames).toEqual([])
  commit()
  await setImmediate()
  expect(socket.frames).toMatchObject([{ seq: 2n, code: 200 }])
})

test('异步入站拒绝、显式失败和发送异常不会产生未处理拒绝，后续消息仍可正常确认', async () => {
  const rejected = vi.fn()
  process.on('unhandledRejection', rejected)
  onTestFinished(() => { process.off('unhandledRejection', rejected) })
  const inbound = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(Error('synthetic-internal-detail'))
    .mockResolvedValueOnce(false).mockResolvedValue(true)
  const { socket, onState } = connection(inbound)
  await setImmediate()
  socket.receive(1n, event('one'))
  socket.receive(2n, event('two'))
  await setImmediate()
  vi.spyOn(socket, 'send').mockImplementationOnce(() => { throw Error('synthetic-socket-detail') })
  socket.receive(3n, event('three'))
  await setImmediate()
  socket.receive(4n, event('four'))
  await setImmediate()
  expect(socket.frames).toMatchObject([{ seq: 1n, code: 500 }, { seq: 2n, code: 500 }, { seq: 4n, code: 200 }])
  expect(rejected).not.toHaveBeenCalled()
  expect(onState).toHaveBeenCalledWith('error', expect.any(String))
  expect(JSON.stringify(onState.mock.calls)).not.toContain('synthetic-')
})

test('飞书 SQLite 拒写返回 500，重投及重复事件只在收件箱可见后快速确认', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-feishu-durable-'))
  const db = openDatabase(home)
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    feishu: { enabled: true, appId: 'sample', appSecret: 'sample', allowedOpenIds: ['owner'] },
  }))
  const { socket, ...io } = transport()
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
  const ask = vi.spyOn(chat, 'askAndWait').mockResolvedValue({ status: 422, turn: undefined })
  const channels = openChannels(db, home, chat, { attachments: openAttachments(db, home), ...io })
  const rejected = vi.fn()
  process.on('unhandledRejection', rejected)
  try {
    await channels.startup()
    await setImmediate()
    const count = () => db.prepare("SELECT COUNT(*) FROM event_inbox WHERE source IN ('telegram','feishu') AND external_id='one'").pluck().get()
    socket.durable = () => !db.inTransaction && count() === 1
    db.exec(`CREATE TRIGGER fail_inbound BEFORE INSERT ON event_inbox
      BEGIN SELECT RAISE(ABORT, 'synthetic-sqlite-detail'); END`)
    socket.receive(1n, event('one'))
    await setImmediate()
    expect(socket.frames).toMatchObject([{ code: 500, durable: false }])
    expect(count()).toBe(0)
    expect(JSON.stringify(channels.overview())).not.toContain('synthetic-sqlite-detail')
    db.exec('DROP TRIGGER fail_inbound')
    const start = performance.now()
    socket.receive(2n, event('one'))
    socket.receive(3n, event('one'))
    await setImmediate()
    expect(socket.frames.slice(1)).toMatchObject([{ code: 200, durable: true }, { code: 200, durable: true }])
    expect(socket.frames[1]!.at - start).toBeLessThan(50)
    await channels.waitForIdle()
    expect(count()).toBe(1)
    expect(ask).toHaveBeenCalledOnce()
    expect(rejected).not.toHaveBeenCalled()
  } finally {
    process.off('unhandledRejection', rejected)
    await channels.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
