import type { NotificationPreferences } from '@aide/contracts'

type Preferences = typeof NotificationPreferences._input
const minute = 60_000
const clocks = new Map<string, Intl.DateTimeFormat>()
const quietIntervals = new Map<string, { start: number; end: number }>()

export function nextAllowedDeliveryAt(at: number, prefs: Preferences) {
  const { timezone, dndStart, dndEnd } = prefs
  if (dndStart === dndEnd) return at
  const key = [timezone, dndStart, dndEnd].join('/')
  const cached = quietIntervals.get(key)
  if (cached && at >= cached.start && at < cached.end) return cached.end
  let clock = clocks.get(timezone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
    clocks.set(timezone, clock)
  }
  // Walk real minute boundaries. A missing wall minute is skipped and each
  // occurrence of a folded minute is tested in chronological order.
  let end = Math.floor(at / minute) * minute
  for (;;) {
    const local = clock.format(end)
    const quiet = dndStart < dndEnd ? local >= dndStart && local < dndEnd : local >= dndStart || local < dndEnd
    if (!quiet) break
    end += minute
  }
  if (end <= at) return at
  if (quietIntervals.size >= 32) quietIntervals.clear()
  quietIntervals.set(key, { start: at, end })
  return end
}

export function computeDeliverAt(createdAt: number, surface: 'web' | 'telegram' | 'feishu', onTime: boolean, prefs: Preferences) {
  if (onTime) return createdAt
  return nextAllowedDeliveryAt(createdAt + (surface === 'web' ? prefs.digestMinutes * minute : 0), prefs)
}
