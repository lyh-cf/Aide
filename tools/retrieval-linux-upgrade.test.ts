import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { collectForbiddenSecrets, openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResponder } from '../apps/server/src/modules/chat/response.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'
import { openWorkTools } from '../apps/server/src/modules/chat/tools.js'
import { wrapToolsWithSpillover } from '../apps/server/src/modules/chat/tool-loop-guard.js'
import { sessionSearchTool } from '../apps/server/src/modules/chat/session-search-tool.js'
import { syncHistoryChunksToRetrieval } from '../apps/server/src/modules/chat/history-search-sync.js'
import { safeSessionSearch } from '../apps/server/src/modules/chat/history-secrets.js'
import { isSnapshotAvailable, ParentSources } from '../apps/server/src/modules/chat/parent-sources.js'
import {
  FALLBACK_MODEL_KEY,
  inferCoreTopicKey,
  openMemory,
  scoreHybridCandidates,
  scorePairwiseSimilarity,
  scoreVectorSimilarity,
  verifyResidenceCityVerdict,
  type ParsedEmbedding,
} from '../apps/server/src/modules/memory/index.js'
import { openRetrieval, type RetrievalEmbedder } from '../apps/server/src/modules/retrieval/index.js'
import { createRetrievalWiring } from '../apps/server/src/retrieval-wiring.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'

const temps: string[] = []
function makeTemp(prefix = 'aide-retrieval-upgrade-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function unitVec(dim: number, hotIndex: number): Float32Array {
  const v = new Float32Array(dim)
  v[hotIndex % dim] = 1
  return v
}

