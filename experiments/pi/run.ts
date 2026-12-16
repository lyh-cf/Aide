import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
        { timeout: 10000, encoding: 'utf8' },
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
