import { embeddingAccess } from './embedding.js'
import { modelAccess, type FetchLike } from './model.js'
import Database from 'better-sqlite3'
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { Profile } from '@aide/contracts'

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
  const initialized = () => !!db.prepare('SELECT 1 FROM account').get()
  const sessions = new Map<string, number>()
  function issue() {
    const token = randomBytes(32).toString('hex')
    for (const [id, expires] of sessions)
      if (expires <= Date.now()) sessions.delete(id)
    sessions.set(token, Date.now() + 86400000)
    return token
  }
  const valid = (token: string) => (sessions.get(token) ?? 0) > Date.now()
  const model = modelAccess(home, customFetch)
  const embedding = embeddingAccess(home, () => model.connection(), customFetch)
  return {
    valid,
    model,
    embedding,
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
    logout(token: string) {
      sessions.delete(token)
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
      // 旧版页面提交的资料不带回答要求，此时沿用已保存的内容，避免被清空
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
