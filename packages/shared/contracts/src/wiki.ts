import { z } from 'zod'
import {
  asBrand,
  type CardId,
  type CardVersionId,
  type DraftId,
  type SourceId,
  type TodoId,
  type TopicId,
  type TopicRunId,
  type TopicSuggestionId,
  type WikiEdgeId,
  type WikiLogId,
} from '@zhizhi/brand'

export const WIKI_EMBEDDING_DIMENSIONS = 1024
export const WIKI_CARD_SOFT_MAX_CHARS = 3500
export const WIKI_CARD_HARD_MAX_CHARS = 6000
export const WIKI_SUMMARY_MAX_CHARS = 240
export const WIKI_FALLBACK_SUMMARY_CHARS = 80
export const WIKI_DUPLICATE_MERGE_THRESHOLD = 0.82
export const WIKI_AUTO_LINK_MIN_SIMILARITY = 0.65
export const WIKI_RRF_K = 60
export const WIKI_RRF_WEIGHT_VECTOR = 1.2
export const WIKI_RRF_WEIGHT_KEYWORD = 1.0
export const WIKI_RRF_WEIGHT_TOPIC = 0.6

const TextSchema = z.string().refine(value => !value.includes('\0'), 'Text must not contain a NUL character')
const IdSchema = TextSchema.trim().min(1)
export const WikiCardIdSchema = IdSchema.transform(asBrand<CardId>)
export const WikiTopicIdSchema = IdSchema.transform(asBrand<TopicId>)
export const SourceIdSchema = IdSchema.transform(asBrand<SourceId>)
const VersionNoSchema = z.int32().positive()
const MasteryLevelSchema = z.int32().nonnegative()
const CountSchema = z.number().int().nonnegative()
const TitleSchema = TextSchema.trim().min(1)
const MarkdownBodySchema = TextSchema.refine(value => value.trim().length > 0, 'Markdown body must not be blank')
const WritableMarkdownBodySchema = MarkdownBodySchema.refine(
  value => value.length <= WIKI_CARD_HARD_MAX_CHARS,
  `Markdown body exceeds hard limit of ${WIKI_CARD_HARD_MAX_CHARS} characters`,
)
export const WikiSummaryTextSchema = TextSchema.trim().max(WIKI_SUMMARY_MAX_CHARS)

export const WikiCardKindSchema = z.enum(['entity', 'concept', 'playbook'])
export type WikiCardKind = z.infer<typeof WikiCardKindSchema>

const StructuredCardTextSchema = TextSchema.trim().min(20)
const DraftHeadingSchema = TextSchema.trim().min(2).max(40).refine(
  value => !/^#/.test(value) && !/[\r\n]/.test(value),
  'Heading must be a single line without a Markdown heading marker',
)
const StructuredCardFields = {
  title: TitleSchema.refine(value => !/[\r\n]/.test(value), 'Title must be a single line'),
  summary: WikiSummaryTextSchema,
  sections: z.array(z.object({
    heading: DraftHeadingSchema,
    body: StructuredCardTextSchema,
  })).min(1),
}

export const StructuredCardDraftSchema = z.discriminatedUnion('kind', [
  z.object({
    ...StructuredCardFields,
    kind: z.literal('entity'),
    whatItIs: StructuredCardTextSchema,
    prosAndLimits: StructuredCardTextSchema,
  }),
  z.object({
    ...StructuredCardFields,
    kind: z.literal('concept'),
    definition: StructuredCardTextSchema,
    boundariesAndPitfalls: StructuredCardTextSchema,
  }),
  z.object({
    ...StructuredCardFields,
    kind: z.literal('playbook'),
    whenAndPrereqs: StructuredCardTextSchema,
    pitfallsAndTroubleshoot: StructuredCardTextSchema,
  }),
])
export type StructuredCardDraft = z.infer<typeof StructuredCardDraftSchema>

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
  cardKind: WikiCardKindSchema.optional(),
  title: TitleSchema,
  bodyMarkdown: WritableMarkdownBodySchema,
  summary: WikiSummaryTextSchema.optional(),
  sourceRefs: z.array(WikiSourceRefSchema).optional(),
  personalNote: TextSchema.nullable().optional(),
  topicIds: SetCardTopicsInputSchema.shape.topicIds.optional(),
  changeSummary: TextSchema.optional(),
  todoId: IdSchema.transform(asBrand<TodoId>).optional(),
  sourceDraftId: IdSchema.transform(asBrand<DraftId>).optional(),
})
export type CreateWikiCardInput = z.infer<typeof CreateWikiCardInputSchema>

