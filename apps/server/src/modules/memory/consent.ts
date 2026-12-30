import { directUserSentences, hasThirdPartySubject, isAttributedSpeech } from '../../external-source.js'
import { normalizeSemanticText } from './embedder.js'
import { numbersMatchEvidence, stripClarificationPrompt } from './evidence.js'
import { extractAsciiIdentifiers, negative, normalizeFactText, substantiveFactTokens } from './facts.js'
import { candidateSlotKey } from './supersede.js'

export const stopRememberingPattern =
  /(?:不要|不用|不必|无需|不需要|不再|(?<![特分])别|不想让你?)\s*再?\s*(?:记住?|记着|保留|留着|保存|记录|存着?)|\b(?:stop|don't|do\s+not|no\s+longer)\s+(?:remember(?:ing)?|keep(?:ing)?|stor(?:e|ing)|sav(?:e|ing))\b/giu

// A prohibition can veto a new write without authorizing deletion of an existing memory.
const writeOnly =
  /(?:禁止|切勿|不可|不许)\s*(?:写入|记住?|记录|保存|保留)|\b(?:never|don’t)\s+(?:remember|save|store|keep)\b|\b(?:never|don['’]t|do\s+not|stop)\s+record(?:ing)?\b/iu
const objectBeforeVerb =
  /(?:不要|不用|不必|无需|不需要|不再|(?<![特分])别|禁止|切勿|不可|不许|不想让你?)\s*(?:把|将)([^,，。！？；!?;]+?)(?:写[进入到]?|记[进入到住下录]?|存[进入到储]?|保存|留存|保留|持久化)(?:[进入到在][^,，。！？；!?;]*|下来)?/iu
const prohibition = new RegExp(objectBeforeVerb.source + '|' + stopRememberingPattern.source + '|' + writeOnly.source, 'iu')
const commands = new RegExp(prohibition.source, 'giu')
const firstPersonRecollection = /\b(?:i|we)\s*$/iu
const indirectTarget =
  /这|那|它|上[面述文一句条]|前[面文一句条]|刚[才刚]|以上|之前|任何|所有|全部|偏好|喜好|颜色|口味|习惯|城市|住址|位置|名字|预算|饮食|信息|内容|事情|记忆|画像|设置|方式|路线|方案|\b(?:it|this|that|these|those|anything|everything|above|what I|(?:preference|favou?rite|colou?r|habit|city|cities|location|address|name|budget|diet|info|information|memory|memories|profile|setting|choice|fact|detail|statement)s?)\b/iu
const explicitAssertion =
  /^(?:(?:我|本人)(?:喜欢|喜爱|偏爱|讨厌|住在|的.+?[是为])|i\s+(?:like|love|prefer|hate|live in)\s+|my\s+.+?\s+(?:is|are)\s+)(?!的)[\p{L}\p{N}]/iu

// Only a distinct, named target leaves another fact eligible. A quote-free inference
// cannot disambiguate the target. Use the whole answer even for quotes from a mixed row.
export function memoryOptOut(scopeText: string) {
  if (!prohibition.test(scopeText)) return () => false
  const blocked: { sentence: string; tokens: string[]; slot: string | null }[] = []
  for (const sentence of directUserSentences(scopeText)) {
    for (const command of sentence.matchAll(commands)) {
      const before = sentence.slice(0, command.index)
      if (/^(?:don['’]?t|do\s+not|no\s+longer|never)\s+remember\b/iu.test(command[0]) && firstPersonRecollection.test(before))
        continue
      const target = (command[1] ?? sentence.slice(command.index + command[0].length))
        .replace(/^(?:下来?|着|录|一下)/u, '').normalize('NFKC').trim()
      const slot = candidateSlotKey(null, target)
      if (indirectTarget.test(target) || (!slot && !explicitAssertion.test(target))) return () => true
      const tokens = substantiveFactTokens(target)
      if (!tokens.length) return () => true
      blocked.push({ sentence: normalizeSemanticText(sentence), tokens, slot })
    }
  }
  if (!blocked.length) return () => false
  return (quote?: string, proposedText = quote, topicKey?: string | null) => {
    if (!quote || !proposedText) return true
    const key = candidateSlotKey(topicKey, proposedText)
    const facts = quote === proposedText ? [quote] : [quote, proposedText]
    return facts.some(fact => {
      const words = substantiveFactTokens(fact)
      const normalized = normalizeSemanticText(fact)
      const inferred = candidateSlotKey(null, fact)
      // A compound can be a single word in one sentence and two in the other.
      return !words.length || blocked.some(({ sentence, tokens, slot }) =>
        (slot && (slot === inferred || slot === key)) || sentence.includes(normalized) ||
        tokens.some(token => words.some(word => token.includes(word) || word.includes(token))))
    })
  }
}

export type NegotiationTurn = {
  id: string
  topic: number
  generation: number
  kind: string
  question: string
  answer: string
  tainted: number
  historyTainted: number
  memoryDisabled: number
  secretBlocked: number
  statementAt?: number
}

const explicitAcceptanceCue =
  /(?:好的|好啊|好吧|可以|(?<![\u4e00-\u9fff])行(?:吧|呀|啊)?(?![\u4e00-\u9fff])|同意|赞成|接受|(?:我|已经|已)?确认(?:采用|采纳|使用|选|定|执行|按这个|就这样|用这个|可以|没问题|同意)|(?:我|已经|已)确认(?!一下|过|吗|呢)|采用|采纳|按这个|按你说的|照你说的|就这样|就这么办|就定|(?:我|就)?选\s*(?:方案|选项|计划|第)?\s*[A-Za-z1-9一二三四]|定[下来]|用这个|没(?:有)?问题|听你的|安排这个|\b(?:ok|okay|yes|yeah|yep|sure|agreed|accept|sounds\s+good|go\s+with|let'?s\s+do|works\s+for\s+me|no\s+problem)\b)/iu
const deferredOrRequestConfirm =
  /(?:暂缓|稍后|回头|改天|先不|先别|再说|再定|再讨论|再商量|再研究|再评估|再看看|再议|待定|未定|不确定|有待|待[\u4e00-\u9fff]{0,6}确认|明天确认|后天确认|下周确认|还在考虑|再考虑|考虑一下|先考虑|等我|待我|等[\u4e00-\u9fff0-9]{1,8}(?:再|后)?(?:决定|定|说|看|回复|确认)|等确认|再确认|确认一下|(?:和|跟|与|向|找)[\u4e00-\u9fff]{1,8}(?:确认|商量|讨论|沟通|核实|核对)|(?:会|将|要|去|先)[\u4e00-\u9fff]{0,6}(?:再|去|先)?(?:确认|商量|讨论|核实)|(?:帮我|帮忙|请帮我|麻烦你?|替我|查一下|看看|请)\s*(?:再|去|先)?\s*确认)/u
const benignAffirmativeIdiom = /(?:没问题|没有问题|不客气|不用客气|没错|没意见|\bno\s+problem\b|\bno\s+objection\b)/giu
const historicalChoicePrefix = /(?:上次|之前|以前|原来|曾经|刚|刚才|刚刚)/u
const optionLabelPattern = /(?:(?:方案|选项|计划|第|就选|选)\s*([A-Za-z1-9一二三四])|\boption\s+([A-Za-z1-9])\b)/giu
const chosenOptionLabelPattern =
  /(?:(?:就选|选择?|采用|采纳|定为?|就定|就用|决定用|要|选第)\s*(?:方案|选项|计划|第)?\s*([A-Za-z1-9一二三四])|\b(?:choose|pick|select|go\s+with)\s+(?:option\s+)?([A-Za-z1-9])\b)/giu
const thousandsCommaRe = /(?<=\d),(?=\d{3}(?!\d))/g
const questionCue = /[?？]|(?:吗|呢)\s*$/u
const optionClauseSplit = /(?:[，；;。！？!?\n]|(?<!\d),|,(?!\d{3}(?!\d)))+/u

function extractOptionLabels(text: string): string[] {
  const labels: string[] = []
  optionLabelPattern.lastIndex = 0
  for (const hit of text.matchAll(optionLabelPattern)) {
    const raw = (hit[1] ?? hit[2] ?? '').trim().toUpperCase()
    if (raw) labels.push(raw)
  }
  return [...new Set(labels)]
}

function extractUserChosenLabels(text: string): string[] {
  const clauses = text.split(optionClauseSplit).map((c) => c.trim()).filter(Boolean)
  let latestCurrent: string[] = []
  let sawHistorical = false
  for (const clause of clauses) {
    if (historicalChoicePrefix.test(clause)) {
      if (extractOptionLabels(clause).length) sawHistorical = true
      continue
    }
    const found: string[] = []
    chosenOptionLabelPattern.lastIndex = 0
    for (const hit of clause.matchAll(chosenOptionLabelPattern)) {
      const raw = (hit[1] ?? hit[2] ?? '').trim().toUpperCase()
      if (raw) found.push(raw)
    }
    if (found.length) latestCurrent = [...new Set(found)]
  }
  if (latestCurrent.length) return latestCurrent
  const nonHist = clauses.filter((c) => !historicalChoicePrefix.test(c)).join('，')
  const nonHistLabels = extractOptionLabels(nonHist)
  if (nonHistLabels.length) return nonHistLabels
  // If the user only mentioned a historical option ("我上次就选 B，这次还在考虑") without a current choice, reject any option match.
  return sawHistorical ? ['__HISTORICAL_ONLY__'] : []
}

export function verifyCrossTurnNegotiation(
  prevTurn: NegotiationTurn,
  currTurn: NegotiationTurn & { adjacentToPrev: boolean },
  proposal: { text: string; userConfirmQuote: string; chosenOptionQuote: string; visibleWindowChars?: number },
): { ok: true } | { ok: false; reason: string } {
  if (prevTurn.topic !== currTurn.topic || !currTurn.adjacentToPrev) {
    return { ok: false, reason: 'not_same_topic_adjacent' }
  }
  if (prevTurn.kind !== 'chat' || currTurn.kind !== 'chat') {
    return { ok: false, reason: 'non_chat_turn' }
  }
  if (prevTurn.tainted || prevTurn.historyTainted || currTurn.tainted || currTurn.historyTainted) {
    return { ok: false, reason: 'tainted_source_blocked' }
  }
  if (prevTurn.memoryDisabled || currTurn.memoryDisabled || prevTurn.secretBlocked || currTurn.secretBlocked) {
    return { ok: false, reason: 'privacy_or_secret_blocked' }
  }
  if (
    prevTurn.statementAt !== undefined &&
    currTurn.statementAt !== undefined &&
    prevTurn.statementAt > currTurn.statementAt
  ) {
    return { ok: false, reason: 'proposal_newer_than_acceptance' }
  }
  const confirmQ = proposal.userConfirmQuote.trim()
  const optionQ = proposal.chosenOptionQuote.trim()
  if (confirmQ.length < 2 || !currTurn.question.includes(confirmQ)) {
    return { ok: false, reason: 'confirm_quote_not_in_user_turn' }
  }
  const cleanPrevAnswer = stripClarificationPrompt(prevTurn.answer)
  const visibleLimit = proposal.visibleWindowChars ?? cleanPrevAnswer.length
  if (optionQ.length < 3 || !cleanPrevAnswer.slice(0, visibleLimit).includes(optionQ)) {
    return { ok: false, reason: 'option_quote_not_in_prev_clean_answer' }
  }
  if (memoryOptOut(currTurn.question)(confirmQ, proposal.text)) {
    return { ok: false, reason: 'user_opted_out' }
  }
  if (hasThirdPartySubject(currTurn.question) || isAttributedSpeech(currTurn.question)) {
    return { ok: false, reason: 'third_party_confirmation' }
  }
  // Require explicit affirmative acceptance; reject questions, deferred/request confirmations, historical-only mentions, and explicit rejections.
  if (
    questionCue.test(confirmQ) ||
    questionCue.test(currTurn.question) ||
    deferredOrRequestConfirm.test(currTurn.question) ||
    !explicitAcceptanceCue.test(confirmQ)
  ) {
    return { ok: false, reason: 'no_explicit_acceptance' }
  }
  const userClauses = currTurn.question.split(optionClauseSplit).map((c) => c.trim()).filter(Boolean)
  const confirmClauses = userClauses.filter((c) => c.includes(confirmQ))
  if (confirmClauses.length && confirmClauses.every((c) => historicalChoicePrefix.test(c))) {
    return { ok: false, reason: 'historical_choice_only' }
  }
  if (negative(confirmQ.replace(benignAffirmativeIdiom, '')) || negative(currTurn.question.replace(benignAffirmativeIdiom, ''))) {
    return { ok: false, reason: 'user_rejected_proposal' }
  }
  // Position candidate inside the visible prompt window, then verify identifier, ASCII/full-width & compound Chinese number boundaries on the FULL untruncated answer.
  const normPrevForEdge = cleanPrevAnswer.replace(/[−–—﹣－]/gu, '-')
  const normOptForEdge = optionQ.replace(/[−–—﹣－]/gu, '-')
  const firstOpt = normOptForEdge[0] ?? ''
  const lastOpt = normOptForEdge.at(-1) ?? ''
  const zhNumOrMultRe = /[零〇一二两三四五六七八九十百千万亿点]/u
  const zhMultUnitRe = /[万亿千百点]/u
  let optionPos = -1
  let searchFrom = 0
  while (searchFrom <= visibleLimit - normOptForEdge.length) {
    const pos = normPrevForEdge.indexOf(normOptForEdge, searchFrom)
    if (pos < 0 || pos + normOptForEdge.length > visibleLimit) break
    const headBefore = normPrevForEdge.slice(0, pos)
    const charBefore = headBefore.at(-1) ?? ''
    const tailAfter = normPrevForEdge.slice(pos + normOptForEdge.length)
    const charAfter = tailAfter[0] ?? ''
    const leftSplit =
      (/[A-Za-z0-9０-９_+#]$/.test(charBefore) && (/^[A-Za-z0-9０-９_+#.．-]/.test(firstOpt) || /^[,，][0-9０-９]/.test(normOptForEdge))) ||
      (/[A-Za-z0-9０-９][.．-]$/.test(headBefore) && /^[A-Za-z0-9０-９]/.test(firstOpt)) ||
      (/[0-9０-９][,，]$/.test(headBefore) && /^[0-9０-９]/.test(firstOpt)) ||
      (/[-]$/.test(charBefore) && /^[0-9０-９]/.test(firstOpt)) ||
      (/[0-9０-９]$/.test(charBefore) && zhMultUnitRe.test(firstOpt)) ||
      (zhNumOrMultRe.test(charBefore) && zhNumOrMultRe.test(firstOpt))
    const rightSplit =
      (/[A-Za-z0-9０-９_+#]$/.test(lastOpt) &&
        (/^[A-Za-z0-9０-９_+#]/.test(charAfter) ||
          /^[.．-][A-Za-z0-9０-９]/.test(tailAfter) ||
          /^[,，][0-9０-９]{3}(?![0-9０-９])/.test(tailAfter) ||
          (/^[0-9０-９]$/.test(lastOpt) && zhMultUnitRe.test(charAfter)))) ||
      (/[.．-]$/.test(lastOpt) && /^[A-Za-z0-9０-９]/.test(charAfter)) ||
      (/[,，]$/.test(lastOpt) && /^[0-9０-９]/.test(charAfter)) ||
      (zhNumOrMultRe.test(lastOpt) && zhNumOrMultRe.test(charAfter))
    if (!leftSplit && !rightSplit) {
      optionPos = pos
      break
    }
    searchFrom = pos + 1
  }
  if (optionPos < 0) {
    return { ok: false, reason: 'option_identifier_truncated' }
  }
  const containingClauses = cleanPrevAnswer
    .split(optionClauseSplit)
    .map((c) => c.trim())
    .filter((c) => c && (c.includes(optionQ) || optionQ.includes(c)))
  const optionScope = containingClauses.length ? containingClauses.join('，') : cleanPrevAnswer.slice(Math.max(0, optionPos - 16), optionPos + optionQ.length)
  if (negative(optionScope) !== negative(optionQ)) {
    return { ok: false, reason: 'option_polarity_truncated' }
  }
  // Extract option labels strictly from the FULL user turn (never prepending a truncated confirmQ that could mask historical context).
  const userChosenLabels = extractUserChosenLabels(currTurn.question)
  if (userChosenLabels.length) {
    const segStart = Math.max(
      0,
      cleanPrevAnswer.lastIndexOf('；', optionPos) + 1,
      cleanPrevAnswer.lastIndexOf(';', optionPos) + 1,
      cleanPrevAnswer.lastIndexOf('，', optionPos) + 1,
      cleanPrevAnswer.lastIndexOf(',', optionPos) + 1,
      cleanPrevAnswer.lastIndexOf('。', optionPos) + 1,
      cleanPrevAnswer.lastIndexOf('\n', optionPos) + 1,
    )
    const optionSegment = `${cleanPrevAnswer.slice(segStart, optionPos)}${optionQ}`
    const optionLabels = extractOptionLabels(optionSegment)
    if (!optionLabels.length || !optionLabels.every((lbl) => userChosenLabels.includes(lbl))) {
      return { ok: false, reason: 'chosen_option_label_mismatch' }
    }
  }
  const combined = `${optionQ}\n${currTurn.question}`
  if (!numbersMatchEvidence(proposal.text, combined)) {
    return { ok: false, reason: 'numeric_mismatch' }
  }
  if (negative(proposal.text) !== negative(optionQ)) {
    return { ok: false, reason: 'polarity_unverified' }
  }
  const propNorm = normalizeFactText(proposal.text)
  if (propNorm.length < 2) {
    return { ok: false, reason: 'empty_fact' }
  }
  // Ground proposal substantive tokens & exact symbolic ASCII identifiers (C++ != C, 1,800 == 1800) inside the chosen option.
  const optNoComma = optionQ.normalize('NFKC').replace(thousandsCommaRe, '')
  const propNoComma = proposal.text.normalize('NFKC').replace(thousandsCommaRe, '')
  const optNorm = normalizeFactText(optNoComma)
  const optAsciiIds = new Set(extractAsciiIdentifiers(optNoComma))
  const propAsciiIds = extractAsciiIdentifiers(propNoComma)
  if (!propAsciiIds.every((id) => optAsciiIds.has(id))) {
    return { ok: false, reason: 'proposal_not_grounded_in_option' }
  }
  const propTokens = substantiveFactTokens(propNoComma).filter((tok) => !/^[a-z0-9_]+$/i.test(tok))
  if (!propTokens.length && !propAsciiIds.length) {
    return { ok: false, reason: 'empty_fact' }
  }
  const groundedCount = propTokens.filter((tok) => optNorm.includes(tok)).length
  if (groundedCount < propTokens.length) {
    return { ok: false, reason: 'proposal_not_grounded_in_option' }
  }
  return { ok: true }
}
