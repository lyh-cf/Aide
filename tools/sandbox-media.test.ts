import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  createReadStream,
  closeSync,
  openSync,
  readSync,
  truncateSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync, deflateSync } from 'node:zlib'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { SPILLOVER_THRESHOLD, inspectMediaAttachment, openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openChat, type MainDeliveryEvent } from '../apps/server/src/modules/chat/index.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { openWorkTools } from '../apps/server/src/modules/chat/tools.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { IN_CONTAINER_GUARD, openSandbox, resolvePublicProxyTarget } from '../apps/server/src/modules/sandbox/index.js'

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
  responder: (body: { messages: { role: string; content: unknown; tool_call_id?: string }[]; tools: string[] }) => {
    tool?: { name: string; args: Record<string, unknown> }
    answer?: string
  },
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
    const step = parsed.tool_choice === 'none' ? { answer: '工具预算结束' } : responder({ messages: parsed.messages, tools })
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
  const fullPayload = 'HEAD_ANCHOR_001_' + 'A'.repeat(16000) + '_MIDDLE_SECRET_TOKEN_8848_' + 'B'.repeat(20000) + '_TAIL_ANCHOR_999'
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
          args: { attachment_id: `spillover:${match![1]}`, offset: 15500, limit: 2000 },
        },
      }
    }
    return {
      answer: toolMsgs[1]!.includes('MIDDLE_SECRET_TOKEN_8848') ? '已分页找回中段密钥 MIDDLE_SECRET_TOKEN_8848' : '未找到中段密钥',
    }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), { mode: 0o600 })
    const account = openAccount(home, db)
    const attachments = openAttachments(db, home)
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
      home,
      attachments,
      extraTools: [
        {
          name: 'emit_huge_log',
          label: '生成长日志',
          description: '返回超长日志用于测试溢出',
          permissionTier: 1,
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

  const save = (name: string, type: Parameters<typeof attachments.save>[0]['type'], buf: Buffer) =>
    attachments.save({ name, type, bytes: buf.length }, bufferChunks(buf), () => true)
  const savedDocx = await save('评审纪要.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docxBuf)
  const savedXlsx = await save('经营数据.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsxBuf)
  const savedPdf = await save('简报.pdf', 'application/pdf', pdfBuf)
  const savedScannedPdf = await save('扫描件.pdf', 'application/pdf', scannedPdfBuf)
  const savedCsv = await save('配额.csv', 'text/csv', csvBuf)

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
  const savedLarge = await attachments.save({ name: '百兆流水.csv', type: 'text/csv', bytes: largeBytes }, streamHugeCsv(), () => true)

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
    return {
      answer: `汇总：${tools.some((t) => t.includes('LOTUS_DOCX_402'))}-${tools.some((t) => t.includes('98765.43'))}-${tools.some((t) => t.includes('AIDE_PDF_KEY_7731'))}-${tools.some((t) => t.includes('HUGE_HEAD_MARKER_104MB'))}`,
    }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), { mode: 0o600 })
    const account = openAccount(home, db)
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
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

test('inspect_media 按秒跳转，使用绝对时间戳，拼图不超过 1.15 MP', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-video-offset-'))
  const db = openDatabase(home)
  try {
    const attachments = openAttachments(db, home)
    const bytes = readFileSync('experiments/attachments/blue.mp4')
    const file = await attachments.save({ name: 'blue.mp4', type: 'video/mp4', bytes: bytes.length },
      bufferChunks(bytes), () => true, { inLibrary: true })
    if (typeof file === 'string') throw Error(file)
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, { attachments })
    const tool = openWorkTools(runtime, openResponder(runtime))().find(tool => tool.name === 'inspect_media')!
    const inspect = (start_sec?: number) => tool.execute({ attachment_id: file.id, start_sec }, new AbortController().signal)
    const first = await inspect()
    const part = await inspect(0.5)
    if (typeof first !== 'object' || typeof part !== 'object' || !part.image) throw Error('未收到拼图')
    expect(first.text).toContain('#1=0s')
    expect(part.text).toContain('#1=0.5s')
    expect(part.image.data).not.toBe(first.image?.data)
    const sheet = Buffer.from(part.image.data, 'base64')
    const saved = await attachments.save({ name: 'sheet.jpg', type: 'image/jpeg', bytes: sheet.length }, bufferChunks(sheet), () => true)
    if (typeof saved === 'string') throw Error(saved)
    const header = await attachments.imageHeader(saved.id)
    if (!header || header === 'unknown') throw Error('无效拼图')
    expect(Math.max(header.width, header.height)).toBeLessThanOrEqual(1568)
    expect(header.width * header.height).toBeLessThanOrEqual(1_150_000)
    await expect(inspect(-1)).rejects.toThrow('参数无效')
    await expect(inspect(2)).rejects.toThrow('时长')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('inspect_media 使用真实 ffmpeg 抽取 <=1568px 关键帧 3x3 拼图并随工具结果直传视觉模型，同时支持 16kHz 音频提取与转写降级', async () => {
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

  const silentInspection = await inspectMediaAttachment({ attachments, home, attachmentId: savedSilent.id })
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
    transcribeAudio: async (path) => {
      capturedWavBytes = statSync(path).size
      const fd = openSync(path, 'r')
      const wav = Buffer.alloc(44)
      try {
        readSync(fd, wav)
      } finally {
        closeSync(fd)
      }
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
      (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((part: { type?: string }) => part?.type === 'image_url'),
    )
    return {
      answer: hasInjectedFrameImage ? '已直接看到视频关键帧拼图（320×180）' : '未收到关键帧图像',
    }
  })

  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'sk-test' }), { mode: 0o600 })
    const account = openAccount(home, db)
    const chat = openChat(db, account.model, openDelegations(db), undefined, undefined, {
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

test('真实容器处理 112 MiB 视频与同名文件，按 UID 选择硬链接或副本、按授权挂载，代理拦截内网，输出可读产物', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-sbx-real-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { attachments })
  const sandbox = openSandbox({ db, home, attachments, artifacts })
  try {
    for (const path of [process.env.HOME!, join(home, 'model.secret'), '/etc', '/var', home])
      await expect(sandbox.exec({ sessionKey: 'test', command: ['ls'], extraReadPaths: [path] })).rejects.toThrow(/拒绝/)
    await expect(
      resolvePublicProxyTarget('rebind.example', 80, async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).rejects.toThrow()
    const small = async (name: string, text: string, inLibrary = false) => {
      const saved = await attachments.save(
        { name, type: 'text/csv', bytes: text.length },
        bufferChunks(Buffer.from(text)),
        () => true,
        { inLibrary },
      )
      if (typeof saved === 'string') throw Error(saved)
      return { id: saved.id, name, mime: saved.type, size: saved.bytes }
    }
    const first = await small('report.csv', 'first')
    const second = await small('report.csv', 'metric\n42\n')
    const library = await small('library.csv', 'from-library', true)
    const secret = await small('key.secret', 'forbidden', true)
    const hidden = await small('unrelated.csv', 'unrelated')
    const path = join(home, 'video.mp4')
    writeFileSync(path, readFileSync('experiments/attachments/blue.mp4'))
    const size = 112 * 1024 * 1024
    truncateSync(path, size)
    const upload = await attachments.upload({ name: 'video.mp4', type: 'video/mp4', bytes: size, body: createReadStream(path) })
    if (!upload.ok) throw Error(upload.error)
    const video = upload.attachment
    const png = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-'])
    const image = await attachments.save({ name: 'frame.png', type: 'image/png', bytes: png.length }, bufferChunks(png), () => true)
    if (typeof image === 'string') throw Error(image)
    const inspection = await inspectMediaAttachment({ attachments, attachmentId: video.id, home })
    expect(inspection.contactSheetDataUrl).toMatch(/^data:image\/jpeg;base64,\/9j/)
    db.prepare("INSERT INTO turns(id,question,state,image,files) VALUES(?,'test','done',?,?)").run(
      randomUUID(),
      JSON.stringify({ id: image.id, mode: 'vision' }),
      JSON.stringify([first, second, { id: video.id, name: video.name, mime: video.type, size: video.bytes }]),
    )
    attachments.remove(first.id)
    const status = await sandbox.status(true)
    expect(status.available, status.message).toBe(true)
    const result = await sandbox.exec({
      topic: 1,
      inputFiles: [library, secret],
      language: 'python',
      code: `
import os, urllib.request, urllib.error, subprocess, pypdf, pandas, openpyxl, matplotlib.pyplot as plt
assert os.getuid() != 0 and set(os.listdir("/inputs")) == {"report_2.csv","library.csv","video.mp4","frame.png"}
assert os.stat("/inputs/video.mp4").st_size == ${size}
assert open("/inputs/library.csv").read() == "from-library"
try:
    open("/inputs/report_2.csv","a")
    raise RuntimeError("writable")
except PermissionError:
    pass
except OSError as e:
    assert e.errno == 30
for ip in ["169.254.169.254", "192.168.1.1", "127.0.0.1"]:
    try:
        urllib.request.urlopen("http://"+ip+"/",timeout=3)
        raise RuntimeError("forbidden target reached")
    except urllib.error.HTTPError as e:
        assert e.code == 403
subprocess.run(["ffmpeg","-v","error","-i","/inputs/video.mp4","-frames:v","1","-f","null","-"],check=True)
table = pandas.read_csv("/inputs/report_2.csv")
table.to_excel("/outputs/report.xlsx", index=False)
plt.plot(table.metric)
plt.savefig("/outputs/chart.png")
print(openpyxl.load_workbook("/outputs/report.xlsx").active["A2"].value)
`,
    })
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('42')
    expect(
      artifacts
        .list()
        .map((a) => a.title)
        .sort(),
    ).toEqual(['chart.png', 'report.xlsx'])
    const dir = db.prepare("SELECT stagingDir FROM sandbox_runs WHERE state='active'").pluck().get() as string
    const original = statSync(attachments.verifiedPath(video.id)!.path)
    const staged = statSync(join(dir, 'inputs', 'video.mp4'))
    const uid = process.platform === 'linux' && process.getuid?.() || 65534
    if (original.uid === uid && original.dev === staged.dev) {
      expect(staged.ino).toBe(original.ino)
    } else {
      expect([staged.dev, staged.ino]).not.toEqual([original.dev, original.ino])
      expect(staged.mode & 0o777).toBe(0o444)
    }
    expect(original.mode & 0o777).toBe(0o600)
    const delegated = await sandbox.exec({ delegationRun: 'active', inputFiles: [library], command: ['ls', '/inputs'] })
    expect(delegated.stdout.trim()).toBe('library.csv')
    await expect(sandbox.exec({ delegationRun: 'active', inputFiles: [hidden], command: ['ls'] })).rejects.toThrow(/未授权/)
    const released = await sandbox.exec({ delegationRun: 'active', command: ['ls', '/inputs'] })
    expect(released.stdout).toBe('')
    attachments.updateLibraryMeta(library.id, { inLibrary: false })
    const revoked = await sandbox.exec({ topic: 1, inputFiles: [library], includeLibrary: true, command: ['ls', '/inputs'] })
    expect(revoked.exitCode).toBe(0)
    expect(revoked.stdout).toContain('report_2.csv')
    expect(revoked.stdout).not.toContain('library.csv')
    attachments.updateLibraryMeta(library.id, { inLibrary: true })
    const broken = attachments.verifiedPath(library.id)!.path
    rmSync(broken)
    symlinkSync(path, broken)
    await expect(sandbox.exec({ topic: 1, includeLibrary: true, command: ['ls'] })).rejects.toThrow(/符号链接/)
  } finally {
    await sandbox.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 650_000)

test('同一容器内超时和 stdin EOF 后进程组完全回收，shutdown 不留下容器', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-reap-'))
  const db = openDatabase(home)
  const sandbox = openSandbox(db, home, openAttachments(db, home))
  let id = ''
  try {
    const code = 'import subprocess,time;subprocess.Popen(["sleep","97"]);print("ready",flush=True);time.sleep(97)'
    const timed = await sandbox.exec({ sessionKey: 'run', language: 'python', code, timeoutSeconds: 1 })
    expect(timed.stdout).toContain('ready')
    expect(timed.timedOut).toBe(true)
    id = db.prepare("SELECT containerId FROM sandbox_runs WHERE state='active'").pluck().get() as string
    const ps = () => execFileSync('docker', ['exec', id, 'ps', '-eo', 'comm=,state='], { encoding: 'utf8' })
    expect(ps()).not.toMatch(/sleep|\sZ\b/)
    const child = spawn('docker', ['exec', '-i', id, 'python3', '-I', '-B', '-S', '-c', IN_CONTAINER_GUARD, 'python', '60', '1'])
    const done = once(child, 'close')
    child.stdin.write(JSON.stringify(code) + '\n')
    await once(child.stdout, 'data')
    expect(ps()).toContain('sleep')
    child.stdin.end()
    expect((await done)[0]).toBe(125)
    expect(ps()).not.toMatch(/sleep|\sZ\b/)
    const after = await sandbox.exec({ sessionKey: 'run', language: 'sh', code: 'echo resumed' })
    expect(after.stdout.trim()).toBe('resumed')
    expect(db.prepare("SELECT containerId FROM sandbox_runs WHERE state='active'").pluck().get()).toBe(id)
  } finally {
    await sandbox.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
  expect(execFileSync('docker', ['ps', '-aq', '--filter', `id=${id}`], { encoding: 'utf8' })).toBe('')
}, 650_000)

function insertSandboxDelegation(db: ReturnType<typeof openDatabase>, id: string) {
  db.prepare(`INSERT INTO delegations(id,origin,state,terms,revision,lastCheckAt,lastCheckOutcome,silentChecksCount,capResetAt)
    VALUES('d',?,'Active','{}',1,NULL,NULL,0,NULL)`).run(id)
}

test('沙盒委托夹具沿用已有字段并采用巡检健康默认值', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-sandbox-delegation-'))
  const db = openDatabase(home)
  try {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'样例','done')").run(id)
    insertSandboxDelegation(db, id)
    expect(db.prepare('SELECT consecutiveReadFailures,readFailedAlertEpoch FROM delegations').get())
      .toEqual({ consecutiveReadFailures: 0, readFailedAlertEpoch: 0 })
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('沙盒后台任务向原独立话题交付文件，周期委托不得将其认领为交付', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-thread-'))
  const db = openDatabase(home)
  const attachments = openAttachments(db, home)
  const sandbox = openSandbox(db, home, attachments, { foregroundWaitMs: 30 })
  const artifacts = openArtifacts(db, home, { attachments })
  const model = await startMockModel(({ messages, tools }) => {
    if (!tools.length) return { answer: JSON.stringify(messages).includes('FINISHED_42') ? '确认完成 42' : '未完成' }
    if (messages.some((m) => m.role === 'tool')) return { answer: '已转后台' }
    return {
      tool: { name: 'sandbox_exec', args: { language: 'sh', code: 'sleep 0.2; echo 42 > /outputs/data.csv; echo FINISHED_42' } },
    }
  })
  const deliveries: MainDeliveryEvent[] = []
  try {
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.base, model: 'sample', key: 'local' }))
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
      home,
      attachments,
      artifacts,
      sandbox,
      onMainDelivery: (ev) => {
        deliveries.push(ev)
      },
    })
    const topic = chat.createTopic('分析').id
    const id = randomUUID()
    expect(chat.ask({ id, topic, question: '生成文件' })).toBe(202)
    expect((await waitForTurnDone(chat, id)).state).toBe('done')
    await sandbox.waitForBackgroundJobs()
    await expect.poll(() => chat.timeline(topic).length, { timeout: 5000 }).toBe(2)
    const task = chat.timeline(topic)[1]!
    expect(task).toMatchObject({ kind: 'task', state: 'done', answer: '确认完成 42', artifacts: [{ title: 'data.csv' }] })
    expect(deliveries).toHaveLength(0)
    expect(chat.timeline(1)).toHaveLength(0)
    insertSandboxDelegation(db, id)
    expect(() =>
      db.prepare("INSERT INTO task_runs(id,delegation,state,turn,scheduledAt,created) VALUES('r','d','succeeded',?,1,1)").run(task.id),
    ).toThrow(/invalid delegation delivery/)
    expect(db.prepare('SELECT count(*) FROM chat_topics').pluck().get()).toBe(2)
  } finally {
    await sandbox.shutdown()
    await model.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 650_000)

test('服务进程退出后，孤立的真实容器在租约到期时自行删除', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-lease-'))
  try {
    const id = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      import {openDatabase} from './apps/server/src/database.ts'
      import {openAttachments} from './apps/server/src/modules/attachments/index.ts'
      import {openSandbox} from './apps/server/src/modules/sandbox/index.ts'
      const home = process.argv[1]
      const db = openDatabase(home)
      const sb = openSandbox(db, home, openAttachments(db,home), {idleTimeoutMs: 2400})
      const result = await sb.exec({topic:1, language:'sh', code:'sleep 3; echo active'})
      if (result.stdout.trim() !== 'active') throw Error(result.stderr)
      const id = db.prepare("SELECT containerId FROM sandbox_runs WHERE state='active'").pluck().get()
      process.stdout.write(id, () => process.exit(0))
    `,
        home,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    ).trim()
    expect(id).toMatch(/^[a-f0-9]{64}$/)
    const running = () => execFileSync('docker', ['ps', '-aq', '--filter', `id=${id}`], { encoding: 'utf8' }).trim()
    expect(running()).toBe(id.slice(0, 12))
    await expect.poll(running, { timeout: 8000, interval: 350 }).toBe('')
  } finally {
    const db = openDatabase(home)
    const restarted = openSandbox(db, home, openAttachments(db, home))
    await restarted.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 50_000)
