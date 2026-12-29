import { directUserSentences } from '../../external-source.js'
import { normalizeSemanticText } from './embedder.js'
import { numbersMatchEvidence, stripClarificationPrompt } from './evidence.js'
import { negative, normalizeFactText, substantiveFactTokens } from './facts.js'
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
}

export function verifyCrossTurnNegotiation(
  prevTurn: NegotiationTurn,
  currTurn: NegotiationTurn & { adjacentToPrev: boolean },
  proposal: { text: string; userConfirmQuote: string; chosenOptionQuote: string },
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
  const confirmQ = proposal.userConfirmQuote.trim()
  const optionQ = proposal.chosenOptionQuote.trim()
  if (confirmQ.length < 2 || !currTurn.question.includes(confirmQ)) {
    return { ok: false, reason: 'confirm_quote_not_in_user_turn' }
  }
  const cleanPrevAnswer = stripClarificationPrompt(prevTurn.answer)
  if (optionQ.length < 3 || !cleanPrevAnswer.includes(optionQ)) {
    return { ok: false, reason: 'option_quote_not_in_prev_clean_answer' }
  }
  if (memoryOptOut(currTurn.question)(confirmQ, proposal.text)) {
    return { ok: false, reason: 'user_opted_out' }
  }
  // Explicit user rejection of the proposal ("不接受这个建议" / "不要选方案B") must never register as acceptance.
  if (negative(confirmQ) || negative(currTurn.question)) {
    return { ok: false, reason: 'user_rejected_proposal' }
  }
  const combined = `${optionQ}\n${currTurn.question}`
  if (!numbersMatchEvidence(proposal.text, combined)) {
    return { ok: false, reason: 'numeric_mismatch' }
  }
  if (negative(proposal.text) !== negative(optionQ)) {
    return { ok: false, reason: 'polarity_unverified' }
  }
  if (normalizeFactText(proposal.text).length < 2) {
    return { ok: false, reason: 'empty_fact' }
  }
  return { ok: true }
}
