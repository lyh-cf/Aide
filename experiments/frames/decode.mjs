import { spawn } from 'node:child_process'
import { constants, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

export const frameBytes = 160 * 90 * 3
export const outputLimit = 3 * frameBytes

export function decoderArgs({ durationMs, format, paced }) {
  const interval = durationMs ? Math.max(1, durationMs / 3000) : 1
  const select = `select='isnan(prev_selected_t)+gte(t-start_t,selected_n*${interval})'`
  const fit = 'scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2'
  return [
    '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '16777216', '-filter_threads', '1',
    ...(paced ? ['-readrate', '4', '-readrate_initial_burst', '0.25'] : []),
    '-protocol_whitelist', 'fd', '-threads', '1', '-max_pixels', '2304000', '-f', format, '-i', 'fd:',
    '-map', '0:V:0', '-an', '-sn', '-dn', '-vf', `${select},${fit}`, '-fps_mode', 'passthrough',
    '-frames:v', '3', '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ]
}

export function checkOutput(data) {
  if (!data.length || data.length > outputLimit || data.length % frameBytes) throw Error('帧输出不完整或超限')
  return data
}

export async function extract(sample, root, signal, onLaunch, limit = outputLimit) {
  signal.throwIfAborted()
  const home = mkdtempSync(join(root, 'decode-'))
  let file
  try {
    file = await open(sample.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 128 * 1024 * 1024) throw Error('样本不可用')
    signal.throwIfAborted()
    const output = Buffer.alloc(Math.min(limit, outputLimit))
    let size = 0
    let failure
    const child = spawn('ffmpeg', decoderArgs(sample), {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LC_ALL: 'C' },
      stdio: [file.fd, 'pipe', 'ignore'],
    })
    const closed = new Promise((resolve) => child.once('close', resolve))
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    child.on('error', (error) => { failure ??= error })
    child.stdout.on('error', (error) => { failure ??= error; stop() })
    child.stdout.on('data', (chunk) => {
      if (failure || signal.aborted) return
      if (size + chunk.length > output.length) {
        failure = Error('帧输出超限')
        stop()
        return
      }
      size += chunk.copy(output, size)
    })
    signal.addEventListener('abort', stop, { once: true })
    try {
      if (signal.aborted) stop()
      onLaunch?.({ child, home })
      const code = await closed
      signal.throwIfAborted()
      if (failure) throw failure
      if (code !== 0) throw Error('视频解码失败')
      return checkOutput(output.subarray(0, size))
    } finally {
      signal.removeEventListener('abort', stop)
      stop()
      await closed
    }
  } finally {
    await file?.close()
    rmSync(home, { recursive: true, force: true })
    if (existsSync(home)) throw Error('解码目录未清理')
  }
}
