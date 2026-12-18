/** 界面统一的时间显示：中文格式、24 小时制，精确到分钟，例如 2026/12/18 09:00。 */
export function formatTime(ms: number | null | undefined, timeZone?: string): string {
  if (!ms) return '无'
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    }).format(ms)
  } catch {
    return timeZone ? formatTime(ms) : '时间无效'
  }
}

/** 只显示日期，例如 2026/12/18。 */
export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}
