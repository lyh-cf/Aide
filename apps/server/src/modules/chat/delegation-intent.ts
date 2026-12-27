import type Database from 'better-sqlite3'
import { isAttributedSpeech, maskSourceBlocks } from '../../external-source.js'
import { resolveClarificationReply } from '../clarification/index.js'
import { maskDelegationUrls } from './delegation-urls.js'
import { directUserClauses, maskTitlesAndValueQuotes, type TurnTaint } from './tool-guardrails.js'

type Mutation = 'create' | 'update' | 'pause' | 'resume' | 'cancel' | 'stop_future'

const requestPrefix = /^(?:(?:那么?|好(?:的|吧)?|行|嗯|对了|既然这样|请你?|麻烦你?|帮我|替我|给我(?!发个?提醒)|为我|我希望你|我想让你|我要|劳驾|顺便|另外|然后|现在|先(?!不)|只|仅|你?能否|你?能不能|你能|你?可以|立即|直接|please\b|(?:could|can|would|will) you\b|i (?:want|need) you to\b|just\b|only\b)\s*)+/iu
const negative = /先不(?:用|要)?|不(?:要|用|必|想|许|再|需要|希望|打算|是要|是让)?|没(?:有)?(?:让|说|请|要|叫|打算|同意)|无需|拒绝|禁止|(?<![特识区])别|莫要|勿|并非|\b(?:not|never|without|no|don['’]t|cannot|can['’]t)\b/iu
const description = /(?:流程|说明|方法|含义|步骤|教程|意思|原因|结果|记录|方式)(?:是|有|在|怎么)|是什么|有哪些|在哪里|怎么做|如何|(?:了吗|过吗|是吗)$|^(?:schedule|monitor|reminder|task)(?: changes?)? (?:is|was|are|were|means?)\b/iu
const task = /委托|任务|计划|定时|提醒|巡检|关注|监控|订阅|简报|早报|周报|推送|\b(?:delegation|task|job|plan|schedule|reminder|monitor|subscription|report|briefing|patrol)s?\b/iu
const update = /^(?:修改|调整|更新|更改|改动|变更|改期|重新安排|改为|改成|改到|改一下|(?:change|modify|reschedule|update|edit|move|revise)\b)|^(?:把|将).{1,80}(?:改|调(?:整|到|成|为|一下)|挪|换|推迟|提前|延后)/iu
const controls = {
  pause: /^(?:暂停|停一下|pause\b|suspend\b)/iu,
  resume: /^(?:恢复|重启|重新启动|重新开启|继续(?:执行|运行)|resume\b|restart\b|unpause\b)/iu,
  cancel: /^(?:取消|终止|停止|停掉|结束|撤销|删掉|删除|cancel\b|stop\b|end\b|terminate\b)/iu,
}
const futureOnly = /^(?:(?:停(?:止|掉)?|取消|终止|结束).{0,20}(?:后续|今后|之后|以后|未来|接下来)的?(?:全部|所有)?(?:定时)?(.{0,60}?)(?:执行|运行|提醒|推送|巡检|计划|任务|委托)?$|(?:stop|cancel|end) (?:all )?future (?:runs?|executions?|reminders?|checks?|tasks?)\b)/iu
const noMoreRuns = /^(?:后续|今后|以后|之后)(?:不再|不要再|别再|停止)(?:运行|执行|提醒|推送|巡检)/u
const agreement = /^(?:好(?:的|啊)?|同意|可以|就这么办|按你说的办|就按这个计划|确认|yes|ok(?:ay)?|go ahead|please do)[!！。.\s]*$/iu

