import { expect, test } from 'vitest'
import { deliverFeishuContent, deliverTelegramContent } from '../apps/server/src/modules/channels/index.js'

const apiBase = 'https://example.invalid'
const feishu = { apiBase, getToken: async () => 'sample', openId: 'user' }
const telegram = { apiBase, botToken: 'sample', chatId: '1' }
type CardPost = { msg_type: string; content: string }
type TelegramPost = {
  text: string
  entities?: Array<{ type: string; offset: number; length: number; language?: string; url?: string }>
}

function recorder<T>(reject?: (index: number) => Response | undefined) {
  const sent: T[] = []
  const fetchImpl: typeof fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init!.body)))
    return reject?.(sent.length) ?? Response.json({ ok: true, result: {}, code: 0 })
  }
  return { sent, fetchImpl }
}

test('飞书按序列化后的字节数分片，每段保留语言、换行与四空格缩进', async () => {
  const { sent, fetchImpl } = recorder<CardPost>()
  const lines = Array.from({ length: 1800 }, (_, i) => '    print("汉字🍏\\' + i + '")')
  await deliverFeishuContent({ ...feishu, fetchImpl, text: ['```python', ...lines, '```'].join('\n') })
  expect(sent.length).toBeGreaterThan(1)
  const recovered = sent.flatMap((message) => {
    expect(message.msg_type).toBe('interactive')
    expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(28000)
    const card = JSON.parse(message.content)
    const md: string = card.body.elements[0].content
    expect(md.startsWith('```python\n    print')).toBe(true)
    expect(md.endsWith('\n```')).toBe(true)
    return md.split('\n').slice(1, -1)
  })
  expect(recovered).toEqual(lines)
})

