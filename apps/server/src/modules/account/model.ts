import OpenAI from 'openai'
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ModelConfig } from '@aide/contracts'

export function modelAccess(home: string) {
  const url = new URL(
    process.env.AIDE_MODEL_BASE ?? 'https://api.openai.com/v1',
  )
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && url.hostname === '127.0.0.1')
    )
  )
    throw Error('模型服务地址无效')
  const base = url.toString().replace(/\/$/, '')
  const file = join(home, 'model.secret')
  function current() {
    if (!existsSync(file)) return null
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      return saved.base === base ? ModelConfig.parse(saved) : null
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
        baseURL: base,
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
      const config = current()
      return config ? { ...config, base } : null
    },
    info: () => ({ base, model: current()?.model ?? null }),
    async verify(config: typeof ModelConfig._output, valid: () => boolean) {
      const signal = AbortSignal.timeout(
        Number(process.env.AIDE_MODEL_TIMEOUT ?? 15000),
      )
      try {
        const result = await fetch(base + '/chat/completions', {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            Authorization: 'Bearer ' + config.key,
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
      writeFileSync(tmp, JSON.stringify({ ...config, base }), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      renameSync(tmp, file)
      return 204
    },
  }
}
