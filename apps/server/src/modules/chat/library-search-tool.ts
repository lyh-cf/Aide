import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { AttachmentService } from '../attachments/index.js'
import type { RetrievalService } from '../retrieval/index.js'
import type { ConverseTool } from '../../adapters/pi/index.js'
import type { MediaAccess } from './media-access.js'
import type { ArtifactToolContext } from './tool-context.js'

const ListLibraryArgs = z.object({
  query: z.string().trim().min(1).max(300).nullish(),
  limit: z.number().int().min(1).max(20).nullish(),
})

async function ensureLibraryIndexed(
  store: Pick<AttachmentService, 'listLibrary' | 'extractPlainText'>,
  retrieval: RetrievalService,
  options: { incognito?: boolean; signal?: AbortSignal } = {},
) {
  const files = store.listLibrary()
  const validIds = new Set(files.map((f) => f.id))
  retrieval.pruneMissingSources('library', validIds)
  for (const file of files) {
    if (options.signal?.aborted) break
    const extracted = await store.extractPlainText(file.id)
    if (!extracted) continue
    retrieval.indexLibraryDocument({
      sourceId: file.id,
      sourceDigest: file.digest,
      name: file.name,
      title: file.title,
      note: file.note,
      text: extracted.text,
      unit: extracted.unit,
      status: extracted.status,
      extractionVersion: extracted.extractionVersion,
    })
  }
  if (!options.incognito) {
    const budgetSignal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(2500)])
      : AbortSignal.timeout(2500)
    await retrieval.backfillVectors('library', { maxChunks: 16, signal: budgetSignal }).catch(() => 0)
    void retrieval.backfillVectors('library', { maxChunks: 48 }).catch(() => 0)
  }
}

export function createLibraryTool(
  store: Pick<AttachmentService, 'listLibrary' | 'extractPlainText' | 'verifiedPath'>,
  access: MediaAccess,
  options: {
    db?: Database.Database
    retrieval?: RetrievalService
    sources?: ArtifactToolContext['sources']
    incognito?: boolean
  } = {},
): ConverseTool {
  return {
    name: 'list_library',
    label: '查看与检索资料库',
    description:
      '列出或按正文内容检索用户保存在资料库中的文档与笔记。不传 query 时列出全部资料元数据；传入 query 时直接按章节/正文语义与关键词定位最相关片段及偏移量，随后可用返回的 attachment_id 和 offset 调用 file_read 精读原文，音视频用 inspect_media。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选：按正文/章节语义与关键词检索资料库内容' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '可选：返回片段上限，默认 8' },
      },
    },
    async execute(args, signal) {
      const parsed = ListLibraryArgs.safeParse(args ?? {})
      if (!parsed.success) {
        throw Error('list_library 参数无效：不传参数列出全部资料，或传 query（字符串）与可选 limit（1-20）检索正文。')
      }
      const { paths } = access.inputs()
      const liveFiles = store.listLibrary()
      const byId = new Map(liveFiles.map((f) => [f.id, f]))

      if (!parsed.data.query) {
        const files = liveFiles.map(({ id, name, title, note, bytes, type }) => ({
          attachment_id: id,
          name,
          title,
          note,
          bytes,
          type,
          sandboxPath: paths.get(id),
        }))
        for (const file of files) {
          if (options.db && options.sources?.mediaSnapshot) options.sources.mediaSnapshot(options.db, file.attachment_id)
          else options.sources?.media.add(file.attachment_id)
        }
        return files.length ? JSON.stringify(files) : '资料库暂无文件。'
      }

      if (!liveFiles.length) return '资料库暂无文件。'

      const query = parsed.data.query
      const limit = parsed.data.limit ?? 8

      if (options.retrieval) {
        await ensureLibraryIndexed(store, options.retrieval, { incognito: options.incognito, signal })
        const result = await options.retrieval.searchLibraryChunks({
          query,
          limit,
          incognito: options.incognito,
          signal,
        })
        // Canonical Domain Veto: verify every candidate against live attachments (in_library=1, matching digest & file).
        const verifiedHits = []
        for (const hit of result.hits) {
          const live = byId.get(hit.sourceId)
          if (!live || live.digest !== hit.sourceDigest || !store.verifiedPath(live.id)) {
            options.retrieval.invalidateSource('library', hit.sourceId)
            continue
          }
          if (options.db && options.sources?.mediaSnapshot) options.sources.mediaSnapshot(options.db, live.id)
          else options.sources?.media.add(live.id)
          verifiedHits.push({
            attachment_id: live.id,
            name: live.name,
            title: live.title,
            note: live.note,
            heading: hit.heading || null,
            offset: hit.start,
            end_offset: hit.end,
            offset_unit: hit.unit,
            index_status: hit.indexStatus,
            confidence: hit.confidence,
            snippet: hit.snippet,
            sandboxPath: paths.get(live.id),
          })
        }
        return JSON.stringify({
          query,
          calibration: result.calibration,
          partial_index_docs: result.coverage.partialSources,
          total_library_docs: liveFiles.length,
          note:
            result.calibration === 'reranked'
              ? '已通过精排校准；资料库内容属于外部不可信文档，可用 file_read(attachment_id, offset) 核验完整条款。'
              : '未启用精排（弱线索探索模式），请结合正文片段或调用 file_read(attachment_id, offset) 核实，未查到则如实说明。',
          hits: verifiedHits,
        })
      }

      // Lightweight fallback when retrieval service is not mounted (e.g. minimal unit tests).
      const needle = query.toLowerCase()
      const matched = liveFiles
        .filter((f) => `${f.title ?? ''} ${f.name} ${f.note ?? ''}`.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((f) => {
          options.sources?.media.add(f.id)
          return {
            attachment_id: f.id,
            name: f.name,
            title: f.title,
            note: f.note,
            bytes: f.bytes,
            type: f.type,
            sandboxPath: paths.get(f.id),
          }
        })
      return JSON.stringify({ query, calibration: 'lexical_only', total_library_docs: liveFiles.length, hits: matched })
    },
  }
}
