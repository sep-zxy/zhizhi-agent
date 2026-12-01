import { z } from 'zod'
import {
  asBrand,
  type CardId,
  type CardVersionId,
  type DraftId,
  type SourceId,
  type TodoId,
  type TopicId,
  type WikiLogId,
} from '@zhizhi/brand'

const TextSchema = z.string().refine(value => !value.includes('\0'), 'Text must not contain a NUL character')
const IdSchema = TextSchema.trim().min(1)
export const WikiCardIdSchema = IdSchema.transform(asBrand<CardId>)
export const WikiTopicIdSchema = IdSchema.transform(asBrand<TopicId>)
const SourceIdSchema = IdSchema.transform(asBrand<SourceId>)
const VersionNoSchema = z.int32().positive()
const MasteryLevelSchema = z.int32().nonnegative()
const CountSchema = z.number().int().nonnegative()
const TitleSchema = TextSchema.trim().min(1)
const MarkdownBodySchema = TextSchema.refine(value => value.trim().length > 0, 'Markdown body must not be blank')

export const WikiSourceRefSchema = z.object({
  sourceId: SourceIdSchema.optional(),
  title: TitleSchema,
  url: TextSchema.trim().min(1).optional(),
  excerpt: TextSchema.optional(),
})
export type WikiSourceRef = z.infer<typeof WikiSourceRefSchema>

export const SetCardTopicsInputSchema = z.object({
  topicIds: z.array(WikiTopicIdSchema),
})
export type SetCardTopicsInput = z.infer<typeof SetCardTopicsInputSchema>

export const CreateWikiCardInputSchema = z.object({
  title: TitleSchema,
  bodyMarkdown: MarkdownBodySchema,
  sourceRefs: z.array(WikiSourceRefSchema).optional(),
  personalNote: TextSchema.nullable().optional(),
  topicIds: SetCardTopicsInputSchema.shape.topicIds.optional(),
  changeSummary: TextSchema.optional(),
  todoId: IdSchema.transform(asBrand<TodoId>).optional(),
  sourceDraftId: IdSchema.transform(asBrand<DraftId>).optional(),
})
export type CreateWikiCardInput = z.infer<typeof CreateWikiCardInputSchema>

export const UpdateWikiCardInputSchema = CreateWikiCardInputSchema.omit({ todoId: true, sourceDraftId: true }).partial().extend({
  masteryLevel: MasteryLevelSchema.optional(),
})
export type UpdateWikiCardInput = z.infer<typeof UpdateWikiCardInputSchema>

export const RollbackWikiCardInputSchema = z.object({
  targetVersionNo: VersionNoSchema,
  changeSummary: TextSchema.optional(),
})
export type RollbackWikiCardInput = z.infer<typeof RollbackWikiCardInputSchema>

