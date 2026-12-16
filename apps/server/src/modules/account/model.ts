import OpenAI from 'openai'
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { ModelConfig, normalizeModelBase } from '@aide/contracts'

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
})

export function modelAccess(home: string) {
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
  return {
    async *reply(messages: { role: 'user' | 'assistant'; content: string }[]) {
      const config = current()
      if (!config) throw Error('模型未配置')
      const client = new OpenAI({
        apiKey: config.key,
        baseURL: config.base,
        maxRetries: 0,
        fetchOptions: { redirect: 'error' },
      })
      const stream = await client.chat.completions.create(
        { model: config.model, messages, stream: true },
        { signal: AbortSignal.timeout(120000) },
      )
      for await (const chunk of stream) {
        const choice = chunk.choices[0]
        if (choice?.delta.content) yield choice.delta.content
        if (choice?.finish_reason === 'stop') return
      }
      throw Error('回答未完成')
    },
    connection() {
      return current()
    },
    info: () => {
      const saved = current()
      return { base: saved?.base ?? defaultBase, model: saved?.model ?? null }
    },
    async verify(config: typeof ModelConfig._output, valid: () => boolean) {
      const saved = current()
      const targetBase =
        config.base !== undefined
          ? normalizeModelBase(config.base)
          : (saved?.base ?? defaultBase)
      if (!targetBase) return 422
      const key = config.key
        ? config.key
        : saved && saved.base === targetBase
          ? saved.key
          : ''
      if (!key) return 400
      const signal = AbortSignal.timeout(
        Number(process.env.AIDE_MODEL_TIMEOUT ?? 15000),
      )
      try {
        const result = await fetch(targetBase + '/chat/completions', {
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
      const tmp = file + '.' + randomUUID()
      writeFileSync(
        tmp,
        JSON.stringify({ base: targetBase, model: config.model, key }),
        {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        },
      )
      renameSync(tmp, file)
      return 204
    },
  }
}
