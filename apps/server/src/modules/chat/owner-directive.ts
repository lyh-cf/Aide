import type { MemoryRecord, MemoryTier } from '@aide/contracts'
import {
  candidateSlotKey, canonicalSlotKey, inferCoreTopicKey, isTemporaryStayText, memoryOptOut, normalizeFactText, normalizeSemanticText,
} from '../memory/index.js'
import {
  forgetVerbPattern, namesTarget, replacementCandidates, splitCoordinatedTargets, stopRememberingPattern, targetEmbeddingInputs, type ProposedMemory,
} from './forget-guardrails.js'
import {
  directUserClauses,
  historyPermission,
  isDirectOwnerQuote,
  isOwnerInstruction,
  isVerifiedOwnerStatement,
  ownerFactEmbeddingInputs,
} from './tool-guardrails.js'

type Proposal = ProposedMemory & {
  scope: 'global' | 'exchange'
  tier?: MemoryTier | null
  ttl_days?: number | null
}
type Saved = typeof MemoryRecord._output
type Directive = {
  qualifying: string
  evidence: string
  previous: string
}

const durableIntent =
  /^(?:(?:请你?|帮我|替我|劳驾|麻烦你?|我希望你?|我想让你?|这一次|这次|本轮|当前这轮|长期|永久|临时|另外|顺便)\s*)*(?:记住|记下|记一下|牢记|别忘了|(?:以后(?:每次)?|之后每次)(?=(?:你|助手)?(?:都要?|请)?(?:遇到|碰到|类似情况|回答|回复|输出|处理|汇报|(?:直接)?(?:弹出|展开|打开)|不要先问|不用问我|先给结论|用中文))|(?:更新|修改|更正)我的|(?:把|将)我的[^，,]*(?:改成|改为|更新为|换成|修改为|更正为)|(?:please\s+)?(?:remember\b|(?:update|change|replace|correct)\s+my\b))/iu
