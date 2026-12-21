import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Attachment, ChatImage } from '@aide/contracts'
import { readImageHeader } from './image-header.js'

const executable = fileURLToPath(new URL('../../../dist/image-input', import.meta.url))
const unavailable = '本机没有可用的图片识字程序，请在 macOS 上构建并启动服务。'
const invalid = '图片已损坏或格式不受支持，请改用静态 PNG、JPEG 或 WebP。'
const maxVisionBytes = 2 * 1024 * 1024

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp'
export type Picture =
  | { mode: 'text'; text: string; truncated: boolean }
  | { mode: 'vision'; jpeg: string; mimeType?: ImageMime }

export async function prepareImage(
  handle: FileHandle,
  file: typeof Attachment._output,
  mode: typeof ChatImage._output['mode'] | 'thumbnail',
  signal: AbortSignal,
  options: { cacheDir?: string; platform?: NodeJS.Platform } = {},
): Promise<Picture | string> {
  const platform = options.platform ?? process.platform
  if (file.bytes > 12 * 1024 * 1024) return '图片提问最多支持 12 MiB，请缩小后再试。'
  const header = await readImageHeader(handle, file.bytes)
  if (!header || header === 'unknown') return invalid
  if (header.width > 16384 || header.height > 16384 || header.width * header.height > 16777216)
    return '图片像素过多，请裁剪后再提问。'
  const data = Buffer.alloc(file.bytes)
  for (let offset = 0; offset < data.length;) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
    if (!bytesRead) return invalid
    offset += bytesRead
  }
  if (createHash('sha256').update(data).digest('hex') !== file.digest) return '原件已变化，请重新选择图片。'
  signal.throwIfAborted()

  if (platform !== 'darwin') {
    if (mode === 'text') return unavailable
    if (data.length > maxVisionBytes) return '缩放后的图片仍超过 2 MiB，请裁剪后再试。'
    return { mode: 'vision', jpeg: data.toString('base64'), mimeType: header.type }
  }

  const cacheFile = options.cacheDir
    ? join(options.cacheDir, `${file.digest}-${mode}.${mode === 'text' ? 'json' : 'jpg'}`)
    : null
  if (cacheFile && existsSync(cacheFile)) {
    try {
      if (mode === 'text') {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) as { text: string; truncated: boolean }
        if (typeof cached.text === 'string' && cached.text.length > 0)
          return { mode: 'text', text: cached.text, truncated: Boolean(cached.truncated) }
      } else {
        const bytes = readFileSync(cacheFile)
        if (bytes.length > 0 && bytes.length <= maxVisionBytes)
          return { mode: 'vision', jpeg: bytes.toString('base64'), mimeType: 'image/jpeg' }
      }
    } catch {}
  }

  return new Promise<Picture | string>((resolve) => {
    const child = execFile(executable, [mode], {
      signal, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: maxVisionBytes,
      encoding: 'buffer', env: { PATH: '/usr/bin:/bin' },
    }, (error, output) => {
      if (error?.code === 'ENOENT') {
        if (mode !== 'text' && data.length <= maxVisionBytes)
          return resolve({ mode: 'vision', jpeg: data.toString('base64'), mimeType: header.type })
        return resolve(unavailable)
      }
      if (error?.code === 4) return resolve('没有识别到文字。')
      if (error?.code === 3) return resolve('缩放后的图片仍超过 2 MiB，请裁剪后再试。')
      if (error?.code === 2) return resolve(invalid)
      if (error || !output.length) return resolve('本机处理图片失败或超时，请裁剪后重试。')
      if (mode !== 'text') {
        if (cacheFile) {
          try {
            mkdirSync(options.cacheDir!, { recursive: true, mode: 0o700 })
            writeFileSync(cacheFile, output, { mode: 0o600 })
          } catch {}
        }
        return resolve({ mode: 'vision', jpeg: output.toString('base64'), mimeType: 'image/jpeg' })
      }
      const raw = output.toString('utf8')
      const result: Picture = {
        mode: 'text',
        text: raw.slice(0, 12000).replace(/[\uD800-\uDBFF]$/, ''),
        truncated: raw.length > 12000,
      }
      if (cacheFile) {
        try {
          mkdirSync(options.cacheDir!, { recursive: true, mode: 0o700 })
          writeFileSync(cacheFile, JSON.stringify({ text: result.text, truncated: result.truncated }), { mode: 0o600 })
        } catch {}
      }
      resolve(result)
    })
    child.stdin?.on('error', () => child.kill('SIGKILL'))
    child.stdin?.end(data)
  })
}
