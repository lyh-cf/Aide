export function singleFlight<Args extends unknown[], T>(work: (...args: Args) => Promise<T>) {
  let active: Promise<T> | undefined
  return (...args: Args) => {
    if (active) return active
    // Install the flight before work can call back synchronously, without deferring its first claim.
    let settle!: (result: Promise<T>) => void
    active = new Promise<T>(resolve => { settle = resolve }).finally(() => { active = undefined })
    settle(work(...args))
    return active
  }
}
