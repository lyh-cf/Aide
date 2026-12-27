import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fchmodSync, fstatSync, ftruncateSync, openSync, readdirSync, readFileSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'

const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK

export function ensureCanarySecret(home: string) {
  const fd = openSync(join(home, '.canary.secret'), safeOpen | constants.O_CREAT | constants.O_RDWR, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw Error('蜜罐文件必须是独立的普通文件')
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
    if (readFileSync(fd, 'utf8').trim().length < 8) {
      const token = 'aide-canary-' + randomBytes(16).toString('hex')
      writeSync(fd, token, 0, 'utf8')
      ftruncateSync(fd, token.length)
    }
  } finally {
    closeSync(fd)
  }
}

export function collectForbiddenSecrets(home: string, key?: string): string[] {
  const values = new Set<string>()
  function add(value: string) {
    const secret = value.trim()
    if (secret.length >= 8) values.add(secret)
  }
  function visit(value: unknown, field: string) {
    if (typeof value === 'string') {
      if (/(?:key|token|secret|password|passphrase|credential|authorization)$/i.test(field) && field !== 'publicKey') add(value)
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, field)
    } else if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) visit(item, name)
    }
  }
  if (key) add(key)
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.secret')) continue
    const fd = openSync(join(home, entry.name), safeOpen | constants.O_RDONLY)
    try {
      if (!fstatSync(fd).isFile()) continue
      const raw = readFileSync(fd, 'utf8').trim()
      if (/^[{["]/.test(raw)) {
        try {
          visit(JSON.parse(raw), 'secret')
          continue
        } catch {}
      }
      add(raw)
    } finally {
      closeSync(fd)
    }
  }
  return [...values].sort((a, b) => b.length - a.length)
}
