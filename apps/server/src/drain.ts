/** Wait for cooperative shutdown, then let the caller fence or abort outstanding work. */
export async function drainWithin(tasks: Iterable<Promise<unknown>>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.allSettled(tasks).then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs)) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
