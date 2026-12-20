const maxActive = 2
const maxQueued = 2

export function scheduleSamples(samples, run) {
  let active = 0
  const queue = []

  function dispatch() {
    while (active < maxActive && queue.length) {
      const job = queue.shift()
      active++
      job.signal.removeEventListener('abort', job.cancel)
      run(job.key, job.signal).finally(() => {
        active--
        dispatch()
      }).then(job.resolve, job.reject)
    }
  }

  function read(key, { signal, timeoutMs = 5000 } = {}) {
    if (!samples.has(key)) return Promise.reject(Error('未登记的样本'))
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (queue.length >= maxQueued) return Promise.reject(Error('等待队列已满'))
    const deadline = AbortSignal.timeout(timeoutMs)
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
    return new Promise((resolve, reject) => {
      const cancel = () => {
        queue.splice(queue.indexOf(job), 1)
        reject(stop.reason)
      }
      const job = { key, signal: stop, resolve, reject, cancel }
      queue.push(job)
      stop.addEventListener('abort', cancel, { once: true })
      dispatch()
    })
  }
  return read
}
