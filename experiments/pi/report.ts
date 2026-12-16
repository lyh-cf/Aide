import { run } from './run.js'
const records = []
const effects = process.argv.includes('--effects')
for (const mode of effects
  ? ['hooks', 'durable']
  : ['turn', 'hooks', 'manual', 'durable']) {
  for (const fault of effects
    ? ['read', 'keyed', 'unknown', 'file', 'push']
    : ['none', 'stream', 'decision', 'receipt']) {
    const trace = run(mode, fault)
    const writes = trace.events.filter((e) => e.type === 'write').length
    const starts = trace.events
      .filter((e) => e.type === 'start')
      .map((e) => e.value)
    const answers = trace.events
      .filter((e) => e.type === 'answer')
      .map((e) => e.value)
    records.push({ ...trace, writes, starts, answers })
  }
}
console.log(JSON.stringify({ node: process.version, records }, null, 2))
