import type Database from 'better-sqlite3'
import { inferAttachmentType, type Delegation, type Terms } from '@aide/contracts'
import { externalInlinePrefix, isAttributedSpeech, maskExternalSourceBlocks, maskSourceBlocks } from '../../external-source.js'
import { stripInvisibleUnicode } from '../../untrusted-content.js'
import { resolveClarificationReply } from '../clarification/index.js'

// A dot can join IDN labels, but adjacent prose is not part of an ASCII label.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const word = /[\p{L}\p{M}\p{N}_-]/u
const encodedLabelChar = /%(?!2e|2f|3a|3f|23)[\da-f]{2}/iu
const label = `(?:${cjk.source}+|(?:(?!${cjk.source})${word.source}|${encodedLabelChar.source})+)`
const boundary = `(?:(?<!${word.source})|(?<=${cjk.source})(?!${cjk.source}))`
const domain = `(?:${label}(?:\\.|%2e))+${label}\\.?`
const authority = `(?:${domain}|\\[[\\da-f:.]+\\])(?::\\d+)?`
const scheme = /(?:(?:https?:)?\/\/|https?%3A%2F%2F)/iu
// Preserve balanced URL parentheses without swallowing a following withdrawal.
const urlChar = /[^\s<>"'\x60(),;!，。！？、；：“”‘’（）【】「」『』《》〈〉〔〕［］…]/u
const trailingDirective = /(?:不要|别|禁止|勿)(?:创建|新建|建|修改|更新|暂停|取消|恢复|访问|用|去|抓)|除外|(?:还是)?算了|改主意了|不用了|罢了|作罢/u
const parenthesized = `\\((?!${trailingDirective.source})${urlChar.source}+\\)`
const tail = `(?:[/?#%](?:${urlChar.source}|${parenthesized})*)?`
const userInfoOrHost = `(?:(?!${cjk.source}|[/?#%])${urlChar.source})*`
// Consume local paths only at the start of a token. /inputs/ in an HTTP URL is significant.
const mountedPath = /\/(?:inputs|outputs|workspace)\/[\p{L}\p{N}._/-]+/u
const address = new RegExp(
  `${scheme.source}(?:${authority})?${userInfoOrHost}${tail}|${mountedPath.source}|${boundary}${authority}${tail}`, 'giu',
)
const otherFileExtension = /\.(?:heif|flac|aac|mkv|avif|doc|xls|ppt|gz|tar|bin|jsx|css|sh)$/iu

function normalizeEscapes(text: string) {
  // Do not identify encoded path/query delimiters with literal delimiters.
  return text.replace(/%[\da-f]{2}/giu, escape => {
    const char = String.fromCharCode(parseInt(escape.slice(1), 16))
    return /[a-z0-9._~-]/iu.test(char) ? char : escape.toUpperCase()
  })
}

function addressText(text: string) {
  return text.replaceAll('\\', '/')
    .replace(/[．｡]|(?<=[a-z0-9])。(?=[a-z0-9])(?!https?:)/giu, '.')
}

// Trim literal prose before decoding. In particular, a final %2E belongs to
// the address and an adjacent comma starts a new clause for owner permissions.
function trimProse(token: string) {
  let end = token.length
  while (end && /[.,;!?。]/u.test(token[end - 1]!)) end--
  if (token[end - 1] === ']' && !/\[[\da-f:.]+\]$/iu.test(token.slice(0, end))) {
    while (token[end - 1] === ']') end--
  }
  return token.slice(0, end)
}

function parseAddress(token: string) {
  if (/^\/(?!\/)/u.test(token)) return
  let raw = normalizeEscapes(token)
  if (/^[^/?#%]+%(?:2F|3F|23|3A)/iu.test(raw)) {
    try {
      raw = stripInvisibleUnicode(decodeURIComponent(raw))
    } catch {
      return { host: raw, url: raw }
    }
  }
  const explicit = /^(?:https?:)?\/\//iu.test(raw)
  if (!explicit && /^\d+(?:\.\d+){1,2}$/u.test(raw)) return // decimal or version, not a dotted quad
  const url = URL.parse(explicit && !raw.startsWith('//') ? raw : 'https://' + raw.replace(/^\/\//u, ''))
  if (!url) {
    if (explicit) return { host: raw, url: raw } // A malformed authority cannot bypass the check.
    return
  }
  url.hostname = url.hostname.replace(/\.$/u, '')
  const host = url.hostname
  const bare = !explicit && !/[/?#]/u.test(raw)
  if (!explicit && !host.startsWith('[') && !/^\d+\.\d+\.\d+\.\d+$/u.test(host)) {
    if (!/\.(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/iu.test(host)) return
    if (bare && (inferAttachmentType(host) || otherFileExtension.test(host))) return
  }
  return { host, url: bare && !url.port ? undefined : url.href }
}

export function* delegationAddresses(text: string, rejectHidden = false) {
  const visible = stripInvisibleUnicode(text)
  const input = addressText(visible)
  if (rejectHidden && /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text)) {
    // Check both split tokens and controls the URL parser itself silently drops.
    const raw = addressText(text).match(address) ?? []
    if (raw.some(token => /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(token)) ||
        raw.join('\n') !== (input.match(address) ?? []).join('\n'))
      throw Error('已拦截：网址或域名含有隐藏字符。请移除隐藏字符后再写入长期委托。')
  }
  for (const [token] of input.matchAll(address)) {
    const parsed = parseAddress(trimProse(token))
    if (parsed) yield parsed
  }
}

const postfixProhibition = /^\s*(?:除外|禁止访问|(?:不要|别|勿)(?:访问|用|抓取?|去))(?=\s*[,，;；。！？\n]|$)/u
const adjacentDirective = new RegExp(`(?<=[\\p{L}\\p{N}])(?:${trailingDirective.source})`, 'u')

function ownerToken(value: string) {
  return trimProse(value.split(adjacentDirective, 1)[0]!)
}

export function maskDelegationUrls(text: string, captureTarget?: (value: string) => string) {
  return text.replace(address, value => {
    const token = ownerToken(value)
    const parsed = parseAddress(token)
    if (!parsed) return value
    return (captureTarget?.(parsed.url ?? parsed.host) ?? ' VAL ') + value.slice(token.length)
  })
}

function addAddresses(set: Set<string>, text: string) {
  for (const { host, url } of delegationAddresses(text)) {
    set.add(host)
    if (url) set.add(url)
  }
}

const clauseBreak = /[,，;；]|\.(?=\s)|但(?:是)?|而是|\bbut\b/iu
const prohibit = /不要|不许|不准|不用|不再|禁止|勿|(?<![特识区])别|排除|除了|不包括|不含|而非|而不是|\b(?:not|never|don['’]t|avoid|exclude|excluding|except|without|instead of|rather than)\b/iu

function addOwnerInput(
  trusted: Set<string>, excluded: Set<string> | undefined, db: Database.Database, id: string, question: string,
) {
  const text = maskSourceBlocks(stripInvisibleUnicode(resolveClarificationReply(db, id)?.ownerText ?? question))
  // A quoted URL alone is a value. Keep quotations of third-party instructions masked.
  const direct = text.replace(/["'“‘「『\x60]([^\s"'“”‘’「」『』\x60]+)["'”’」』\x60]/gu,
    (quote, value: string, offset: number) => value.match(address)?.[0] === value &&
      !externalInlinePrefix.test(text.slice(0, offset)) ? ' ' + value + ' ' : quote)
  addPermittedAddresses(trusted, excluded, maskExternalSourceBlocks(direct))
}

function addPermittedAddresses(trusted: Set<string>, excluded: Set<string> | undefined, text: string) {
  for (const sentence of addressText(text).split(/[。！？；\n]/u)) {
    if (isAttributedSpeech(maskDelegationUrls(sentence))) continue
    // Read only the prose between tokens. A path like /avoid is not an instruction.
    let end = 0, denied = false
    for (const match of sentence.matchAll(address)) {
      const clauses = sentence.slice(end, match.index).split(clauseBreak)
      denied = (denied && clauses.length === 1) || prohibit.test(clauses.at(-1)!)
      const token = ownerToken(match[0])
      end = match.index + token.length
      const value = parseAddress(token)
      if (!value) continue
      const { host, url } = value
      if (denied || postfixProhibition.test(sentence.slice(end))) {
        excluded?.add(url ?? host)
      } else {
        trusted.add(host)
        if (url) trusted.add(url)
      }
    }
  }
}

function ownerAddresses(db: Database.Database, origin: string) {
  const trusted = new Set<string>(), excluded = new Set<string>()
  const rows = db.prepare<[string], { id: string; question: string }>(`
    SELECT p.id,p.question FROM turns t JOIN turns p ON p.topic=t.topic AND p.rowid<=t.rowid
    WHERE t.id=? AND p.kind='chat' AND (p.id=t.id OR (
      p.state='done' AND p.tainted=0 AND p.history_tainted=0 AND p.image IS NULL AND p.files='[]'
    ))`)
  for (const row of rows.iterate(origin)) {
    if (/[.。．｡%:]/u.test(row.question)) addOwnerInput(trusted, row.id === origin ? excluded : undefined, db, row.id, row.question)
  }
  return { trusted, excluded }
}

type Target = Pick<typeof Delegation._output, 'id' | 'revision' | 'terms'>

export function delegationUrlProvenance(db: Database.Database, origin: string) {
  const externalUntrusted = new Set<string>()
  let owner: ReturnType<typeof ownerAddresses> | undefined
  return {
    observe(text: string) {
      addAddresses(externalUntrusted, text)
    },
    assertAllowed(args: Record<string, unknown>, terms: typeof Terms._output, target?: Target) {
      const fields = new Set([...Object.values(args), ...Object.values(terms)])
      const proposed = [...fields].flatMap(value =>
        typeof value === 'string' ? [...delegationAddresses(value, true)] : [])
      if (!proposed.length) return
      const { trusted, excluded } = owner ??= ownerAddresses(db, origin)
      // An update's own clean revision is scoped to this call, never to another task.
      const existing = new Set<string>()
      const prohibited = new Set<string>()
      if (target && db.prepare(`SELECT 1 FROM delegation_revisions r
        JOIN delegations d ON d.id=r.delegation AND d.revision=r.revision JOIN turns t ON t.id=d.origin
        WHERE d.id=? AND r.revision=? AND r.tainted=0 AND t.tainted=0 AND t.history_tainted=0
          AND t.image IS NULL AND t.files='[]'`).get(target.id, target.revision)) {
        for (const value of Object.values(target.terms))
          if (typeof value === 'string') addPermittedAddresses(existing, prohibited, stripInvisibleUnicode(value))
      }
      for (const { host, url } of proposed) {
        const key = url ?? host
        if (excluded.has(host) || excluded.has(key))
          throw Error('已拦截：本人本轮明确排除的网址或域名不能写入长期委托。请移除该地址或请用户重新明确指定。')
        if (trusted.has(key) || (existing.has(key) && !prohibited.has(key) && !prohibited.has(host))) continue
        const reason = externalUntrusted.has(key) ? '来自不可信外部资料的' : '未经本人指定的外部'
        throw Error(`已拦截：${reason}网址或域名不能写入长期委托。请用户在自己的消息中明确写出所需域名或完整网址（含路径和查询参数）。`)
      }
    },
  }
}
