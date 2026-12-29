import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isRasterImage, MAX_ATTACHMENT_BYTES, type Attachment } from '@aide/contracts'
import { fileDigest, readCachedFile, readFlags } from './file-io.js'

const executable = fileURLToPath(new URL('../../../dist/image-input', import.meta.url))
const unavailable = '本机没有可用的图片识字程序。'
const invalid = '图片已损坏或格式不受支持，请尝试其他图片。'
const maxVisionBytes = 2 * 1024 * 1024
const run = promisify(execFile)

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp'
export type OcrStatus = 'ok' | 'empty' | 'unavailable' | 'failed'
export type OcrRecognition = { status: OcrStatus; text: string }
export type Picture =
  { mode: 'text'; text: string; truncated: boolean; ocrStatus?: OcrStatus } | { mode: 'vision'; jpeg: string; mimeType?: ImageMime }

async function convert(
  path: string,
  mode: Picture['mode'] | 'thumbnail',
  signal: AbortSignal,
  platform: NodeJS.Platform,
): Promise<Buffer> {
  const native = platform === 'darwin' && existsSync(executable)
  const edge = mode === 'thumbnail' ? 320 : 1568
  const args = native
    ? mode === 'text'
      ? ['text', path]
      : ['vision', path, String(edge)]
    : [
        '-nostdin',
        '-v',
        'error',
        '-threads',
        '1',
        '-filter_threads',
        '1',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        'bmp_pipe,gif,gif_pipe,tiff_pipe,png_pipe,jpeg_pipe,webp_pipe,mov',
        '-i',
        path,
        '-frames:v',
        '1',
        '-an',
        '-sn',
        '-vf',
        `scale=w='min(iw,${edge})':h='min(ih,${edge})':force_original_aspect_ratio=decrease`,
        '-c:v',
        'mjpeg',
        '-threads:v',
        '1',
        '-q:v',
        '4',
        '-f',
        'image2pipe',
        'pipe:1',
      ]
  const { stdout } = await run(native ? executable : 'ffmpeg', args, {
    signal,
    timeout: 20_000,
    killSignal: 'SIGKILL',
    maxBuffer: maxVisionBytes,
    encoding: 'buffer',
    env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
  })
  return stdout
}

function decode(bytes: Buffer, text: boolean): Picture | string {
  if (text) {
    const raw = bytes.toString('utf8').trim()
    if (!raw) return '没有识别到文字。'
    return { mode: 'text', text: raw.slice(0, 12000).replace(/[\uD800-\uDBFF]$/, ''), truncated: raw.length > 12000 }
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return invalid
  return { mode: 'vision', jpeg: bytes.toString('base64'), mimeType: 'image/jpeg' }
}

export async function prepareImage(
  path: string,
  file: typeof Attachment._output,
  mode: Picture['mode'] | 'thumbnail',
  signal: AbortSignal,
  options: { cacheDir?: string; platform?: NodeJS.Platform } = {},
): Promise<Picture | string> {
  signal.throwIfAborted()
  const platform = options.platform ?? process.platform
  const text = mode === 'text'
  if (text && (platform !== 'darwin' || !existsSync(executable))) return unavailable
  const stat = await lstat(path).catch(() => null)
  if (
    !isRasterImage(file.type) ||
    !stat?.isFile() ||
    stat.size <= 0 ||
    stat.size !== file.bytes ||
    stat.size > MAX_ATTACHMENT_BYTES ||
    !/^[0-9a-f]{64}$/.test(file.digest)
  )
    return invalid
  const cache = options.cacheDir && join(options.cacheDir, `${file.digest}-${text ? 'text-v2.txt' : `${mode}.jpg`}`)
  if (cache) {
    const bytes = await readCachedFile(cache, maxVisionBytes)
    signal.throwIfAborted()
    const cached = bytes && decode(bytes, text)
    if (cached && typeof cached !== 'string') return cached
  }
  try {
    const handle = await open(path, readFlags)
    try {
      const current = await handle.stat()
      if (!current.isFile() || current.size !== file.bytes || await fileDigest(handle, file.bytes, signal) !== file.digest)
        return invalid
    } finally {
      await handle.close()
    }
    const bytes = await convert(path, mode, signal, platform)
    const result = decode(bytes, text)
    if (cache && options.cacheDir && typeof result !== 'string') {
      await mkdir(options.cacheDir, { recursive: true, mode: 0o700 })
        .then(() => writeFile(cache, bytes, { mode: 0o600, flag: 'wx' }))
        .catch(() => {})
    }
    return result
  } catch (cause) {
    signal.throwIfAborted()
    const code = (cause as { code?: number | string }).code
    if (code === 4) return '没有识别到文字。'
    if (code === 3 || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '缩放后的图片仍超过 2 MiB。'
    if (code === 'ENOENT') return '本机未安装 ffmpeg，无法缩放图片。'
    return invalid
  }
}

export function isLocalOcrAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' && existsSync(executable)
}

export async function recognizeImageDetailed(data: string, signal: AbortSignal): Promise<OcrRecognition> {
  if (!isLocalOcrAvailable()) return { status: 'unavailable', text: unavailable }
  if (data.length > Math.ceil(maxVisionBytes / 3) * 4) return { status: 'failed', text: invalid }
  const dir = await mkdtemp(join(tmpdir(), 'aide-ocr-'))
  try {
    const path = join(dir, 'frame')
    await writeFile(path, data, { encoding: 'base64', mode: 0o600 })
    const result = decode(await convert(path, 'text', signal, process.platform), true)
    return typeof result === 'object' && result.mode === 'text'
      ? { status: 'ok', text: result.text }
      : { status: 'empty', text: '没有识别到文字。' }
  } catch {
    signal.throwIfAborted()
    return { status: 'failed', text: '未能从图片中识别文字。' }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// The model payload only contains a bounded derivative, including for video tool results.
export async function recognizeImagePart(data: string, signal: AbortSignal): Promise<string> {
  return (await recognizeImageDetailed(data, signal)).text
}

export async function prepareVisionImageInput(
  attachments: { picture(id: string, mode: 'vision', signal: AbortSignal): Promise<Picture | string> },
  id: string,
  signal = new AbortController().signal,
) {
  const picture = await attachments.picture(id, 'vision', signal)
  if (typeof picture === 'string' || picture.mode !== 'vision')
    throw Error(typeof picture === 'string' ? picture : invalid)
  return { ...picture, dataUrl: `data:image/jpeg;base64,${picture.jpeg}` }
}
