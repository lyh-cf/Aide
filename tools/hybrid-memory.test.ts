import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import {
  clearQueryEmbeddingCache,
  computeRecencyDecay,
  deserializeEmbedding,
  embedLocalTextAsync,
  embedLocalTextSync,
  getLocalEmbedderPid,
  invokeNativeAsyncForTest,
  keywordFeatures,
  mmrSelectWithBudget,
  openMemory,
  scoreHybridCandidates,
  scoreVectorSimilarity,
  warmLocalSemanticAsync,
} from '../apps/server/src/modules/memory/index.js'
import {
  MIN_EPISODIC_RELEVANCE,
  buildCoreProfileSnapshot,
  recallEpisodicContext,
} from '../apps/server/src/modules/chat/index.js'
import { memoryContext } from '../apps/server/src/modules/chat/memory-context.js'
import {
  development,
  diagnostic,
  holdout,
} from '../experiments/retrieval/paraphrases.mjs'

test('聊天召回在零向量下用 BM25 区分精确编号与相近记录，标点和运算符只是输入', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-bm25-'))
  const db = openDatabase(home)
  try {
    const memory = openMemory(db)
    const empty = () => ({ kind: 'cloud_dense' as const, dense: new Float32Array(1), dim: 1, tokens: [], modelKey: 'empty' })
    const offline = { ...memory, resolveQueryEmbeddingSync: empty, resolveDocumentEmbedding: empty }
    const store = async (text: string) => (await memory.considerAsync({ text, quote: text, source: 'user', tier: 'episodic' })).memory!
    const query = '请检查 ("XG-7419" OR * NOT) -status: [进度]，汇报当前未解决的事项与跟进措施？'
    const candidates = () => memory.modelCandidates()
    const find = (term: string) => recallEpisodicContext(candidates, term, Date.now(), offline).allEntries
    const target = await store('现场工单 XG-7419 Silveroak')
    await store('现场工单 XG-7418 Silverlake')
    expect(find(query).map(item => item.id)).toEqual([target.id])
    expect(find('请帮我确认 SilverOak 这个项目的详细信息和目前最新的进度').map(item => item.id)).toEqual([target.id])
    for (let i = 0; i < 68; i++) await store('现场工单 XG-' + (2000 + i))
    expect(find('请帮我确认 Silveroak 这个项目的详细信息和目前最新的进度').map(item => item.id)).toEqual([target.id])
    expect(find(query).map(item => item.id)).toEqual([target.id])
    expect(find('"" (){} *+-: / % _')).toEqual([])
    expect(find('NEAR("XG-7419", 5)')).toContainEqual(expect.objectContaining({ id: target.id }))
    memory.forget(target.id)
    expect(find(query)).toEqual([])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('零向量时识别全文中紧邻汉字的编号，普通首字母大写单词不获编号加权', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-identifier-'))
  const db = openDatabase(home)
  try {
    const memory = openMemory(db)
    const empty = () => ({ kind: 'cloud_dense' as const, dense: new Float32Array(1), dim: 1, tokens: [], modelKey: 'empty' })
    const offline = { ...memory, resolveQueryEmbeddingSync: empty, resolveDocumentEmbedding: empty }
    const add = (text: string) => memory.consider({ text, quote: text, source: 'user', tier: 'episodic' }).memory!
    const target = add('工单XG-7419已核实，代码openChat与SilverOak，API，team/branch，build.tag，case_key，K73')
    add('另一个工单XG-74190待办，代码openChatRoom与SilverOakland，APIs，team/main，build.log，case_id，K739')
    add('Please check the Server on Monday')
    const find = (query: string) => recallEpisodicContext(() => memory.modelCandidates(), query, Date.now(), offline)
      .allEntries.map(entry => entry.id)
    const filler = Array.from({ length: 70 }, (_, i) => 'context' + String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26)).join(' ')
    for (const code of ['XG-7419', 'openChat', 'SilverOak', 'API', 'team/branch', 'build.tag', 'case_key', 'K73'])
      expect.soft(find(filler + '请查' + code + '的记录'), code).toEqual([target.id])
    for (const word of ['Please', 'Server', 'Monday'])
      expect.soft(find(word + ' summarize all recent changes and pending actions in detail without external help'), word).toEqual([])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('冻结画像溢出时优先放入过敏、禁忌与高重要度条目，保留完整行和分隔符预算', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-profile-budget-'))
  const db = openDatabase(home)
  try {
    const memory = openMemory(db)
    const add = (text: string, importance = 5, topicKey?: string) =>
      memory.consider({ text, quote: text, source: 'user', importance, topicKey }).memory!
    const critical = [add('我对花生过敏', 2), add('饮食禁忌是生冷食物', 3), add('长期偏好无障碍座位', 8),
      add('避开坚果', 2, 'slot:allergy'), add('不使用青霉素', 2, 'slot:medical'), add('不吃海鲜', 2, 'slot:dietary_taboo')]
    const ordinary = Array.from({ length: 12 }, (_, i) => add('网络安全 ' + i + ' ' + '普通景区资料'.repeat(65)))
    const empty = () => ({ kind: 'cloud_dense' as const, dense: new Float32Array(1), dim: 1, tokens: [], modelKey: 'empty' })
    const offline = { ...memory, resolveQueryEmbeddingSync: empty, resolveDocumentEmbedding: empty }
    for (const [build, budget] of [[buildCoreProfileSnapshot, 800], [memoryContext, 1200]] as const) {
      const profile = build(() => [...ordinary, ...critical], '出行规划', Date.now(), offline)
      expect(profile.omitted).toBe(true)
      expect(profile.entries.slice(0, critical.length).map(e => e.id).sort()).toEqual(critical.map(m => m.id).sort())
      expect(profile.entries.map(e => e.line).join('\n').length).toBeLessThanOrEqual(budget)
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

function scoreBigramBaseline(corpus: readonly [string, string][], query: string): string[] {
  const qFeats = keywordFeatures(query)
  const docFeats = corpus.map(([, mem]) => keywordFeatures(mem))
  const df = new Map<string, number>()
  for (const feats of docFeats) {
    for (const f of feats) {
      if (qFeats.has(f)) df.set(f, (df.get(f) ?? 0) + 1)
    }
  }
  const n = corpus.length
  return corpus
    .map(([label], idx) => {
      let s = 0
      for (const f of qFeats) {
        if (docFeats[idx]!.has(f)) {
          s += Math.log((n + 1) / ((df.get(f) ?? 0) + 1)) + 1
        }
      }
      return { label, score: s, idx }
    })
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    .map((x) => x.label)
}

function percentile(sortedValues: readonly number[], p: number): number {
  if (!sortedValues.length) return 0
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1))
  return sortedValues[idx]!
}

function readProcessRssBytes(pid: number | null): number {
  if (!pid || pid <= 0) return 0
  try {
    const raw = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim()
    const kib = Number.parseInt(raw, 10)
    return Number.isFinite(kib) && kib > 0 ? kib * 1024 : 0
  } catch {
    return 0
  }
}

test.skipIf(process.platform !== 'darwin')('本机零密钥异步混合语义召回在真实生产阈值 MIN_EPISODIC_RELEVANCE 下显著超越双字词组，未缓存 P95 < 50ms，双进程总 RSS 增量 < 250MiB，且拒识越界负例', { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-hybrid-bench-'))
  const db = openDatabase(home)
  try {
    const nodeRssBefore = process.memoryUsage().rss
    const childRssBefore = readProcessRssBytes(getLocalEmbedderPid())
    const combinedRssBefore = nodeRssBefore + childRssBefore
    const memory = openMemory(db)
    await warmLocalSemanticAsync()

    const benchmarkSet: [string, string, string, string, string][] = [
      ...(holdout as [string, string, string, string, string][]),
      [
        '露营',
        '平时喜欢人少安静的露营和徒步。',
        '平时喜欢什么户外活动？',
        '周末去哪放松？',
        '我的露营帐篷是什么牌子的？',
      ],
    ]

    const idByLabel = new Map<string, string>()
    for (const [label, text] of benchmarkSet) {
      const stored = await memory.considerAsync(
        {
          text,
          quote: text,
          source: 'user',
          scope: 'global',
          tier: 'episodic',
        },
        { fresh: true },
      )
      expect(stored.status).toBe('stored')
      idByLabel.set(label, stored.memory!.id)
      const row = db
        .prepare('SELECT embedding, embeddingModel FROM memories WHERE id = ?')
        .get(stored.memory!.id) as { embedding: Buffer; embeddingModel: string }
      expect(Buffer.isBuffer(row.embedding)).toBe(true)
      expect(row.embedding.byteLength).toBeGreaterThan(300 * 4)
      const parsed = deserializeEmbedding(row.embedding, row.embeddingModel)
      expect(parsed?.dim).toBe(300)
    }

    await embedLocalTextAsync('预热本机常驻 text-embed --serve 进程')
    const embedChildPid = getLocalEmbedderPid()
    if (process.platform === 'darwin') {
      expect(embedChildPid).toBeGreaterThan(0)
    }

    const corpusPairs = benchmarkSet.map(([label, text]) => [label, text] as [string, string])
    let bigramHitsAt5 = 0
    let hybridHitsAt5 = 0
    let hybridHitsAt1 = 0
    const uncachedQueryLatenciesMs: number[] = []
    const runs = 5

    for (let run = 0; run < runs; run++) {
      for (const [label, , , paraphrase] of benchmarkSet) {
        if (run % 2 === 0) {
          const bRanked = scoreBigramBaseline(corpusPairs, paraphrase)
          if (run === 0 && bRanked.slice(0, 5).includes(label)) bigramHitsAt5++

          clearQueryEmbeddingCache()
          const t0 = performance.now()
          const recalled = await memory.recallAsync({
            query: paraphrase,
            tier: 'episodic',
            limit: 5,
            minRelevance: MIN_EPISODIC_RELEVANCE,
          })
          uncachedQueryLatenciesMs.push(performance.now() - t0)
          if (run === 0) {
            const topIds = recalled.items.map((r) => r.item.id)
            const expectedId = idByLabel.get(label)!
            if (topIds.includes(expectedId)) hybridHitsAt5++
            if (topIds[0] === expectedId) hybridHitsAt1++
          }
        } else {
          clearQueryEmbeddingCache()
          const t0 = performance.now()
          await memory.recallAsync({
            query: paraphrase,
            tier: 'episodic',
            limit: 5,
            minRelevance: MIN_EPISODIC_RELEVANCE,
          })
          uncachedQueryLatenciesMs.push(performance.now() - t0)
          scoreBigramBaseline(corpusPairs, paraphrase)
        }
      }
    }

    const sortedMs = [...uncachedQueryLatenciesMs].sort((a, b) => a - b)
    const p50Ms = percentile(sortedMs, 50)
    const p95Ms = percentile(sortedMs, 95)
    const minMs = sortedMs[0] ?? 0
    const maxMs = sortedMs.at(-1) ?? 0
    const nodeRssAfter = process.memoryUsage().rss
    const childRssAfter = readProcessRssBytes(getLocalEmbedderPid())
    const combinedRssAfter = nodeRssAfter + childRssAfter
    const combinedRssDeltaMiB =
      (Math.max(0, nodeRssAfter - nodeRssBefore) + childRssAfter) / (1024 * 1024)
    console.info(
      JSON.stringify({
        bench: 'M3.2-uncached-production-threshold',
        threshold: MIN_EPISODIC_RELEVANCE,
        n: benchmarkSet.length,
        runs,
        uncachedSamples: sortedMs.length,
        bigramRecallAt5: `${bigramHitsAt5}/${benchmarkSet.length}`,
        hybridRecallAt1: `${hybridHitsAt1}/${benchmarkSet.length}`,
        hybridRecallAt5: `${hybridHitsAt5}/${benchmarkSet.length}`,
        uncachedP50Ms: Number(p50Ms.toFixed(3)),
        uncachedP95Ms: Number(p95Ms.toFixed(3)),
        uncachedMinMs: Number(minMs.toFixed(3)),
        uncachedMaxMs: Number(maxMs.toFixed(3)),
        nodeRssMiB: Number((nodeRssAfter / (1024 * 1024)).toFixed(2)),
        textEmbedChildPid: getLocalEmbedderPid(),
        textEmbedChildRssMiB: Number((childRssAfter / (1024 * 1024)).toFixed(2)),
        combinedTotalRssMiB: Number((combinedRssAfter / (1024 * 1024)).toFixed(2)),
        combinedRssDeltaMiB: Number(combinedRssDeltaMiB.toFixed(2)),
        combinedNetDeltaMiB: Number(
          (Math.max(0, combinedRssAfter - combinedRssBefore) / (1024 * 1024)).toFixed(2),
        ),
      }),
    )

    expect(bigramHitsAt5).toBeLessThanOrEqual(6)
    expect(hybridHitsAt5).toBeGreaterThanOrEqual(16)
    expect(hybridHitsAt5 - bigramHitsAt5).toBeGreaterThanOrEqual(10)
    expect(hybridHitsAt1).toBeGreaterThanOrEqual(14)
    expect(p50Ms).toBeLessThan(20)
    expect(p95Ms).toBeLessThan(50)
    expect(combinedRssDeltaMiB).toBeLessThan(250)

    for (const [label, query] of [
      ['饮食', '给我煮粉面要不要撒芫荽？'],
      ['客房', '住旅馆时我想挨着升降机还是离它远些？'],
      ['票务', '乘高铁我希望坐在走廊边还是窗边？'],
      ['交通', '平时上班用哪种交通工具？'],
      ['露营', '周末去哪放松？'],
    ] as const) {
      clearQueryEmbeddingCache()
      const hits = await memory.recallAsync({
        query,
        tier: 'episodic',
        limit: 5,
        minRelevance: MIN_EPISODIC_RELEVANCE,
      })
      expect(hits.items.map((h) => h.item.id)).toContain(idByLabel.get(label))
    }

    const outOfScopeQueries = [
      '解释一下 HTTP 304 状态码',
      '明天东京天气怎么样',
      '帮我写一段 Python 快速排序',
      '128 乘以 37 等于多少',
    ]
    for (const negQuery of outOfScopeQueries) {
      clearQueryEmbeddingCache()
      await memory.prepareQueryEmbedding(negQuery)
      const ctx = recallEpisodicContext(
        () => memory.modelCandidates({ at: Date.now() }),
        negQuery,
        Date.now(),
        memory,
      )
      expect(ctx.allEntries, negQuery).toHaveLength(0)
      expect(ctx.formattedBlock).toBe('')
    }

    const overflowCore = memory.consider({
      text: '专属补充核心偏好：周末徒步必须携带登山杖',
      quote: '周末徒步必须携带登山杖',
      source: 'user',
      scope: 'global',
      tier: 'core',
    }).memory!
    const overflowRecall = recallEpisodicContext(
      () => memory.modelCandidates({ at: Date.now() }),
      '周末徒步要带什么装备',
      Date.now(),
      memory,
      { excludeIds: new Set() },
    )
    expect(overflowRecall.trustedEntries.some((e) => e.id === overflowCore.id)).toBe(true)
    const excludedRecall = recallEpisodicContext(
      () => memory.modelCandidates({ at: Date.now() }),
      '周末徒步要带什么装备',
      Date.now(),
      memory,
      { excludeIds: new Set([overflowCore.id]) },
    )
    expect(excludedRecall.trustedEntries.some((e) => e.id === overflowCore.id)).toBe(false)
    memory.removeOne(overflowCore.id)

    const diagHome = mkdtempSync(join(tmpdir(), 'aide-hybrid-diag-'))
    const diagDb = openDatabase(diagHome)
    try {
      const diagMem = openMemory(diagDb)
      const diagPool = [
        ...(diagnostic as [string, string, string, string, string][]),
        ...(development as [string, string, string, string, string][]),
      ]
      let targetDiagId = ''
      for (const [label, text] of diagPool) {
        const res = await diagMem.considerAsync(
          { text, quote: text, source: 'user', scope: 'global', tier: 'episodic' },
          { fresh: true },
        )
        if (label === '已知漏召回') targetDiagId = res.memory!.id
      }
      clearQueryEmbeddingCache()
      const diagHits = await diagMem.recallAsync({
        query: '上班怎么走比较合适',
        tier: 'episodic',
        limit: 5,
        minRelevance: MIN_EPISODIC_RELEVANCE,
      })
      expect(diagHits.items.map((h) => h.item.id)).toContain(targetDiagId)

      const aliasStored = await diagMem.considerAsync(
        {
          text: '服务器部署在法兰克福节点',
          quote: '服务器部署在法兰克福节点',
          source: 'user',
          scope: 'global',
          tier: 'episodic',
          triggers: ['欧洲机房', 'EU主机延迟'],
        },
        { fresh: true },
      )
      clearQueryEmbeddingCache()
      const aliasHits = await diagMem.recallAsync({
        query: '欧洲机房在哪',
        tier: 'episodic',
        limit: 3,
        minRelevance: MIN_EPISODIC_RELEVANCE,
      })
      expect(aliasHits.items[0]?.item.id).toBe(aliasStored.memory!.id)
    } finally {
      diagDb.close()
      rmSync(diagHome, { recursive: true, force: true })
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('可选云端 OpenAI 兼容 /embeddings 复用主模型密钥覆盖向量，云端异常时 100% 自动回退本机语义向量', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-cloud-embed-'))
  let failCloudEmbeddings = false
  let embeddingCalls = 0

  function syntheticCloudVector(text: string): number[] {
    const dim = 16
    const v = new Array<number>(dim).fill(0)
    if (/露营|徒步|放松|周末/.test(text)) v[0] = 1
    else if (/香菜|芫荽|面条/.test(text)) v[1] = 1
    else v[2] = 1
    v[3] = 0.1
    const norm = Math.hypot(...v)
    return v.map((x) => x / norm)
  }

  const provider = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : {}
    if (req.url?.endsWith('/chat/completions')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    if (req.url?.endsWith('/embeddings')) {
      embeddingCalls++
      if (failCloudEmbeddings) {
        res.statusCode = 503
        res.end('upstream unavailable')
        return
      }
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')]
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          data: inputs.map((txt: string, index: number) => ({
            index,
            embedding: syntheticCloudVector(txt),
          })),
        }),
      )
      return
    }
    res.statusCode = 404
    res.end()
  })

  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const port = (provider.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}/v1`
  const db = openDatabase(home)

  try {
    const account = openAccount(home, db)
    const modelStatus = await account.model.verify(
      { base: baseUrl, model: 'test-chat', key: 'sk-shared-key' },
      () => true,
    )
    expect(modelStatus).toBe(204)

    const memory = openMemory(db, {
      embedding: account.embedding,
    })

    expect(account.embedding.info().mode).toBe('local')

    const embStatus = await account.embedding.verify(
      { reuseMainProvider: true, embeddingModel: 'text-embedding-3-small' },
      () => true,
    )
    expect(embStatus).toBe(204)
    expect(account.embedding.info()).toMatchObject({
      mode: 'cloud',
      configured: true,
      reuseMainProvider: true,
      embeddingModel: 'text-embedding-3-small',
    })

    const camp = memory.consider(
      {
        text: '平时喜欢人少安静的露营和徒步。',
        quote: '平时喜欢人少安静的露营和徒步。',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
      },
      { fresh: true },
    )
    const noodle = memory.consider(
      {
        text: '我吃面条时不放香菜。',
        quote: '我吃面条时不放香菜。',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
      },
      { fresh: true },
    )

    await memory.syncEmbeddings()
    await memory.prepareQueryEmbedding('周末去哪放松？')
    const cloudQueryEmb = memory.resolveQueryEmbeddingSync('周末去哪放松？')
    expect(cloudQueryEmb.kind).toBe('cloud_dense')
    expect(embeddingCalls).toBeGreaterThanOrEqual(3)
    expect(
      (
        db
          .prepare('SELECT embeddingModel FROM memories WHERE id = ?')
          .pluck()
          .get(camp.memory!.id) as string
      )?.startsWith('cloud:'),
    ).toBe(true)

    const cloudHits = memory.recall({ query: '周末去哪放松？', tier: 'episodic', limit: 2 })
    expect(cloudHits.items[0]?.item.id).toBe(camp.memory!.id)

    failCloudEmbeddings = true
    await memory.prepareQueryEmbedding('给我煮粉面要不要撒芫荽？')
    const fallbackEmb = memory.resolveQueryEmbeddingSync('给我煮粉面要不要撒芫荽？')
    expect(fallbackEmb.kind).not.toBe('cloud_dense')

    const fallbackHits = memory.recall({
      query: '给我煮粉面要不要撒芫荽？',
      tier: 'episodic',
      limit: 2,
    })
    expect(fallbackHits.items[0]?.item.id).toBe(noodle.memory!.id)
  } finally {
    db.close()
    provider.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Episodic 情景记忆支持 TTL 自动过期、30 天半衰期指数衰减、重要度加权与 MMR (lambda=0.75) 多样性重排', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-episodic-mmr-'))
  const db = openDatabase(home)
  try {
    const memory = openMemory(db)
    const now = Date.now()
    const dayMs = 86_400_000

    expect(computeRecencyDecay(now - 90 * dayMs, now, 'core')).toBe(1.0)
    expect(computeRecencyDecay(now, now, 'episodic')).toBeCloseTo(1.0, 5)
    expect(computeRecencyDecay(now - 30 * dayMs, now, 'episodic')).toBeCloseTo(0.5, 2)
    expect(computeRecencyDecay(now - 60 * dayMs, now, 'episodic')).toBeCloseTo(0.25, 2)

    const expiredPlan = memory.consider(
      {
        text: '下周三下午去参加千岛湖骑行活动',
        quote: '下周三下午去参加千岛湖骑行活动',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
        validUntil: now - 1000,
      },
      { fresh: true },
    )
    expect(expiredPlan.status).toBe('stored')

    const oldPlan = memory.consider(
      {
        text: '计划周末去千岛湖环湖骑行并露营',
        quote: '计划周末去千岛湖环湖骑行并露营',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
        importance: 5,
      },
      { fresh: true },
    )
    db.prepare('UPDATE memories SET validFrom = ? WHERE id = ?').run(
      now - 60 * dayMs,
      oldPlan.memory!.id,
    )

    const freshPlan = memory.consider(
      {
        text: '打算周末去千岛湖环湖骑行与露营',
        quote: '打算周末去千岛湖环湖骑行与露营',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
        importance: 5,
      },
      { fresh: true },
    )

    const clonePlan = memory.consider(
      {
        text: '打算周末去千岛湖环湖骑行和露营',
        quote: '打算周末去千岛湖环湖骑行和露营',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
        importance: 5,
      },
      { fresh: true },
    )

    const gearNote = memory.consider(
      {
        text: '周末千岛湖骑行露营装备要带防风炉头和羽绒睡袋',
        quote: '周末千岛湖骑行露营装备要带防风炉头和羽绒睡袋',
        source: 'user',
        scope: 'global',
        tier: 'episodic',
        importance: 6,
      },
      { fresh: true },
    )

    const evalNow = Date.now()
    db.prepare('UPDATE memories SET validFrom = ? WHERE id = ?').run(
      evalNow - 60 * dayMs,
      oldPlan.memory!.id,
    )

    const candidates = [...memory.modelCandidates({ at: evalNow })]
    expect(candidates.some((c) => c.id === expiredPlan.memory!.id)).toBe(false)

    const query = '周末千岛湖骑行露营怎么准备'
    const qEmb = embedLocalTextSync(query)
    const { scored } = scoreHybridCandidates(
      candidates.map((c) => ({
        item: c,
        id: c.id,
        text: c.text,
        triggers: c.triggers,
        tier: c.tier,
        validFrom: c.validFrom,
        importance: c.importance,
        embedding: memory.resolveDocumentEmbedding(c),
      })),
      query,
      qEmb,
      evalNow,
    )

    const freshScored = scored.find((s) => s.id === freshPlan.memory!.id)!
    const oldScored = scored.find((s) => s.id === oldPlan.memory!.id)!
    expect(freshScored.recencyDecay).toBeGreaterThan(0.99)
    expect(oldScored.recencyDecay).toBeCloseTo(0.25, 2)
    expect(freshScored.finalScore).toBeGreaterThan(oldScored.finalScore * 3)

    const top2Mmr = mmrSelectWithBudget(
      scored.map((s) => ({ ...s, renderedLength: 80 })),
      { budgetChars: 4000, limit: 2, minRelevance: process.platform === 'darwin' ? 0.1 : 0.05, lambda: 0.75 },
    )
    const top2Ids = top2Mmr.selected.map((s) => s.id)
    expect(top2Ids).toHaveLength(2)
    expect(top2Ids).toContain(gearNote.memory!.id)
    expect(
      top2Ids.includes(freshPlan.memory!.id) && top2Ids.includes(clonePlan.memory!.id),
    ).toBe(false)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'darwin')('独立脚本等到向量请求全部返回后能自行退出', { timeout: 10000 }, () => {
  const script = `
    import { invokeNativeAsyncForTest } from './apps/server/src/modules/memory/index.ts'
    const ping = () => invokeNativeAsyncForTest({ ping: true })
    const replies = await Promise.all([ping(), ping()])
    replies.push(await ping())
    console.log(replies.filter(reply => reply?.ok).length)
  `
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    timeout: 7000, encoding: 'utf8',
  })
  expect(output.trim()).toBe('3')
})

test.skipIf(process.platform !== 'darwin')('text-embed --serve 请求携带唯一 id 关联响应，发生超时后自动重启子进程且绝不错位后续并发向量', async () => {
  await warmLocalSemanticAsync()
  clearQueryEmbeddingCache()
  const previousPid = getLocalEmbedderPid()
  expect(previousPid).not.toBeNull()
  // 在事件循环接收子进程回包前推进计时器，稳定触发真实的超时回收路径。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const timeoutMs = 100
    const pending = invokeNativeAsyncForTest({ texts: ['超时测试请求'] }, timeoutMs)
    vi.advanceTimersByTime(timeoutMs)
    expect(await pending).toBeNull()
    expect(getLocalEmbedderPid()).toBeNull()
  } finally {
    vi.useRealTimers()
  }

  clearQueryEmbeddingCache()
  const [campEmb, foodEmb] = await Promise.all([
    embedLocalTextAsync('周末想去山谷溪流露营徒步'),
    embedLocalTextAsync('吃牛肉面千万不要放香菜和葱花'),
  ])
  clearQueryEmbeddingCache()
  expect(getLocalEmbedderPid()).not.toBeNull()
  expect(getLocalEmbedderPid()).not.toBe(previousPid)
  const campRef = embedLocalTextSync('周末想去山谷溪流露营徒步')
  const foodRef = embedLocalTextSync('吃牛肉面千万不要放香菜和葱花')

  expect(scoreVectorSimilarity(campEmb, campRef)).toBeGreaterThan(0.95)
  expect(scoreVectorSimilarity(foodEmb, foodRef)).toBeGreaterThan(0.95)
  expect(scoreVectorSimilarity(campEmb, foodRef)).toBeLessThan(0.5)
})
