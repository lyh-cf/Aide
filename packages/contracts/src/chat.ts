import { z } from 'zod'
import { BrowserActivity } from './browser.js'
import { ModelConfig, ModelFailure } from './common.js'
import { ArtifactRef, MediaRef } from './media.js'

export const ChatImage = z.strictObject({
  id: z.uuid(),
  mode: z.enum(['text', 'vision']).default('vision'),
  model: ModelConfig.shape.model.optional(),
  base: z.string().min(1).max(2048).optional(),
})
export const ImageText = z.object({ text: z.string().min(1).max(12000), truncated: z.boolean() })
export const MAIN_TOPIC_ID = 1
export const ChatTopic = z.object({
  id: z.number().int().positive(),
  kind: z.enum(['main', 'thread']),
  title: z.string(),
  created: z.number().int(),
  updated: z.number().int(),
  turns: z.number().int().nonnegative(),
})
export const ChatTopics = z.array(ChatTopic)
export const CreateTopicInput = z.strictObject({
  title: z.string().trim().max(80).optional(),
})
export const RenameTopicInput = z.strictObject({
  title: z.string().trim().min(1).max(80),
})
export const Ask = z.strictObject({
  id: z.uuid(),
  topic: z.number().int().positive().optional(),
  image: ChatImage.optional(),
  files: z.array(MediaRef).max(16).optional(),
  question: z.string().trim().min(1).max(16000),
  memoryDisabled: z.boolean().optional(),
})
export const EditTurn = z.strictObject({
  question: Ask.shape.question,
})
export const FeedbackRating = z.enum(['useful', 'not_useful'])
export const DeliveryFeedback = z.object({
  rating: FeedbackRating,
  note: z.string().trim().max(200),
})
// 评价一次后台交付；rating 为 null 时清除评价
export const RateDelivery = z.strictObject({
  rating: FeedbackRating.nullable(),
  note: z.string().trim().max(200).default(''),
})
export const ToolActivity = z.object({
  browser: BrowserActivity.optional(),
  tool: z.string(),
  label: z.string(),
  status: z.enum(['running', 'done', 'error']),
})
export const ClarificationOption = z.object({
  id: z.string().min(1).max(40),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(240).optional(),
  recommended: z.boolean().default(false),
})
export type ClarificationOption = z.infer<typeof ClarificationOption>
export const ClarificationQuestion = z.object({
  id: z.string().min(1).max(40),
  question: z.string().trim().min(1).max(240),
  multiSelect: z.boolean().default(false),
  options: z.array(ClarificationOption).min(2).max(6),
  allowCustom: z.boolean().default(true),
})
export type ClarificationQuestion = z.infer<typeof ClarificationQuestion>
export const ClarificationAnswerItem = z.strictObject({
  questionId: z.string().min(1).max(40),
  optionIds: z.array(z.string().min(1).max(40)).max(6).default([]),
  custom: z.string().trim().max(400).optional(),
})
export type ClarificationAnswerItem = z.infer<typeof ClarificationAnswerItem>
export const ClarificationStatus = z.enum(['pending', 'answered', 'skipped', 'superseded'])
export type ClarificationStatus = z.infer<typeof ClarificationStatus>
export const ClarificationState = z.object({
  id: z.uuid(),
  status: ClarificationStatus,
  intro: z.string().max(400).default(''),
  questions: z.array(ClarificationQuestion).min(1).max(3),
  answers: z.array(ClarificationAnswerItem).default([]),
  replyTurnId: z.uuid().nullable().default(null),
})
export type ClarificationState = z.infer<typeof ClarificationState>
export const SubmitClarification = z.strictObject({
  id: z.uuid(),
  cardId: z.uuid(),
  memoryDisabled: z.boolean().optional(),
  generation: z.number().int().nonnegative().optional(),
  action: z.enum(['answer', 'skip']),
  answers: z.array(ClarificationAnswerItem).max(3).default([]),
})
export type SubmitClarification = z.infer<typeof SubmitClarification>
export const TrajectoryStep = z.object({
  round: z.number().int().nonnegative(),
  thinking: z.string().max(8000).default(''),
  thinkingMs: z.number().int().nonnegative().default(0),
  narration: z.string().max(4000).default(''),
  toolCalls: z.array(ToolActivity).default([]),
})
export type TrajectoryStep = z.infer<typeof TrajectoryStep>
export const LiveDraft = z.object({
  round: z.number().int().nonnegative(),
  thinking: z.string().max(8000).default(''),
  thinkingMs: z.number().int().nonnegative().default(0),
  text: z.string().default(''),
  phase: z.enum(['undecided', 'tool', 'final']).default('undecided'),
})
export type LiveDraft = z.infer<typeof LiveDraft>
export const TurnSourceChannel = z.enum(['web', 'feishu', 'telegram'])
export type TurnSourceChannel = z.infer<typeof TurnSourceChannel>