export const UpdateWikiCardInputSchema = CreateWikiCardInputSchema.omit({ todoId: true, sourceDraftId: true }).partial().extend({
  addTopicIds: SetCardTopicsInputSchema.shape.topicIds.optional(),
  removeTopicIds: SetCardTopicsInputSchema.shape.topicIds.optional(),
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
  cardKind: WikiCardKindSchema,
  title: TitleSchema,
  summary: z.string(),
  needsSplit: z.boolean(),
  currentVersionNo: VersionNoSchema,
  masteryLevel: MasteryLevelSchema,
  topicIds: SetCardTopicsInputSchema.shape.topicIds,
  questionCount: CountSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type WikiCardSummary = z.infer<typeof WikiCardSummarySchema>

export const WikiRelatedCardItemSchema = z.object({
  cardId: WikiCardIdSchema,
  title: TitleSchema,
  cardKind: WikiCardKindSchema,
  reason: z.string(),
})
export type WikiRelatedCardItem = z.infer<typeof WikiRelatedCardItemSchema>

export const WikiCardRelationsViewSchema = z.object({
  prerequisites: z.array(WikiRelatedCardItemSchema),
  followups: z.array(WikiRelatedCardItemSchema),
  appliesTo: z.array(WikiRelatedCardItemSchema),
  appliedBy: z.array(WikiRelatedCardItemSchema),
  contrasts: z.array(WikiRelatedCardItemSchema),
  supplements: z.array(WikiRelatedCardItemSchema),
})
export type WikiCardRelationsView = z.infer<typeof WikiCardRelationsViewSchema>

export const WikiCardDetailSchema = WikiCardSummarySchema.extend({
  bodyMarkdown: MarkdownBodySchema,
  sourceRefs: z.array(WikiSourceRefSchema),
  personalNote: z.string().nullable(),
  wrongBookCount: CountSchema,
  relations: WikiCardRelationsViewSchema,
})
export type WikiCardDetail = z.infer<typeof WikiCardDetailSchema>

export const WikiLookupQuerySchema = z.object({
  query: TextSchema.trim().min(1),
  candidateTopics: z.array(TitleSchema).optional(),
})
export type WikiLookupQuery = z.infer<typeof WikiLookupQuerySchema>

const WikiIndexTopicSchema = z.object({ id: WikiTopicIdSchema, title: TitleSchema })
export const WikiLookupResultSchema = z.object({
  topics: z.array(WikiIndexTopicSchema),
  cards: z.array(z.object({
    id: WikiCardIdSchema,
    title: TitleSchema,
    summary: TextSchema,
    topics: z.array(WikiIndexTopicSchema),
  })),
})
export type WikiLookupResult = z.infer<typeof WikiLookupResultSchema>

const SplitCardContentSchema = z.object({ title: TitleSchema, bodyMarkdown: MarkdownBodySchema })
const SplitCardEdgeSchema = z.object({
  fromDraftIndex: CountSchema,
  toDraftIndex: CountSchema,
  relationType: z.enum(['prerequisite', 'contrast', 'supplement']),
})

export const WikiSplitSubmissionSchema = z.object({
  drafts: z.array(SplitCardContentSchema).min(2),
  edges: z.array(SplitCardEdgeSchema),
})

export const WikiSplitResultSchema = WikiSplitSubmissionSchema.extend({
  drafts: z.array(SplitCardContentSchema.extend({ sourceRefs: z.array(WikiSourceRefSchema) })).min(2),
}).superRefine(({ drafts, edges }, ctx) => {
  for (const [index, edge] of edges.entries()) {
    if (edge.fromDraftIndex >= drafts.length || edge.toDraftIndex >= drafts.length || edge.fromDraftIndex === edge.toDraftIndex) {
      ctx.addIssue({ code: 'custom', path: ['edges', index], message: 'Edge must link two distinct drafts by zero-based index' })
    }
  }
})
export type WikiSplitResult = z.infer<typeof WikiSplitResultSchema>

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
  cardKind: WikiCardKindSchema,
  needsSplit: z.boolean(),
  title: TitleSchema,
  bodyMarkdown: MarkdownBodySchema,
  summary: WikiSummaryTextSchema,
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
  cardKind: WikiCardKindSchema.optional(),
  mergedTitle: TitleSchema,
  mergedBodyMarkdown: WritableMarkdownBodySchema,
  mergedSummary: WikiSummaryTextSchema.optional(),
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

export const WikiTopicRunIdSchema = IdSchema.transform(asBrand<TopicRunId>)
export const WikiTopicSuggestionIdSchema = IdSchema.transform(asBrand<TopicSuggestionId>)
export const WikiTopicSuggestionSchema = z.object({
  id: WikiTopicSuggestionIdSchema,
  revision: IdSchema,
  kind: z.enum(['rename', 'merge', 'move', 'delete', 'guide', 'detach']),
  topicId: WikiTopicIdSchema,
  title: TitleSchema,
  targetId: WikiTopicIdSchema.nullable().optional(),
  targetTitle: TitleSchema.optional(),
  cardId: WikiCardIdSchema.optional(),
  reason: TextSchema,
  impact: TextSchema,
  currentGuide: TextSchema,
  proposedGuide: TextSchema,
})
export type WikiTopicSuggestion = z.infer<typeof WikiTopicSuggestionSchema>
export const WikiTopicDecisionSchema = z.object({ action: z.enum(['accept', 'ignore']), revision: IdSchema })
export type WikiTopicDecision = z.infer<typeof WikiTopicDecisionSchema>
export const WikiTopicRunSchema = z.object({
  id: WikiTopicRunIdSchema.nullable(),
  status: z.enum(['idle', 'running', 'completed', 'partial', 'failed']),
  processed: CountSchema,
  remaining: CountSchema,
  assigned: CountSchema,
  created: CountSchema,
  guides: CountSchema,
  tokens: CountSchema,
  message: z.string(),
  suggestions: z.array(WikiTopicSuggestionSchema),
  assignments: z.array(z.object({
    cardId: WikiCardIdSchema, cardTitle: TitleSchema, topicId: WikiTopicIdSchema, topicTitle: TitleSchema,
  })).optional(),
})
export type WikiTopicRun = z.infer<typeof WikiTopicRunSchema>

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
  'card_split',
  'card_summary_generated',
  'card_edges_synced',
  'card_auto_linked',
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
  sourceId: SourceIdSchema.optional(),
  cardKind: WikiCardKindSchema.optional(),
  topicId: WikiTopicIdSchema.optional(),
  q: TextSchema.trim().optional(),
})
export type ListWikiCardsQuery = z.infer<typeof ListWikiCardsQuerySchema>

