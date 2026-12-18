import { z } from 'zod'
import { asBrand, type CardId, type DraftId, type JobId, type SourceId, type TodoId, type UserId } from '@zhizhi/brand'
import { SourceDispositionSchema, StandardMarkdownFrontmatterSchema } from './standard-markdown.ts'

export const WikiCardDraftItemSchema = z.object({
  draftId: z.string().min(1).transform(asBrand<DraftId>),
  title: z.string().trim().min(1).max(200),
  bodyMarkdown: z.string().trim().min(1),
  candidateTopics: z.array(z.string().min(1)),
  excerptAnchor: z.string().min(1).optional(),
  selectedByDefault: z.boolean(),
  requiresUserSave: z.literal(true),
  savedCardId: z.string().min(1).transform(asBrand<CardId>).optional(),
  actionHint: z.enum(['create_new', 'append_existing']).optional(),
  targetCardId: z.string().min(1).transform(asBrand<CardId>).optional(),
  mergeReason: z.string().max(300).optional(),
})
export type WikiCardDraftItem = z.infer<typeof WikiCardDraftItemSchema>
export const IngestSubAgentOutputSchema = z.object({
  standardMarkdown: z.string().trim().min(1).optional(),
  standardMarkdownSummary: z.string().trim().min(1).optional(),
  drafts: z.array(WikiCardDraftItemSchema.omit({
    draftId: true, selectedByDefault: true, requiresUserSave: true, savedCardId: true,
  })),
})
export type IngestSubAgentOutput = z.infer<typeof IngestSubAgentOutputSchema>

export const SourcesFrontmatterSchema = StandardMarkdownFrontmatterSchema.extend({
  readingGuide: z.string().trim().min(1).optional(),
  wikiCardDrafts: z.array(WikiCardDraftItemSchema).optional(),
})
export type SourcesFrontmatter = z.infer<typeof SourcesFrontmatterSchema>
export const RawSourceIdSchema = z.string().min(1).transform(asBrand<SourceId>)
export const SourceJobIdSchema = z.string().min(1).transform(asBrand<JobId>)
export const SourceTodoIdSchema = z.string().min(1).transform(asBrand<TodoId>)
export const SourceOwnerIdSchema = z.string().min(1).transform(asBrand<UserId>)
export const SourceTitleSchema = z.string().trim().min(1).max(200).refine(value => !value.includes('\0'))
export const MaxSourceUploadBytes = 20 * 1024 * 1024
export const UploadSourceFieldsSchema = z.object({
  titleHint: SourceTitleSchema.optional(),
  disposition: SourceDispositionSchema.default('wiki_card'),
  splitCards: z.stringbool().optional(),
})

export const SourceUpdateSchema = z.strictObject({
  title: SourceTitleSchema.optional(),
  standardMarkdown: z.string().trim().min(1).max(MaxSourceUploadBytes).refine(value => !value.includes('\0')).optional(),
  disposition: SourceDispositionSchema.optional(),
  removeAssetKeys: z.array(z.string().min(1).max(512)).max(2_000).optional(),
}).refine(value => Object.values(value).some(field => field !== undefined), 'No source changes supplied')
export type SourceUpdate = z.input<typeof SourceUpdateSchema>

export const ModelKeySceneSchema = z.enum(['main_loop', 'sub_loop', 'quiz_gen'])
export type ModelKeyScene = z.infer<typeof ModelKeySceneSchema>

export const ApiKeySummarySchema = z.object({
  scene: ModelKeySceneSchema,
  provider: z.string().min(1),
  modelId: z.string().min(1),
  baseUrl: z.url({ protocol: /^https?$/ }).nullable(),
})
export type ApiKeySummary = z.infer<typeof ApiKeySummarySchema>

export const ModelKeyInputSchema = z.strictObject({
  scene: ModelKeySceneSchema,
  provider: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,50}$/),
  modelId: z.string().trim().min(1).max(150).refine(value => !value.includes('\0')),
  baseUrl: z.url({ protocol: /^https?$/ }).max(500).optional(),
  apiKey: z.string().trim().min(1).max(4096),
  testConnection: z.boolean().optional(),
})
export type ModelKeyInput = z.input<typeof ModelKeyInputSchema>

export const BilibiliQrCodeKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const BilibiliQrCodeSchema = z.object({ qrcodeKey: BilibiliQrCodeKeySchema, url: z.url({ protocol: /^https$/ }) })
export type BilibiliQrCode = z.infer<typeof BilibiliQrCodeSchema>
export const BilibiliPollSchema = z.object({
  status: z.enum(['confirmed', 'waiting', 'scanned', 'expired']),
  dedeUserId: z.string().optional(),
})
export type BilibiliPoll = z.infer<typeof BilibiliPollSchema>
export const BilibiliStatusSchema = z.object({ connected: z.boolean(), dedeUserId: z.string().optional() })
export type BilibiliStatus = z.infer<typeof BilibiliStatusSchema>
