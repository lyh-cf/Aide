import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function makeSamples(home) {
  const samples = new Map()
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, LC_ALL: 'C' }
  const run = (args) => execFileSync('ffmpeg', args, { cwd: home, env, timeout: 15000 })
  const version = run(['-version']).toString().split('\n')[0]
  function register(key, name, durationMs) {
    const path = join(home, name)
    samples.set(key, { path, digest: digest(path), durationMs, format: name.endsWith('.webm') ? 'matroska' : 'mov' })
  }
  for (const [name, ms] of [['blue.mp4', 1250], ['green.webm', 1600]]) {
    copyFileSync(new URL(`../attachments/${name}`, import.meta.url), join(home, name))
    register(name, name, ms)
  }
  for (const [key, size] of [['360p', '640x360'], ['1080p', '1920x1080']]) {
    const clips = ['red', 'lime', 'blue'].map((color, i) => `color=c=${color}:s=${size}:r=4:d=2[${i}]`)
    run(['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `${clips.join(';')};[0][1][2]concat=n=3:v=1:a=0`,
      '-threads', '1', '-c:v', 'mpeg4', `${key}.mp4`])
    register(key, `${key}.mp4`, 6000)
  }
  for (const [key, size] of [['4k', '3840x2160'], ['short', '90x160']]) {
    run(['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=c=red:s=${size}:r=10:d=0.1`,
      '-threads', '1', '-c:v', 'mpeg4', `${key}.mp4`])
    register(key, `${key}.mp4`, 100)
  }
  writeFileSync(join(home, 'invalid.mp4'), '合成的非视频样本')
  register('invalid', 'invalid.mp4', null)
  return { version, samples }
}