export const ListWikiLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  targetId: WikiLogTargetIdSchema.optional(),
})
export type ListWikiLogsQuery = z.infer<typeof ListWikiLogsQuerySchema>

export const WikiEdgeRelationTypeSchema = z.enum(['prerequisite', 'applies', 'contrast', 'supplement'])
export type WikiEdgeRelationType = z.infer<typeof WikiEdgeRelationTypeSchema>

export const WikiEdgeSchema = z.object({
  id: IdSchema.transform(asBrand<WikiEdgeId>),
  fromCardId: WikiCardIdSchema,
  toCardId: WikiCardIdSchema,
  relationType: WikiEdgeRelationTypeSchema,
  reason: z.string(),
  createdAt: z.iso.datetime(),
})
export type WikiEdge = z.infer<typeof WikiEdgeSchema>

export const WikiSearchQuerySchema = z.object({
  cardKind: WikiCardKindSchema.optional(),
  q: TitleSchema,
  topicId: WikiTopicIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
})
export type WikiSearchQuery = z.infer<typeof WikiSearchQuerySchema>

export const WikiSearchMatchedBySchema = z.enum(['keyword', 'vector', 'topic'])
export type WikiSearchMatchedBy = z.infer<typeof WikiSearchMatchedBySchema>

export const WikiSearchHitSchema = z.object({
  card: WikiCardSummarySchema,
  snippet: z.string(),
  matchedBy: z.array(WikiSearchMatchedBySchema),
  scores: z.object({ rrf: z.number(), keyword: z.number().nullable(), vector: z.number().nullable(), topic: z.number().nullable() }),
})
export type WikiSearchHit = z.infer<typeof WikiSearchHitSchema>

