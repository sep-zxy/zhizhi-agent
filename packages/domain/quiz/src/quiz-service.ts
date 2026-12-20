import { and, asc, desc, eq, isNull, max, or, sql } from 'drizzle-orm'
import { mintAttemptId, mintWrongBookId, type CardId } from '@zhizhi/brand'
import {
  DrawCardQuizQuerySchema, GenerateCardQuizInputSchema, ListQuizAttemptsQuerySchema, SubmitQuizAttemptInputSchema,
  UpdateQuizSettingsInputSchema, type DrawCardQuizQuery, type DrawnQuestion, type GenerateCardQuizInput,
  type ListQuizAttemptsQuery, type QuizDimension, type SubmitQuizAttemptInput, type TenantContext, type UpdateQuizSettingsInput,
} from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, userMemories, withTenant, wrongBook } from '@zhizhi/db'
import { generateMcq, readQuizRoute, requireModelQuestions } from './quiz-llm.ts'
import {
  findChatCard, insertQuestions, listCoverage, normalizeCoverage, parseQuizData, quizChanged, quizNotFound, readAutoQuizOnSave,
  readCardBody, readMcq, readOwnedCard, readQuestion, toAttempt, toDrawnQuestion, toWrongBook, withQuizLock,
  type QuestionRow, type QuizDomainDeps, type QuizTx,
} from './quiz-store.ts'

export class QuizService {
  constructor(private readonly deps: QuizDomainDeps) {}

  async getSettings(tenant: TenantContext) {
    const autoQuizOnSave = await withTenant(this.deps.dbHandle, tenant, db => readAutoQuizOnSave(db, tenant))
    return { autoQuizOnSave }
  }

  async updateSettings(tenant: TenantContext, input: UpdateQuizSettingsInput) {
    const settings = parseQuizData(UpdateQuizSettingsInputSchema, input)
    await withQuizLock(this.deps.dbHandle, tenant, 'no key update', async (tx) => {
      await tx.insert(userMemories).values({ userId: tenant.userId, ...settings }).onConflictDoUpdate({
        target: userMemories.userId,
        set: { ...settings, updatedAt: new Date() },
        setWhere: eq(userMemories.userId, tenant.userId),
      })
    })
    return settings
  }

