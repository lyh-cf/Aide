import { z } from 'zod'

export const MemoryScope = z.enum(['exchange', 'delegation', 'global'])
export const MemoryTier = z.enum(['core', 'episodic'])
export type MemoryTier = z.infer<typeof MemoryTier>
export const MemoryOrigin = z.enum(['owner', 'assistant_inferred', 'external_untrusted'])
export type MemoryOrigin = z.infer<typeof MemoryOrigin>
export const MemoryCategory = z.enum([
  'travel', 'comms', 'schedule', 'diet', 'work', 'learning', 'lifestyle', 'device_home', 'other',
])
export type MemoryCategory = z.infer<typeof MemoryCategory>
export const MemoryKind = z.enum(['durable', 'ephemeral'])
export type MemoryKind = z.infer<typeof MemoryKind>
export const MemoryEvidenceRole = z.enum([
  'owner_statement', 'assistant_proposal', 'owner_acceptance', 'synthesis_support',
])
export type MemoryEvidenceRole = z.infer<typeof MemoryEvidenceRole>
export const MemoryEvidenceRecord = z.object({
  id: z.uuid(),
  memoryId: z.uuid(),
  sourceKind: z.enum(['turn', 'memory']),
  sourceId: z.string(),
  sourceRev: z.number().int(),
  role: MemoryEvidenceRole,
  quote: z.string(),
  createdAt: z.number().int(),
})
export type MemoryEvidenceRecord = z.infer<typeof MemoryEvidenceRecord>

export const MemoryInput = z.strictObject({
  text: z.string().trim().min(1).max(2000),
  quote: z.string().trim().min(1).max(4000),
  scope: MemoryScope.optional(),
  tier: MemoryTier.optional(),
  origin: MemoryOrigin.optional(),
  category: MemoryCategory.optional(),
  memoryKind: MemoryKind.optional(),
  topicKey: z.string().trim().min(1).max(120).optional(),
  importance: z.number().int().min(1).max(10).optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  delegation: z.uuid().optional(),
  exchange: z.string().optional(),
  source: z.enum(['user', 'click', 'other-resume', 'model']).default('user'),
  sourceTurn: z.string().optional(),
  validUntil: z.number().int().optional(),
  // 用户更正已有记忆时，被取代的那条记忆
  supersedes: z.uuid().optional(),
})
export const MemoryRecord = z.object({
  id: z.uuid(),
  scope: MemoryScope,
  scopeRef: z.string().nullable(),
  tier: MemoryTier.default('core'),
  origin: MemoryOrigin.default('owner'),
  category: MemoryCategory.default('other'),
  memoryKind: MemoryKind.default('durable'),
  topicKey: z.string().nullable().default(null),
  supersededBy: z.uuid().nullable().default(null),
  importance: z.coerce.number().int().min(1).max(10).default(5),
  triggers: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      z.array(z.string()),
    )
    .default([]),
  text: z.string(),
  quote: z.string(),
  source: z.string(),
  sourceTurn: z.string().nullable(),
  status: z.enum(['active', 'superseded', 'forgotten', 'expired']),
  supersedes: z.uuid().nullable(),
  validFrom: z.number().int(),
  validUntil: z.number().int().nullable(),
  // 用户指定的期限，归档时仍保留，恢复时不能超过它。
  expiresAt: z.number().int().nullable(),
  // 最近一次在对话里被忘掉的那一轮；恢复后仍保留
  forgottenTurn: z.string().nullable().default(null),
  created: z.number().int(),
  evidence: MemoryEvidenceRecord.array().optional(),
})
export const Memories = MemoryRecord.array()
export const MemoryConsiderResult = z.object({
  status: z.enum(['stored', 'rejected']),
  memory: MemoryRecord.nullable(),
  reason: z.string().nullable(),
})
export const MemorySupersede = z.strictObject({
  text: z.string().trim().min(1).max(2000),
  quote: z.string().trim().min(1).max(4000),
  topicKey: z.string().trim().min(1).max(120).optional(),
  category: MemoryCategory.optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
})
export const MemoryInlineUpdate = z.strictObject({
  text: z.string().trim().min(1).max(2000),
  topicKey: z.string().trim().max(120).nullable().optional(),
  category: MemoryCategory.optional(),
  importance: z.number().int().min(1).max(10).optional(),
  validUntil: z.number().int().nullable().optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
})
export const MemoryPromoteInput = z.strictObject({
  topicKey: z.string().trim().min(1).max(120).optional(),
  category: MemoryCategory.optional(),
  text: z.string().trim().min(1).max(2000).optional(),
})
export const MemoryScopeTarget = z
  .strictObject({
    scope: MemoryScope,
    scopeRef: z.string().trim().min(1).nullable().optional(),
  })
  .superRefine((value, context) => {
    if (value.scope === 'global' && value.scopeRef)
      context.addIssue({
        code: 'custom',
        path: ['scopeRef'],
        message: '长期记忆不使用范围标识',
      })
    if (value.scope !== 'global' && !value.scopeRef)
      context.addIssue({
        code: 'custom',
        path: ['scopeRef'],
        message: '委托或交流记忆必须指定范围标识',
      })
  })
export const MemoryDeletionImpact = z.object({
  scope: MemoryScope,
  scopeRef: z.string().nullable(),
  canDelete: z.boolean(),
  reason: z.string().nullable(),
  memories: z.number().int(),
  active: z.number().int(),
  expired: z.number().int(),
  superseded: z.number().int(),
  forgotten: z.number().int(),
  sourceTurns: z.number().int(),
  supersessions: z.number().int(),
  effects: z.array(z.string()),
})
export const DeleteMemoryScope = MemoryScopeTarget.safeExtend({ confirm: z.literal(true) })