export const WikiSearchResultSchema = z.object({
  query: z.string(),
  total: CountSchema,
  hits: z.array(WikiSearchHitSchema),
})
export type WikiSearchResult = z.infer<typeof WikiSearchResultSchema>

export const WikiIndexQuerySchema = z.object({
  cardKind: WikiCardKindSchema.optional(),
  topicId: WikiTopicIdSchema.optional(),
  includeUncategorized: z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] }).or(z.boolean()).default(true),
})
export type WikiIndexQuery = z.infer<typeof WikiIndexQuerySchema>

export const WikiIndexTopicNodeSchema = z.object({
  id: WikiTopicIdSchema,
  title: TitleSchema,
  guideMarkdown: z.string(),
  parentTopicId: WikiTopicIdSchema.nullable(),
  childTopicCount: CountSchema,
  directCardCount: CountSchema,
})
export type WikiIndexTopicNode = z.infer<typeof WikiIndexTopicNodeSchema>

export const WikiIndexCardItemSchema = z.object({
  id: WikiCardIdSchema,
  cardKind: WikiCardKindSchema,
  title: TitleSchema,
  summary: z.string(),
  currentVersionNo: VersionNoSchema,
  questionCount: CountSchema,
  needsSplit: z.boolean(),
})
export type WikiIndexCardItem = z.infer<typeof WikiIndexCardItemSchema>

export const WikiIndexResultSchema = z.object({
  level: z.enum(['root', 'topic']),
  currentTopic: WikiIndexTopicNodeSchema.nullable(),
  childTopics: z.array(WikiIndexTopicNodeSchema),
  cards: z.array(WikiIndexCardItemSchema),
  uncategorizedCardCount: CountSchema,
  totalCardCount: CountSchema,
})
export type WikiIndexResult = z.infer<typeof WikiIndexResultSchema>

export const CheckDuplicateInputSchema = z.object({
  cardKind: WikiCardKindSchema.optional(),
  title: TitleSchema,
  bodyMarkdown: MarkdownBodySchema,
  excludeCardId: WikiCardIdSchema.optional(),
  limit: z.number().int().min(1).max(10).default(3),
})
export type CheckDuplicateInput = z.infer<typeof CheckDuplicateInputSchema>

const SimilaritySchema = z.number().min(0).max(1)

export const DuplicateCandidateSchema = z.object({
  cardId: WikiCardIdSchema,
  cardKind: WikiCardKindSchema,
  title: TitleSchema,
  summary: z.string(),
  similarity: SimilaritySchema,
  titleSimilarity: SimilaritySchema,
  vectorSimilarity: SimilaritySchema.nullable(),
  reason: z.string(),
})
export type DuplicateCandidate = z.infer<typeof DuplicateCandidateSchema>

export const CheckDuplicateResultSchema = z.object({
  recommendation: z.enum(['suggest_merge', 'suggest_create']),
  highestSimilarity: SimilaritySchema,
  threshold: z.number(),
  candidates: z.array(DuplicateCandidateSchema),
})
export type CheckDuplicateResult = z.infer<typeof CheckDuplicateResultSchema>

