import { z } from 'zod'
import { BrowserActivity } from './browser.js'
import { ModelConfig, ModelFailure } from './common.js'
import { ArtifactRef, MediaRef } from './media.js'

export const ChatImage = z.object({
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
export const CreateTopicInput = z.object({
  title: z.string().trim().max(80).optional(),
})
export const RenameTopicInput = z.object({
  title: z.string().trim().min(1).max(80),
})
export const Ask = z.object({
  id: z.uuid(),
  topic: z.number().int().positive().optional(),
  image: ChatImage.optional(),
  files: z.array(MediaRef).max(16).optional(),
  question: z.string().trim().min(1).max(16000),
  memoryDisabled: z.boolean().optional(),
})
export const EditTurn = z.object({
  question: Ask.shape.question,
})
export const FeedbackRating = z.enum(['useful', 'not_useful'])
export const DeliveryFeedback = z.object({
  rating: FeedbackRating,
  note: z.string().trim().max(200),
})
// 评价一次后台交付；rating 为 null 时清除评价
export const RateDelivery = z.object({
  rating: FeedbackRating.nullable(),
  note: z.string().trim().max(200).default(''),
})
export const ToolActivity = z.object({
  browser: BrowserActivity.optional(),
  tool: z.string(),
  label: z.string(),
  status: z.enum(['running', 'done', 'error']),
})
export const TurnSourceChannel = z.enum(['web', 'feishu', 'telegram'])
export type TurnSourceChannel = z.infer<typeof TurnSourceChannel>

export const Turn = Ask.extend({
  kind: z.enum(['chat', 'proposal', 'task']),
  sourceChannel: TurnSourceChannel.default('web'),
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
export const TimelineQuery = z.object({
  topic: z.coerce.number().int().positive().optional(),
  start: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(timelinePageSize).optional(),
  around: z.uuid().optional(),
}).refine((input) => input.start === undefined ? input.limit === undefined : input.around === undefined)
export const TimelinePage = z.object({
  topic: z.number().int().positive().default(MAIN_TOPIC_ID),
  total: z.number().int().nonnegative(),
  entries: z.array(z.object({ index: z.number().int().nonnegative(), topicStart: z.boolean(), turn: Turn })),
})
export const TimelineSearch = z.object({
  term: z.string().trim().min(1).max(16000),
  skip: z.number().int().nonnegative().default(0),
})
export const TimelineMatches = z.object({
  total: z.number().int().nonnegative(),
  items: z.array(z.object({ id: z.uuid(), topic: z.number().int().positive().default(MAIN_TOPIC_ID), created: z.number().int(), question: z.string(), answer: z.string() })),
})
export const MemoryTurnTimes = z.array(z.object({ id: z.uuid(), created: z.number().int() }))
