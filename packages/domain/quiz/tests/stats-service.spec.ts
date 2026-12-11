import { afterAll, beforeAll, expect, it } from 'vitest'
import { mintAttemptId, mintCardId, mintQuestionId, mintUserId, mintWrongBookId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { cardQuestions, createDatabase, quizAttempts, users, wikiCards, withTenant, wrongBook, type DatabaseHandle } from '@zhizhi/db'
import { QuizStatsService } from '../src/stats-service.ts'

let dbHandle: DatabaseHandle

beforeAll(async () => {
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
})

it('calculates per-card stats, includes zero-activity cards and excludes foreign cards', async () => {
  const owner: TenantContext = { userId: mintUserId(), role: 'user' }
  const other: TenantContext = { userId: mintUserId(), role: 'user' }
  const cardId = mintCardId()
  const emptyCard = mintCardId()
  const foreignCard = mintCardId()
  const questionId = mintQuestionId()
  const variantId = mintQuestionId()
  const wrongId = mintWrongBookId()
  const last = new Date('2026-12-01T09:01:00.000Z')

  await withTenant(dbHandle, owner, async (db) => {
    await db.insert(users).values({ id: owner.userId, email: 'stats-owner@example.invalid', displayName: 'Owner', passwordHash: '-' })
    await db.insert(wikiCards).values([cardId, emptyCard].map(id => ({
      id, userId: owner.userId, title: '知识卡', filePath: id, contentHash: 'hash',
    })))
    const question = {
      userId: owner.userId, cardId, cardVersionNo: 1, toolType: 'mcq', dimension: 'understanding',
      coverageSummary: '考点', questionJson: {},
    }
    await db.insert(cardQuestions).values([
      { ...question, id: questionId }, { ...question, id: variantId, sourceWrongBookId: wrongId },
    ])
    const attempt = { userId: owner.userId, cardId, cardVersionNo: 1, questionId, userAnswerJson: ['A'] }
    await db.insert(quizAttempts).values([
      { ...attempt, id: mintAttemptId(), isCorrect: false, createdAt: new Date('2026-12-01T09:00:00Z') },
      { ...attempt, id: mintAttemptId(), isCorrect: true, createdAt: new Date('2026-12-01T09:00:30Z') },
      { ...attempt, id: mintAttemptId(), isCorrect: true, createdAt: last, questionId: variantId },
    ])
    await db.insert(wrongBook).values({ id: wrongId, userId: owner.userId, cardId, cardVersionNo: 1, questionId })
  })
  await withTenant(dbHandle, other, async (db) => {
    await db.insert(users).values({ id: other.userId, email: 'stats-other@example.invalid', displayName: 'Other', passwordHash: '-' })
    await db.insert(wikiCards).values({ id: foreignCard, userId: other.userId, title: '别人的卡', filePath: foreignCard, contentHash: 'hash' })
  })

  const stats = new QuizStatsService({ dbHandle })
  const practice = {
    cardId, totalQuestions: 2, attemptedCount: 3, correctCount: 2, accuracy: 0.6667, activeWrongCount: 1,
    lastAttemptAt: last.toISOString(),
  }
  const rows = await stats.listCardLearningStates(owner)
  expect(rows).toHaveLength(2)
  expect(rows.find(row => row.cardId === cardId)).toEqual(practice)
  expect(rows.find(row => row.cardId === emptyCard)).toEqual({
    cardId: emptyCard, totalQuestions: 0, attemptedCount: 0, correctCount: 0, accuracy: 0, activeWrongCount: 0, lastAttemptAt: null,
  })
  expect(await stats.listCardLearningStates(owner, [cardId, foreignCard])).toEqual([practice])
  expect(await stats.listCardLearningStates(other, [cardId])).toEqual([])
  expect(await stats.listCardLearningStates(owner, [])).toEqual([])
})
