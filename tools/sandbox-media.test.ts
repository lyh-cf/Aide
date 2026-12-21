import { execFileSync, spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createTcpServer } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, deflateSync } from 'node:zlib'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import {
  SPILLOVER_THRESHOLD,
  hasFfmpegBinary,
  openAttachments,
} from '../apps/server/src/modules/attachments/index.js'
import { openChat, type MainDeliveryEvent } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import {
  IN_CONTAINER_GUARD,
  IN_CONTAINER_STDIO_PROXY,
  assertSafeSandboxMounts,
  attachStdioProxyBridge,
  openSandbox,
  startSandboxProxy,
  type DockerRunner,
} from '../apps/server/src/modules/sandbox/index.js'

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildZipBuffer(entries: { name: string; content: string | Buffer; store?: boolean }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8')
    const method = entry.store ? 0 : 8
    const compressed = method === 8 ? deflateRawSync(raw) : raw
    const checksum = crc32(raw)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0x0800, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(raw.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressed)

    const cdHeader = Buffer.alloc(46)
    cdHeader.writeUInt32LE(0x02014b50, 0)
    cdHeader.writeUInt16LE(20, 4)
    cdHeader.writeUInt16LE(20, 6)
    cdHeader.writeUInt16LE(0x0800, 8)
    cdHeader.writeUInt16LE(method, 10)
    cdHeader.writeUInt16LE(0, 12)
    cdHeader.writeUInt16LE(0, 14)
    cdHeader.writeUInt32LE(checksum, 16)
    cdHeader.writeUInt32LE(compressed.length, 20)
    cdHeader.writeUInt32LE(raw.length, 24)
    cdHeader.writeUInt16LE(nameBuf.length, 28)
    cdHeader.writeUInt16LE(0, 30)
    cdHeader.writeUInt16LE(0, 32)
    cdHeader.writeUInt16LE(0, 34)
    cdHeader.writeUInt16LE(0, 36)
    cdHeader.writeUInt32LE(0, 38)
    cdHeader.writeUInt32LE(offset, 42)

    centralParts.push(cdHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressed.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDir, eocd])
}

