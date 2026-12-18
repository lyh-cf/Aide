import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 每个阶段的子进程最多运行这么久；一次运行最多两个阶段（崩溃、恢复），测试超时用 RUN_MS
const PHASE_MS = 10000
export const RUN_MS = 2 * PHASE_MS

export function run(mode: string, fault: string) {
  const dir = mkdtempSync(join(tmpdir(), 'aide-pi-'))
  try {
    for (const phase of fault === 'none' ? ['normal'] : ['crash', 'recover']) {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(new URL('./child.ts', import.meta.url)),
          dir,
          mode,
          fault,
          phase,
        ],
        { timeout: PHASE_MS, encoding: 'utf8' },
      )
      if (phase === 'crash' ? result.signal !== 'SIGKILL' : result.status !== 0)
        throw Error(result.stderr + result.signal + result.error)
    }
    const events = readFileSync(join(dir, 'trace'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const data = (type: string) =>
      events.filter((e) => e.type === type).map((e) => e.value)
    return {
      mode,
      fault,
      finished: data('finish'),
      requests: data('request'),
      events,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
