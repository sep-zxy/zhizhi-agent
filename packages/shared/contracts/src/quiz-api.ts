import { z } from 'zod'
import { asBrand, type AttemptId, type QuestionId, type WrongBookId } from '@zhizhi/brand'
import { McqOptionSchema, QuizDimensionSchema, WrongBookStatusSchema } from './quiz.ts'
import { WikiCardIdSchema } from './wiki.ts'

const EntityId = z.string().trim().min(1).refine(value => !value.includes('\0'), 'Invalid entity ID')
export const QuizQuestionIdSchema = EntityId.transform(asBrand<QuestionId>)
export const WrongBookIdSchema = EntityId.transform(asBrand<WrongBookId>)
const SelectedKeysSchema = McqOptionSchema.shape.key.array().min(1).max(5)

// Keep JSON bodies numeric and accept unsigned decimal strings in HTTP query parameters.
const QueryInteger = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int())

export const QuizSettingsSchema = z.object({ autoQuizOnSave: z.boolean() })
export const UpdateQuizSettingsInputSchema = QuizSettingsSchema
export const GenerateCardQuizInputSchema = z.object({
  count: z.number().int().min(1).max(5).default(2),
  dimension: QuizDimensionSchema.optional(),
})
export const DrawCardQuizQuerySchema = z.object({
  limit: QueryInteger.refine(value => value >= 1 && value <= 20).default(2),
})
export const SubmitQuizAttemptInputSchema = z.object({
  questionId: QuizQuestionIdSchema,
  selectedKeys: SelectedKeysSchema,
})
export const ListQuizAttemptsQuerySchema = z.object({
  cardId: WikiCardIdSchema.optional(),
  questionId: QuizQuestionIdSchema.optional(),
  limit: QueryInteger.refine(value => value >= 1 && value <= 100).default(20),
  offset: QueryInteger.refine(value => value >= 0).default(0),
})
export const ListWrongBookQuerySchema = z.object({
  status: z.enum(['active', 'archived']).default('active'),
  cardId: WikiCardIdSchema.optional(),
})
export const UpdateWrongBookInputSchema = z.object({ status: z.literal('archived') })
export const QuizStatsQuerySchema = z.object({ cardIds: WikiCardIdSchema.array().optional() })

export const DrawnQuestionSchema = z.object({
  id: QuizQuestionIdSchema,
  cardId: WikiCardIdSchema,
  cardVersionNo: z.number().int().positive(),
  stem: z.string().min(1),
  options: McqOptionSchema.array().min(2).max(5),
  multiple: z.boolean(),
  dimension: QuizDimensionSchema,
  coverageSummary: z.string().min(1),
  isVariant: z.boolean(),
  sourceWrongBookId: WrongBookIdSchema.nullable(),
  createdAt: z.iso.datetime(),
})
export const QuizAttemptSchema = z.object({
  id: EntityId.transform(asBrand<AttemptId>),
  questionId: QuizQuestionIdSchema,
  cardId: WikiCardIdSchema,
  cardVersionNo: z.number().int().positive(),
  selectedKeys: SelectedKeysSchema,
  isCorrect: z.boolean(),
  feedbackText: z.string().nullable(),
  createdAt: z.iso.datetime(),
})
export const WrongBookEntrySchema = z.object({
  id: WrongBookIdSchema,
  questionId: QuizQuestionIdSchema,
  cardId: WikiCardIdSchema,
  cardVersionNo: z.number().int().positive(),
  status: WrongBookStatusSchema,
  wrongCount: z.number().int().nonnegative(),
  consecutiveCorrectCount: z.number().int().nonnegative(),
  lastWrongAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().nullable(),
})
export const WrongBookItemSchema = WrongBookEntrySchema.extend({ question: DrawnQuestionSchema })
export const SubmitQuizAttemptResultSchema = z.object({
  isCorrect: z.boolean(),
  correctKeys: SelectedKeysSchema,
  explanation: z.string().min(1),
  attempt: QuizAttemptSchema,
  wrongBook: WrongBookEntrySchema.nullable(),
})
export const CardLearningStateSchema = z.object({
  cardId: WikiCardIdSchema,
  totalQuestions: z.number().int().nonnegative(),
  attemptedCount: z.number().int().nonnegative(),
  correctCount: z.number().int().nonnegative(),
  accuracy: z.number().min(0).max(1),
  activeWrongCount: z.number().int().nonnegative(),
  lastAttemptAt: z.iso.datetime().nullable(),
})

export type QuizSettings = z.infer<typeof QuizSettingsSchema>
export type UpdateQuizSettingsInput = z.input<typeof UpdateQuizSettingsInputSchema>
export type GenerateCardQuizInput = z.input<typeof GenerateCardQuizInputSchema>
export type DrawCardQuizQuery = z.input<typeof DrawCardQuizQuerySchema>
export type SubmitQuizAttemptInput = z.input<typeof SubmitQuizAttemptInputSchema>
export type ListQuizAttemptsQuery = z.input<typeof ListQuizAttemptsQuerySchema>
export type ListWrongBookQuery = z.input<typeof ListWrongBookQuerySchema>
export type UpdateWrongBookInput = z.input<typeof UpdateWrongBookInputSchema>
export type QuizStatsQuery = z.input<typeof QuizStatsQuerySchema>
export type DrawnQuestion = z.output<typeof DrawnQuestionSchema>
export type QuizAttempt = z.output<typeof QuizAttemptSchema>
export type WrongBookEntry = z.output<typeof WrongBookEntrySchema>
export type WrongBookItem = z.output<typeof WrongBookItemSchema>
export type SubmitQuizAttemptResult = z.output<typeof SubmitQuizAttemptResultSchema>
export type CardLearningState = z.output<typeof CardLearningStateSchema>
