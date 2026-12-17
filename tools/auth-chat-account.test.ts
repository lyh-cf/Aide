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

  it('支持用户配置模型服务地址、同地址复用密钥、跨地址隔离密钥并拦截不安全地址', async () => {
    const providerA = await scriptedServer(() => undefined)
    const providerB = await scriptedServer(() => undefined)
    const home = mkdtempSync(join(tmpdir(), 'aide-model-base-'))
    let db = openDatabase(home)
    cleanups.push(() => {
      providerA.close()
      providerB.close()
      try {
        db.close()
      } catch {}
      rmSync(home, { recursive: true, force: true })
    })
    let app = accountRoutes(openAccount(home, db))
    const cookie = await setupAccount(app)

    for (const badBase of [
      'http://api.example.com/v1',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?token=1',
      'https://api.example.com/v1#frag',
      'https://169.254.169.254/v1',
      'https://169.254.170.2/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[fe80::1]/v1',
      'http://0.0.0.0:11434/v1',
      'ftp://127.0.0.1/v1',
    ]) {
      const rejected = await app.request('http://127.0.0.1/private/model', {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://127.0.0.1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          base: badBase,
          model: 'deepseek-chat',
          key: 'sk-test-secret',
        }),
      })
      expect(rejected.status, badBase).toBe(422)
    }

    const verified = await app.request('http://127.0.0.1/private/model', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        base: providerA.base + '/chat/completions/',
        model: 'model-a1',
        key: 'sk-provider-a',
      }),
    })
    expect(verified.status).toBe(204)

    const infoA1 = await (
      await app.request('http://127.0.0.1/private/model', { headers: { cookie } })
    ).json()
    expect(infoA1).toEqual({ base: providerA.base, model: 'model-a1', failure: null })

    // 同地址切换模型时允许留空密钥复用已保存凭证
    const switchedModel = await app.request('http://127.0.0.1/private/model', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        base: providerA.base,
        model: 'model-a2',
        key: '',
      }),
    })
    expect(switchedModel.status).toBe(204)

    // 切换服务地址但未重填密钥时拒绝复用旧密钥，防止密钥外发到新地址
    const crossHostWithoutKey = await app.request('http://127.0.0.1/private/model', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        base: providerB.base,
        model: 'model-b1',
        key: '',
      }),
    })
    expect(crossHostWithoutKey.status).toBe(400)
    expect(providerB.requests).toHaveLength(0)

    // 提供新密钥后可切换到新服务地址，且重启后保留该服务地址（不依赖 AIDE_MODEL_BASE）
    const switchedHost = await app.request('http://127.0.0.1/private/model', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        base: providerB.base,
        model: 'model-b1',
        key: 'sk-provider-b',
      }),
    })
    expect(switchedHost.status).toBe(204)

    db.close()
    db = openDatabase(home)
    const restartedAccount = openAccount(home, db)
    expect(restartedAccount.model.info()).toEqual({
      base: providerB.base,
      model: 'model-b1',
    })
  })
})
