import type { ModelFailure } from '@aide/contracts'
import { SECRET_TRIPWIRE, SECRET_UNAVAILABLE } from '../../inference-guard.js'

const SETTINGS = '「设置 → 模型服务」'

export function isVisionUnsupportedError(cause: unknown): boolean {
  const text = cause instanceof Error ? cause.message : String(cause)
  const status = Number(/^(?:.*?\()?(\d{3})\b/.exec(text)?.[1] ?? 0)
  if (![400, 404, 415, 422].includes(status)) return false
  if (status === 415) return true
  return /image_url|input_image|image[s _-]*(?:input|content|block|part|type|not|unsupported)|(?:unsupported|invalid|not support|doesn't support|does not support|cannot|can't)[^.\n]{0,60}(?:image|vision|multimodal|visual|picture|media)|(?:vision|multimodal)[^.\n]{0,40}(?:not|unsupported|disabled)|expected\s+string|content\s+must\s+be\s+a?\s*string/i.test(
    text,
  )
}

/** 把模型请求的异常（Pi 的格式是“状态码: 响应体”）翻译成用户能看懂、知道下一步怎么做的说明。 */
export function describeModelFailure(cause: unknown, model: string): ModelFailure {
  const text = cause instanceof Error ? cause.message : String(cause)
  if (text === SECRET_TRIPWIRE || text === SECRET_UNAVAILABLE) return { kind: 'other', message: text }
  const status = Number(/^(\d{3})\b/.exec(text)?.[1] ?? 0)
  if (text === '模型未配置')
    return { kind: 'config', message: `还没有配置模型服务，请到${SETTINGS}填写。` }
  if (status === 401 || status === 403)
    return { kind: 'auth', message: `模型服务拒绝了 API 密钥（${status}），请到${SETTINGS}更新密钥后重试。` }
  if (status === 404 || /model_not_found/i.test(text))
    return { kind: 'model', message: `模型服务找不到模型「${model}」，请到${SETTINGS}检查模型名称。` }
  if (status === 429)
    return { kind: 'rate', message: '模型服务限流或额度不足（429），请稍后重试，或检查账户额度。' }
  if (status >= 500)
    return { kind: 'server', message: `模型服务暂时出错（${status}），请稍后重试。` }
  if (/connection error|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNRESET/i.test(text))
    return { kind: 'network', message: `连不上模型服务，请检查网络，或到${SETTINGS}核对服务地址。` }
  if (/abort|timeout/i.test(text))
    return { kind: 'timeout', message: '回答用时过长，已中止。可以重试，或把问题拆小一些。' }
  return {
    kind: 'other',
    message: '模型服务出错：' + text.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***').slice(0, 120),
  }
}
