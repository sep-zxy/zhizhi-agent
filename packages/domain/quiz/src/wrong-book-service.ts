import { and, desc, eq, ne } from 'drizzle-orm'
import { asBrand, type CardId, type QuestionId, type WrongBookId } from '@zhizhi/brand'
import { ListWrongBookQuerySchema, type ListWrongBookQuery, type TenantContext } from '@zhizhi/contracts'
import { cardQuestions, wrongBook } from '@zhizhi/db'
import { generateMcq, readQuizRoute, requireModelQuestions } from './quiz-llm.ts'
import {
  insertQuestions, listCoverage, parseQuizData, quizChanged, quizNotFound, readCardBody, readMcq, readOwnedCard,
  readQuestion, toDrawnQuestion, toWrongBook, withQuizLock, type QuizDomainDeps, type QuizReader,
} from './quiz-store.ts'

async function readWrongEntry(db: QuizReader, tenant: TenantContext, id: WrongBookId) {
  const [entry] = await db.select().from(wrongBook).where(and(
    eq(wrongBook.userId, tenant.userId), eq(wrongBook.id, id), ne(wrongBook.status, 'deleted'),
  ))
  if (!entry) throw quizNotFound()
  return entry
}

export class WrongBookService {
  constructor(private readonly deps: QuizDomainDeps) {}

  async list(tenant: TenantContext, input: ListWrongBookQuery) {
    const { status, cardId } = parseQuizData(ListWrongBookQuerySchema, input)
    return withQuizLock(this.deps.dbHandle, tenant, 'share', async (db) => {
      const rows = await db.select({ entry: wrongBook, question: cardQuestions }).from(wrongBook).innerJoin(cardQuestions, and(
        eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.id, wrongBook.questionId), eq(cardQuestions.cardId, wrongBook.cardId),
        eq(cardQuestions.toolType, 'mcq'),
      )).where(and(
        eq(wrongBook.userId, tenant.userId), eq(wrongBook.status, status),
        cardId === undefined ? undefined : eq(wrongBook.cardId, cardId),
      )).orderBy(desc(wrongBook.lastWrongAt), desc(wrongBook.id))
      return rows.map(({ entry, question }) => ({ ...toWrongBook(entry), question: toDrawnQuestion(question) }))
    })
  }

  async generateVariantForWrongBook(tenant: TenantContext, id: WrongBookId) {
    const snapshot = await withQuizLock(this.deps.dbHandle, tenant, 'share', async (db) => {
      const entry = await readWrongEntry(db, tenant, id)
      const cardId = asBrand<CardId>(entry.cardId)
      const source = await readQuestion(db, tenant, asBrand<QuestionId>(entry.questionId))
      if (source.cardId !== cardId) throw quizNotFound()
      const card = await readOwnedCard(db, tenant, cardId)
      if (!card) throw quizNotFound()
      const modelRoute = await readQuizRoute(db, tenant, this.deps.decryptSecret)
      const body = await readCardBody(this.deps.storage, tenant, cardId, card.filePath)
      const existingCoverage = await listCoverage(db, tenant, cardId)
      return { entry, cardId, card, modelRoute, body, existingCoverage, source, original: readMcq(source) }
    })
    const generated = requireModelQuestions(await generateMcq(this.deps, snapshot.modelRoute, {
      count: 1,
      instruction: '围绕原题考点与易错区生成一道变式题。使用全新的场景、题干和选项，并以知识卡为依据。',
      context: {
        originalQuestion: snapshot.original, originalCoverage: snapshot.source.coverageSummary,
        title: snapshot.card.title, body: snapshot.body, existingCoverage: snapshot.existingCoverage,
      },
    }))
    return withQuizLock(this.deps.dbHandle, tenant, 'no key update', async (tx) => {
      const entry = await readWrongEntry(tx, tenant, id)
      if (entry.cardId !== snapshot.cardId || entry.questionId !== snapshot.entry.questionId) throw quizChanged()
      const source = await readQuestion(tx, tenant, asBrand<QuestionId>(entry.questionId))
      const card = await readOwnedCard(tx, tenant, snapshot.cardId)
      if (source.cardId !== snapshot.cardId || !card || card.versionNo !== snapshot.card.versionNo) throw quizChanged()
      const [question] = await insertQuestions(tx, tenant, snapshot.cardId, card.versionNo, generated, id)
      if (!question) throw quizChanged()
      return toDrawnQuestion(question)
    })
  }

  archive(tenant: TenantContext, id: WrongBookId) {
    return this.setStatus(tenant, id, 'archived')
  }

  remove(tenant: TenantContext, id: WrongBookId) {
    return this.setStatus(tenant, id, 'deleted')
  }

  private async setStatus(tenant: TenantContext, id: WrongBookId, status: 'archived' | 'deleted') {
    return withQuizLock(this.deps.dbHandle, tenant, 'no key update', async (tx) => {
      const entry = await readWrongEntry(tx, tenant, id)
      const [updated] = await tx.update(wrongBook).set({
        status, archivedAt: status === 'archived' ? entry.archivedAt ?? new Date() : entry.archivedAt,
      }).where(and(eq(wrongBook.userId, tenant.userId), eq(wrongBook.id, id))).returning()
      if (!updated) throw quizNotFound()
      return toWrongBook(updated)
    })
  }
}