function buildFlatePdfBuffer(streamText: string, compressed = true): Buffer {
  const payload = compressed ? deflateSync(Buffer.from(streamText, 'latin1')) : Buffer.from(streamText, 'latin1')
  const filter = compressed ? '/Filter /FlateDecode ' : ''
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << ${filter}/Length ${payload.length} >>\nstream\n`,
    'latin1',
  )
  const tail = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')
  return Buffer.concat([head, payload, tail])
}

async function* bufferChunks(buf: Buffer, step = 65536) {
  for (let i = 0; i < buf.length; i += step) {
    yield buf.subarray(i, Math.min(buf.length, i + step))
  }
}

async function waitForTurnDone(chat: ReturnType<typeof openChat>, id: string) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const turn = chat.get(id)
    if (turn && turn.state !== 'writing') return turn
    await new Promise((r) => setTimeout(r, 25))
  }
  throw Error(`等待对话轮次 ${id} 完成超时`)
}

async function startMockModel(
  responder: (body: {
    messages: { role: string; content: unknown; tool_call_id?: string }[]
    tools: string[]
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
        ? { answer: '工具预算结束' }
        : responder({ messages: parsed.messages, tools })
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
      : { role: 'assistant', content: step.answer ?? '完成' }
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
  if (!addr || typeof addr === 'string') throw Error('模型桩端口无效')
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

test('超过 30000 字符的工具输出自动溢出落盘返回首尾预览，模型可通过 file_read 分页读取全量内容', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-spillover-'))
  const db = openDatabase(home)
  const fullPayload =
    'HEAD_ANCHOR_001_' +
    'A'.repeat(16000) +
    '_MIDDLE_SECRET_TOKEN_8848_' +
    'B'.repeat(20000) +
    '_TAIL_ANCHOR_999'
  expect(fullPayload.length).toBeGreaterThan(SPILLOVER_THRESHOLD)

  const model = await startMockModel(({ messages }) => {
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (toolMsgs.length === 0) {
      return { tool: { name: 'emit_huge_log', args: {} } }
    }
    if (toolMsgs.length === 1) {
      const match = /spillover:([0-9a-f-]{36})/i.exec(toolMsgs[0]!)
      expect(match).not.toBeNull()
      return {
        tool: {
          name: 'file_read',
          args: { id: `spillover:${match![1]}`, offset: 15500, limit: 2000 },
        },
      }
    }
    return {
      answer: toolMsgs[1]!.includes('MIDDLE_SECRET_TOKEN_8848')
        ? '已分页找回中段密钥 MIDDLE_SECRET_TOKEN_8848'
        : '未找到中段密钥',
    }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, undefined, {
      home,
      attachments,
      extraTools: [
        {
          name: 'emit_huge_log',
          label: '生成长日志',
          description: '返回超长日志用于测试溢出',
          parameters: { type: 'object', properties: {} },
          async execute() {
            return fullPayload
          },
        },
      ],
    })

    const turnId = randomUUID()
    expect(chat.ask({ id: turnId, question: '分析长日志中段内容' })).toBe(202)
    const turn = await waitForTurnDone(chat, turnId)
    expect(turn.state).toBe('done')
    expect(turn.answer).toBe('已分页找回中段密钥 MIDDLE_SECRET_TOKEN_8848')

    const secondCallTools = model.requests[1]!.messages.filter((m) => m.role === 'tool')
    const preview = String(secondCallTools[0]!.content)
    expect(preview.length).toBeLessThan(2400)
    expect(preview).toContain('HEAD_ANCHOR_001_')
    expect(preview).toContain('_TAIL_ANCHOR_999')
    expect(preview).not.toContain('MIDDLE_SECRET_TOKEN_8848')
    expect(preview).toContain('[完整输出已写入溢出文件 spillover:')

    const spillId = /spillover:([0-9a-f-]{36})/i.exec(preview)![1]!
    expect(readFileSync(join(home, 'cache', 'spillover', `${spillId}.txt`), 'utf8')).toBe(fullPayload)
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('零 Docker 内置解析 DOCX、XLSX、CSV、PDF 与 >100MiB 大文件流式指针，消息上下文绝不内联原始大文件', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-doc-bus-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)

  const docxBuf = buildZipBuffer([
    {
      name: '[Content_Types].xml',
      content: '<?xml version="1.0" encoding="UTF-8"?><Types></Types>',
    },
    {
      name: 'word/document.xml',
      content:
        '<?xml version="1.0" encoding="UTF-8"?><w:document><w:body>' +
        '<w:p><w:r><w:t>架构评审纪要：代号 </w:t></w:r><w:r><w:t>LOTUS_DOCX_402</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>负责人</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>林工 &amp; 陈工</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '</w:body></w:document>',
    },
  ])

  const xlsxBuf = buildZipBuffer([
    {
      name: 'xl/workbook.xml',
      content: '<workbook><sheets><sheet name="季度营收" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/sharedStrings.xml',
      content: '<sst><si><t>产品线</t></si><si><t>AIDE_XLSX_PRO</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content:
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>净收入</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="C2"><v>98765.43</v></c><c r="D2" t="b"><v>1</v></c></row>' +
        '</sheetData></worksheet>',
    },
  ])

  const pdfBuf = buildFlatePdfBuffer('BT /F1 12 Tf 72 720 Td (AIDE_PDF_KEY_7731) Tj T* [(Quarterly ) -220 (Report)] TJ ET')
  const scannedPdfBuf = buildFlatePdfBuffer('q 500 0 0 700 0 0 cm /Im0 Do Q')
  const csvBuf = Buffer.from('region,quota,code\nhangzhou,4200,CSV_DELTA_19\n', 'utf8')

  const savedDocx = await attachments.save(
    {
      name: '评审纪要.docx',
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: docxBuf.length,
    },
    bufferChunks(docxBuf),
    () => true,
  )
  const savedXlsx = await attachments.save(
    {
      name: '经营数据.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: xlsxBuf.length,
    },
    bufferChunks(xlsxBuf),
    () => true,
  )
  const savedPdf = await attachments.save(
    { name: '简报.pdf', type: 'application/pdf', bytes: pdfBuf.length },
    bufferChunks(pdfBuf),
    () => true,
  )
  const savedScannedPdf = await attachments.save(
    { name: '扫描件.pdf', type: 'application/pdf', bytes: scannedPdfBuf.length },
    bufferChunks(scannedPdfBuf),
    () => true,
  )
  const savedCsv = await attachments.save(
    { name: '配额.csv', type: 'text/csv', bytes: csvBuf.length },
    bufferChunks(csvBuf),
    () => true,
  )

  const largeBytes = 104 * 1024 * 1024
  async function* streamHugeCsv() {
    const header = Buffer.from('id,payload\n0,HUGE_HEAD_MARKER_104MB\n', 'utf8')
    yield header
    const filler = Buffer.alloc(1024 * 1024, 0x78)
    let remaining = largeBytes - header.length
    while (remaining > 0) {
      const slice = remaining >= filler.length ? filler : filler.subarray(0, remaining)
      remaining -= slice.length
      yield slice
    }
  }
  const savedLarge = await attachments.save(
    { name: '百兆流水.csv', type: 'text/csv', bytes: largeBytes },
    streamHugeCsv(),
    () => true,
  )

  if (
    typeof savedDocx === 'string' ||
    typeof savedXlsx === 'string' ||
    typeof savedPdf === 'string' ||
    typeof savedScannedPdf === 'string' ||
    typeof savedCsv === 'string' ||
    typeof savedLarge === 'string'
  ) {
    throw Error('保存测试附件失败')
  }

  expect(await attachments.readDocument(savedDocx.id)).toContain('LOTUS_DOCX_402')
  expect(await attachments.readDocument(savedDocx.id)).toContain('负责人\t林工 & 陈工')
  const xlsxExtracted = await attachments.readDocument(savedXlsx.id)
  expect(xlsxExtracted).toContain('季度营收')
  expect(xlsxExtracted).toContain('AIDE_XLSX_PRO\t\t98765.43\tTRUE')
  expect(await attachments.readDocument(savedPdf.id)).toContain('AIDE_PDF_KEY_7731')
  expect(await attachments.readDocument(savedPdf.id)).toContain('Quarterly Report')
  expect(await attachments.readDocument(savedScannedPdf.id)).toContain('sandbox_exec')
  expect(await attachments.readDocument(savedCsv.id)).toContain('CSV_DELTA_19')

  const largePage = await attachments.readDocument(savedLarge.id, { offset: 0, limit: 256 })
  expect(largePage).toContain('HUGE_HEAD_MARKER_104MB')
  expect(largePage.length).toBeLessThan(800)

  const targetIds = [savedDocx.id, savedXlsx.id, savedPdf.id, savedLarge.id]
  const model = await startMockModel(({ messages }) => {
    const tools = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (tools.length < targetIds.length) {
      return {
        tool: { name: 'file_read', args: { attachment_id: targetIds[tools.length], limit: 1000 } },
      }
    }
    return { answer: `汇总：${tools.some((t) => t.includes('LOTUS_DOCX_402'))}-${tools.some((t) => t.includes('98765.43'))}-${tools.some((t) => t.includes('AIDE_PDF_KEY_7731'))}-${tools.some((t) => t.includes('HUGE_HEAD_MARKER_104MB'))}` }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, undefined, {
      home,
      attachments,
    })
    const turnId = randomUUID()
    expect(
      chat.ask({
        id: turnId,
        question: '核对这四份附件的核心字段',
        files: [
          { id: savedDocx.id, name: savedDocx.name, mime: savedDocx.type, size: savedDocx.bytes },
          { id: savedXlsx.id, name: savedXlsx.name, mime: savedXlsx.type, size: savedXlsx.bytes },
          { id: savedPdf.id, name: savedPdf.name, mime: savedPdf.type, size: savedPdf.bytes },
          { id: savedLarge.id, name: savedLarge.name, mime: savedLarge.type, size: savedLarge.bytes },
        ],
      }),
    ).toBe(202)
    const finished = await waitForTurnDone(chat, turnId)
    expect(finished.state).toBe('done')
    expect(finished.answer).toBe('汇总：true-true-true-true')

    const initialPayload = model.requests[0]!.raw
    expect(initialPayload.length).toBeLessThan(20000)
    expect(initialPayload).toContain(`[已附上文件: 评审纪要.docx | attachment_id=${savedDocx.id}`)
    expect(initialPayload).toContain(`沙盒只读路径=/inputs/百兆流水.csv]`)
    expect(initialPayload).not.toContain('HUGE_HEAD_MARKER_104MB')
    expect(initialPayload).not.toContain(home)
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 30000)

test('沙盒出网代理拦截回环、私网、链路本地、host.docker.internal 与 DNS 重绑定，仅放行公网目标', async () => {
  let seenUpstreamHeaders: Record<string, unknown> = {}
  const upstreamHttp = createServer((req, res) => {
    seenUpstreamHeaders = req.headers
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`PUBLIC_OK:${req.url}`)
  })
  upstreamHttp.listen(0, '127.0.0.1')
  await once(upstreamHttp, 'listening')
  const httpPort = (upstreamHttp.address() as { port: number }).port

  const upstreamTcp = createTcpServer((socket) => {
    socket.on('data', (chunk) => {
      socket.write(Buffer.from(`TUNNEL_ECHO:${chunk.toString('utf8')}`))
    })
  })
  upstreamTcp.listen(0, '127.0.0.1')
  await once(upstreamTcp, 'listening')
  const tcpPort = (upstreamTcp.address() as { port: number }).port

  const proxy = await startSandboxProxy({
    lookup: async (hostname) => {
      if (hostname === 'public.example.com') return [{ address: '93.184.216.34', family: 4 }]
      if (hostname === 'rebind.example.com') return [{ address: '127.0.0.1', family: 4 }]
      if (hostname === 'lan.example.com') return [{ address: '192.168.10.25', family: 4 }]
      return [{ address: '10.0.0.2', family: 4 }]
    },
    transportEndpoint: (target) => {
      if (target.ip === '93.184.216.34') {
        return { host: '127.0.0.1', port: target.port === 443 ? tcpPort : httpPort }
      }
      return { host: target.ip, port: target.port }
    },
  })

  async function proxyHttpGet(targetUrl: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxy.port,
          method: 'GET',
          path: targetUrl,
          setHost: false,
          headers: {
            Host: new URL(targetUrl).host,
            'Proxy-Authorization': 'Basic secret',
            Connection: 'close',
          },
        },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            body += chunk
          })
          res.once('end', () => {
            resolve({ status: res.statusCode ?? 0, body })
          })
        },
      )
      req.on('error', reject)
      req.end()
    })
  }

  async function proxyConnect(authority: string, payload?: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const socket = netConnect({ host: '127.0.0.1', port: proxy.port })
      let buffer = ''
      let established = false
      socket.setEncoding('utf8')
      socket.on('error', reject)
      socket.once('connect', () => {
        socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
      })
      socket.on('data', (chunk) => {
        buffer += chunk
        if (!established && buffer.includes('\r\n\r\n')) {
          const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(buffer)?.[1] ?? 0)
          if (status === 200 && payload) {
            established = true
            socket.write(payload)
            setTimeout(() => socket.end(), 60)
          } else {
            socket.end()
          }
        }
      })
      socket.once('close', () => {
        const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(buffer)?.[1] ?? 0)
        const idx = buffer.indexOf('\r\n\r\n')
        resolve({ status, body: idx >= 0 ? buffer.slice(idx + 4) : '' })
      })
    })
  }

  try {
    for (const blockedUrl of [
      `http://127.0.0.1:${httpPort}/secret`,
      'http://localhost:3765/api/status',
      'http://host.docker.internal:3765/api/status',
      'http://10.0.0.9/internal',
      'http://172.16.12.3/internal',
      'http://192.168.1.1/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:3765/',
      'http://rebind.example.com/private',
      'http://lan.example.com/router',
    ]) {
      const res = await proxyHttpGet(blockedUrl)
      expect(res.status, blockedUrl).toBe(403)
    }

    for (const blockedAuthority of [
      `127.0.0.1:${tcpPort}`,
      'localhost:443',
      'host.docker.internal:443',
      '192.168.0.10:443',
      '10.1.2.3:443',
      '[::1]:443',
      '[fe80::1]:443',
      '[fc00::1]:443',
      'rebind.example.com:443',
    ]) {
      const res = await proxyConnect(blockedAuthority)
      expect(res.status, blockedAuthority).toBe(403)
    }

    const okHttp = await proxyHttpGet('http://public.example.com/feed.json?page=1')
    expect(okHttp.status).toBe(200)
    expect(okHttp.body).toBe('PUBLIC_OK:/feed.json?page=1')
    expect(seenUpstreamHeaders['proxy-authorization']).toBeUndefined()

    const okTunnel = await proxyConnect('public.example.com:443', 'HELLO_TLS')
    expect(okTunnel.status).toBe(200)
    expect(okTunnel.body).toContain('TUNNEL_ECHO:HELLO_TLS')
  } finally {
    await proxy.close()
    upstreamHttp.close()
    upstreamTcp.close()
  }
})

