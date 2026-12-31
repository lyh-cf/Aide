import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const SLOT_NAME = /^[a-zA-Z0-9._-]{1,64}$/
const SAFE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

const VaultEntrySchema = z.object({
  secret: z.string().min(8).max(4096),
  note: z.string().max(240).optional(),
  updatedAt: z.number().int().nonnegative(),
})

const VaultFileSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), VaultEntrySchema),
})

type VaultFile = z.infer<typeof VaultFileSchema>

export type CredentialSlotSummary = {
  slot: string
  note?: string
  updatedAt: number
}

/**
 * Host-side CredentialVault for custom / MCP tools (Anthropic Secure Deployment "Custom tools" pattern).
 * Stored in `<home>/credentials.secret` (mode 0600):
 * - Automatically picked up by collectForbiddenSecrets(home) (all `secret` fields in `*.secret` files),
 *   so any accidental secret echo in tool outputs trips inference-guard before reaching the LLM.
 * - Automatically excluded from backups (`*.secret`).
 * - NEVER mounted into sandbox containers and NEVER injected by sandbox/proxy.ts.
 */
export function openCredentialVault(home: string) {
  const filePath = join(home, 'credentials.secret')

  function readStore(): VaultFile {
    if (!existsSync(filePath)) return { version: 1, entries: {} }
    const fd = openSync(filePath, SAFE_READ_FLAGS)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw Error('凭据库文件必须是独立的普通文件')
      const raw = readFileSync(fd, 'utf8').trim()
      if (!raw) return { version: 1, entries: {} }
      const parsed = VaultFileSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) throw Error('凭据库格式无效')
      return parsed.data
    } finally {
      closeSync(fd)
    }
  }

  function writeStore(store: VaultFile) {
    const tmp = `${filePath}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600, encoding: 'utf8' })
    try {
      chmodSync(tmp, 0o600)
      renameSync(tmp, filePath)
      chmodSync(filePath, 0o600)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {}
      throw error
    }
  }

  function assertValidSlot(slot: string) {
    if (!SLOT_NAME.test(slot)) throw Error(`凭据槽位名无效：${slot}`)
  }

  function get(slot: string): string | null {
    assertValidSlot(slot)
    const store = readStore()
    return store.entries[slot]?.secret ?? null
  }

  function has(slot: string): boolean {
    assertValidSlot(slot)
    return Boolean(readStore().entries[slot])
  }

  function set(slot: string, secret: string, note?: string, now = Date.now()): void {
    assertValidSlot(slot)
    const trimmed = secret.trim()
    if (trimmed.length < 8 || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
      throw Error('凭据值必须为 8 至 4096 个有效字符，且不得包含换行或空字符')
    }
    const store = readStore()
    store.entries[slot] = {
      secret: trimmed,
      ...(note?.trim() ? { note: note.trim().slice(0, 240) } : {}),
      updatedAt: Math.floor(now),
    }
    writeStore(store)
  }

  function remove(slot: string): boolean {
    assertValidSlot(slot)
    const store = readStore()
    if (!Object.hasOwn(store.entries, slot)) return false
    delete store.entries[slot]
    writeStore(store)
    return true
  }

  function listSlots(): CredentialSlotSummary[] {
    const store = readStore()
    return Object.entries(store.entries)
      .map(([slot, entry]) => ({
        slot,
        ...(entry.note ? { note: entry.note } : {}),
        updatedAt: entry.updatedAt,
      }))
      .sort((a, b) => a.slot.localeCompare(b.slot))
  }

  return {
    filePath,
    get,
    has,
    set,
    remove,
    listSlots,
  }
}

export type CredentialVault = ReturnType<typeof openCredentialVault>
