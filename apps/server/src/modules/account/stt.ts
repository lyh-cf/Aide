import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { SttConfig, SttInfo, normalizeModelBase } from '@aide/contracts'
import type { FetchLike } from './model.js'

const StoredSttSecret = z.object({
  reuseMainProvider: z.boolean().default(false),
  sttBase: z.string().optional(),
  sttModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/)
    .default('whisper-1'),
  sttKey: z
    .string()
    .trim()
    .regex(/^[!-~]{1,1024}$/)
    .optional(),
})

type MainConnection = () => { base: string; model: string; key: string } | null

// Minimal 0.1s 8kHz mono 16-bit PCM silent WAV (~1644 bytes) for validating /audio/transcriptions.
function silentTestWav(): Buffer {
  const sampleRate = 8000
  const dataBytes = (sampleRate / 10) * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

export function sttAccess(
  home: string,
  mainConnection: MainConnection,
  customFetch: FetchLike = fetch,
) {
  const defaultBase =
    normalizeModelBase(process.env.AIDE_STT_BASE ?? process.env.AIDE_MODEL_BASE ?? 'https://api.openai.com/v1') ??
    'https://api.openai.com/v1'
  const file = join(home, 'stt.secret')

  function readSaved() {
    if (!existsSync(file)) return null
    try {
      const parsed = StoredSttSecret.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  function connection(): { base: string; model: string; key: string } | null {
    const saved = readSaved()
    if (saved) {
      if (saved.reuseMainProvider) {
        const main = mainConnection()
        if (!main) return null
        return { base: main.base, model: saved.sttModel, key: main.key }
      }
      const base = saved.sttBase ? normalizeModelBase(saved.sttBase) : null
      if (!base || !saved.sttKey) return null
      return { base, model: saved.sttModel, key: saved.sttKey }
    }
    const envBase = process.env.AIDE_STT_BASE ? normalizeModelBase(process.env.AIDE_STT_BASE) : null
    const envKey = process.env.AIDE_STT_KEY?.trim()
    if (envBase && envKey) {
      return { base: envBase, model: process.env.AIDE_STT_MODEL?.trim() || 'whisper-1', key: envKey }
    }
    return null
  }

  function info(): SttInfo {
    const saved = readSaved()
    const conn = connection()
    const main = mainConnection()
    const baseDisplay = saved?.reuseMainProvider
      ? (main?.base ?? defaultBase)
      : (saved?.sttBase ? (normalizeModelBase(saved.sttBase) ?? defaultBase) : (conn?.base ?? defaultBase))
    return SttInfo.parse({
      mode: conn ? 'cloud' : 'off',
      configured: Boolean(conn),
      reuseMainProvider: Boolean(saved?.reuseMainProvider),
      sttBase: baseDisplay,
      sttModel: saved?.sttModel ?? conn?.model ?? null,
      localAvailable: process.platform === 'darwin',
    })
  }

  function resolveCandidate(config: SttConfig) {
    const saved = readSaved()
    if (config.reuseMainProvider) {
      const main = mainConnection()
      if (!main) return 400 as const
      return {
        reuseMainProvider: true,
        targetBase: main.base,
        key: main.key,
        model: config.sttModel,
      }
    }
    const rawBase = config.sttBase ?? saved?.sttBase ?? defaultBase
    const targetBase = normalizeModelBase(rawBase)
    if (!targetBase) return 422 as const
    const savedBase = saved?.sttBase ? normalizeModelBase(saved.sttBase) : null
    const key =
      config.sttKey ||
      (!saved?.reuseMainProvider && savedBase === targetBase ? (saved?.sttKey ?? '') : '')
    if (!key) return 400 as const
    return {
      reuseMainProvider: false,
      targetBase,
      key,
      model: config.sttModel,
    }
  }

  async function verify(config: SttConfig, valid: () => boolean) {
    const resolved = resolveCandidate(config)
    if (typeof resolved === 'number') return resolved
    const signal = AbortSignal.timeout(Number(process.env.AIDE_MODEL_TIMEOUT ?? 15000))
    try {
      const form = new FormData()
      form.append('model', resolved.model)
      form.append('file', new Blob([new Uint8Array(silentTestWav())], { type: 'audio/wav' }), 'ping.wav')
      const res = await customFetch(`${resolved.targetBase}/audio/transcriptions`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${resolved.key}` },
        body: form,
      })
      if (!res.ok) {
        await res.body?.cancel()
        if (res.status === 401 || res.status === 403) return 403 as const
        return 502 as const
      }
      await res.body?.cancel()
    } catch {
      return (signal.aborted ? 504 : 502) as 502 | 504
    }
    if (!valid()) return 401 as const
    const tmp = `${file}.${randomUUID()}`
    const toStore = resolved.reuseMainProvider
      ? {
          reuseMainProvider: true,
          sttModel: resolved.model,
        }
      : {
          reuseMainProvider: false,
          sttBase: resolved.targetBase,
          sttModel: resolved.model,
          sttKey: resolved.key,
        }
    writeFileSync(tmp, JSON.stringify(toStore), { mode: 0o600, flag: 'wx', flush: true })
    renameSync(tmp, file)
    return 204 as const
  }

  function clear() {
    rmSync(file, { force: true })
  }

  return {
    connection,
    info,
    verify,
    clear,
  }
}

export type SttAccess = ReturnType<typeof sttAccess>