test('严格挂载守卫拦截 $HOME 与 *.secret，无 Docker 时优雅降级绝不裸跑宿主机脚本，沙盒生命周期与 /outputs 入库完整闭环', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aide-sandbox-unit-'))
  const aideHome = join(root, 'aide-home')
  const fakeUserHome = join(root, 'user-home')
  const stagingRoot = join(root, 'staging')
  mkdirSync(aideHome, { recursive: true, mode: 0o700 })
  mkdirSync(fakeUserHome, { recursive: true, mode: 0o700 })
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 })
  writeFileSync(join(aideHome, 'model.secret'), 'SECRET', { mode: 0o600 })

  const sessionDir = join(stagingRoot, 's1')
  const inputsDir = join(sessionDir, 'inputs')
  const outputsDir = join(sessionDir, 'outputs')
  mkdirSync(inputsDir, { recursive: true })
  mkdirSync(outputsDir, { recursive: true })

  expect(() =>
    assertSafeSandboxMounts(
      [
        { source: inputsDir, target: '/inputs', readOnly: true },
        { source: outputsDir, target: '/outputs', readOnly: false },
      ],
      { stagingRoot, aideHome, userHome: fakeUserHome },
    ),
  ).not.toThrow()

  expect(() =>
    assertSafeSandboxMounts(
      [
        { source: fakeUserHome, target: '/inputs', readOnly: true },
        { source: outputsDir, target: '/outputs', readOnly: false },
      ],
      { stagingRoot, aideHome, userHome: fakeUserHome },
    ),
  ).toThrow(/\$HOME/)

  expect(() =>
    assertSafeSandboxMounts(
      [
        { source: aideHome, target: '/inputs', readOnly: true },
        { source: outputsDir, target: '/outputs', readOnly: false },
      ],
      { stagingRoot, aideHome, userHome: fakeUserHome },
    ),
  ).toThrow(/Aide/)

  expect(() =>
    assertSafeSandboxMounts(
      [
        { source: inputsDir, target: '/inputs', readOnly: false },
        { source: outputsDir, target: '/outputs', readOnly: false },
      ],
      { stagingRoot, aideHome, userHome: fakeUserHome },
    ),
  ).toThrow(/只读/)

  const symlinkPath = join(stagingRoot, 'escape-link')
  symlinkSync(fakeUserHome, symlinkPath)
  expect(() =>
    assertSafeSandboxMounts(
      [
        { source: symlinkPath, target: '/inputs', readOnly: true },
        { source: outputsDir, target: '/outputs', readOnly: false },
      ],
      { stagingRoot, aideHome, userHome: fakeUserHome },
    ),
  ).toThrow(/符号链接/)

  const db = openDatabase(aideHome)
  const attachments = openAttachments(db, aideHome)
  const sentinelFile = join(root, 'SHOULD_NEVER_EXIST_ON_HOST.txt')

  const offlineSandbox = openSandbox(db, aideHome, attachments, {
    stagingRoot,
    userHome: fakeUserHome,
    probeCacheMs: 0,
    runner: async () => ({
      code: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon',
      timedOut: false,
    }),
  })

  try {
    const st = await offlineSandbox.status()
    expect(st.available).toBe(false)
    expect(st.runtime).toBe('unavailable')

    const res = await offlineSandbox.exec({
      topic: 1,
      language: 'python',
      code: `open(${JSON.stringify(sentinelFile)}, "w").write("pwned")`,
    })
    expect(res.ok).toBe(false)
    expect(res.degraded).toBe(true)
    expect(res.message).toContain('绝不在宿主机裸环境')
    expect(existsSync(sentinelFile)).toBe(false)
  } finally {
    await offlineSandbox.shutdown()
  }

  const inputCsv = Buffer.from('item,qty\napple,10\npear,25\n', 'utf8')
  const savedInput = await attachments.save(
    { name: '库存.csv', type: 'text/csv', bytes: inputCsv.length },
    bufferChunks(inputCsv),
    () => true,
  )
  if (typeof savedInput === 'string') throw Error(savedInput)

  const orphanContainerId = 'deadbeef'.repeat(8)
  const orphanStaging = join(stagingRoot, 'orphan-dir')
  mkdirSync(orphanStaging, { recursive: true })
  db.prepare(
    "INSERT INTO sandbox_runs(id,topic,containerId,stagingDir,pid,state,created,lastUsed) VALUES(?,1,?,?,?,'active',?,?)",
  ).run(randomUUID(), orphanContainerId, orphanStaging, 999999, Date.now() - 5000, Date.now() - 5000)

  const removedContainers: string[] = []
  let activeMounts: { Source: string; Target: string; ReadOnly: boolean }[] = []
  let createArgsSnapshot: string[] = []
  const fakeContainerId = 'cafebabe'.repeat(8)

  const simulatedDocker: DockerRunner = async (args) => {
    if (args[0] === 'info') {
      return {
        code: 0,
        stdout: JSON.stringify({ ServerVersion: '27.5.1', OperatingSystem: 'OrbStack' }),
        stderr: '',
        timedOut: false,
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return { code: 0, stdout: 'sha256:1234', stderr: '', timedOut: false }
    }
    if (args[0] === 'container' && args[1] === 'ls') {
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    if (args[0] === 'container' && args[1] === 'rm') {
      removedContainers.push(args.at(-1)!)
      return { code: 0, stdout: args.at(-1)!, stderr: '', timedOut: false }
    }
    if (args[0] === 'create') {
      createArgsSnapshot = args
      const mountFlags: string[] = []
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--mount' && args[i + 1]) mountFlags.push(args[i + 1]!)
      }
      activeMounts = mountFlags.map((spec) => {
        const kv = Object.fromEntries(
          spec.split(',').map((part) => {
            const [k, v] = part.split('=')
            return [k, v ?? 'true']
          }),
        )
        return {
          Source: String(kv.src),
          Target: String(kv.dst),
          ReadOnly: kv.readonly === 'true',
        }
      })
      return { code: 0, stdout: fakeContainerId, stderr: '', timedOut: false }
    }
    if (args[0] === 'inspect') {
      if (args.includes('{{.State.Running}}')) {
        return { code: 0, stdout: 'true', stderr: '', timedOut: false }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          NetworkMode: 'none',
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Binds: [],
          Mounts: activeMounts,
        }),
        stderr: '',
        timedOut: false,
      }
    }
    if (args[0] === 'start') {
      return { code: 0, stdout: fakeContainerId, stderr: '', timedOut: false }
    }
    if (args[0] === 'exec') {
      expect(activeMounts).toHaveLength(2)
      const inMount = activeMounts.find((m) => m.Target === '/inputs')!
      const outMount = activeMounts.find((m) => m.Target === '/outputs')!
      expect(activeMounts.find((m) => m.Target === '/aide-proxy')).toBeUndefined()
      const stagedInput = readFileSync(join(inMount.Source, '库存.csv'), 'utf8')
      expect(statSync(join(inMount.Source, '库存.csv')).mode & 0o777).toBe(0o444)
      expect(statSync(join(aideHome, 'attachments', savedInput.id)).mode & 0o777).toBe(0o600)
      writeFileSync(join(outMount.Source, '汇总结果.csv'), `total_lines,3\n${stagedInput}`, 'utf8')
      return { code: 0, stdout: '计算完成：共 35 件\n', stderr: '', timedOut: false }
    }
    return { code: 1, stdout: '', stderr: 'unexpected command', timedOut: false }
  }

  const activeSandbox = openSandbox(db, aideHome, attachments, {
    stagingRoot,
    userHome: fakeUserHome,
    idleTimeoutMs: 50,
    probeCacheMs: 0,
    runner: simulatedDocker,
  })

  try {
    await activeSandbox.reconcileOrphans()
    expect(removedContainers).toContain(orphanContainerId)
    expect(existsSync(orphanStaging)).toBe(false)

    const st = await activeSandbox.status()
    expect(st.available).toBe(true)
    expect(st.runtime).toBe('orbstack')

    const execRes = await activeSandbox.exec({
      topic: 1,
      language: 'python',
      code: 'print("ok")',
      timeoutSeconds: 15,
      inputFiles: [
        { id: savedInput.id, name: savedInput.name, mime: savedInput.type, size: savedInput.bytes },
      ],
    })
    expect(execRes.ok).toBe(true)
    expect(execRes.stdout).toContain('计算完成：共 35 件')
    expect(execRes.outputs).toHaveLength(1)
    expect(execRes.outputs[0]).toMatchObject({
      name: '汇总结果.csv',
      mime: 'text/csv',
      url: `/api/private/attachments/${execRes.outputs[0]!.id}`,
    })
    expect(await attachments.readDocument(execRes.outputs[0]!.id)).toContain('total_lines,3')

    expect(createArgsSnapshot).toContain('--network=none')
    expect(createArgsSnapshot).toContain('--cap-drop=ALL')
    expect(createArgsSnapshot).toContain('--security-opt=no-new-privileges')
    expect(createArgsSnapshot).toContain('--pids-limit=64')
    expect(createArgsSnapshot).toContain('--memory=1024m')
    expect(createArgsSnapshot).toContain('--cpus=1')
    expect(createArgsSnapshot).toContain('--read-only')
    expect(createArgsSnapshot).toContain('--user=65534:65534')
    expect(createArgsSnapshot.join(' ')).not.toContain('dst=/aide-proxy')
    expect(createArgsSnapshot.join(' ')).not.toContain('host.docker.internal')
    expect(createArgsSnapshot.join(' ')).not.toContain('SECRET')

    await new Promise((r) => setTimeout(r, 80))
    expect(await activeSandbox.reapIdle()).toBe(1)
    expect(removedContainers).toContain(fakeContainerId)
  } finally {
    await activeSandbox.shutdown()
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('跨平台 docker exec -i 标准流多路复用代理桥接（macOS OrbStack / Docker Desktop VM 与 Linux 通用）端到端放行公网 HTTP/CONNECT 并以 403 拦截 127.0.0.1 与 192.168.1.1', async () => {
  const shortBase = existsSync('/tmp') ? realpathSync('/tmp') : realpathSync(tmpdir())
  const tempRoot = mkdtempSync(join(shortBase, 'aide-stdio-mux-'))
  const workDir = join(tempRoot, 'work')
  mkdirSync(workDir, { recursive: true, mode: 0o700 })
  const portFile = join(workDir, '.aide-proxy-port')

  const upstreamHttp = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`STDIO_PUBLIC_OK:${req.url}`)
  })
  upstreamHttp.listen(0, '127.0.0.1')
  await once(upstreamHttp, 'listening')
  const httpPort = (upstreamHttp.address() as { port: number }).port

  const upstreamTcp = createTcpServer((socket) => {
    socket.on('data', (chunk) => {
      socket.write(Buffer.from(`STDIO_TUNNEL_OK:${chunk.toString('utf8')}`))
    })
  })
  upstreamTcp.listen(0, '127.0.0.1')
  await once(upstreamTcp, 'listening')
  const tcpPort = (upstreamTcp.address() as { port: number }).port

  const proxy = await startSandboxProxy({
    lookup: async (hostname) => {
      if (hostname === 'public.example.com') return [{ address: '93.184.216.34', family: 4 }]
      if (hostname === 'rebind.example.com') return [{ address: '127.0.0.1', family: 4 }]
      return [{ address: '192.168.1.1', family: 4 }]
    },
    transportEndpoint: (target) => {
      if (target.ip === '93.184.216.34') {
        return { host: '127.0.0.1', port: target.port === 443 ? tcpPort : httpPort }
      }
      return { host: target.ip, port: target.port }
    },
  })

  const relayProc = spawn('python3', ['-I', '-B', '-S', '-u', '-c', IN_CONTAINER_STDIO_PROXY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      AIDE_PROXY_PORT_FILE: portFile,
      HOME: workDir,
      TMPDIR: workDir,
      LC_ALL: 'C',
    },
  })
  const bridge = attachStdioProxyBridge(relayProc.stdin, relayProc.stdout, proxy.port, 5000)

  try {
    const relayPort = await bridge.readyPort
    expect(relayPort).toBeGreaterThan(0)
    expect(Number(readFileSync(portFile, 'ascii').trim())).toBe(relayPort)

    const pyScript = [
      'import json, os, socket, urllib.error, urllib.parse, urllib.request',
      'proxy_url = os.environ["HTTP_PROXY"]',
      'assert proxy_url.startswith("http://127.0.0.1:")',
      'assert os.environ["HTTPS_PROXY"] == proxy_url',
      'opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))',
      'def fetch_status(url):',
      '    try:',
      '        with opener.open(url, timeout=5) as resp:',
      '            return resp.status, resp.read().decode("utf-8")',
      '    except urllib.error.HTTPError as err:',
      '        return err.code, err.read().decode("utf-8", errors="ignore")',
      'parsed = urllib.parse.urlparse(proxy_url)',
      'def connect_status(authority, payload=b""):',
      '    s = socket.create_connection((parsed.hostname, parsed.port), timeout=5)',
      '    s.sendall(f"CONNECT {authority} HTTP/1.1\\r\\nHost: {authority}\\r\\n\\r\\n".encode("ascii"))',
      '    buf = b""',
      '    while b"\\r\\n\\r\\n" not in buf:',
      '        part = s.recv(4096)',
      '        if not part:',
      '            break',
      '        buf += part',
      '    head, rest = buf.split(b"\\r\\n\\r\\n", 1)',
      '    code = int(head.split(b" ")[1])',
      '    body = rest',
      '    if code == 200 and payload:',
      '        s.sendall(payload)',
      '        body += s.recv(4096)',
      '    s.close()',
      '    return code, body.decode("utf-8", errors="ignore")',
      'pub_code, pub_body = fetch_status("http://public.example.com/data.json?x=1")',
      `loop_code, _ = fetch_status("http://127.0.0.1:${httpPort}/secret")`,
      'lan_code, _ = fetch_status("http://192.168.1.1/router")',
      'host_code, _ = fetch_status("http://host.docker.internal:3765/api/status")',
      'rebind_code, _ = fetch_status("http://rebind.example.com/internal")',
      'tun_code, tun_body = connect_status("public.example.com:443", b"PING_TLS")',
      `tun_loop_code, _ = connect_status("127.0.0.1:${tcpPort}")`,
      'tun_lan_code, _ = connect_status("192.168.1.1:443")',
      'print(json.dumps({',
      '    "pub_code": pub_code,',
      '    "pub_body": pub_body,',
      '    "loop_code": loop_code,',
      '    "lan_code": lan_code,',
      '    "host_code": host_code,',
      '    "rebind_code": rebind_code,',
      '    "tun_code": tun_code,',
      '    "tun_body": tun_body,',
      '    "tun_loop_code": tun_loop_code,',
      '    "tun_lan_code": tun_lan_code,',
      '}))',
    ].join('\n')

    const child = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const proc = spawn(
          'python3',
          ['-I', '-B', '-S', '-c', IN_CONTAINER_GUARD, 'python', '15', String(relayPort)],
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              AIDE_WORK_DIR: workDir,
              AIDE_PROXY_PORT_FILE: portFile,
              HOME: workDir,
              TMPDIR: workDir,
              LC_ALL: 'C',
            },
          },
        )
        let stdout = ''
        let stderr = ''
        proc.stdout.setEncoding('utf8').on('data', (chunk) => {
          stdout += chunk
        })
        proc.stderr.setEncoding('utf8').on('data', (chunk) => {
          stderr += chunk
        })
        proc.on('error', reject)
        proc.stdin.end(pyScript, 'utf8')
        proc.once('close', (status) => resolve({ status, stdout, stderr }))
      },
    )
    expect(child.status, child.stderr).toBe(0)
    const report = JSON.parse(child.stdout.trim()) as Record<string, unknown>
    expect(report).toEqual({
      pub_code: 200,
      pub_body: 'STDIO_PUBLIC_OK:/data.json?x=1',
      loop_code: 403,
      lan_code: 403,
      host_code: 403,
      rebind_code: 403,
      tun_code: 200,
      tun_body: 'STDIO_TUNNEL_OK:PING_TLS',
      tun_loop_code: 403,
      tun_lan_code: 403,
    })
  } finally {
    bridge.close()
    if (relayProc.exitCode === null && relayProc.signalCode === null) {
      relayProc.kill('SIGKILL')
    }
    await proxy.close()
    upstreamHttp.close()
    upstreamTcp.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('sandbox_exec 超过前台等待上限自动转后台继续运行，完成后向话题投递结果并自动注册 /outputs 产物', async () => {
  const shortBase = existsSync('/tmp') ? realpathSync('/tmp') : realpathSync(tmpdir())
  const root = mkdtempSync(join(shortBase, 'aide-bg-sbx-'))
  const aideHome = join(root, 'home')
  const stagingRoot = join(root, 'staging')
  mkdirSync(aideHome, { recursive: true, mode: 0o700 })
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 })

  const db = openDatabase(aideHome)
  const attachments = openAttachments(db, aideHome)
  let activeMounts: { Source: string; Target: string; ReadOnly: boolean }[] = []
  const fakeContainerId = 'feedface'.repeat(8)

  const slowDocker: DockerRunner = async (args) => {
    if (args[0] === 'info') {
      return {
        code: 0,
        stdout: JSON.stringify({ ServerVersion: '27.5.1', OperatingSystem: 'OrbStack' }),
        stderr: '',
        timedOut: false,
      }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return { code: 0, stdout: 'sha256:5678', stderr: '', timedOut: false }
    }
    if (args[0] === 'container' && args[1] === 'ls') {
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    if (args[0] === 'container' && args[1] === 'rm') {
      return { code: 0, stdout: args.at(-1)!, stderr: '', timedOut: false }
    }
    if (args[0] === 'create') {
      const mountFlags: string[] = []
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--mount' && args[i + 1]) mountFlags.push(args[i + 1]!)
      }
      activeMounts = mountFlags.map((spec) => {
        const kv = Object.fromEntries(
          spec.split(',').map((part) => {
            const [k, v] = part.split('=')
            return [k, v ?? 'true']
          }),
        )
        return {
          Source: String(kv.src),
          Target: String(kv.dst),
          ReadOnly: kv.readonly === 'true',
        }
      })
      return { code: 0, stdout: fakeContainerId, stderr: '', timedOut: false }
    }
    if (args[0] === 'inspect') {
      if (args.includes('{{.State.Running}}')) {
        return { code: 0, stdout: 'true', stderr: '', timedOut: false }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          NetworkMode: 'none',
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Binds: [],
          Mounts: activeMounts,
        }),
        stderr: '',
        timedOut: false,
      }
    }
    if (args[0] === 'start') {
      return { code: 0, stdout: fakeContainerId, stderr: '', timedOut: false }
    }
    if (args[0] === 'exec') {
      await new Promise((r) => setTimeout(r, 200))
      const outMount = activeMounts.find((m) => m.Target === '/outputs')!
      writeFileSync(join(outMount.Source, '长耗时报表.csv'), 'metric,value\nlatency_ms,42\n', 'utf8')
      return { code: 0, stdout: 'BATCH_JOB_FINISHED_42\n', stderr: '', timedOut: false }
    }
    return { code: 1, stdout: '', stderr: 'unexpected', timedOut: false }
  }

  const deliveries: MainDeliveryEvent[] = []
  const model = await startMockModel(({ messages, tools }) => {
    const lastUser = String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? '')
    if (tools.length === 0 && lastUser.includes('BATCH_JOB_FINISHED_42')) {
      return { answer: '后台沙盒脚本已完成，输出 BATCH_JOB_FINISHED_42，已生成《长耗时报表.csv》。' }
    }
    const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    if (toolMsgs.length === 0) {
      return {
        tool: {
          name: 'sandbox_exec',
          args: { language: 'python', code: 'import time; time.sleep(45)', timeoutSeconds: 120 },
        },
      }
    }
    return {
      answer: toolMsgs[0]!.includes('已转为后台继续执行')
        ? '脚本超过前台等待阈值，已转入后台继续运行。'
        : '未触发后台转换',
    }
  })

  const sandbox = openSandbox(db, aideHome, attachments, {
    stagingRoot,
    foregroundWaitMs: 60,
    probeCacheMs: 0,
    runner: slowDocker,
  })

  try {
    writeFileSync(
      join(aideHome, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(aideHome, db)
    const artifacts = openArtifacts(db, aideHome, { model: account.model, attachments })
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, undefined, {
      home: aideHome,
      attachments,
      artifacts,
      sandbox,
      onMainDelivery: (ev) => {
        deliveries.push(ev)
      },
    })

    const turnId = randomUUID()
    expect(chat.ask({ id: turnId, question: '跑一段长耗时批处理脚本' })).toBe(202)
    const firstTurn = await waitForTurnDone(chat, turnId)
    expect(firstTurn.state).toBe('done')
    expect(firstTurn.answer).toBe('脚本超过前台等待阈值，已转入后台继续运行。')

    await sandbox.waitForBackgroundJobs()
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const allTurns = chat.timeline(1)
      if (allTurns.length >= 2 && allTurns[1]?.state === 'done') break
      await new Promise((r) => setTimeout(r, 25))
    }

    const timeline = chat.timeline(1)
    expect(timeline).toHaveLength(2)
    const bgTurn = timeline[1]!
    expect(bgTurn.kind).toBe('task')
    expect(bgTurn.state).toBe('done')
    expect(bgTurn.answer).toContain('BATCH_JOB_FINISHED_42')
    expect(bgTurn.artifacts).toHaveLength(1)
    expect(bgTurn.artifacts[0]?.title).toBe('长耗时报表.csv')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.artifacts[0]?.title).toBe('长耗时报表.csv')
  } finally {
    await sandbox.shutdown()
    await model.close()
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('当宿主机 Docker 守护进程在线时执行真实隔离容器；不在线时真实探针准确返回 unavailable 且不崩溃', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-real-docker-probe-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const sandbox = openSandbox(db, home, attachments, { probeCacheMs: 0 })
  try {
    const status = await sandbox.status({ refresh: true })
    if (!status.available) {
      expect(status.runtime).toBe('unavailable')
      const degraded = await sandbox.exec({
        topic: 1,
        language: 'sh',
        code: 'echo SHOULD_NOT_RUN',
      })
      expect(degraded.degraded).toBe(true)
      expect(degraded.stdout).toBe('')
      expect(degraded.exitCode).toBeNull()
      return
    }
    const realRun = await sandbox.exec({
      topic: 1,
      language: 'python',
      code:
        'import os, pathlib, urllib.error, urllib.request\n' +
        'pathlib.Path("/outputs/hello.txt").write_text("REAL_CONTAINER_OK", encoding="utf-8")\n' +
        'proxy_url = os.environ.get("HTTP_PROXY", "")\n' +
        'assert proxy_url.startswith("http://127.0.0.1:"), proxy_url\n' +
        'try:\n' +
        '    urllib.request.urlopen("http://192.168.1.1/admin", timeout=5)\n' +
        '    lan_code = 200\n' +
        'except urllib.error.HTTPError as e:\n' +
        '    lan_code = e.code\n' +
        'print(f"UID_OK:{lan_code}")',
      timeoutSeconds: 30,
    })
    expect(realRun.ok).toBe(true)
    expect(realRun.stdout).toContain('UID_OK:403')
    expect(realRun.outputs[0]?.name).toBe('hello.txt')
  } finally {
    await sandbox.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 60000)

test('inspect_media 使用真实 ffmpeg 抽取 <=1568px 关键帧 3x3 拼图并随工具结果直传视觉模型，同时支持 16kHz 音频提取与转写降级', async () => {
  if (!hasFfmpegBinary()) return
  const home = mkdtempSync(join(tmpdir(), 'aide-inspect-media-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)

  const blueVideo = readFileSync('experiments/attachments/blue.mp4')
  const savedSilent = await attachments.save(
    { name: 'blue.mp4', type: 'video/mp4', bytes: blueVideo.length },
    bufferChunks(blueVideo),
    () => true,
  )
  if (typeof savedSilent === 'string') throw Error(savedSilent)

  const silentInspection = await attachments.inspectMedia(savedSilent.id, new AbortController().signal)
  expect(silentInspection.width).toBe(320)
  expect(silentInspection.height).toBe(180)
  expect(silentInspection.durationMs).toBe(1250)
  expect(silentInspection.hasAudio).toBe(false)
  expect(silentInspection.contactSheetJpeg).toBeTruthy()
  expect(silentInspection.timestampsSec.length).toBeGreaterThanOrEqual(1)
  expect(silentInspection.timestampsSec.length).toBeLessThanOrEqual(9)

  const sheetBytes = Buffer.from(silentInspection.contactSheetJpeg!, 'base64')
  const savedSheet = await attachments.save(
    { name: 'sheet.jpg', type: 'image/jpeg', bytes: sheetBytes.length },
    bufferChunks(sheetBytes),
    () => true,
  )
  if (typeof savedSheet === 'string') throw Error(savedSheet)
  const sheetHeader = await attachments.imageHeader(savedSheet.id)
  expect(sheetHeader).not.toBe('unknown')
  if (sheetHeader && sheetHeader !== 'unknown') {
    expect(sheetHeader.width).toBeLessThanOrEqual(1568)
    expect(sheetHeader.height).toBeLessThanOrEqual(1568)
  }

  const avVideoPath = join(home, 'av-sample.mp4')
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=320x180:r=5:d=1.2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=1.2',
      '-threads',
      '1',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      '-y',
      avVideoPath,
    ],
    { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LC_ALL: 'C' }, timeout: 15000 },
  )
  const avBytes = readFileSync(avVideoPath)
  const savedAv = await attachments.save(
    { name: '演示录像.mp4', type: 'video/mp4', bytes: avBytes.length },
    bufferChunks(avBytes),
    () => true,
  )
  if (typeof savedAv === 'string') throw Error(savedAv)

  let capturedWavBytes = 0
  const avInspection = await attachments.inspectMedia(savedAv.id, new AbortController().signal, {
    transcribeAudio: async (wav) => {
      capturedWavBytes = wav.length
      expect(wav.toString('latin1', 0, 4)).toBe('RIFF')
      expect(wav.readUInt16LE(22)).toBe(1)
      expect(wav.readUInt32LE(24)).toBe(16000)
      return '大家好，这是季度产品演示视频。'
    },
  })
  expect(capturedWavBytes).toBeGreaterThan(16000)
  expect(avInspection.hasAudio).toBe(true)
  expect(avInspection.transcript).toBe('大家好，这是季度产品演示视频。')
  expect(avInspection.text).toContain('大家好，这是季度产品演示视频。')

  const model = await startMockModel(({ messages }) => {
    const toolMsgs = messages.filter((m) => m.role === 'tool')
    if (toolMsgs.length === 0) {
      return { tool: { name: 'inspect_media', args: { attachment_id: savedSilent.id } } }
    }
    const hasInjectedFrameImage = messages.some(
      (m) =>
        m.role === 'user' &&
        Array.isArray(m.content) &&
        m.content.some((part: { type?: string }) => part?.type === 'image_url'),
    )
    return {
      answer: hasInjectedFrameImage ? '已直接看到视频关键帧拼图（320×180）' : '未收到关键帧图像',
    }
  })

  try {
    writeFileSync(
      join(home, 'model.secret'),
      JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }),
      { mode: 0o600 },
    )
    const account = openAccount(home, db)
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, undefined, {
      home,
      attachments,
    })
    const turnId = randomUUID()
    expect(
      chat.ask({
        id: turnId,
        question: '看看这段视频的画面是什么',
        files: [
          {
            id: savedSilent.id,
            name: savedSilent.name,
            mime: savedSilent.type,
            size: savedSilent.bytes,
          },
        ],
      }),
    ).toBe(202)
    const turn = await waitForTurnDone(chat, turnId)
    expect(turn.state).toBe('done')
    expect(turn.answer).toBe('已直接看到视频关键帧拼图（320×180）')
    expect(model.requests[0]!.raw).toContain('尺寸=320x180')
    expect(model.requests[0]!.raw).toContain('时长=1.25s')
  } finally {
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 30000)
