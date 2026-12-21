import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect } from 'vitest'
import { hasFfmpegBinary } from '../apps/server/src/modules/attachments/index.js'
import {
  MiB,
  PASSWORD,
  SERVER_ENTRY,
  WEB_INDEX,
  type ChatMessage,
  readBody,
  listenLocal,
  ssePayload,
  readProcessRssMiB,
  percentile,
  spawnCompiledServer,
  hasImageUrlPart,
  streamUploadLargeMp4,
} from './v2-acceptance-fixture.js'

export async function verifyLargeMedia() {
  expect(existsSync(SERVER_ENTRY)).toBe(true)
  expect(existsSync(WEB_INDEX)).toBe(true)
  expect(hasFfmpegBinary()).toBe(true)

  const homeDir = mkdtempSync(join(tmpdir(), 'aide-v2-rss-130mb-'))
  const synthAvMp4Path = join(homeDir, 'synth-av-base.mp4')
  const ffGen = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=320x180:r=10:d=2.4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=2.4',
      '-threads',
      '1',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      '-y',
      synthAvMp4Path,
    ],
    {
      encoding: 'utf8',
      timeout: 20_000,
      env: { PATH: process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: homeDir, TMPDIR: homeDir, LC_ALL: 'C' },
    },
  )
  expect(ffGen.status, ffGen.stderr).toBe(0)

  let targetAttachmentId = ''
  let sawInjectedContactSheet = false
  let sawExtracted16kAudio = false
  let lastInspectToolText = ''

  const modelServer = createServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8')
    const parsed = JSON.parse(raw || '{}') as {
      stream?: boolean
      messages?: ChatMessage[]
    }
    if (!parsed.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages = parsed.messages ?? []
    const toolMsgs = messages.filter((m) => m.role === 'tool')
    if (toolMsgs.length === 0) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        ssePayload(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_inspect_130mb',
                type: 'function',
                function: {
                  name: 'inspect_media',
                  arguments: JSON.stringify({ attachment_id: targetAttachmentId }),
                },
              },
            ],
          },
          'tool_calls',
        ),
      )
      return
    }
    lastInspectToolText = String(toolMsgs[0]?.content ?? '')
    sawInjectedContactSheet = messages.some(
      (m) => m.role === 'user' && hasImageUrlPart(m.content),
    )
    sawExtracted16kAudio =
      lastInspectToolText.includes('16kHz 单声道') &&
      !lastInspectToolText.includes('未检测到音轨')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      ssePayload(
        {
          role: 'assistant',
          content:
            sawInjectedContactSheet && sawExtracted16kAudio
              ? '已完成 130 MiB 音视频关键帧与 16kHz 音轨拆解，画面分辨率 320×180。'
              : `拆解不完整（sheet=${sawInjectedContactSheet}, audio=${sawExtracted16kAudio}）`,
        },
        'stop',
      ),
    )
  })
  const modelOrigin = await listenLocal(modelServer)
  writeFileSync(
    join(homeDir, 'model.secret'),
    JSON.stringify({ base: `${modelOrigin}/v1`, model: 'v2-rss-model', key: 'sk-rss-test' }),
    { mode: 0o600 },
  )

  const server = await spawnCompiledServer(homeDir, {
    AIDE_MODEL_BASE: `${modelOrigin}/v1`,
  })

  try {
    const setupRes = await fetch(`${server.origin}/api/setup`, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    })
    expect(setupRes.status).toBe(204)
    const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toContain('aide=')

    const warmStatus = await fetch(`${server.origin}/api/status`)
    expect(warmStatus.status).toBe(200)
    await new Promise((r) => setTimeout(r, 80))

    const baselineRssMiB = await readProcessRssMiB(server.pid)
    expect(baselineRssMiB).not.toBeNull()

    const rssSamplesMiB: number[] = []
    const statusLatenciesMs: number[] = []
    let sampling = true

    const rssLoop = (async () => {
      while (sampling) {
        const sample = await readProcessRssMiB(server.pid)
        if (sample !== null) rssSamplesMiB.push(sample)
        await new Promise((r) => setTimeout(r, 20))
      }
    })()

    const statusLoop = (async () => {
      while (sampling) {
        const t0 = performance.now()
        const res = await fetch(`${server.origin}/api/status`)
        const elapsed = performance.now() - t0
        expect(res.status).toBe(200)
        const payload = (await res.json()) as { status: string }
        expect(payload.status).toBe('online')
        statusLatenciesMs.push(elapsed)
        await new Promise((r) => setTimeout(r, 35))
      }
    })()

    const totalBytes = 130 * MiB
    expect(totalBytes).toBeGreaterThanOrEqual(128 * MiB)
    const baseMp4 = readFileSync(synthAvMp4Path)
    const uploaded = await streamUploadLargeMp4({
      origin: server.origin,
      cookie,
      totalBytes,
      baseMp4,
    })
    expect(uploaded.status).toBe(201)
    expect(uploaded.file.bytes).toBe(totalBytes)
    expect(uploaded.file.digest).toBe(uploaded.expectedDigest)
    expect(statSync(join(homeDir, 'attachments', uploaded.file.id)).size).toBe(totalBytes)
    targetAttachmentId = uploaded.file.id

    const headerRes = await fetch(
      `${server.origin}/api/private/attachments/${uploaded.file.id}/video-header`,
      { headers: { cookie } },
    )
    expect(headerRes.status).toBe(200)
    const parsedHeader = (await headerRes.json()) as {
      type: string
      width: number
      height: number
      durationMs: number | null
    }
    expect(parsedHeader).toMatchObject({
      type: 'video/mp4',
      width: 320,
      height: 180,
    })
    expect(parsedHeader.durationMs).toBeGreaterThanOrEqual(2300)

    const turnId = randomUUID()
    const askRes = await fetch(`${server.origin}/api/private/chat`, {
      method: 'POST',
      headers: {
        origin: server.origin,
        cookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        id: turnId,
        topic: 1,
        question: '请拆解并分析这段 130 MiB 音视频的关键帧画面与音轨',
        files: [
          {
            id: uploaded.file.id,
            name: uploaded.file.name,
            mime: uploaded.file.type,
            size: uploaded.file.bytes,
          },
        ],
      }),
    })
    expect(askRes.status).toBe(202)

    let finishedAnswer = ''
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      const tlRes = await fetch(`${server.origin}/api/private/chat?topic=1`, {
        headers: { cookie },
      })
      expect(tlRes.status).toBe(200)
      const turns = (await tlRes.json()) as {
        id: string
        state: string
        answer: string
      }[]
      const current = turns.find((t) => t.id === turnId)
      if (current && current.state !== 'writing') {
        expect(current.state).toBe('done')
        finishedAnswer = current.answer
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }

    sampling = false
    await Promise.all([rssLoop, statusLoop])
    await new Promise((r) => setTimeout(r, 120))
    const settledRssMiB = (await readProcessRssMiB(server.pid)) ?? baselineRssMiB!

    expect(finishedAnswer).toContain('已完成 130 MiB 音视频关键帧与 16kHz 音轨拆解')
    expect(sawInjectedContactSheet).toBe(true)
    expect(sawExtracted16kAudio, lastInspectToolText).toBe(true)
    expect(rssSamplesMiB.length).toBeGreaterThanOrEqual(4)
    expect(statusLatenciesMs.length).toBeGreaterThanOrEqual(3)

    const peakRssMiB = Math.max(baselineRssMiB!, ...rssSamplesMiB, settledRssMiB)
    const peakDeltaMiB = peakRssMiB - baselineRssMiB!
    const settledDeltaMiB = settledRssMiB - baselineRssMiB!
    const p50StatusMs = percentile(statusLatenciesMs, 50)
    const p95StatusMs = percentile(statusLatenciesMs, 95)
    const maxStatusMs = Math.max(...statusLatenciesMs)

    const benchSummary = {
      benchmark: 'm6-130mib-av-rss-pressure',
      uploadMiB: 130,
      uploadBytes: totalBytes,
      uploadDurationMs: Math.round(uploaded.uploadDurationMs * 100) / 100,
      sawInjectedContactSheet,
      sawExtracted16kAudio,
      baselineRssMiB: Math.round(baselineRssMiB! * 100) / 100,
      peakRssMiB: Math.round(peakRssMiB * 100) / 100,
      settledRssMiB: Math.round(settledRssMiB * 100) / 100,
      peakDeltaMiB: Math.round(peakDeltaMiB * 100) / 100,
      settledDeltaMiB: Math.round(settledDeltaMiB * 100) / 100,
      rssSamples: rssSamplesMiB.length,
      statusSamples: statusLatenciesMs.length,
      statusLatencyMs: {
        min: Math.round(Math.min(...statusLatenciesMs) * 100) / 100,
        p50: Math.round(p50StatusMs * 100) / 100,
        p95: Math.round(p95StatusMs * 100) / 100,
        max: Math.round(maxStatusMs * 100) / 100,
      },
    }
    console.info(JSON.stringify(benchSummary))

    const benchOut = process.env.AIDE_BENCH_OUT?.trim()
    if (benchOut) {
      writeFileSync(benchOut, JSON.stringify(benchSummary, null, 2))
    }

    expect(peakDeltaMiB).toBeLessThan(100)
    expect(settledDeltaMiB).toBeLessThan(100)
    expect(p95StatusMs).toBeLessThan(500)
  } finally {
    await server.stop()
    modelServer.closeAllConnections()
    modelServer.close()
    rmSync(homeDir, { recursive: true, force: true })
  }
}
