if (!process.send) throw Error('采样器只在独立的实验服务进程中运行')

let timer
let stats
function sample() {
  const { rss, arrayBuffers } = process.memoryUsage()
  stats.peakRss = Math.max(stats.peakRss, rss)
  stats.peakBuffers = Math.max(stats.peakBuffers, arrayBuffers)
  stats.samples++
}

process.on('message', (command) => {
  if (command === 'start') {
    const { rss, arrayBuffers } = process.memoryUsage()
    stats = { rss, arrayBuffers, peakRss: rss, peakBuffers: arrayBuffers, samples: 0, priorMaxKiB: process.resourceUsage().maxRSS }
    timer = setInterval(sample, 2)
    process.send('ready')
  } else if (command === 'stop') {
    clearInterval(timer)
    sample()
    process.send({ ...stats, maxKiB: process.resourceUsage().maxRSS })
  }
})