const reminder = /(?:提醒|叫|通知)我(?!的)|给我发个?提醒|\bremind me\b/iu
const recurring = /(?:每(?:天|日|周|星期|月|年|隔|晚|早|个?工作日|小时|\s*\d+)|定期|定时|按时).{0,16}?(?:帮我|替我|为我|给我|向我|发我|推送|汇报|汇总|总结|盯紧|盯着|刷一下|播报|整理|收集|搜集|关注|检查|巡检|跟踪|跟进|监控|查一下|看看|看下|查找|执行|运行|打卡|发送|触发|提醒(?!我的))/u
const occasion = new RegExp('^.{0,28}?(?:' + reminder.source + '|' + recurring.source + '|(?:放到|交给)后台)', 'iu')
const explanation = /^(?:列出|查看(?!并跟进)|展示|列举|介绍|说明|讲解)|怎么|为什么|解释|翻译|改写|润色|转述|举例|示例|(?:我|他|她)(?:都|自己|会|每天)|\b(?:explain|translate|rewrite|why|how|what)\b/iu
const createTask = /^(?:创建|新建|建立|添加|设置|安排|设定|开启|启动|新增|设个|设一个).{0,24}(?:委托|任务|计划|提醒|巡检|定时|订阅|监控)(?!管理|列表|说明|文档|的流程)/u
const handoff = /^(?:委托(?:你|给)|交给你|接手|(?:巡检|监控|跟踪)(?!报告|记录|结果|列表|系统)|持续(?:跟进|关注|监控|检查|跟踪)|(?:在)?后台(?:帮我|替我|执行|处理|整理|监控|运行|跟踪|调研|持续)|提醒我(?!的)|(?:搜索|查找|查看)并跟进)|^(?:把|将|睡前把).{1,80}(?:交给你|交给后台|放到后台|设为定时)/u
const onChange = /^有(?:变化|变动|更新|新消息|进展)(?:时|就|请|及时)*(?:通知我|告诉我|提醒我|发给我)/u
const englishHandoff = /^(?:delegate|schedule|monitor|remind me|send me a reminder|(?:set (?:up )?|start |create |add )(?:a |an )?(?:new |background |scheduled |recurring |daily |weekly )*(?:task|job|delegation|reminder|monitor|check|patrol))\b/iu
const englishTime = /\b(?:every\s+(?:(?:\d+|other|few|two|three)\s+)?(?:minutes?|hours?|days?|weeks?|months?|years?|weekdays?|weekends?|mornings?|evenings?|nights?|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|daily|weekly|monthly|hourly|tomorrow|tonight|in the background)\b/iu
const englishWork = /^(?:run|check|track|watch|send|report|notify|look for|remind)\b/iu

function englishTimedWork(clause: string) {
  const time = englishTime.exec(clause)
  if (!time) return false
  const tail = clause.slice(time.index + time[0].length).trim()
  if (!time.index) return englishWork.test(tail)
  return englishWork.test(clause) && (/^every\b/iu.test(time[0]) || !tail || /^(?:at|on|from|until|and|for)\b/iu.test(tail))
}

const taskNoun = /^(?:委托|任务|计划|定时|提醒|巡检|关注|监控|订阅|推送)$/u
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s"'“”‘’《》「」『』〈〉]/gu, '')
const quoteToken = /\uE000(\d+)\uE001/gu
const actionLead = /(?:再|请|帮我|不要|别|勿|(?:please|do not|don['’]t|never)\s+)*(?:把|将|暂停|停止|终止|结束|停掉|恢复|重启|继续|取消|撤销|删除|删掉|调整|更新|修改|更改|重新安排|设定|创建|新建|保留|排除|(?:pause|suspend|resume|restart|stop|cancel|end|terminate|update|modify|change|move|reschedule|create|schedule|keep|exclude)\b)/iu
const actionBreak = new RegExp('(?<!提醒我|通知我|叫我|remind me)[,，]|[;；]|(?:并且?|同时|以及|\\band\\b)\\s*(?=' + actionLead.source + ')', 'iu')
const withdrawal = /(?:还是)?算了|改主意了|不用了|罢了|作罢|^取消刚才|\b(?:never\s*mind|forget it|on second thought|(?:i )?changed my mind)\b/iu
const contrast = /而不是|而非|排除|除了|保留|不包括|不含|不动|不改|\b(?:rather than|instead of|except|excluding|exclude|keep|leave)\b/iu
const targetEnd = /(?:改名为|更名为|改成|改为|改到|调整为|换成|(?:请用|改用|换用)(?=\s*\uE000)|\bto\b)/iu
const clean = (text: string) => text.trim().replace(/[。.!！?？;；\s]+$/u, '')

type Targets = { names: ReadonlySet<string>; generic: boolean }
type Intent = { targets: Targets } & ({ kind: 'grant'; action: Mutation } | { kind: 'withdraw'; action?: Mutation })
type Vocabulary = { titles: string[]; quotes: string[] }

const genericTargets: Targets = { names: new Set(), generic: true }

function targetsOf(span: string, { titles, quotes }: Vocabulary): Targets {
  const text = normalize(span.replace(quoteToken, '\u0000'))
  const quoted = [...span.matchAll(quoteToken)].map(m => quotes[Number(m[1])]!)
  const urls = quoted.filter(value => /^\uE002\d+\uE003$/u.test(value))
  if (urls.length) return { names: new Set(titles.filter(name => urls.some(url => name.includes(url)))), generic: false }
  const names = new Set(titles.filter(name => quoted.includes(name) || (!taskNoun.test(name) && text.includes(name))))
  if (names.size || quoted.length) return { names, generic: false }

  const object = span.trim().replace(requestPrefix, '').replace(/^(?:把|将|暂停|恢复|取消|终止|停止|结束|删除|删掉|修改|调整|更新|更改|重新安排)/u, '')
  const prefix = /^(.{1,60}?)(?:委托|任务|计划|定时|提醒|巡检|关注|监控|订阅|简报|早报|周报|推送)/u.exec(object)?.[1]
  const english = /^(?:pause|resume|cancel|stop|end|terminate|update|modify|change|reschedule|move|edit)\s+(.+?)\s+(?:reminder|task|job|schedule|patrol|monitor|report|plan|delegation)s?\b/iu.exec(object)?.[1]
    ?.replace(/^(?:(?:the|my|this|that|all|scheduled|future)\b\s*)+/iu, '')
  const name = normalize(prefix ?? english ?? '').replace(/^(?:刚才|原来|现在|我|全部|所有|当前|这|那|个|条|项|份|的|暂停|后续|以后|未来|定时)+/u, '')
  if (!name || taskNoun.test(name)) return genericTargets
  for (const title of titles) if (title.includes(name)) names.add(title)
  return { names, generic: false }
}

function controlVerb(command: string, names?: ReadonlySet<string>) {
  const future = futureOnly.exec(command)
  const title = future?.[1]?.trim()
  if (noMoreRuns.test(command) || (future && (!title || !names ||
      [...names].some(name => title === 'VAL' || name.includes(normalize(title)))))) return 'stop_future'
  for (const verb of ['pause', 'resume', 'cancel'] as const) if (controls[verb].test(command)) return verb
}

function createsTask(clause: string) {
  const directive = clause.split(reminder, 1)[0]!
  if (description.test(directive) || explanation.test(directive) || negative.test(directive)) return false
  return createTask.test(clause) || handoff.test(clause) || onChange.test(clause) ||
    englishHandoff.test(clause) || englishTimedWork(clause) || occasion.test(clause)
}

function requestedAction(clause: string, names: ReadonlySet<string>): Mutation | undefined {
  if (!clause || description.test(clause.split(reminder, 1)[0]!)) return
  if (noMoreRuns.test(clause)) return 'stop_future'
  if (update.test(clause)) {
    if (/^(?:更新|修改|调整|更改)(?:这份)?(?:文档|文章|报告|表格)|[中里]的?(?:表格|段落|文字|图片)/u.test(clause)) return
    if (names.size || task.test(clause) || /^reschedule\b/iu.test(clause)) return 'update'
    return
  }
  const command = clause.replace(/^(?:把|将).{1,60}(?=暂停|恢复|取消|终止|停止|结束|删除|删掉)/u, '')
  const action = controlVerb(command, names)
  if (!action) return createsTask(clause) ? 'create' : undefined
  if (action === 'stop_future') return action
  if (action === 'cancel' && /后续|今后|之后|以后|未来|接下来|\bfuture\b/iu.test(command)) return
  const target = command.replace(controls[action], '').trim()
  if (/^[过了中]?的/u.test(target)) return
  if (/^(?:删除|删掉)/u.test(command)) {
    const object = clause === command ? target : clause.slice(1, -command.length)
    const taskObject = /(?:委托|任务|定时|提醒|巡检|计划)(?:吧|一下)?$/u
    if (taskObject.test(object) || (object === 'VAL' && names.size && [...names].every(name => taskObject.test(name)))) return action
    return
  }
  if (names.size || task.test(clause) || /^(?:它|这个|那项|一下|执行|运行|it|this|that)?$/iu.test(target)) return action
}

function withdrawnAction(command: string): Mutation | undefined {
  const control = controlVerb(command)
  if (control) return control
  if (update.test(command) || /^改/u.test(command)) return 'update'
  if (/^(?:建|设|创)/u.test(command) || createsTask(command)) return 'create'
}

function splitScope(part: string): { head: string; tail?: string; action?: Mutation } {
  if (noMoreRuns.test(part)) return { head: part }
  const directive = part.split(reminder, 1)[0]!
  const aside = /[（(]([^（）()]+)[）)]$/u.exec(directive)
  if (aside) {
    const restriction = splitScope(aside[1]!.trim())
    if (!restriction.head && restriction.tail !== undefined)
      return { ...restriction, head: part.slice(0, aside.index).trim() }
  }
  if (withdrawal.test(directive)) return { head: '', tail: directive.replace(withdrawal, '') }
  const postfix = /(?:除外|不动|不改)$/u
  if (postfix.test(directive)) return { head: '', tail: part.replace(postfix, '') }
  const bracket = /(?<!删)除了?(.+?)(?:[以之]?外)的?/u.exec(directive)
  if (bracket) return { head: part.replace(bracket[0], ''), tail: bracket[1]! }
  const exclude = contrast.exec(directive)
  const deny = negative.exec(directive)
  if (exclude && (!deny || exclude.index <= deny.index))
    return { head: part.slice(0, exclude.index), tail: part.slice(exclude.index + exclude[0].length) }
  if (!deny) return { head: part }
  const tail = part.slice(deny.index + deny[0].length).trim().replace(/^再/u, '')
  return { head: part.slice(0, deny.index), tail, action: withdrawnAction(tail) }
}

function* sentenceIntents(sentence: string, vocabulary: Vocabulary): Generator<Intent> {
  let prior: Intent | undefined
  for (const segment of sentence.split(actionBreak)) {
    const part = clean(segment).replace(requestPrefix, '')
    if (!part) continue
    const { head, tail, action: deniedAction } = splitScope(part)
    const subject = update.test(head) ? head.split(targetEnd, 1)[0]! : head
    const affirmativeTargets = targetsOf(subject, vocabulary)
    const command = head.replace(quoteToken, ' VAL ').trim()
    const action = requestedAction(command, affirmativeTargets.names)
    if (action) {
      const scheduleDetail = prior?.action === 'update' && (occasion.test(command) || englishTimedWork(command))
      if (action === 'create' && scheduleDetail) continue
      prior = { kind: 'grant', action, targets: action === 'create' ? genericTargets : affirmativeTargets }
      yield prior
    } else if (tail === undefined && prior && affirmativeTargets.names.size) {
      const title = normalize(head.replace(quoteToken, (_, index) => vocabulary.quotes[Number(index)]!))
      if (affirmativeTargets.names.has(title)) yield { ...prior, targets: affirmativeTargets }
    }
    if (tail !== undefined) {
      const excludedTargets = deniedAction === 'create' ? genericTargets
        : targetsOf(!action && affirmativeTargets.names.size ? part : tail, vocabulary)
      prior = { kind: 'withdraw', action: deniedAction ?? action, targets: excludedTargets }
      yield prior
    }
  }
}

function authorized(clauses: string[], action: Mutation, goal: string, vocabulary: Vocabulary) {
  let allowGeneric = false
  const allowedTargets = new Set<string>()
  const excludedTargets = new Set<string>()
  for (const sentence of clauses) {
    for (const intent of sentenceIntents(sentence, vocabulary)) {
      if (intent.action && intent.action !== action) continue
      const grant = intent.kind === 'grant'
      if (intent.targets.generic) {
        allowGeneric = grant
        if (!grant) allowedTargets.clear()
      }
      for (const title of intent.targets.names) {
        if (grant) {
          allowedTargets.add(title)
          excludedTargets.delete(title)
        } else {
          allowedTargets.delete(title)
          excludedTargets.add(title)
        }
      }
    }
  }
  return !excludedTargets.has(goal) && (allowGeneric || allowedTargets.has(goal))
}

function cleanProposal(db: Database.Database, origin: string) {
  const answer = db.prepare(`SELECT answer FROM (
    SELECT p.answer,p.kind,p.state,p.tainted,p.history_tainted,p.image,p.files
    FROM turns t JOIN turns p ON p.topic=t.topic AND p.rowid<t.rowid WHERE t.id=? ORDER BY p.rowid DESC LIMIT 1
  ) WHERE kind='chat' AND state='done' AND tainted=0 AND history_tainted=0 AND image IS NULL AND files='[]'`)
    .pluck().get(origin)
  if (typeof answer !== 'string') return false
  const proposal = /^(?:我可以|需要我|要不要我|是否需要我|would you like me to |shall i |i can )(?:帮你|替你|为你)?(.+)/iu.exec(answer.trim())
  const clause = proposal && maskTitlesAndValueQuotes(proposal[1]!)
  return Boolean(clause && !isAttributedSpeech(clause) && createsTask(clause))
}

export function delegationPermission(
  db: Database.Database, origin: string, taint: TurnTaint, action: Mutation,
  targetGoal = '', tasks: readonly { terms: { goal: string } }[] = [],
) {
  const row = db.prepare('SELECT question, tainted, history_tainted FROM turns WHERE id=?').get(origin) as
    { question: string; tainted: number; history_tainted: number } | undefined
  const tainted = taint.taintedByExternal || Boolean(taint.history || row?.tainted || row?.history_tainted)
  if (!tainted) return { tainted }
  const question = (resolveClarificationReply(db, origin)?.ownerText ?? row?.question ?? '').trim()
  const request = requestPrefix.test(question) ? question.replace(/吗?[?？]$/u, '') : question
  // Give identical addresses the same opaque identity in titles and commands.
  // Natural-language normalization must not lowercase a URL path or query.
  const addresses = new Map<string, string>()
  const addressKey = (key: string) => {
    if (!addresses.has(key)) addresses.set(key, '\uE002' + addresses.size + '\uE003')
    return addresses.get(key)!
  }
  const cleanText = (text: string) => text.replace(/[\uE000-\uE003]/gu, ' ')
  const titleKey = (text: string) => normalize(maskDelegationUrls(cleanText(text), addressKey))
  const quotes: string[] = []
  const capture = (key: string) => '\uE000' + (quotes.push(key) - 1) + '\uE001'
  const masked = maskTitlesAndValueQuotes(cleanText(maskSourceBlocks(request)), value => capture(titleKey(value)))
  const values = maskDelegationUrls(masked, key => capture(addressKey(key)))
  const clauses = directUserClauses(values, sentence => !isAttributedSpeech(sentence))
  const goal = titleKey(targetGoal)
  const titles = [...new Set([...tasks.map(t => titleKey(t.terms.goal)), goal])].filter(Boolean)
  if (authorized(clauses, action, goal, { titles, quotes })) return { tainted }
  if (action === 'create' && !taint.taintedByExternal && !taint.history &&
      clauses.length === 1 && agreement.test(clauses[0]!) && cleanProposal(db, origin))
    return { tainted }
  return { tainted, denial: '已拦截：本轮已接触外部资料，用户本人未明确要求这项委托操作。请保持委托和计划不变。' }
}
