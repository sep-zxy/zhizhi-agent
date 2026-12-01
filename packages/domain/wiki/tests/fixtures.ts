import { and, asc, eq, inArray, or } from 'drizzle-orm'
import { mintAttemptId, mintQuestionId, mintUserId, mintWikiEdgeId, mintWrongBookId, type CardId, type WikiEdgeId } from '@zhizhi/brand'
import { McqQuestionPayloadSchema, type TenantContext } from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, users, wikiEdges, withTenant, wrongBook, type DatabaseHandle } from '@zhizhi/db'

export async function createTenant(dbHandle: DatabaseHandle): Promise<TenantContext> {
  const tenant: TenantContext = { userId: mintUserId(), role: 'user' }
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(users).values({
      id: tenant.userId, email: `${tenant.userId}@test.example`, displayName: 'Wiki Test', passwordHash: 'test-only',
    })
  })
  return tenant
}

export const fixtureQuestionPayload = McqQuestionPayloadSchema.parse({
  kind: 'mcq', stem: '哪一项符合知识卡正文？',
  options: [{ key: 'A', text: '正文内容' }, { key: 'B', text: '无关内容' }],
  correctKeys: ['A'], explanation: '正解来自卡片正文。',
})

export async function seedPractice(dbHandle: DatabaseHandle, tenant: TenantContext, cardId: CardId, versionNo: number) {
  const questions = [mintQuestionId(), mintQuestionId()]
  const activeQuestionId = mintQuestionId()
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(cardQuestions).values([...questions, activeQuestionId].map(id => ({
      id, userId: tenant.userId, cardId, cardVersionNo: versionNo, toolType: 'mcq',
      dimension: 'understanding', coverageSummary: '测试覆盖', questionJson: fixtureQuestionPayload,
    })))
    await db.insert(wrongBook).values([activeQuestionId, ...questions].map((questionId, index) => ({
      id: mintWrongBookId(), userId: tenant.userId, questionId, cardId, cardVersionNo: versionNo,
      status: ['active', 'archived', 'deleted'][index] ?? 'active',
    })))
    await db.insert(quizAttempts).values({
      id: mintAttemptId(), userId: tenant.userId, questionId: activeQuestionId, cardId, cardVersionNo: versionNo,
      userAnswerJson: { answer: 'B' }, isCorrect: false,
    })
  })
}

export async function seedEdge(
  dbHandle: DatabaseHandle, tenant: TenantContext, fromCardId: CardId, toCardId: CardId, relationType = 'contrast',
): Promise<WikiEdgeId> {
  const id = mintWikiEdgeId()
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(wikiEdges).values({ id, userId: tenant.userId, fromCardId, toCardId, relationType, reason: '测试关系' })
  })
  return id
}

export async function readPractice(dbHandle: DatabaseHandle, tenant: TenantContext, cardIds: CardId[]) {
  return withTenant(dbHandle, tenant, async (db) => {
    const questions = await db.select().from(cardQuestions)
      .where(and(eq(cardQuestions.userId, tenant.userId), inArray(cardQuestions.cardId, cardIds))).orderBy(asc(cardQuestions.id))
    const attempts = await db.select().from(quizAttempts)
      .where(and(eq(quizAttempts.userId, tenant.userId), inArray(quizAttempts.cardId, cardIds))).orderBy(asc(quizAttempts.id))
    const wrongEntries = await db.select().from(wrongBook)
      .where(and(eq(wrongBook.userId, tenant.userId), inArray(wrongBook.cardId, cardIds))).orderBy(asc(wrongBook.id))
    return { questions, attempts, wrongEntries }
  })
}

export async function readEdges(dbHandle: DatabaseHandle, tenant: TenantContext, cardIds: CardId[]) {
  return withTenant(dbHandle, tenant, async db => db.select().from(wikiEdges).where(and(
    eq(wikiEdges.userId, tenant.userId), or(inArray(wikiEdges.fromCardId, cardIds), inArray(wikiEdges.toCardId, cardIds)),
  )).orderBy(asc(wikiEdges.id)))
}