export const WikiCardSummarySchema = z.object({
  id: WikiCardIdSchema,
  title: TitleSchema,
  currentVersionNo: VersionNoSchema,
  masteryLevel: MasteryLevelSchema,
  topicIds: SetCardTopicsInputSchema.shape.topicIds,
  questionCount: CountSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type WikiCardSummary = z.infer<typeof WikiCardSummarySchema>

export const WikiCardDetailSchema = WikiCardSummarySchema.extend({
  bodyMarkdown: MarkdownBodySchema,
  sourceRefs: z.array(WikiSourceRefSchema),
  personalNote: z.string().nullable(),
  wrongBookCount: CountSchema,
})
export type WikiCardDetail = z.infer<typeof WikiCardDetailSchema>

export const WikiCardVersionSchema = z.object({
  id: IdSchema.transform(asBrand<CardVersionId>),
  cardId: WikiCardIdSchema,
  versionNo: VersionNoSchema,
  title: TitleSchema,
  bodyMarkdown: MarkdownBodySchema,
  changeSummary: z.string().nullable(),
  createdAt: z.iso.datetime(),
})
export type WikiCardVersion = z.infer<typeof WikiCardVersionSchema>

export const DeleteCardImpactSchema = z.object({
  questionCount: CountSchema,
  wrongBookCount: CountSchema,
  attemptCount: CountSchema,
  topicCount: CountSchema,
  edgeCount: CountSchema,
})
export type DeleteCardImpact = z.infer<typeof DeleteCardImpactSchema>

const MergeCardIdsSchema = z.object({
  targetCardId: WikiCardIdSchema,
  sourceCardId: WikiCardIdSchema,
})

const DistinctMergeCards = {
  message: 'The source and target must be different cards',
  path: ['sourceCardId'],
}

export const MergePreviewInputSchema = MergeCardIdsSchema.extend({
  mergeInstruction: TextSchema.optional(),
}).refine(input => input.targetCardId !== input.sourceCardId, DistinctMergeCards)
export type MergePreviewInput = z.infer<typeof MergePreviewInputSchema>

export const MergeDraftSchema = z.object({
  title: TitleSchema,
  bodyMarkdown: MarkdownBodySchema,
  personalNote: TextSchema.nullable(),
  changeSummary: TextSchema,
  sourceRefs: z.array(WikiSourceRefSchema),
})
export type MergeDraft = z.infer<typeof MergeDraftSchema>

export const MergePreviewResultSchema = z.object({
  draft: MergeDraftSchema,
  impact: DeleteCardImpactSchema,
  isFaux: z.boolean(),
})
export type MergePreviewResult = z.infer<typeof MergePreviewResultSchema>

export const WikiMergePreviewHeader = 'X-Wiki-Merge-Preview'
export const WikiMergePreviewRevisionSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const MergeWikiCardsInputSchema = MergeCardIdsSchema.extend({
  mergedTitle: TitleSchema,
  mergedBodyMarkdown: MarkdownBodySchema,
  mergedPersonalNote: TextSchema.nullable().optional(),
  mergedSourceRefs: z.array(WikiSourceRefSchema).optional(),
  changeSummary: TextSchema.optional(),
}).refine(input => input.targetCardId !== input.sourceCardId, DistinctMergeCards)
export type MergeWikiCardsInput = z.infer<typeof MergeWikiCardsInputSchema>

export const MergeWikiCardsResultSchema = z.object({
  card: WikiCardDetailSchema,
  deletedSourceCardId: WikiCardIdSchema,
  migrated: DeleteCardImpactSchema,
})
export type MergeWikiCardsResult = z.infer<typeof MergeWikiCardsResultSchema>

export const CreateWikiTopicInputSchema = z.object({
  title: TitleSchema,
  guideMarkdown: TextSchema.optional(),
  parentTopicId: WikiTopicIdSchema.nullable().optional(),
})
export type CreateWikiTopicInput = z.infer<typeof CreateWikiTopicInputSchema>

export const UpdateWikiTopicInputSchema = CreateWikiTopicInputSchema.partial()
export type UpdateWikiTopicInput = z.infer<typeof UpdateWikiTopicInputSchema>

export const WikiTopicSchema = z.object({
  id: WikiTopicIdSchema,
  title: TitleSchema,
  guideMarkdown: z.string(),
  parentTopicId: WikiTopicIdSchema.nullable(),
  cardCount: CountSchema,
  createdAt: z.iso.datetime(),
})
export type WikiTopic = z.infer<typeof WikiTopicSchema>

export const WikiLogActionSchema = z.enum([
  'card_created',
  'card_updated',
  'card_rolled_back',
  'card_deleted',
  'card_merged',
  'card_topics_updated',
  'topic_created',
  'topic_updated',
  'topic_deleted',
])
export type WikiLogAction = z.infer<typeof WikiLogActionSchema>

const WikiLogTargetIdSchema = IdSchema.transform(asBrand<CardId | TopicId>)

export const WikiLogSchema = z.object({
  id: IdSchema.transform(asBrand<WikiLogId>),
  action: WikiLogActionSchema,
  targetType: z.enum(['card', 'topic']),
  targetId: WikiLogTargetIdSchema,
  summary: z.string(),
  createdAt: z.iso.datetime(),
})
export type WikiLog = z.infer<typeof WikiLogSchema>

export const ListWikiCardsQuerySchema = z.object({
  topicId: WikiTopicIdSchema.optional(),
  q: TextSchema.trim().optional(),
})
export type ListWikiCardsQuery = z.infer<typeof ListWikiCardsQuerySchema>

export const ListWikiLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  targetId: WikiLogTargetIdSchema.optional(),
})
export type ListWikiLogsQuery = z.infer<typeof ListWikiLogsQuerySchema>
