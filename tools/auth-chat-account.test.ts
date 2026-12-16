import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryResult } from '@aide/contracts'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function createApp() {
  const home = mkdtempSync(join(tmpdir(), 'aide-auth-chat-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  cleanups.push(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return accountRoutes(account)
}

async function setupAccount(app: ReturnType<typeof createApp>) {
  const response = await app.request('http://127.0.0.1/setup', {
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ password: 'test-only-passphrase' }),
  })
  expect(response.status).toBe(204)
  return response.headers.get('set-cookie')!.split(';')[0]!
}

describe('账户与普通对话边界', () => {
  it('拒绝全空白密码建号，且不初始化账户', async () => {
    const app = createApp()
    const setup = await app.request('http://127.0.0.1/setup', {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ password: ' '.repeat(12) }),
    })
    expect(setup.status).toBe(400)
    const session = await (await app.request('http://127.0.0.1/session')).json()
    expect(session).toEqual({ initialized: false, profile: null })
    expect(await setupAccount(app)).toContain('aide=')
  })

  it('接受带 charset 参数的 JSON，同时拒绝非 JSON、跨源和未认证写入', async () => {
    const app = createApp()
    const cookie = await setupAccount(app)
    const body = JSON.stringify({ name: '栗子', avatar: '🌰', nickname: '小林' })

    const accepted = await app.request('http://127.0.0.1/private/profile', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
        'content-type': 'application/json; charset=utf-8',
      },
      body,
    })
    expect(accepted.status).toBe(204)
    const session = await (
      await app.request('http://127.0.0.1/session', { headers: { cookie } })
    ).json()
    expect(session.profile).toMatchObject({ name: '栗子', nickname: '小林' })

    for (const headers of [
      { cookie, origin: 'http://127.0.0.1', 'content-type': 'text/plain' },
      { cookie, 'content-type': 'application/json' },
      {
        cookie,
        origin: 'http://evil.example',
        'content-type': 'application/json',
      },
      {
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
    ]) {
      const rejected = await app.request('http://127.0.0.1/private/profile', {
        method: 'POST',
        headers,
        body,
      })
      expect([401, 403]).toContain(rejected.status)
      if ('cookie' in headers) expect(rejected.status).toBe(403)
      else expect(rejected.status).toBe(401)
    }
  })

  it('同一标识的临时交流标志或历史引用不同时拒绝重放', async () => {
    const mock = await scriptedServer(() => undefined)
    mock.answer = '答复'
    vi.stubEnv('AIDE_MODEL_BASE', mock.base)
    const home = mkdtempSync(join(tmpdir(), 'aide-auth-chat-replay-'))
    const db = openDatabase(home)
    cleanups.push(() => {
      mock.close()
      db.close()
      rmSync(home, { recursive: true, force: true })
      vi.unstubAllEnvs()
    })
    const account = openAccount(home, db)
    const delegations = openDelegations(db)
    const chat = openChat(db, account.model, delegations, undefined, {
      ask: (input) =>
        HistoryResult.parse({
          status: 'resolved',
          answer: '历史答复',
          gap: null,
          temporal: input.temporal ?? 'now',
          evidence: [],
          choices: [],
        }),
    })
    await account.model.verify({ key: 'sample', model: 'test' }, () => true)

    const id = randomUUID()
    const question = '普通问题'
    expect(chat.ask({ id, question })).toBe(202)
    await expect.poll(() => chat.get(id)?.state).toBe('done')
    expect(chat.ask({ id, question })).toBe(204)
    expect(chat.ask({ id, question, memoryDisabled: true })).toBe(409)
    expect(chat.get(id)?.memoryDisabled).toBe(false)

    const historyId = randomUUID()
    const history = {
      reference: { kind: 'message' as const, id, version: null },
      temporal: 'now' as const,
      auto: false,
    }
    expect(
      chat.ask({ id: historyId, question: '历史问题', history }),
    ).toBe(202)
    expect(chat.timeline().find((turn) => turn.id === historyId)?.history).not.toHaveProperty(
      'request',
    )
    expect(
      chat.ask({ id: historyId, question: '历史问题', history }),
    ).toBe(204)
    expect(
      chat.ask({
        id: historyId,
        question: '历史问题',
        history: { ...history, temporal: 'then' },
      }),
    ).toBe(409)
    expect(
      chat.ask({
        id: historyId,
        question: '历史问题',
        history: {
          ...history,
          reference: { kind: 'message', id: randomUUID(), version: null },
        },
      }),
    ).toBe(409)
  })
})
