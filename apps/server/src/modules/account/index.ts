import { embeddingAccess } from './embedding.js'
import { rerankAccess } from './rerank.js'
import { sttAccess } from './stt.js'
import { modelAccess, type FetchLike } from './model.js'
import { ensureCanarySecret } from './secrets.js'
import Database from 'better-sqlite3'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { Profile } from '@aide/contracts'

export { collectForbiddenSecrets, ensureCanarySecret } from './secrets.js'
export type { EmbeddingRuntimeInspector, RetrievalScopeName } from './embedding.js'
export type { RerankAccess, RerankOutcome } from './rerank.js'
export type { SttAccess } from './stt.js'

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    ),
  )
}

export function openAccount(
  home: string,
  db: Database.Database,
  customFetch?: FetchLike,
) {
  ensureCanarySecret(home)
  const initialized = () => !!db.prepare('SELECT 1 FROM account').get()
  const revocations = new Set<(tokenDigest: string) => void>()
  const digest = (token: string) => createHash('sha256').update(token).digest('hex')
  function issue() {
    const token = randomBytes(32).toString('hex')
    const now = Date.now()
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
    db.prepare('INSERT INTO sessions(digest,expires) VALUES(?,?)').run(digest(token), now + 86400000)
    return token
  }
  const activeSession = db.prepare('SELECT 1 FROM sessions WHERE digest=? AND expires>?')
  const valid = (token: string) => Boolean(token && activeSession.get(digest(token), Date.now()))
  const model = modelAccess(home, customFetch)
  const embedding = embeddingAccess(home, () => model.connection(), customFetch)
  const rerank = rerankAccess(home, () => model.connection(), customFetch)
  const stt = sttAccess(home, () => model.connection(), customFetch)
  return {
    valid,
    model,
    embedding,
    rerank,
    stt,
    profile() {
      const raw = db.prepare('SELECT profile FROM account').pluck().get()
      return typeof raw === 'string' ? Profile.parse(JSON.parse(raw)) : null
    },
    async setup(password: string) {
      if (initialized()) return null
      const salt = randomBytes(16).toString('hex')
      const hash = await derive(password, salt)
      const profile = JSON.stringify({
        name: 'Aide',
        avatar: '🌿',
        nickname: '',
      })
      return db
        .prepare('INSERT OR IGNORE INTO account VALUES(1,?,?,?)')
        .run(salt, hash, profile).changes
        ? issue()
        : null
    },
    async login(password: string) {
      const row = db.prepare('SELECT salt,hash FROM account').get() as
        { salt: string; hash: Buffer } | undefined
      if (!row) return null
      return timingSafeEqual(await derive(password, row.salt), row.hash)
        ? issue()
        : null
    },
    digest,
    onRevokeSession(listener: (tokenDigest: string) => void) {
      revocations.add(listener)
      return () => revocations.delete(listener)
    },
    logout(token: string) {
      const id = digest(token)
      db.prepare('DELETE FROM sessions WHERE digest=?').run(id)
      for (const listener of revocations) listener(id)
    },
    session(token: string) {
      const raw = valid(token)
        ? db.prepare('SELECT profile FROM account').pluck().get()
        : null
      return {
        initialized: initialized(),
        profile:
          typeof raw === 'string' ? Profile.parse(JSON.parse(raw)) : null,
      }
    },
    update(profile: typeof Profile._output) {
      const raw = db.prepare('SELECT profile FROM account').pluck().get()
      const previous = typeof raw === 'string' ? Profile.parse(JSON.parse(raw)) : null
      const instructions = profile.instructions ?? previous?.instructions
      db.prepare('UPDATE account SET profile=? WHERE id=1').run(
        JSON.stringify({ ...profile, ...(instructions ? { instructions } : {}) }),
      )
    },
  }
}
export type Account = ReturnType<typeof openAccount>
