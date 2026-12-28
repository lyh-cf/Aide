// Repeatable local behavioral benchmark for the always-on runtime core (Slices 1-5).
// Run: node --import tsx experiments/always-on-eval/run.ts [trials]
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { openDatabase } from '../../apps/server/src/database.js'
import { admitIm, openImInbox, recordSandboxInTx, recordWebInTx } from '../../apps/server/src/modules/inbox/index.js'
import { finishRunInTx, logModelEvents, startTurnInTx } from '../../apps/server/src/modules/session-log/index.js'

const FIXED_PREFIX_TOKENS = 5800
const IM_BURST_MESSAGES = [
  '帮我看下本周四下午三点的会议安排',
  '顺便核对高铁票有没有改签成功',
  '如果时间冲突优先保留客户端评审',
] as const

const approxTokens = (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3)
const inspect = (raw: string) => JSON.parse(raw) as { text: string; media: unknown[]; secretBlocked?: boolean }

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    median: Number(median(values).toFixed(3)),
    min: Number(sorted[0]!.toFixed(3)),
    max: Number(sorted[sorted.length - 1]!.toFixed(3)),
  }
}

function runImBurstArm(batched: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'aide-always-on-eval-'))
  const db = openDatabase(home)
  try {
    const inbox = openImInbox(db, {
      debounce: batched ? 700 : 0,
      max: batched ? 1400 : 0,
      inspect,
    })
    const baseTime = 1_760_000_000_000
    const start = performance.now()
    for (let i = 0; i < IM_BURST_MESSAGES.length; i++) {
      admitIm(
        db,
        'feishu',
        { externalMessageId: `burst-${i}`, senderId: 'u1', chatId: 'c1' },
        JSON.stringify({ text: IM_BURST_MESSAGES[i], media: [] }),
        baseTime + i * 250,
      )
    }
    // Interleave a system sandbox completion event to verify strict source_class isolation.
    const sandboxTurnId = randomUUID()
    db.transaction(() => {
      db.prepare("INSERT INTO turns(id,topic,question,answer,state,created) VALUES(?,?,?,'','done',?)")
        .run(sandboxTurnId, MAIN_TOPIC_ID, 'sandbox parent', baseTime + 300)
      recordSandboxInTx(db, sandboxTurnId, MAIN_TOPIC_ID, baseTime + 300)
    }).immediate()

    let runs = 0
    let promptTokens = 0
    let deliveredChars = 0
    let crossClassMixed = 0
    const deliveredParts: string[] = []

    while (true) {
      const head = inbox.next()
      if (!head) break
      const batch = inbox.select(head)
      const claimed = db.transaction(() => inbox.claimInTx(batch, baseTime + 1500)).immediate()
      inbox.activate(claimed.owner)
      const memberSources = db.prepare('SELECT DISTINCT source_class FROM event_inbox WHERE batch_id=?')
        .pluck().all(claimed.owner.batchId) as string[]
      if (memberSources.some(source => source !== 'human')) crossClassMixed++

      const turnId = randomUUID()
      db.transaction(() => {
        db.prepare("INSERT INTO turns(id,topic,question,answer,state,created) VALUES(?,?,?,'','writing',?)")
          .run(turnId, MAIN_TOPIC_ID, claimed.text, baseTime + 1500)
        const run = startTurnInTx(db, turnId, {
          topic: MAIN_TOPIC_ID, generation: 0, question: claimed.text, sourceChannel: 'feishu',
          secretBlocked: 0, image: null, files: '[]', memoryDisabled: 0,
        }, baseTime + 1500, [])
        const emit = logModelEvents(db, run, () => baseTime + 1510, 'system-v3', [{ name: 'web_search' }])
        emit({ kind: 'assistant_tool_call', round: 0, tainted: false })
        emit({ kind: 'tool_result', round: 0, tainted: false })
        emit({ kind: 'assistant_final', round: 1, tainted: false })
        finishRunInTx(db, run, 'delivered', baseTime + 1520, { text: `已核对: ${claimed.text}` })
      }).immediate()
      inbox.finish(claimed.owner, baseTime + 1530)
      inbox.activate(undefined)

      runs++
      promptTokens += FIXED_PREFIX_TOKENS + approxTokens(claimed.text)
      deliveredChars += claimed.text.length
      deliveredParts.push(claimed.text)
    }
    const elapsedMs = performance.now() - start

    const joined = deliveredParts.join('\n')
    const allMessagesDelivered = IM_BURST_MESSAGES.every(msg => joined.includes(msg))
    const pendingSandbox = (db.prepare("SELECT COUNT(*) FROM event_inbox WHERE source='sandbox' AND state='pending'").pluck().get() as number)
    const eventRows = (db.prepare('SELECT COUNT(*) FROM session_events').pluck().get() as number)
    let immutabilityHeld = false
    try {
      db.prepare("UPDATE session_events SET payload_json='{}' WHERE seq=1").run()
    } catch {
      immutabilityHeld = true
    }

    return {
      runs,
      promptTokens,
      deliveredChars,
      elapsedMs,
      crossClassMixed,
      allMessagesDelivered,
      pendingSandboxPreserved: pendingSandbox === 1,
      eventRows,
      immutabilityHeld,
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

function runWebZeroWaitTrial() {
  const home = mkdtempSync(join(tmpdir(), 'aide-always-on-web-'))
  const db = openDatabase(home)
  try {
    const now = 1_760_000_000_000
    const turnId = randomUUID()
    const start = performance.now()
    db.transaction(() => {
      db.prepare("INSERT INTO turns(id,topic,question,answer,state,created) VALUES(?,?,?,'','writing',?)")
        .run(turnId, MAIN_TOPIC_ID, '今天有什么重要事项？', now)
      recordWebInTx(db, turnId, MAIN_TOPIC_ID, now)
      const run = startTurnInTx(db, turnId, {
        topic: MAIN_TOPIC_ID, generation: 0, question: '今天有什么重要事项？', sourceChannel: 'web',
        secretBlocked: 0, image: null, files: '[]', memoryDisabled: 0,
      }, now, [])
      finishRunInTx(db, run, 'delivered', now + 5, { text: '暂无冲突事项。' })
    }).immediate()
    const elapsedMs = performance.now() - start
    const inboxRow = db.prepare('SELECT state,available_at,created_at FROM event_inbox WHERE turn_id=?')
      .get(turnId) as { state: string; available_at: number; created_at: number } | undefined
    const eventCount = db.prepare('SELECT COUNT(*) FROM session_events WHERE turn_id=?').pluck().get(turnId) as number
    return {
      elapsedMs,
      artificialWaitMs: inboxRow ? inboxRow.available_at - inboxRow.created_at : -1,
      doneImmediately: inboxRow?.state === 'done',
      eventCount,
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

export function evaluateSlice1(trials = 7) {
  const baselineLatencies: number[] = []
  const batchedLatencies: number[] = []
  const webLatencies: number[] = []
  let errors = 0
  let baselineRuns = 0
  let batchedRuns = 0
  let baselineTokens = 0
  let batchedTokens = 0
  let crossClassMixedTotal = 0
  let immutabilityFailures = 0

  for (let i = 0; i < trials; i++) {
    const batchedFirst = i % 2 === 1
    const first = runImBurstArm(batchedFirst)
    const second = runImBurstArm(!batchedFirst)
    const batched = batchedFirst ? first : second
    const baseline = batchedFirst ? second : first
    const web = runWebZeroWaitTrial()

    baselineLatencies.push(baseline.elapsedMs)
    batchedLatencies.push(batched.elapsedMs)
    webLatencies.push(web.elapsedMs)
    baselineRuns = baseline.runs
    batchedRuns = batched.runs
    baselineTokens = baseline.promptTokens
    batchedTokens = batched.promptTokens
    crossClassMixedTotal += baseline.crossClassMixed + batched.crossClassMixed
    if (!baseline.immutabilityHeld || !batched.immutabilityHeld) immutabilityFailures++
    if (
      !baseline.allMessagesDelivered || !batched.allMessagesDelivered ||
      !baseline.pendingSandboxPreserved || !batched.pendingSandboxPreserved ||
      !web.doneImmediately || web.artificialWaitMs !== 0 || web.eventCount !== 2
    ) {
      errors++
    }
  }

  const tokenReductionPct = Number((((baselineTokens - batchedTokens) / baselineTokens) * 100).toFixed(2))
  return {
    slice: 1,
    trials,
    errors,
    im_burst_3msg: {
      baseline_unbatched: { runs: baselineRuns, prompt_tokens: baselineTokens, sqlite_ms: stats(baselineLatencies) },
      slice1_batched: { runs: batchedRuns, prompt_tokens: batchedTokens, sqlite_ms: stats(batchedLatencies) },
      run_reduction: `${baselineRuns} -> ${batchedRuns}`,
      token_reduction_pct: tokenReductionPct,
      cross_class_mixed: crossClassMixedTotal,
    },
    web_single_turn: {
      artificial_wait_ms: 0,
      sqlite_ingest_and_log_ms: stats(webLatencies),
    },
    session_log_immutability_failures: immutabilityFailures,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trials = Number(process.argv[2] ?? 7)
  if (!Number.isSafeInteger(trials) || trials < 1) throw Error('trials must be a positive integer')
  const report = { slice1: evaluateSlice1(trials) }
  console.log(JSON.stringify(report, null, 2))
  if (report.slice1.errors > 0 || report.slice1.im_burst_3msg.cross_class_mixed > 0 || report.slice1.session_log_immutability_failures > 0) {
    process.exitCode = 1
  }
}
