type Limits = { maxTurns: number; softMs: number; hardMs: number }

export function responseBudget(stop: AbortSignal, limits: Limits) {
  const timeout = new AbortController()
  const signal = AbortSignal.any([stop, timeout.signal])
  const started = performance.now()
  let pausedAt: number | undefined
  let pausedMs = 0
  const schedule = () => {
    const remaining = limits.hardMs + pausedMs - (performance.now() - started)
    return setTimeout(() => timeout.abort(new DOMException('Response timed out', 'TimeoutError')), remaining).unref()
  }
  let timer = schedule()
  return {
    signal,
    limits: {
      maxTurns: limits.maxTurns,
      // The model loop compares wall time against this threshold after each response.
      get softMs() { return limits.softMs + pausedMs },
    },
    onWaiting(waiting: boolean) {
      if (signal.aborted) return
      if (waiting && pausedAt === undefined) {
        clearTimeout(timer)
        pausedAt = performance.now()
      } else if (!waiting && pausedAt !== undefined) {
        pausedMs += performance.now() - pausedAt
        pausedAt = undefined
        timer = schedule()
      }
    },
    dispose: () => clearTimeout(timer),
  }
}
