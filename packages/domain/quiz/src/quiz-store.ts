import { and, eq, sql } from 'drizzle-orm'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { asBrand, mintQuestionId, type CardId, type QuestionId, type WrongBookId } from '@zhizhi/brand'
import {
  DrawnQuestionSchema, McqQuestionPayloadSchema, QuizAttemptSchema, WrongBookEntrySchema, type ModelKeyScene, type TenantContext,
} from '@zhizhi/contracts'
import {
  cardQuestions, quizAttempts, userMemories, users, wikiCards, wikiCardVersions, withTenant, wrongBook,
  type DatabaseHandle, type ZhizhiDatabase,
} from '@zhizhi/db'
import { parseCardMarkdown } from '@zhizhi/domain-wiki'
import { ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'
import type { ZodType } from 'zod'
import type { GeneratedQuestion } from './quiz-llm.ts'

export interface QuizDomainDeps {
  readonly dbHandle: DatabaseHandle
  readonly storage: StorageProvider
  readonly decryptSecret?: (secret: string, tenant: TenantContext, scene: ModelKeyScene) => string
  readonly runSubLoop?: typeof runPiSubLoopTask
}

export type QuizReader = Pick<ZhizhiDatabase, 'select'>
export type QuizTx = Parameters<Parameters<ZhizhiDatabase['transaction']>[0]>[0]
export type QuestionRow = typeof cardQuestions.$inferSelect
export type WrongBookRow = typeof wrongBook.$inferSelect

export function parseQuizData<T>(schema: ZodType<T>, value: unknown, code: 'VALIDATION_FAILED' | 'SCHEMA_INVALID' = 'VALIDATION_FAILED'): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ZhizhiError({ code, message: 'Invalid quiz data', details: { issues: parsed.error.issues } })
  }
  return parsed.data
}

export function quizNotFound(): ZhizhiError {
  return new ZhizhiError({ code: 'NOT_FOUND', message: 'Quiz item not found' })
}

export function quizChanged(): ZhizhiError {
  return new ZhizhiError({ code: 'CONFLICT', message: 'The knowledge card or practice item changed. Please retry.' })
}

export function withQuizLock<T>(
  dbHandle: DatabaseHandle, tenant: TenantContext, mode: 'share' | 'no key update', fn: (tx: QuizTx) => Promise<T>,
): Promise<T> {
  return withTenant(dbHandle, tenant, db => db.transaction(async (tx) => {
    // Coordinate question writes and Markdown snapshots with edits and merges in the Wiki domain.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for(mode)
    return fn(tx)
  }, { isolationLevel: 'read committed' }))
}

export async function readAutoQuizOnSave(db: QuizReader, tenant: TenantContext): Promise<boolean> {
  const [memory] = await db.select({ enabled: userMemories.autoQuizOnSave }).from(userMemories)
    .where(eq(userMemories.userId, tenant.userId))
  return memory?.enabled ?? true
}

export async function readOwnedCard(db: QuizReader, tenant: TenantContext, cardId: CardId) {
  const [card] = await db.select({
    title: wikiCards.title, filePath: wikiCards.filePath, versionNo: wikiCards.currentVersionNo,
  }).from(wikiCards).where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, cardId)))
  return card
}

export async function readCardBody(storage: StorageProvider, tenant: TenantContext, cardId: CardId, filePath: string) {
  const doc = parseCardMarkdown(await storage.getText(tenant.userId, filePath))
  if (doc.id !== cardId) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Quiz card Markdown does not match its index' })
  }
  return doc.bodyMarkdown
}

export async function readVersionPath(db: QuizReader, tenant: TenantContext, cardId: CardId, versionNo: number) {
  const [version] = await db.select({ filePath: wikiCardVersions.filePath }).from(wikiCardVersions)
    .where(and(eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId), eq(wikiCardVersions.versionNo, versionNo)))
  return version?.filePath
}

export async function readQuestion(db: QuizReader, tenant: TenantContext, questionId: QuestionId): Promise<QuestionRow> {
  const [question] = await db.select().from(cardQuestions)
    .where(and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.id, questionId)))
  if (!question) throw quizNotFound()
  return question
}

export function readMcq(question: QuestionRow) {
  if (question.toolType !== 'mcq') {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Only multiple-choice questions are supported' })
  }
  return parseQuizData(McqQuestionPayloadSchema, question.questionJson, 'SCHEMA_INVALID')
}

export function toDrawnQuestion(row: QuestionRow) {
  const { stem, options, multiple } = readMcq(row)
  return parseQuizData(DrawnQuestionSchema, {
    ...row, stem, options, multiple, isVariant: row.sourceWrongBookId !== null, createdAt: row.createdAt.toISOString(),
  }, 'SCHEMA_INVALID')
}

export function toWrongBook(row: WrongBookRow) {
  return parseQuizData(WrongBookEntrySchema, {
    ...row, lastWrongAt: row.lastWrongAt.toISOString(), archivedAt: row.archivedAt?.toISOString() ?? null,
  }, 'SCHEMA_INVALID')
}

export function toAttempt(row: typeof quizAttempts.$inferSelect) {
  const answer = row.userAnswerJson
  const selectedKeys = Array.isArray(answer) ? answer : (
    typeof answer === 'object' && answer !== null && 'selectedKeys' in answer ? answer.selectedKeys : answer
  )
  return parseQuizData(QuizAttemptSchema, {
    ...row, selectedKeys, createdAt: row.createdAt.toISOString(),
  }, 'SCHEMA_INVALID')
}

export function normalizeCoverage(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase()
}

export async function listCoverage(db: QuizReader, tenant: TenantContext, cardId: CardId): Promise<string[]> {
  const rows = await db.select({ coverageSummary: cardQuestions.coverageSummary }).from(cardQuestions)
    .where(and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId)))
    .orderBy(cardQuestions.createdAt, cardQuestions.id)
  return rows.map(row => row.coverageSummary)
}

export async function insertQuestions(
  tx: QuizTx, tenant: TenantContext, cardId: CardId, versionNo: number, questions: readonly GeneratedQuestion[],
  sourceWrongBookId: WrongBookId | null = null, diffFromVersion?: number,
): Promise<QuestionRow[]> {
  if (!questions.length) return []
  return tx.insert(cardQuestions).values(questions.map(({ coverageSummary, dimension, ...payload }) => ({
    id: mintQuestionId(), userId: tenant.userId, cardId, cardVersionNo: versionNo, sourceWrongBookId,
    toolType: 'mcq', dimension, coverageSummary,
    questionJson: { kind: 'mcq', ...payload, ...(diffFromVersion === undefined ? {} : { quizDiff: { cardId, fromVersion: diffFromVersion } }) },
  }))).returning()
}

export async function findChatCard(db: QuizReader, tenant: TenantContext, topic: string): Promise<CardId> {
  const needle = topic.toLowerCase().trim()
  if (!needle) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Provide a knowledge card ID or a matching topic' })
  const titleMatch = sql`strpos(lower(${wikiCards.title}), ${needle}) > 0`
  const summaryMatch = sql`strpos(lower(${wikiCards.summary}), ${needle}) > 0`
  const [card] = await db.select({ id: wikiCards.id }).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), sql`(${titleMatch} OR ${summaryMatch})`))
    .orderBy(sql`CASE WHEN lower(${wikiCards.title}) = ${needle} THEN 0 WHEN ${titleMatch} THEN 1 ELSE 2 END`, wikiCards.id)
    .limit(1)
  if (!card) throw new ZhizhiError({ code: 'NOT_FOUND', message: 'No matching knowledge card. Provide a card ID.' })
  return asBrand<CardId>(card.id)
}
