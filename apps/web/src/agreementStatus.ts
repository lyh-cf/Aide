import { MAIN_TOPIC_ID, type Delegation, type FollowupTimer } from '@aide/contracts'
import { formatTime } from './time.js'

type Item = typeof Delegation._output

export function isRunning(item: Item) {
  return !!item.runState && ['running', 'queued', 'retry', 'retry_scheduled'].includes(item.runState)
}

export function delegationActivity(items: Item[] = [], timers: FollowupTimer[] = []) {
  const active = items.filter((item) => item.state === 'Active' && !hasEnded(item))
  const running = active.filter(isRunning)
  const decisions = active.filter((item) => item.runState === 'waiting_for_input')
  const visible = (item: Item | FollowupTimer) => item.topic === MAIN_TOPIC_ID && !item.memoryDisabled
  const runningTimers = timers.filter(t => t.status === 'running')
  const total = running.length + runningTimers.length
  const task = running.find(visible)
  const timer = runningTimers.find(visible)
  const progress = task ? { title: task.terms.goal, delegation: task.id }
    : timer ? { title: timer.title, delegation: null } : null
  return {
    active: active.filter(visible), decisions, running, total, progress,
    pendingTimers: timers.filter(t => t.status === 'pending' && visible(t)),
    label: runningTimers.length ? `${total} 项后台执行中` : `${total} 项委托后台执行中`,
  }
}

export type Activity = ReturnType<typeof delegationActivity>

export function hasEnded(item: Item) {
  if (item.state === 'Completed' || item.state === 'Cancelled' || item.schedule.status === 'cancelled') return true
  const pausedRun = item.state === 'Paused' && item.runState === 'paused'
  return item.schedule.status === 'expired' && !isRunning(item) && !pausedRun
}

export function agreementStatus(item: Item) {
  if (hasEnded(item)) {
    return { label: item.state === 'Completed' ? '已完成' : '已结束', tone: 'badge-muted' }
  }
  if (item.state === 'Paused') return { label: '已暂停', tone: 'badge-warn' }
  if (item.schedule.status === 'expired') return { label: '计划已到期，本次尚未结束', tone: 'badge-warn' }
  if (item.futureStopped) return { label: '已停止后续执行', tone: 'badge-muted' }
  if (item.state === 'Active' && item.consecutiveReadFailures >= 3)
    return { label: `连续 ${item.consecutiveReadFailures} 次读取失败`, tone: 'badge-warn' }
  return { label: '约定已生效', tone: 'badge-ok' }
}

export function patrolSummary(item: Item) {
  if (!item.lastCheckAt || !item.lastCheckOutcome) return null
  const when = formatTime(item.lastCheckAt, item.schedule.timezone)
  switch (item.lastCheckOutcome) {
    case 'no_change': {
      const count = item.silentChecksCount > 0 ? `（已静默检查 ${item.silentChecksCount} 次）` : ''
      return { tone: 'badge-muted', text: `最近巡检 ${when} · 检查正常，暂无新变化${count}` }
    }
    case 'delivered':
      return { tone: 'badge-ok', text: `最近交付 ${when}` }
    case 'read_failed':
      return { tone: 'badge-warn', text: `最近巡检 ${when} · 来源读取受阻，暂时无法确认变化` }
    case 'cap_paused':
      return { tone: 'badge-warn', text: `最近巡检 ${when} · 今日后台调用已达安全上限，已自动暂停` }
    case 'failed':
      return { tone: 'badge-warn', text: `最近巡检 ${when} · 执行失败，请检查模型或网络后重试` }
  }
}