const exchangeOnly = /这一次|这次|本轮|当前这轮|这轮|仅限本次|\bthis (?:time|turn|exchange) only\b/iu
const forbidPersistence =
  /(?:不要|不用|不必|别|禁止|切勿|无需|不许|不可)\s*(?:写[进入到]|记[进入到]|存[进入到]|保存(?:到|进|为)?|放到|作为|当成|持久化|留存)?\s*(?:长期|永久|持久|核心)?\s*(?:记忆|偏好|画像|档案)|临时记住|只记这(?:一)?次|仅本次有效|\b(?:do\s+not|don['’]t|never)\s+(?:save|store|write|persist|keep)\b[^.!?]*?\b(?:long[- ]term|permanent|durable|core|memory|profile)\b/iu
const memoryPrefix = /^(?:(?:请你?|帮我|替我|劳驾|麻烦你?|长期|永久|临时)*(?:记住|记下|记一下|牢记|别忘了)|(?:please\s+)?remember\b)[：:，,\s]*/iu
const explicitForget = new RegExp('(?:' + forgetVerbPattern.source + '|' + stopRememberingPattern.source + ')', 'iu')
const qualification =
  /只在|仅在|只有|只|仅|唯一|必须|一定|从不|永远|周末|工作日|周[一二三四五六日天]|每天|每次|除非|除了|如果|假如|早上|早晨|上午|中午|午后|下午|傍晚|晚上|夜间|夜里|深夜|睡前|饭前|饭后|空腹|冬天|冬季|夏天|夏季|春天|秋天|节假日|出差|在家|在公司|开会|加班|暂时|临时|近期|最近|先问|询问|问一下|征求|确认|同意|批准|\b(?:ask\s+(?:me\s+)?first|if|when|only|unless|except|weekends?|weekdays?|always|never|must|morning|afternoon|evening|night|tonight|bedtime|winter|summer|temporarily|workdays?)\b/giu
const noPrompt = /(?:不用|不要|不必|无需|不需要)(?:先)?(?:询问|问一下|问|征求|确认|批准)(?:我|用户)?/u
const consent = /(?:先问|询问|问一下|征求|确认|同意|批准|\bask\s+(?:me\s+)?first\b)/iu

export function factIdentity(input: Proposal) {
  const text = normalizeSemanticText(input.text)
  const panel = panelAction.test(text) && /接管/u.test(text)
  const value = panel ? ['panel', /登录/u.test(text), /验证/u.test(text), consent.test(text.replace(noPrompt, ''))]
    : factContent(input.text)
  return JSON.stringify([input.scope, canonicalSlotKey(input.topic_key, input.text), value])
}

const separateTaskClause =
  /(?:搜索|搜一下|查一下|查询|看看|打开|浏览|访问|读取|读一下|总结|分析|弹弹窗|我来登|(?:我|本人)(?:喜欢|讨厌|常驻|常住|住在)|\b(?:search|open|browse|fetch|check|find|look\s+up|summarize)\b)/iu

// Keep the object of each request separate from incidental facts on the same line.
function instructions(clause: string): Directive[] {
  if (!isOwnerInstruction(clause)) return []
  const parts = clause.split(/(?<=[,，])/u)
  return parts.flatMap((piece, i) => {
    const part = piece.trim()
    if (!durableIntent.test(part)) return []
    const rest = part.replace(durableIntent, '').replace(/[\s,，:：。]+/gu, '')
    const continuation = !rest || /(?:遇到|碰到|只在|仅在|只有|除非|除了|类似情况)/u.test(rest)
    const nextIdx = continuation ? i + 1 : i
    const next = continuation ? parts[i + 1] ?? '' : ''
    const evidence = (part + next).replace(/[,，]\s*$/u, '')
    const prev = i > 0 ? parts[i - 1]!.trim() : ''
    const lead = prev && !durableIntent.test(prev) && !separateTaskClause.test(prev) ? prev : ''
    const tails: string[] = []
    for (let j = nextIdx + 1; j < parts.length; j++) {
      const tail = parts[j]!.trim()
      if (!tail || durableIntent.test(tail) || separateTaskClause.test(tail)) break
      tails.push(tail)
    }
    const qualifying = [lead, evidence, ...tails].filter(Boolean).join('')
    return [{ qualifying, evidence, previous: parts[i - 1] ?? '' }]
  })
}

function sameQualifications(clause: string, text: string) {
  const conditions = (s: string) =>
    Array.from(s.replace(noPrompt, '').matchAll(qualification), ([m]) => m.toLowerCase().replace('仅', '只')).join('|')
  if (conditions(clause) !== conditions(text)) return false
  if (consent.test(clause.replace(noPrompt, '')) && noPrompt.test(text)) return false
  const normalize = (s: string) => s.replace(/用户|本人|我|\s/gu, '').replace(/仅在/gu, '只在')
  const proposed = normalize(text)
  // Gate paraphrases are checked by kind below. Other conditions must retain the named situation.
  if (!panelAction.test(normalizeSemanticText(text))) {
    const situations = (s: string) => s.match(/遇到|碰到|类似情况|需要验证|需要登录/gu)?.join('|')
    if (situations(clause) !== situations(text)) return false
  }
  for (const [condition] of normalize(clause).matchAll(/(?:只在|只有|除非|除了|如果|假如)[^,，。；才都时就]+/gu)) {
    if (!proposed.includes(condition)) return false
  }
  return true
}

// The panel paraphrase has its own narrow vocabulary. Consent and time constraints
// are checked before either this path or the ordinary owner-statement check.
const panelAction = /(?:直接|立即)(?:在右侧)?(?:展开|打开|显示|弹出)(?:右侧)?(?:(?:受控)?浏览器)?(?:接管面板|接管分栏|受控浏览器分栏)/u
const humanAction = /(?:让|由|交给)用户(?:自己|手动)?(?:操作|处理|接管)/u
const askFirst = /(?:先问|先?询问|问一下)(?:我|用户)?(?:再|后)|(?:先)?(?:经|等|征求)?(?:我|用户)?(?:确认|同意|批准)(?:再|后)/u

function gateKinds(value: string) {
  const kinds = new Set<string>()
  const remaining = value
    .replace(/登录|(?:人工|人机|安全)?验证(?:码)?/gu, (kind) => {
      kinds.add(kind === '登录' ? 'login' : 'verification')
      return ''
    })
    .replace(/浏览器|站点|网站|页面|需要|每次|遇到|碰到|当|时|的|或/gu, '')
  return kinds.size && !remaining ? kinds : null
}

function samePanelPreference({ qualifying, evidence, previous }: Directive, quote: string, text: string) {
  if (!/(?:弹出|弹窗|打开|展开|显示)/u.test(quote) || !evidence.includes('直接')) return false
  if (/不|没|无|别|禁止|仅|只|除非|除了|周末|工作日/u.test(qualifying.replace(noPrompt, ''))) return false
  const normalized = normalizeSemanticText(text)
  if (!panelAction.test(normalized) || (noPrompt.test(normalized) && !noPrompt.test(evidence))) return false
  if (consent.test(qualifying.replace(noPrompt, '')) && !askFirst.test(normalized.split(panelAction)[0]!)) return false
  const condition = normalized.replace(panelAction, '').replace(noPrompt, '').replace(askFirst, '').replace(humanAction, '')
  if (!/(?:遇到|碰到|当|时)/u.test(condition)) return false
  const proposed = gateKinds(condition)
  if (!proposed) return false
  const action = normalizeSemanticText(evidence.replace(memoryPrefix, '')).replace(noPrompt, '').replace(askFirst, '')
  const instruction = /^(?:请你?|帮我)?(?:以后|之后)?(?:你|助手)?(?:每次)?(?:(?:遇到|碰到|当)(.+?)|类似情况)(?:时)?(?:都)?(?:要)?(?:这样)?直接(?:在右侧)?(?:弹出|弹窗|打开|展开|显示)(?:来|弹窗|接管面板|浏览器)?$/u.exec(action)
  if (!instruction) return false
  const requested = instruction[1]
  if (requested) {
    const kinds = gateKinds(requested)
    return kinds !== null && [...kinds].every((kind) => proposed.has(kind))
  }
  if (!evidence.includes('类似情况')) return false
  return (/(?:登录|我来登)/u.test(previous) && proposed.has('login')) ||
    (previous.includes('验证') && proposed.has('verification'))
}

function declaration(value: string) {
  return value.replace(memoryPrefix, '').replace(/^(?:请你?)?(?:把|将|更新|更正|修改)(?=我的)/u, '')
    .replace(/(?:更新为|改成|改为|修改为|更正为|换成)/u, '为')
}

function normalizePredicate(value: string) {
  return value.replace(/^(我|用户|本人)?(?:喜爱|偏爱|偏好)(?!是|为|的)/u, '$1喜欢').replace(/仅在/gu, '只在')
}

function factContent(value: string) {
  return normalizeFactText(normalizePredicate(declaration(value))
    .replace(/^(?:以后(?:你|助手)?|之后(?=每次))/u, '')
    .replace(/^(?:本人|用户|我)的?|^(?:the\s+)?(?:user|my|i)\b\s*/iu, '')
    .replace(/^(?:目前|现在|已经|刚刚|刚)+\s*/u, '')
    .replace(/^搬(?:家)?(?:到|去|至)(.+?)(?:常驻|常住|定居)?(?:了)?$/u, '常驻$1')
    .replace(/^(?:常住|常驻|现居|定居)(?:城市|地)?(?:是|在|为|于)?(.+?)(?:了)?$/u, '常驻$1')
    .replace(/^likes\b/iu, 'like'))
}

// Verify in both directions. isVerifiedOwnerStatement checks proposed additions,
// while this check prevents a shortened quote or summary losing a restriction.
function retainsAssertion(assertion: string, text: string) {
  const source = factContent(assertion)
  const proposed = factContent(text)
  if (!source || !proposed) return false
  if (source === proposed) return true
  const update = replacement(assertion)
  if (update && update.attribute.endsWith('偏好')) {
    const subject = normalizeSemanticText(update.attribute.slice(0, -2))
    return proposed.includes(subject) && proposed === '喜欢' + factContent(update.value)
  }
  if (/不|没|无|忌|过敏|讨厌|如果|只有|除非|\b(?:not|unless|except|if)\b/iu.test(assertion)) return false
  const items = splitCoordinatedTargets(assertion)
  const first = /^(喜欢|偏好|爱好|热爱|likes?|prefers?)(.+)$/iu.exec(factContent(items[0] ?? ''))
  if (!first || items.length < 2) return false
  return [first[2], ...items.slice(1).map(normalizeFactText)].some(item => item && proposed === first[1] + item)
}

function isAuthorizedFact(directive: Directive, input: Proposal) {
  const { qualifying, evidence } = directive
  const { text, quote } = input
  if (!quote || !evidence.includes(quote) || !sameQualifications(qualifying, text)) return false
  const assertion = evidence.replace(memoryPrefix, '')
  const quoted = quote.replace(memoryPrefix, '')
  if (!isDirectOwnerQuote(assertion, quoted)) return false
  if (samePanelPreference(directive, quote, text)) return true
  if (!retainsAssertion(assertion, text)) return false
  return isVerifiedOwnerStatement(assertion, text, quoted) ||
    isVerifiedOwnerStatement(normalizePredicate(assertion), normalizePredicate(text), normalizePredicate(quoted))
}

function compatibleTopic(input: Proposal, active: Saved[]) {
  const key = canonicalSlotKey(input.topic_key)
  if (!key) return true
  const slot = inferCoreTopicKey(input.text)
  if (key.startsWith('slot:') || slot) return slot === key
  if (/^browser_takeover(?:_pref(?:erence)?)?$/u.test(key)) return /接管/u.test(input.text)
  const topic = normalizeSemanticText(key)
  if (topic.length >= 2 && normalizeSemanticText(input.text).includes(topic)) return true
  return active.some((m) => m.tier === 'core' && canonicalSlotKey(m.topicKey) === key)
}

function replacement(evidence: string) {
  const command = evidence.replace(/^(?:请你?|帮我|替我|麻烦你?|please\s+)/iu, '')
  const match = /^(?:把|将)我的(.+?)(?:改成|改为|更新为|修改为|更正为|换成)(.+)$/u.exec(command) ??
    /^(?:更新|更正|修改)我的(.+?)(?:为|是|到|：|:)(.+)$/u.exec(command) ??
    /^(?:update|change|replace|correct)\s+my\s+(.+?)\s+(?:to|with)\s+(.+)$/iu.exec(command)
  if (!match) return
  return { attribute: match[1]!, value: match[2]! }
}

export function canSupersedeForDirective(
  input: Proposal, target: Saved, evidence = input.quote ?? '', peers: Saved[] = [target],
): boolean {
  if (input.scope !== 'global' || target.scope !== 'global' || target.origin !== 'owner') return false
  if (target.tier === 'core' && (input.tier === 'episodic' || input.ttl_days)) return false
  const slot = inferCoreTopicKey(input.text)
  const previous = inferCoreTopicKey(target.text)
  const key = canonicalSlotKey(target.topicKey, target.text)
  if (slot || previous || key?.startsWith('slot:')) {
    return !!slot && slot === previous && slot === key && inferCoreTopicKey(declaration(evidence)) === slot &&
      !isTemporaryStayText(evidence) && retainsAssertion(evidence, input.text)
  }
  const update = replacement(evidence)
  if (!update || !retainsAssertion(evidence, input.text)) return false
  if (/偏好|喜好|preference/iu.test(update.attribute) &&
      !/偏好|喜好|喜欢|喜爱|偏爱|prefer|like/iu.test(target.text)) return false
  const categories = [/过敏|allerg/iu, /忌口|忌讳|禁忌|taboo/iu, /不|没|拒绝|讨厌|厌恶|\b(?:not|never|hate|dislike)\b/iu]
  if (categories.some(pattern => pattern.test(target.text) && !pattern.test(update.attribute))) return false
  // Neither a model-selected key nor a multi-subject historical quote names the attribute.
  const fact = (m: Saved) => ({ ...m, quote: '', topicKey: null })
  const candidates = peers.filter(m => m.status === 'active' && m.origin === 'owner' && m.scope === 'global').map(fact)
  return namesTarget(update.attribute, fact(target), candidates) &&
    !candidates.some(other => other.id !== target.id && namesTarget(update.attribute, other))
}

export function persistenceRestriction(scopeText: string, clauses = directUserClauses(scopeText)) {
  const declined = memoryOptOut(scopeText)
  const forbidden = forbidPersistence.test(scopeText)
  const temporary = clauses.filter(clause => exchangeOnly.test(clause))
  return ({ quote, text, topic_key }: ProposedMemory, durable = true) => declined(quote, text, topic_key) ||
    (durable && (forbidden || temporary.some(clause => !quote || clause.includes(quote))))
}

export function extractOwnerMemoryDirectives(question: string, scopeText = question) {
  const clauses = directUserClauses(question)
  const requests = clauses.flatMap(instructions)
  // Mixed clarification clauses can narrow consent. Only the owner's own clauses can grant it.
  const restricted = persistenceRestriction(scopeText, scopeText === question ? clauses : undefined)
  const forget = clauses.filter((s) => explicitForget.test(s) && !exchangeOnly.test(s) && isOwnerInstruction(s))
  function exceedsScope(input: Proposal) {
    return restricted(input, input.scope === 'global' || input.tier === 'core')
  }
  return {
    allowForget: historyPermission(forget.join('\n')).allowForget,
    exceedsScope,
    embeddingInputs(input: Proposal, active: Saved[]) {
      const { text, quote = '' } = input
      const quoted = quote.replace(memoryPrefix, '')
      const forms = [quoted, normalizePredicate(quoted), normalizePredicate(text)]
      const key = candidateSlotKey(input.topic_key, text)
      const comparisons: string[] = []
      for (const { evidence } of requests) {
        if (key?.startsWith('slot:') || !quote || !evidence.includes(quote)) continue
        const update = replacement(evidence)
        if (!update) continue
        const peers = active.filter(m => m.origin === 'owner' && m.scope === 'global').map(m => ({ ...m, quote: '' }))
        comparisons.push(...targetEmbeddingInputs(update.attribute, peers))
      }
      return [...new Set([...comparisons, ...ownerFactEmbeddingInputs(input, active, forms, key)])]
    },
    match(input: Proposal, list: () => Saved[], savedId?: string) {
      if (!input.quote || exceedsScope(input)) return
      const request = requests.find((candidate) => isAuthorizedFact(candidate, input))
      if (!request) return
      const active = list().filter(m => m.status === 'active' && m.origin === 'owner')
      if (!compatibleTopic(input, active)) return
      const key = canonicalSlotKey(input.topic_key, input.text)
      const collisions = replacementCandidates(active, input.replaces, key).filter(m => m.id === input.replaces ||
        (m.tier === 'core' && canonicalSlotKey(m.topicKey, m.text) === key))
      if (input.replaces && !collisions.some(m => m.id === input.replaces)) return
      if (!collisions.every(m => m.id === savedId || canSupersedeForDirective(input, m, request.evidence, active))) return
      return request
    },
  }
}