export const DeferredCallKind = z.enum(['taint_approval','clarification','browser_takeover'])
export type DeferredCallKind = z.infer<typeof DeferredCallKind>
export const DeferredCallStatus = z.enum(['pending','approved','rejected','cancelled','resumed'])
export type DeferredCallStatus = z.infer<typeof DeferredCallStatus>
export const DeferredOwnerKind = z.enum(['turn', 'task_run', 'timer'])
export type DeferredOwnerKind = z.infer<typeof DeferredOwnerKind>
export const DeferredCallCard = z.object({
  id: z.uuid(), kind: DeferredCallKind, status: DeferredCallStatus, toolName: z.string(),
  summary: z.string(), uiPayload: z.record(z.string(),z.unknown()),
  ownerKind: DeferredOwnerKind.optional(),
  delegationId: z.string().nullable().optional(),
  taskRunId: z.string().nullable().optional(),
  timerId: z.string().nullable().optional(),
  topic: z.number().int().positive().optional(),
  confirmCode: z.string().nullable().optional(),
  expiresAt: z.number().int().nullable().optional(),
  createdAt: z.number().int().optional(),
})
export type DeferredCallCard = z.infer<typeof DeferredCallCard>
export const PendingDeferredCalls = z.array(DeferredCallCard)
export const ResolveDeferredCall = z.strictObject({
  action: z.enum(['approve','reject']), answer: z.string().trim().min(1).max(4000).optional(),
})
export type ResolveDeferredCall = z.infer<typeof ResolveDeferredCall>
export const Turn = Ask.strip().extend({
  deferred: DeferredCallCard.nullable().optional(),
  kind: z.enum(['chat', 'proposal', 'task']),
  sourceChannel: TurnSourceChannel.default('web'),
  admissionSeq: z.number().int().nonnegative().optional(),
  pendingRecovery: z.boolean().optional(),
  generation: z
    .preprocess((value) => (value === null || value === undefined ? 0 : Number(value)), z.number().int().nonnegative())
    .default(0),
  seq: z
    .preprocess((value) => (value === null || value === undefined ? 0 : Number(value)), z.number().int().nonnegative())
    .default(0),
  files: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      MediaRef.array(),
    )
    .default([]),
  artifacts: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      ArtifactRef.array(),
    )
    .default([]),
  activity: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      ToolActivity.array(),
    )
    .default([]),
  progress: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      TrajectoryStep.array(),
    )
    .default([]),
  draft: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? null)),
      LiveDraft.nullable(),
    )
    .default(null),
  partial: z
    .preprocess(
      (value) => (value === undefined ? null : value),
      z.string().nullable(),
    )
    .default(null),
  clarification: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? null)),
      ClarificationState.nullable(),
    )
    .default(null),
  topic: z.number().int(),
  answer: z.string(),
  state: z.enum(['writing', 'done', 'interrupted']),
  memoryDisabled: z.coerce.boolean().default(false),
  created: z.coerce.number().int().default(0),
  tainted: z.coerce.boolean().default(false),
  stopped: z.coerce.boolean().default(false),
  // 回答因模型服务出错而中断时，给用户看的原因与类别
  failure: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? null)),
      ModelFailure.nullable(),
    )
    .default(null),
  // 模型标注这一轮回答依据了的个人记忆 id，界面按当前记忆状态展示
  memories: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      z.uuid().array(),
    )
    .default([]),
  // 还会再执行的委托的成功交付才有：用户对这次交付的评价，下一次执行会参考
  delivery: z.object({ feedback: DeliveryFeedback.nullable() }).nullable().default(null),
})
export const Timeline = z.array(Turn)
export const timelinePageSize = 60
export const TimelineQuery = z.strictObject({
  topic: z.coerce.number().int().positive().optional(),
  start: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(timelinePageSize).optional(),
  around: z.uuid().optional(),
}).refine((input) => input.start === undefined ? input.limit === undefined : input.around === undefined)
export const TimelinePage = z.object({
  topic: z.number().int().positive().default(MAIN_TOPIC_ID),
  chatVersion: z.int().nonnegative().optional(),
  total: z.number().int().nonnegative(),
  entries: z.array(z.object({ index: z.number().int().nonnegative(), topicStart: z.boolean(), turn: Turn })),
})
export const TimelineSearch = z.strictObject({
  term: z.string().trim().min(1).max(16000),
  skip: z.number().int().nonnegative().default(0),
})
export const TimelineMatches = z.object({
  total: z.number().int().nonnegative(),
  items: z.array(z.object({ id: z.uuid(), topic: z.number().int().positive().default(MAIN_TOPIC_ID), created: z.number().int(), question: z.string(), answer: z.string() })),
})
export const MemoryTurnTimes = z.array(z.object({ id: z.uuid(), created: z.number().int() }))
export const CompactionEpoch = z.object({
  id: z.uuid(),
  topic: z.number().int().positive(),
  epochNo: z.number().int().positive(),
  prevEpochId: z.uuid().nullable(),
  summary: z.string(),
  memberCount: z.number().int().nonnegative(),
  throughRowid: z.number().int().nonnegative(),
  createdAt: z.number().int(),
})
export type CompactionEpoch = z.infer<typeof CompactionEpoch>
export const TopicEpochsResponse = z.object({
  topic: z.number().int().positive(),
  compactionCount: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  budgetTokens: z.number().int().positive(),
  activeTurns: z.number().int().nonnegative(),
  compactedTurns: z.number().int().nonnegative(),
  epochs: z.array(CompactionEpoch),
})
export type TopicEpochsResponse = z.infer<typeof TopicEpochsResponse>
export const CompactTopicInput = z.strictObject({
  focus: z.string().trim().max(300).optional(),
  memoryDisabled: z.boolean().optional(),
})
export type CompactTopicInput = z.infer<typeof CompactTopicInput>