test('飞书只降级明确拒收的第二张卡片，补发文本保留链接', async () => {
  const { sent, fetchImpl } = recorder<CardPost>((index) =>
    index === 2 ? Response.json({ code: 230099, msg: 'invalid card' }) : undefined,
  )
  const table = '| 甲 | 乙 |\n|---|---|\n| 一 | 二 |'
  const text = [...Array<string>(6).fill(table), '**末尾** `代码` [链接](https://example.com/end)'].join('\n\n')
  await deliverFeishuContent({ ...feishu, fetchImpl, text })
  expect(sent.map((item) => item.msg_type)).toEqual(['interactive', 'interactive', 'text'])
  expect(JSON.parse(sent[0]!.content).body.elements[0].content.split('|---|---|')).toHaveLength(6)
  const plain = JSON.parse(sent[2]!.content).text
  expect(plain).toContain('末尾 代码 链接 (https://example.com/end)')
  expect(plain).not.toMatch(/\*\*|`/)
  expect(plain.split('甲')).toHaveLength(2)
})

test('飞书 400 明确拒绝卡片内容后只补发一次，主动纯文本也走卡片', async () => {
  const { sent, fetchImpl } = recorder<CardPost>(() => Response.json({ code: 1, msg: 'card content invalid' }, { status: 400 }))
  await expect(deliverFeishuContent({ ...feishu, fetchImpl, proactive: true, text: '今日情况' })).rejects.toThrow()
  expect(sent.map((item) => item.msg_type)).toEqual(['interactive', 'text'])
  expect(JSON.parse(sent[1]!.content).text).toBe('今日情况')
})

test.each(['invalid receive_id', 'invalid format for receive_id', 'invalid access token', 'invalid parameter', ''])(
  '飞书 400 非卡片格式错误 %s 不重发', async (msg) => {
    const { sent, fetchImpl } = recorder<CardPost>(() => Response.json({ code: 1, msg }, { status: 400 }))
    await expect(deliverFeishuContent({ ...feishu, fetchImpl, text: '**更新**' })).rejects.toThrow()
    expect(sent.map((item) => item.msg_type)).toEqual(['interactive'])
  },
)

test('引用链接按全文首个定义解析，跨卡片仍有地址，代码中的同名文本不变', async () => {
  const target = 'https://example.com/source?p=1&lang=en'
  const table = '| 甲 | 乙 |\n|---|---|\n| 一 | 二 |'
  const text = [
    '[原文][DOC] 和 `[示例][doc]`', ...Array<string>(6).fill(table), '> [后文][doc]',
    '[doc]: ' + target, '[doc]: https://example.com/ignored',
  ].join('\n\n')
  const fs = recorder<CardPost>((i) => i === 2 ? Response.json({ code: 230099 }, { status: 400 }) : undefined)
  await deliverFeishuContent({ ...feishu, fetchImpl: fs.fetchImpl, text })
  expect(fs.sent.map((m) => m.msg_type)).toEqual(['interactive', 'interactive', 'text'])
  const markdown = fs.sent.slice(0, 2).map((m) => JSON.parse(m.content).body.elements[0].content)
  expect(markdown[0]).toContain('[原文](' + target + ')')
  expect(markdown[0]).toContain('`[示例][doc]`')
  expect(markdown[1]).toContain('[后文](' + target + ')')
  expect(markdown.join('')).not.toContain('[doc]:')
  expect(JSON.parse(fs.sent[2]!.content).text).toBe('甲 │ 乙\n一 │ 二\n\n后文 (' + target + ')')
  const tg = recorder<TelegramPost>((i) => i === 1 ? entityError() : undefined)
  await deliverTelegramContent({ ...telegram, fetchImpl: tg.fetchImpl, text })
  const links = tg.sent[0]!.entities!.filter((e) => e.type === 'text_link')
  expect(links.map((e) => e.url)).toEqual([target, target])
  expect(tg.sent[1]!.text).toContain('原文 (' + target + ')')
  expect(tg.sent[1]!.text).toContain('后文 (' + target + ')')
})

test('Telegram 使用 UTF-16 实体，链接限 HTTP(S)，代码逐行保真，无 HTML 注入', async () => {
  const { sent, fetchImpl } = recorder<TelegramPost>()
  const lines = Array.from({ length: 700 }, (_, i) => '    if (a < b && b > ' + i + ')')
  const text = [
    '🍏 **粗体** *斜体* ~~删除~~ `a & b` [来源](https://example.com/query?a=1&b=2) [忽略](javascript:alert)',
    '', '> 这是引用', '', '| 甲 | 乙 |', '|---|---|', '| x | y |',
    '', '```js', ...lines, '```',
  ].join('\n')
  await deliverTelegramContent({ ...telegram, fetchImpl, text })
  const found = sent.flatMap((part) => {
    expect(part.text.length).toBeLessThanOrEqual(4000)
    expect(part.text).not.toContain('**')
    return part.entities!.map(({ type, offset, length, url, language }) => {
      expect(offset + length).toBeLessThanOrEqual(part.text.length)
      return { type, url, language, content: part.text.slice(offset, offset + length) }
    })
  })
  for (const [type, content] of [['bold', '粗体'], ['italic', '斜体'], ['strikethrough', '删除'],
    ['code', 'a & b'], ['blockquote', '这是引用'], ['pre', '甲 │ 乙\nx  │ y']]) {
    expect(found).toContainEqual(expect.objectContaining({ type, content }))
  }
  expect(found.filter((item) => item.type === 'text_link')).toEqual([
    expect.objectContaining({ content: '来源', url: 'https://example.com/query?a=1&b=2' }),
  ])
  expect(found.filter((item) => item.language === 'js').map((item) => item.content).join('')).toBe(lines.join('\n'))
})

test('Telegram 仅对实体解析失败的分片移除实体并重发一次', async () => {
  const { sent, fetchImpl } = recorder<TelegramPost>((index) => index === 2
    ? Response.json({ ok: false, description: "Bad Request: can't parse entities" }, { status: 400 }) : undefined)
  await deliverTelegramContent({ ...telegram, fetchImpl, text: '**' + 'a'.repeat(3999) + '**\n\n**末尾** `代码`' })
  expect(sent).toHaveLength(3)
  expect(sent[1]?.entities).toHaveLength(2)
  expect(sent[2]).toEqual({ chat_id: '1', text: '末尾 代码' })
})

function entityError() {
  return Response.json({ ok: false, description: "Bad Request: can't parse entities" }, { status: 400 })
}

test('Telegram 只补发被拒分片，长链接的降级文本不溢出且不吞掉后续内容', async () => {
  const target = 'https://example.com/' + 'x'.repeat(190)
  const { sent, fetchImpl } = recorder<TelegramPost>((i) => i === 2 ? entityError() : undefined)
  const text = '**' + 'a'.repeat(3999) + '**\n\n[**原文**](' + target + ') ' + 'b'.repeat(3980) + '\n\n**尾声**'
  await deliverTelegramContent({ ...telegram, fetchImpl, text })
  expect(sent[1]!.entities).toContainEqual(expect.objectContaining({ type: 'text_link', url: target }))
  expect(sent[2]!.entities).toBeUndefined()
  expect(sent[2]!.text).toContain('原文 (' + target + ')')
  expect(sent.every((m) => m.text.length <= 4096 && m.text.trim())).toBe(true)
  const accepted = sent.filter((_, i) => i !== 1).map((m) => m.text).join('')
  expect(accepted).toContain('b'.repeat(3980))
  expect(accepted.match(/原文/g)).toHaveLength(1)
  expect(accepted.match(/尾声/g)).toHaveLength(1)
})

test('Telegram 空行起始的长代码保留缩进和完整字素，不发送空白片', async () => {
  const { sent, fetchImpl } = recorder<TelegramPost>()
  const code = '\n    ' + 'a'.repeat(3993) + '👩‍💻' + 'x'.repeat(800) + '\n    tail'
  await deliverTelegramContent({ ...telegram, fetchImpl, text: '```js\n' + code + '\n```' })
  expect(sent.every((m) => m.text.trim() && m.text.length <= 4000)).toBe(true)
  expect(sent.some((m) => m.text.includes('👩‍💻'))).toBe(true)
  expect(sent.map((m) => m.text).join('')).toBe(code)
  for (const m of sent) expect(m.entities).toEqual([{ type: 'pre', offset: 0, length: m.text.length, language: 'js' }])
})

test.each(['timeout', 'http500', 'auth', 'invalid-response'])('两端在 %s 时不猜测发送结果，不重发', async (fault) => {
  const reject = () => {
    if (fault === 'timeout') throw Error('timeout')
    if (fault === 'invalid-response') return new Response('malformed')
    return Response.json({ ok: false, description: "can't parse entities" }, { status: fault === 'auth' ? 401 : 500 })
  }
  const { sent, fetchImpl } = recorder(reject)
  const text = '**更新**'
  await expect(deliverFeishuContent({ ...feishu, text, fetchImpl })).rejects.toThrow()
  await expect(deliverTelegramContent({ ...telegram, text, fetchImpl })).rejects.toThrow()
  expect(sent).toHaveLength(2)
})

test('Telegram HTTP 400 非格式错误不重发', async () => {
  const { sent, fetchImpl } = recorder(() => Response.json({ ok: false, description: 'chat not found' }, { status: 400 }))
  await expect(deliverTelegramContent({ ...telegram, fetchImpl, text: '**更新**' })).rejects.toThrow()
  expect(sent).toHaveLength(1)
})