export const WikiSplitPreviewHeader = 'X-Wiki-Split-Preview'
export const WikiSplitPreviewRevisionSchema = WikiMergePreviewRevisionSchema

export const SplitPreviewInputSchema = z.object({ splitInstruction: TextSchema.optional() })
export type SplitPreviewInput = z.infer<typeof SplitPreviewInputSchema>

export const SplitDraftCardSchema = z.object({
  tempKey: TitleSchema,
  cardKind: WikiCardKindSchema.optional(),
  needsSplit: z.boolean().optional(),
  title: TitleSchema,
  summary: WikiSummaryTextSchema,
  bodyMarkdown: WritableMarkdownBodySchema,
  personalNote: TextSchema.nullable().optional(),
  topicIds: z.array(WikiTopicIdSchema).optional(),
})
export type SplitDraftCard = z.infer<typeof SplitDraftCardSchema>

export const SplitDraftEdgeSchema = z.object({
  fromTempKey: TitleSchema,
  toTempKey: TitleSchema,
  relationType: WikiEdgeRelationTypeSchema,
  reason: TitleSchema,
})
export type SplitDraftEdge = z.infer<typeof SplitDraftEdgeSchema>

const SplitImpactSchema = DeleteCardImpactSchema.pick({ questionCount: true, wrongBookCount: true, attemptCount: true })
const SplitDraftCardsSchema = z.array(SplitDraftCardSchema).min(2).max(4)

export const SplitPreviewResultSchema = z.object({
  sourceCardId: WikiCardIdSchema,
  draftCards: SplitDraftCardsSchema.element.extend({ cardKind: WikiCardKindSchema, needsSplit: z.boolean() }).array().min(2).max(4),
  suggestedEdges: z.array(SplitDraftEdgeSchema),
  clearImpact: SplitImpactSchema,
  isFaux: z.boolean(),
})
export type SplitPreviewResult = z.infer<typeof SplitPreviewResultSchema>

export const ConfirmSplitCardInputSchema = z.object({
  cards: SplitDraftCardsSchema,
  edges: z.array(SplitDraftEdgeSchema).default([]),
  changeSummary: TextSchema.optional(),
})
export type ConfirmSplitCardInput = z.infer<typeof ConfirmSplitCardInputSchema>

export const ConfirmSplitCardResultSchema = z.object({
  deletedSourceCardId: WikiCardIdSchema,
  createdCards: z.array(WikiCardDetailSchema),
  createdEdgeCount: CountSchema,
  clearedImpact: SplitImpactSchema,
})
export type ConfirmSplitCardResult = z.infer<typeof ConfirmSplitCardResultSchema>

const WikiLintCardSchema = z.object({ cardId: WikiCardIdSchema, title: TitleSchema })

export const WikiLintResultSchema = z.object({
  scannedCardCount: CountSchema,
  oversizedCards: z.array(WikiLintCardSchema.extend({ charCount: CountSchema, softLimit: CountSchema })),
  duplicatePairs: z.array(z.object({
    cardAId: WikiCardIdSchema, cardATitle: TitleSchema,
    cardBId: WikiCardIdSchema, cardBTitle: TitleSchema, similarity: SimilaritySchema,
  })),
  orphanCards: z.array(WikiLintCardSchema),
  unsourcedCards: z.array(WikiLintCardSchema),
})
export type WikiLintResult = z.infer<typeof WikiLintResultSchema>

export const WIKI_AGENT_SEARCH_LIMIT = 5
export const KbSearchToolInputSchema = z.object({
  query: TitleSchema,
  limit: z.number().int().positive().default(WIKI_AGENT_SEARCH_LIMIT),
})
export const KbBrowseIndexToolInputSchema = WikiIndexQuerySchema.pick({ topicId: true })
export const KbReadCardToolInputSchema = z.object({ cardId: WikiCardIdSchema })
export const KbSplitCardToolInputSchema = SplitPreviewInputSchema.extend(KbReadCardToolInputSchema.shape)