  async listQuestionsForCard(tenant: TenantContext, cardId: CardId) {
    return withQuizLock(this.deps.dbHandle, tenant, 'share', async (db) => {
      if (!(await readOwnedCard(db, tenant, cardId))) throw quizNotFound()
      const rows = await db.select().from(cardQuestions).where(and(
        eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId), eq(cardQuestions.toolType, 'mcq'),
      )).orderBy(asc(cardQuestions.createdAt), asc(cardQuestions.id))
      return rows.map(toDrawnQuestion)
    })
  }

  async generateQuestionsForCard(tenant: TenantContext, cardId: CardId, input: GenerateCardQuizInput) {
    const { count, dimension } = parseQuizData(GenerateCardQuizInputSchema, input)
    const snapshot = await withQuizLock(this.deps.dbHandle, tenant, 'share', async (db) => {
      const card = await readOwnedCard(db, tenant, cardId)
      if (!card) throw quizNotFound()
      const modelRoute = await readQuizRoute(db, tenant, this.deps.decryptSecret)
      const body = await readCardBody(this.deps.storage, tenant, cardId, card.filePath)
      const existingCoverage = await listCoverage(db, tenant, cardId)
      return { card, body, existingCoverage, modelRoute }
    })

    const generated = requireModelQuestions(await generateMcq(this.deps, snapshot.modelRoute, {
      instruction: '生成指定数量的新题。避开现有考点摘要，寻找未覆盖的细节或更深入的应用场景。',
      count,
      ...(dimension === undefined ? {} : { dimensions: [dimension] }),
      context: { title: snapshot.card.title, body: snapshot.body, existingCoverage: snapshot.existingCoverage },
      avoidCoverage: snapshot.existingCoverage,
    }))
    return withQuizLock(this.deps.dbHandle, tenant, 'no key update', async (tx) => {
      const card = await readOwnedCard(tx, tenant, cardId)
      if (!card || card.versionNo !== snapshot.card.versionNo) throw quizChanged()
      const existing = new Set((await listCoverage(tx, tenant, cardId)).map(normalizeCoverage))
      if (generated.some(question => existing.has(normalizeCoverage(question.coverageSummary)))) throw quizChanged()
      return (await insertQuestions(tx, tenant, cardId, card.versionNo, generated)).map(toDrawnQuestion)
    })
  }

  async generateForChat(tenant: TenantContext, input: {
    cardId?: CardId
    topic?: string
    dimension?: QuizDimension
  }): Promise<DrawnQuestion> {
    const cardId = input.cardId ?? await withTenant(this.deps.dbHandle, tenant, db => findChatCard(db, tenant, input.topic ?? ''))
    const [question] = await this.generateQuestionsForCard(tenant, cardId, {
      count: 1,
      ...(input.dimension === undefined ? {} : { dimension: input.dimension }),
    })
    if (!question) throw quizNotFound()
    return question
  }

  async drawQuestionsForCard(tenant: TenantContext, cardId: CardId, input: DrawCardQuizQuery) {
    const { limit } = parseQuizData(DrawCardQuizQuerySchema, input)
    return withQuizLock(this.deps.dbHandle, tenant, 'share', async (db) => {
      if (!(await readOwnedCard(db, tenant, cardId))) throw quizNotFound()
      const latest = db.select({ questionId: quizAttempts.questionId, lastAt: max(quizAttempts.createdAt).as('last_at') })
        .from(quizAttempts)
        .where(and(eq(quizAttempts.userId, tenant.userId), eq(quizAttempts.cardId, cardId)))
        .groupBy(quizAttempts.questionId).as('quiz_latest_attempt')
      const rows = await db.select({ question: cardQuestions }).from(cardQuestions)
        .leftJoin(latest, eq(latest.questionId, cardQuestions.id))
        .leftJoin(wrongBook, and(
          eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, cardId), eq(wrongBook.status, 'active'),
          or(eq(wrongBook.id, cardQuestions.sourceWrongBookId),
            and(isNull(cardQuestions.sourceWrongBookId), eq(wrongBook.questionId, cardQuestions.id))),
        ))
        .where(and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId), eq(cardQuestions.toolType, 'mcq')))
        .orderBy(
          sql`CASE WHEN ${latest.lastAt} IS NULL THEN 0 WHEN ${wrongBook.id} IS NOT NULL THEN 1 ELSE 2 END`,
          sql`CASE WHEN ${latest.lastAt} IS NULL THEN ${cardQuestions.createdAt} END ASC`,
          sql`CASE WHEN ${latest.lastAt} IS NOT NULL THEN ${wrongBook.lastWrongAt} END DESC`,
          sql`CASE WHEN ${wrongBook.id} IS NULL THEN ${latest.lastAt} END ASC`,
          asc(cardQuestions.id),
        ).limit(limit)
      return rows.map(row => toDrawnQuestion(row.question))
    })
  }

  async submitAttempt(tenant: TenantContext, input: SubmitQuizAttemptInput) {
    const { questionId, selectedKeys } = parseQuizData(SubmitQuizAttemptInputSchema, input)
    return withQuizLock(this.deps.dbHandle, tenant, 'no key update', async (tx) => {
      const question = await readQuestion(tx, tenant, questionId)
      const { correctKeys, explanation } = readMcq(question)
      const uniqueCorrect = new Set(correctKeys)
      const selected = new Set(selectedKeys)
      const isCorrect = selected.size === uniqueCorrect.size && [...selected].every(key => uniqueCorrect.has(key))
      const [attempt] = await tx.insert(quizAttempts).values({
        id: mintAttemptId(), userId: tenant.userId, cardId: question.cardId, questionId,
        cardVersionNo: question.cardVersionNo, userAnswerJson: [...selected], isCorrect, feedbackText: explanation,
      }).returning()
      if (!attempt) throw quizChanged()
      const entry = await updateWrongBookForAttempt(tx, tenant, question, isCorrect)
      return {
        isCorrect, correctKeys: [...uniqueCorrect], explanation, attempt: toAttempt(attempt),
        wrongBook: entry ? toWrongBook(entry) : null,
      }
    })
  }

  async listAttempts(tenant: TenantContext, input: ListQuizAttemptsQuery) {
    const { cardId, questionId, limit, offset } = parseQuizData(ListQuizAttemptsQuerySchema, input)
    return withTenant(this.deps.dbHandle, tenant, async (db) => {
      const rows = await db.select().from(quizAttempts).where(and(
        eq(quizAttempts.userId, tenant.userId),
        cardId === undefined ? undefined : eq(quizAttempts.cardId, cardId),
        questionId === undefined ? undefined : eq(quizAttempts.questionId, questionId),
      )).orderBy(desc(quizAttempts.createdAt), desc(quizAttempts.id)).limit(limit).offset(offset)
      return rows.map(toAttempt)
    })
  }
}

async function updateWrongBookForAttempt(tx: QuizTx, tenant: TenantContext, question: QuestionRow, isCorrect: boolean) {
  const { sourceWrongBookId, id: questionId, cardId, cardVersionNo } = question
  const [entry] = await tx.select().from(wrongBook).where(and(
    eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, cardId),
    sourceWrongBookId === null ? eq(wrongBook.questionId, questionId) : eq(wrongBook.id, sourceWrongBookId),
  ))
  if (sourceWrongBookId !== null && entry?.status === 'deleted') return null
  if (!entry) {
    if (isCorrect || sourceWrongBookId !== null) return null
    const [created] = await tx.insert(wrongBook).values({
      id: mintWrongBookId(), userId: tenant.userId, cardId, cardVersionNo, questionId,
    }).returning()
    return created
  }

  if (isCorrect && entry.status !== 'active') return entry
  const now = new Date()
  const nextStreak = entry.consecutiveCorrectCount + 1
  const update = isCorrect ? {
    consecutiveCorrectCount: nextStreak,
    ...(nextStreak >= 2 ? { status: 'archived', archivedAt: now } : {}),
  } : {
    status: 'active', consecutiveCorrectCount: 0, wrongCount: entry.wrongCount + 1, lastWrongAt: now, archivedAt: null,
  }
  const [updated] = await tx.update(wrongBook).set(update).where(and(
    eq(wrongBook.userId, tenant.userId), eq(wrongBook.id, entry.id),
  )).returning()
  return updated
}
