import OpenAI from 'openai'
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { assertSafeModelText } from '../../inference-guard.js'
import { collectForbiddenSecrets } from './secrets.js'
import {
  ModelConfig,
  ModelListRequest,
  normalizeModelBase,
  type ModelFailure,
} from '@aide/contracts'

const StoredSecret = z.object({
  base: z.string(),
  model: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/),
  key: z
    .string()
    .trim()
    .regex(/^[!-~]{1,1024}$/),
  callMaxUsd: z.number().positive().max(100).nullable().optional(),
})

export type FetchLike = typeof fetch

export function modelAccess(home: string, customFetch: FetchLike = fetch) {
  const defaultBase = normalizeModelBase(
    process.env.AIDE_MODEL_BASE ?? 'https://api.openai.com/v1',
  )
  if (!defaultBase) throw Error('模型服务地址无效')
  const file = join(home, 'model.secret')
  function current() {
    if (!existsSync(file)) return null
    try {
      const saved = StoredSecret.safeParse(
        JSON.parse(readFileSync(file, 'utf8')),
      )
      if (!saved.success) return null
      const validBase = normalizeModelBase(saved.data.base)
      if (!validBase) return null
      return { ...saved.data, base: validBase }
    } catch {
      return null
    }
  }
  function resolve(config: Pick<typeof ModelConfig._output, 'base' | 'key'>) {
    const saved = current()
    const targetBase =
      config.base === undefined
        ? (saved?.base ?? defaultBase)
        : normalizeModelBase(config.base)
    if (!targetBase) return 422 as const
    const key = config.key || (saved?.base === targetBase ? saved.key : '')
    if (!key) return 400 as const
    return { targetBase, key }
  }

  async function list(config: typeof ModelListRequest._output) {
    const target = resolve(config)
    if (typeof target === 'number') return target
    const signal = AbortSignal.timeout(10000)
    try {
      const result = await customFetch(target.targetBase + '/models', {
        redirect: 'error',
        signal,
        headers: {
          Authorization: 'Bearer ' + target.key,
          Accept: 'application/json',
        },
      })
      if (!result.ok) {
        await result.body?.cancel()
        if (result.status === 401 || result.status === 403) return 403 as const
        if (result.status === 404 || result.status === 405) return 404 as const
        return 502 as const
      }
      if (!result.body) return 502 as const
      const reader = result.body.getReader()
      const decoder = new TextDecoder()
      let raw = '',
        bytes = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > 4 * 1024 * 1024) {
          await reader.cancel()
          return 502 as const
        }
        raw += decoder.decode(value, { stream: true })
      }
      const data: unknown = JSON.parse(raw + decoder.decode())?.data
      if (!Array.isArray(data)) return 502 as const
      const ids = new Set<string>()
      for (const item of data) {
        const id = ModelConfig.shape.model.safeParse(item?.id)
        if (
          id.success &&
          id.data !== target.key &&
          !(target.key.length >= 8 && id.data.includes(target.key))
        )
          ids.add(id.data)
      }
      return { models: [...ids].sort() }
    } catch {
      return signal.aborted ? (504 as const) : (502 as const)
    }
  }
  // 最近一次模型调用的失败；只存在内存里，重启后未知，下一次调用重新判断
  let failure: ModelFailure | null = null
  function callMaxUsd(): number | null {
    if (Object.prototype.hasOwnProperty.call(process.env, 'AIDE_CALL_MAX_USD')) {
      const raw = process.env.AIDE_CALL_MAX_USD
      if (raw === undefined || raw === 'undefined' || !raw.trim()) return null
      const parsed = Number(raw)
      return Number.isFinite(parsed) && parsed > 0 && parsed <= 100
        ? parsed
        : null
    }
    const saved = current()
    return typeof saved?.callMaxUsd === 'number' && saved.callMaxUsd > 0
      ? saved.callMaxUsd
      : null
  }
  return {
    list,
    callMaxUsd,
    forbiddenSecrets: () => collectForbiddenSecrets(home),
    async *reply(messages: { role: 'user' | 'assistant'; content: string }[]) {
      const config = current()
      if (!config) throw Error('模型未配置')
      const secrets = collectForbiddenSecrets(home, config.key)
      for (const message of messages) assertSafeModelText(message.content, secrets)
      const client = new OpenAI({
        apiKey: config.key,
        baseURL: config.base,
        maxRetries: 0,
        fetch: customFetch,
        fetchOptions: { redirect: 'error' },
      })
      const stream = await client.chat.completions.create(
        { model: config.model, messages, stream: true },
        { signal: AbortSignal.timeout(120000) },
      )
      let finished = false
      for await (const chunk of stream) {
        const choice = chunk.choices?.[0]
        if (choice?.delta?.content) yield choice.delta.content
        const reason = String(choice?.finish_reason ?? '')
        if (
          reason === 'stop' ||
          reason === 'length' ||
          reason === 'end_turn' ||
          reason === 'eos'
        ) {
          finished = true
        }
      }
      if (!finished) throw Error('回答未完成')
    },
    connection() {
      return current()
    },
    info: () => {
      const saved = current()
      return { base: saved?.base ?? defaultBase, model: saved?.model ?? null }
    },
    /** 最近一次模型调用失败的原因；没有配置模型或之后调用成功时为 null。 */
    failure: () => (current() ? failure : null),
    /** 记录一次模型调用的结果：成功传 null，失败传原因；超时与中止说明不了服务是否正常，不记录。 */
    report(outcome: ModelFailure | null) {
      if (outcome?.kind === 'timeout') return
      failure = outcome
    },
    async verify(config: typeof ModelConfig._output, valid: () => boolean) {
      const target = resolve(config)
      if (typeof target === 'number') return target
      const { targetBase, key } = target
      const savedBefore = current()
      const signal = AbortSignal.timeout(
        Number(process.env.AIDE_MODEL_TIMEOUT ?? 15000),
      )
      try {
        const result = await customFetch(targetBase + '/chat/completions', {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: config.model,
            messages: [{ role: 'user', content: 'Reply OK' }],
          }),
        })
        if (!result.ok) {
          await result.body?.cancel()
          return result.status === 401 || result.status === 403 ? 403 : 502
        }
        const reply = (await result.json())?.choices?.[0]?.message
        if (
          reply?.role !== 'assistant' ||
          typeof reply.content !== 'string' ||
          !reply.content.trim()
        )
          return 502
      } catch {
        return signal.aborted ? 504 : 502
      }
      if (!valid()) return 401
      const nextCallMaxUsd =
        config.callMaxUsd !== undefined
          ? config.callMaxUsd
          : savedBefore?.base === targetBase
            ? (savedBefore.callMaxUsd ?? null)
            : null
      const tmp = file + '.' + randomUUID()
      writeFileSync(
        tmp,
        JSON.stringify({
          base: targetBase,
          model: config.model,
          key,
          ...(nextCallMaxUsd ? { callMaxUsd: nextCallMaxUsd } : {}),
        }),
        {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        },
      )
      renameSync(tmp, file)
      failure = null
      return 204
    },
  }
}