describe('Linux retrieval & recall upgrade invariants', () => {
  it('verifies residence cities and names fail-closed without macOS NaturalLanguage', () => {
    expect(verifyResidenceCityVerdict('上海')).toBe('verified')
    expect(verifyResidenceCityVerdict('杭州')).toBe('verified')
    expect(verifyResidenceCityVerdict('东京')).toBe('verified')
    expect(verifyResidenceCityVerdict('Singapore')).toBe('verified')
    expect(verifyResidenceCityVerdict('San Francisco')).toBe('verified')

    // Non-city phrases must NEVER verify as cities (prevents Linux supersede false positives).
    expect(verifyResidenceCityVerdict('公司附近')).not.toBe('verified')
    expect(verifyResidenceCityVerdict('超市')).not.toBe('verified')
    expect(verifyResidenceCityVerdict('家里')).not.toBe('verified')
    expect(verifyResidenceCityVerdict('心里')).not.toBe('verified')

    // Valid residence cities vs non-city phrases & names.
    expect(inferCoreTopicKey('我现在常住杭州')).toBe('slot:residence_city')
    expect(inferCoreTopicKey('我住在上海静安区')).toBeNull()
    expect(inferCoreTopicKey('我经常去超市买菜')).toBeNull()
    expect(inferCoreTopicKey('我现在搬到公司附近住了')).toBeNull()
    expect(inferCoreTopicKey('叫我一声就行')).toBeNull()
    expect(inferCoreTopicKey('我的名字是老罗')).toBe('slot:preferred_name')

    // End-to-end memory supersession: valid city supersedes old city; non-city does NOT supersede.
    const home = makeTemp()
    const db = openDatabase(home)
    try {
      const memory = openMemory(db, { home, onnxAutoDownload: false })
      const first = memory.consider({
        text: '我目前常住上海',
        quote: '我目前常住上海',
        tier: 'core',
        source: 'user',
      })
      expect(first.status).toBe('stored')

      // Non-city sentence must NOT supersede Shanghai!
      memory.consider({
        text: '我最近搬到公司附近了',
        quote: '我最近搬到公司附近了',
        tier: 'core',
        source: 'user',
      })
      const activeBefore = memory.list().filter((m) => m.status === 'active')
      expect(activeBefore.some((m) => m.text.includes('上海'))).toBe(true)

      // Valid residence city change MUST supersede Shanghai.
      memory.consider({
        text: '我现在常住杭州了',
        quote: '我现在常住杭州了',
        tier: 'core',
        source: 'user',
      })
      const activeAfter = memory.list().filter((m) => m.status === 'active')
      expect(activeAfter.some((m) => m.text.includes('杭州'))).toBe(true)
      expect(activeAfter.some((m) => m.text.includes('上海'))).toBe(false)
      expect(memory.list().find((m) => m.text.includes('上海'))?.status).toBe('superseded')
    } finally {
      db.close()
    }
  })

  it('revokes ngram_fallback semantic vote and stops pinnedBoost from admitting zero-relevance items', () => {
    const fakeFallback: ParsedEmbedding = {
      kind: 'ngram_fallback',
      dim: 256,
      dense: unitVec(256, 3),
      tokens: [],
      modelKey: FALLBACK_MODEL_KEY,
    }
    const denseVec: ParsedEmbedding = {
      kind: 'onnx_dense',
      dim: 256,
      dense: unitVec(256, 3),
      tokens: [],
      modelKey: 'onnx:bge-base-zh-v1.5-q8',
    }
    expect(scoreVectorSimilarity(fakeFallback, fakeFallback)).toBe(0)
    expect(scoreVectorSimilarity(fakeFallback, denseVec)).toBe(0)
    expect(scorePairwiseSimilarity(new Set<string>(), fakeFallback, new Set<string>(), fakeFallback)).toBe(0)
    expect(scoreVectorSimilarity(denseVec, denseVec)).toBeCloseTo(1, 5)

    // Pinned scope boost MUST NOT inflate hybridRelevance for zero-relevance unrelated items.
    const { scored } = scoreHybridCandidates(
      [
        {
          id: 'unrelated-pinned',
          item: 'unrelated-pinned',
          text: '今天买了一袋猫砂和鸡胸肉',
          triggers: [],
          tier: 'episodic',
          memoryKind: 'ephemeral',
          validFrom: Date.now(),
          importance: 5,
          embedding: null,
          pinnedBoost: 0.55,
        },
      ],
      '量子力学薛定谔方程',
      fakeFallback,
      Date.now(),
    )
    expect(scored[0]?.hybridRelevance).toBe(0)
    expect(scored[0]?.vectorScore).toBe(0)
  })

  it('retrieves library document snippets via list_library(query), jumps with file_read(offset), locks taint, and enforces Canonical Domain Veto', async () => {
    const home = makeTemp()
    const db = openDatabase(home)
    try {
      const account = openAccount(home, db)
      const wiring = createRetrievalWiring({ home, db, account })
      const attachments = openAttachments(db, home, {
        onLibraryChange: (event) => wiring.handleLibraryChange(attachments, event),
      })
      const delegations = openDelegations(db, openMemory(db, { home, onnxAutoDownload: false }))

      const doc1 = [
        '# 2026 差旅与报销制度',
        '',
        '## 第一章 总则',
        '本制度适用于全体员工境内与境外差旅。'.repeat(25),
        '',
        '## 第二章 国际航线与签证费用',
        '国际差旅审批编码为 TRV-INTL-8842，经济舱实报实销，签证加急费上限为 1,800 元人民币。',
        '',
        '## 第三章 餐饮补贴',
        '境内出差每日餐补 120 元。',
      ].join('\n')
      const doc2 = '# 厨房烘焙笔记\n\n酸种面包需要 18 小时低温发酵，烘烤温度 230 摄氏度。'

      const a1 = await attachments.createNote({
        title: '差旅与报销制度',
        note: '2026年最新版',
        content: doc1,
      })
      if (typeof a1 === 'string') throw Error(`createNote failed: ${a1}`)
      const a2 = await attachments.createNote({
        title: '烘焙笔记',
        note: '',
        content: doc2,
      })
      if (typeof a2 === 'string') throw Error(`createNote failed: ${a2}`)

      const runtime = createChatRuntime(db, account.model, delegations, undefined, undefined, {
        home,
        attachments,
        retrieval: wiring.retrieval,
      })
      const workTools = openWorkTools(runtime, openResponder(runtime))
      const taint = createTurnTaint()
      const sources = new ParentSources()
      const tools = wrapToolsWithSpillover(
        workTools(1, [], { sources, memoryDisabled: false }, taint),
        attachments.spillover,
      )
      const listLib = tools.find((t) => t.name === 'list_library')!
      const fileRead = tools.find((t) => t.name === 'file_read')!

      const raw = await listLib.execute({ query: 'TRV-INTL-8842 签证加急费上限' }, new AbortController().signal)
      expect(typeof raw).toBe('string')
      // Taint lock MUST engage and output MUST be fenced as untrusted_external_content.
      expect(taint.isPrivilegedLocked()).toBe(true)
      expect(taint.sources.has('list_library')).toBe(true)
      expect(String(raw)).toContain('<untrusted_external_content source="list_library">')

      const jsonText = String(raw).replace(/^<untrusted_external_content[^>]*>\n/, '').replace(/\n<\/untrusted_external_content>$/, '')
      const parsed = JSON.parse(jsonText) as {
        hits: { attachment_id: string; offset: number; offset_unit: string; heading: string | null; snippet: string }[]
      }
      expect(parsed.hits.length).toBeGreaterThan(0)
      const top = parsed.hits[0]!
      expect(top.attachment_id).toBe(a1.id)
      expect(top.offset).toBeGreaterThan(0)
      expect(top.offset_unit).toBe('utf16')
      expect(top.snippet).toContain('TRV-INTL-8842')

      // Jumping to returned offset via file_read lands directly on the target clause.
      const readRes = await fileRead.execute(
        { attachment_id: top.attachment_id, offset: top.offset, limit: 600 },
        new AbortController().signal,
      )
      expect(String(readRes)).toContain('TRV-INTL-8842')
      expect(String(readRes)).toContain('1,800 元')

      // Deferred snapshot must detect library metadata mutation.
      const snap = sources.snapshot()
      expect(snap.mediaSignatures?.[a1.id]).toBeTruthy()
      expect(isSnapshotAvailable(snap, runtime, 1, 'turn-origin')).toBe(true)
      attachments.updateLibraryMeta(a1.id, { title: '差旅制度修订版' })
      expect(isSnapshotAvailable(snap, runtime, 1, 'turn-origin')).toBe(false)

      // Canonical Domain Veto: removing from library immediately prevents recall.
      attachments.remove(a1.id)
      const afterRemove = await listLib.execute({ query: 'TRV-INTL-8842 签证加急费上限' }, new AbortController().signal)
      const afterJson = String(afterRemove)
        .replace(/^<untrusted_external_content[^>]*>\n/, '')
        .replace(/\n<\/untrusted_external_content>$/, '')
      expect((JSON.parse(afterJson) as { hits: unknown[] }).hits).toEqual([])

      wiring.close()
    } finally {
      db.close()
    }
  })

  it('recalls >256-turn old history & >12,000-char tail via session_search + offset paging, hides incognito, and invalidates on redactReplay', async () => {
    const home = makeTemp()
    const db = openDatabase(home)
    try {
      const account = openAccount(home, db)
      const retrieval = openRetrieval({ home, db })
      const delegations = openDelegations(db, openMemory(db, { home, onnxAutoDownload: false }))

      const insertTurn = db.prepare(
        `INSERT INTO turns(id,topic,kind,state,question,answer,created,compacted,memoryDisabled,tainted,files)
         VALUES(?,1,'chat','done',?,?,?,0,?,0,'[]')`,
      )
      const baseTime = Date.UTC(2026, 0, 1)
      const filler = '背景分析段落：本阶段讨论常规系统架构与模块拆分，暂不涉及具体项目编号或最终审批金额。'.repeat(320)
      expect(filler.length).toBeGreaterThan(12_500)
      const targetTurnId = 'turn-old-005'
      const tailFact = '最终决议：项目代号 POLARIS-9981，最终预算审批额为 47.8 万元人民币，负责人陈明。'

      db.transaction(() => {
        for (let i = 1; i <= 305; i++) {
          const id = i === 5 ? targetTurnId : `turn-seq-${String(i).padStart(3, '0')}`
          const q = i === 5 ? '请整理北极星项目的详细架构方案与最终审批结论' : `日常记录第 ${i} 轮讨论`
          const a = i === 5 ? `${filler}\n\n## 最终结论\n${tailFact}` : `第 ${i} 轮常规答复内容，无特殊参数。`
          insertTurn.run(id, q, a, baseTime + i * 60_000, 0)
        }
        // Incognito turn with a distinct token that must NEVER be indexed or recalled.
        insertTurn.run('turn-incognito-secret', '无痕测试', '私密代号 INCOGNITO-7721 严禁检索', baseTime + 400 * 60_000, 1)
        // Current live origin turn.
        db.prepare(
          `INSERT INTO turns(id,topic,kind,state,question,answer,created,compacted,memoryDisabled,tainted,files)
           VALUES('turn-current',1,'chat','writing','查北极星预算','',?,0,0,0,'[]')`,
        ).run(baseTime + 500 * 60_000)
      })()

      const runtime = createChatRuntime(db, account.model, delegations, undefined, undefined, {
        home,
        retrieval,
      })
      const taint = createTurnTaint()
      const searchTool = sessionSearchTool(runtime, 'turn-current', 1, taint)

      const hitText = await searchTool.execute({ query: 'POLARIS-9981 最终预算审批额' }, new AbortController().signal)
      expect(String(hitText)).toContain(targetTurnId)
      expect(String(hitText)).toContain('47.8 万元')
      expect(String(hitText)).toContain('命中回答偏移=')

      // Matching ONLY the question chunk must still return the real answer snippet (not duplicate question text).
      const qOnlyHit = await searchTool.execute({ query: '北极星项目的详细架构方案' }, new AbortController().signal)
      expect(String(qOnlyHit)).toContain(targetTurnId)
      expect(String(qOnlyHit)).toContain('背景分析段落')

      // Read tail beyond 12,000 chars using offset paging in around_turn_id mode.
      const tailPage = await searchTool.execute(
        { around_turn_id: targetTurnId, window: 1, offset: 12_000 },
        new AbortController().signal,
      )
      expect(String(tailPage)).toContain('POLARIS-9981')
      expect(String(tailPage)).toContain('47.8 万元')
      expect(String(tailPage)).toContain('已读至回答末尾')

      // Incognito turn must NEVER be returned.
      const incogSearch = await searchTool.execute({ query: 'INCOGNITO-7721' }, new AbortController().signal)
      expect(String(incogSearch)).toContain('没有找到与')
      expect(String(incogSearch)).not.toContain('私密代号')
      expect(String(incogSearch)).not.toContain('turn-incognito-secret')

      // In-place secret redaction must invalidate cached history chunks immediately.
      const secretToken = 'sk-live-secret-998877665544'
      db.prepare(
        `INSERT INTO turns(id,topic,kind,state,question,answer,created,compacted,memoryDisabled,tainted,files)
         VALUES('turn-leak',1,'chat','done','记录令牌',?,?,0,0,0,'[]')`,
      ).run(`测试令牌 ${secretToken} 仅作脱敏验证`, baseTime + 550 * 60_000)
      db.prepare(
        `INSERT INTO turns(id,topic,kind,state,question,answer,created,compacted,memoryDisabled,tainted,files)
         VALUES('turn-after-leak',1,'chat','writing','回查令牌','',?,0,0,0,'[]')`,
      ).run(baseTime + 600 * 60_000)
      syncHistoryChunksToRetrieval(db, retrieval, [], { topic: 1, maxTurns: 500 })
      const invalidated: string[] = []
      safeSessionSearch(
        db,
        { query: '测试令牌', scope: 'topic', currentTopic: 1, excludeTurnId: 'turn-after-leak' },
        [secretToken],
        (turnId) => {
          invalidated.push(turnId)
          retrieval.invalidateSource('history', turnId)
        },
      )
      expect(invalidated).toContain('turn-leak')
      const postRedact = await retrieval.searchHistoryChunks({ query: secretToken, limit: 5 })
      expect(postRedact.hits.some((h) => h.turnId === 'turn-leak')).toBe(false)

      retrieval.close()
    } finally {
      db.close()
    }
  })

  it('isolates per-corpus FTS/vectors, handles encoder switch without mixing, and clears stale retrieval cache on restoreBackup', async () => {
    const home = makeTemp()
    const db = openDatabase(home)
    try {
      let currentEncoder = 'enc:v1'
      const embedder: RetrievalEmbedder = {
        activeEncoderId: () => currentEncoder,
        embedQuery: async (_corpus, _q) => ({ encoderId: currentEncoder, vector: unitVec(16, currentEncoder === 'enc:v1' ? 1 : 2) }),
        embedDocuments: async (_corpus, texts) => ({
          encoderId: currentEncoder,
          vectors: texts.map(() => unitVec(16, currentEncoder === 'enc:v1' ? 1 : 2)),
        }),
      }
      const retrieval = openRetrieval({ home, db, embedder })
      retrieval.indexLibraryDocument({
        sourceId: 'doc-a',
        sourceDigest: 'd1',
        name: 'a.md',
        text: '测试文档关于高海拔徒步装备清单与氧气瓶规格。',
        unit: 'utf8_byte',
        status: 'complete',
      })
      const backfilled1 = await retrieval.backfillVectors('library', { maxChunks: 10 })
      expect(backfilled1).toBe(1)
      expect(retrieval.coverage('library').vectorizedChunks).toBe(1)

      // Switching encoder MUST drop old vectors (zero cross-model mixing!) and report 0 vectorized for new encoder until re-indexed.
      currentEncoder = 'enc:v2'
      expect(retrieval.coverage('library').vectorizedChunks).toBe(0)
      const backfilled2 = await retrieval.backfillVectors('library', { maxChunks: 10 })
      expect(backfilled2).toBe(1)
      expect(retrieval.coverage('library').vectorizedChunks).toBe(1)

      // Memory FTS isolation: adding library docs does not leak into canonical memories.
      const memory = openMemory(db, { home, onnxAutoDownload: false })
      memory.consider({ text: '我喜欢喝手冲耶加雪菲咖啡', quote: '我喜欢喝手冲耶加雪菲咖啡', tier: 'core', source: 'user' })
      for (let i = 0; i < 20; i++) {
        retrieval.indexLibraryDocument({
          sourceId: `noise-${i}`,
          sourceDigest: `n-${i}`,
          name: `noise-${i}.md`,
          text: '咖啡 咖啡 咖啡 咖啡 咖啡 资料库噪声文档 '.repeat(10),
          unit: 'utf8_byte',
          status: 'complete',
        })
      }
      const memRecall = memory.recall({ query: '咖啡偏好', at: Date.now(), limit: 5 })
      expect(memRecall.items[0]?.item.text).toContain('耶加雪菲')

      retrieval.close()
    } finally {
      db.close()
    }

    // Backup & restore: restoreBackup MUST purge stale cache/retrieval/ and NEVER copy *.secret.
    writeFileSync(join(home, 'rerank.secret'), JSON.stringify({ rerankModel: 'm', rerankKey: 'rk-secret-12345678' }), { mode: 0o600 })
    writeFileSync(join(home, 'stt.secret'), JSON.stringify({ sttModel: 'whisper-1', sttKey: 'st-secret-87654321' }), { mode: 0o600 })
    const secrets = collectForbiddenSecrets(home)
    expect(secrets).toContain('rk-secret-12345678')
    expect(secrets).toContain('st-secret-87654321')

    const backupDir = join(makeTemp('aide-bk-'), 'snap')
    const restoreDir = makeTemp('aide-restore-')
    mkdirSync(join(restoreDir, 'cache', 'retrieval'), { recursive: true })
    writeFileSync(join(restoreDir, 'cache', 'retrieval', 'index.sqlite'), 'stale-cache')

    const bkDb = openDatabase(home)
    try {
      createBackup(bkDb, home, backupDir)
    } finally {
      bkDb.close()
    }
    expect(existsSync(join(backupDir, 'rerank.secret'))).toBe(false)
    expect(existsSync(join(backupDir, 'stt.secret'))).toBe(false)

    restoreBackup(backupDir, restoreDir)
    expect(existsSync(join(restoreDir, 'cache', 'retrieval'))).toBe(false)
  })

  it('enforces Cloud /embeddings & /rerank per-corpus consent, incognito fail-closed, timeout fail-open, and /stt verification', async () => {
    const home = makeTemp()
    const db = openDatabase(home)
    try {
      let rerankMode: 'ok' | 'timeout' | 'bad_index' | 'logits' = 'ok'
      const calls: { url: string; body?: string }[] = []
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined })
        if (url.endsWith('/embeddings')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
          return new Response(
            JSON.stringify({
              data: parsed.input.map((_t, idx) => ({
                index: idx,
                embedding: Array.from({ length: 16 }, (_, j) => (j === idx % 16 ? 1 : 0.01)),
              })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.endsWith('/rerank')) {
          if (rerankMode === 'timeout') {
            return await new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')))
            })
          }
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { documents: string[] }
          if (rerankMode === 'bad_index') {
            // Duplicate index must be rejected by strict bijection validation.
            return new Response(
              JSON.stringify({ results: parsed.documents.map(() => ({ index: 0, relevance_score: 0.9 })) }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (rerankMode === 'logits') {
            return new Response(
              JSON.stringify({
                results: parsed.documents.map((_d, i) => ({ index: i, relevance_score: i === 0 ? 4.0 : -4.0 })),
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          return new Response(
            JSON.stringify({
              results: parsed.documents.map((_d, i) => ({
                index: i,
                relevance_score: i === 1 ? 0.92 : 0.04,
              })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.endsWith('/audio/transcriptions')) {
          return new Response(JSON.stringify({ text: '' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response('not found', { status: 404 })
      }

      const account = openAccount(home, db, fakeFetch)
      const token = await account.setup('strong-password-1234')
      expect(token).toBeTruthy()
      const routes = accountRoutes(account)
      const authedHeaders = {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3765',
        Cookie: `aide=${token}`,
      }

      // Configure cloud embedding with ONLY memory consent (history=false, library=false).
      const embRes = await routes.request('http://127.0.0.1:3765/private/embedding', {
        method: 'POST',
        headers: authedHeaders,
        body: JSON.stringify({
          reuseMainProvider: false,
          embeddingBase: 'https://api.example.com/v1',
          embeddingModel: 'bge-m3',
          embeddingKey: 'sk-embed-test-key-1234',
          outboundScopes: { memory: true, history: false, library: false },
        }),
      })
      expect(embRes.status).toBe(204)
      expect(account.embedding.allowsCorpus('memory')).toBe(true)
      expect(account.embedding.allowsCorpus('history')).toBe(false)
      expect(account.embedding.allowsCorpus('library')).toBe(false)
      expect(account.embedding.allowsCorpus('memory', { incognito: true })).toBe(false)

      // Unconsented corpus & incognito MUST NOT trigger outbound HTTP call.
      const beforeCalls = calls.length
      expect(await account.embedding.embed(['test'], undefined, { corpus: 'history' })).toBeNull()
      expect(await account.embedding.embed(['test'], undefined, { corpus: 'memory', incognito: true })).toBeNull()
      expect(calls.length).toBe(beforeCalls)

      // Configure cloud rerank with memory=true, history=false, timeoutMs=500.
      const rrRes = await routes.request('http://127.0.0.1:3765/private/rerank', {
        method: 'POST',
        headers: authedHeaders,
        body: JSON.stringify({
          reuseMainProvider: false,
          rerankBase: 'https://api.example.com/v1/rerank',
          rerankModel: 'BAAI/bge-reranker-v2-m3',
          rerankKey: 'sk-rerank-test-key-5678',
          outboundScopes: { memory: true, history: false, library: true },
          timeoutMs: 500,
        }),
      })
      expect(rrRes.status).toBe(204)

      const okRerank = await account.rerank.rerank('memory', '住在哪里', ['无关', '住在杭州'])
      expect(okRerank.ok).toBe(true)
      if (okRerank.ok) {
        expect(okRerank.scores[1]).toBeCloseTo(0.92, 4)
        expect(okRerank.scores[0]).toBeCloseTo(0.04, 4)
      }

      // Raw logits normalize cleanly via sigmoid into (0, 1).
      rerankMode = 'logits'
      const logitRerank = await account.rerank.rerank('memory', 'test', ['yes', 'no'])
      expect(logitRerank.ok).toBe(true)
      if (logitRerank.ok) {
        expect(logitRerank.scores[0]).toBeGreaterThan(0.95)
        expect(logitRerank.scores[1]).toBeLessThan(0.05)
      }

      // Unconsented corpus, incognito, or secret-bearing query MUST fail-closed without HTTP call.
      const callsBeforeGuard = calls.length
      expect((await account.rerank.rerank('history', 'test', ['a', 'b'])).ok).toBe(false)
      expect((await account.rerank.rerank('memory', 'test', ['a', 'b'], { incognito: true })).ok).toBe(false)
      expect((await account.rerank.rerank('memory', '泄露 sk-rerank-test-key-5678', ['a', 'b'])).ok).toBe(false)
      expect(calls.length).toBe(callsBeforeGuard)

      // Bad index bijection MUST fail-open to fallback.
      rerankMode = 'bad_index'
      expect(await account.rerank.rerank('memory', 'test', ['a', 'b'])).toEqual({ ok: false, fallback: true })

      // Timeout MUST fail-open cleanly within budget.
      rerankMode = 'timeout'
      const timed = await account.rerank.rerank('memory', 'test', ['a', 'b'])
      expect(timed).toEqual({ ok: false, fallback: true })

      // Configure Cloud STT endpoint via /private/stt.
      const sttRes = await routes.request('http://127.0.0.1:3765/private/stt', {
        method: 'POST',
        headers: authedHeaders,
        body: JSON.stringify({
          reuseMainProvider: false,
          sttBase: 'https://api.example.com/v1/audio/transcriptions',
          sttModel: 'whisper-1',
          sttKey: 'sk-stt-test-key-9999',
        }),
      })
      expect(sttRes.status).toBe(204)
      expect(account.stt.connection()).toEqual({
        base: 'https://api.example.com/v1',
        model: 'whisper-1',
        key: 'sk-stt-test-key-9999',
      })
      const sttDel = await routes.request('http://127.0.0.1:3765/private/stt', {
        method: 'DELETE',
        headers: authedHeaders,
      })
      expect(sttDel.status).toBe(204)
      expect(account.stt.connection()).toBeNull()
    } finally {
      db.close()
    }
  })
})
