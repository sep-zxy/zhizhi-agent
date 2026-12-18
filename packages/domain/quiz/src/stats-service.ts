import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { asBrand, type CardId } from '@zhizhi/brand'
import type { CardLearningState, TenantContext } from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, wikiCards, wrongBook, type DatabaseHandle } from '@zhizhi/db'
import { withQuizLock } from './quiz-store.ts'

export class QuizStatsService {
  constructor(private readonly deps: { readonly dbHandle: DatabaseHandle }) {}

  async listCardLearningStates(tenant: TenantContext, cardIds?: readonly CardId[]): Promise<CardLearningState[]> {
    if (cardIds?.length === 0) return []
    return withQuizLock(this.deps.dbHandle, tenant, 'share', async (db) => {
      const cardQuestionsScope = and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, wikiCards.id))
      const attemptsScope = and(eq(quizAttempts.userId, tenant.userId), eq(quizAttempts.cardId, wikiCards.id))
      const activeWrongScope = and(eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, wikiCards.id),
        eq(wrongBook.status, 'active'))
      const rows = await db.select({
        cardId: wikiCards.id,
        totalQuestions: db.$count(cardQuestions, cardQuestionsScope),
        attemptedCount: db.$count(quizAttempts, attemptsScope),
        correctCount: db.$count(quizAttempts, and(attemptsScope, eq(quizAttempts.isCorrect, true))),
        activeWrongCount: db.$count(wrongBook, activeWrongScope),
        lastAttemptAt: sql<Date | null>`(select max(${quizAttempts.createdAt}) from ${quizAttempts} where ${attemptsScope})`
          .mapWith(quizAttempts.createdAt),
      }).from(wikiCards).where(and(
        eq(wikiCards.userId, tenant.userId), cardIds === undefined ? undefined : inArray(wikiCards.id, cardIds),
      )).orderBy(asc(wikiCards.id))

      return rows.map(({ cardId, attemptedCount, correctCount, lastAttemptAt, ...counts }) => ({
        ...counts, cardId: asBrand<CardId>(cardId), attemptedCount, correctCount,
        accuracy: attemptedCount === 0 ? 0 : Number((correctCount / attemptedCount).toFixed(4)),
        lastAttemptAt: lastAttemptAt?.toISOString() ?? null,
      }))
    })
  }
}
