import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { CardId } from '@zhizhi/brand'
import { QuizDimensionSchema, WikiCardIdSchema, type QuizDimension, type TenantContext } from '@zhizhi/contracts'
import { cardQuestions } from '@zhizhi/db'
import type { DbJobQueue } from '@zhizhi/jobs'
import { normalizePlainTextForDiff } from './diff-filter.ts'
import { generateMcq, readQuizRoute } from './quiz-llm.ts'
import {
  insertQuestions, listCoverage, normalizeCoverage, parseQuizData, readAutoQuizOnSave, readCardBody,
  readOwnedCard, readVersionPath, withQuizLock, type QuizDomainDeps, type QuizReader,
} from './quiz-store.ts'

export const AUTO_QUIZ_CARD_CAP = 15
const defaultDimensions = QuizDimensionSchema.options
const CardJob = z.object({ cardId: WikiCardIdSchema })
const AutoJob = CardJob.extend({ versionNo: z.int32().positive().optional() })
const DiffJob = CardJob.extend({ fromVersionNo: z.int32().positive(), toVersionNo: z.int32().positive() })
  .refine(payload => payload.fromVersionNo < payload.toVersionNo)

function skipped(skippedReason: string) {
  return { generated: 0, skippedReason }
}

async function getMissingDimensions(db: QuizReader, tenant: TenantContext, cardId: CardId, versionNo: number): Promise<QuizDimension[]> {
  const rows = await db.select({ dimension: cardQuestions.dimension }).from(cardQuestions).where(and(
    eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId), eq(cardQuestions.cardVersionNo, versionNo),
  ))
  const covered = new Set(rows.map(row => row.dimension))
  return defaultDimensions.filter(dimension => !covered.has(dimension))
}

export function registerAutoQuizJobHandler(jobs: DbJobQueue, deps: QuizDomainDeps): () => void {
  return jobs.registerHandler('card_auto_quiz', async (job, tenant) => {
    const { cardId, versionNo } = parseQuizData(AutoJob, job.payload)
    const snapshot = await withQuizLock(deps.dbHandle, tenant, 'share', async (db) => {
      if (!(await readAutoQuizOnSave(db, tenant))) return skipped('auto_quiz_disabled')
      const card = await readOwnedCard(db, tenant, cardId)
      if (!card) return skipped('card_not_found')
      const version = versionNo ?? card.versionNo
      const missing = await getMissingDimensions(db, tenant, cardId, version)
      if (!missing.length) return skipped('already_covered')
      const filePath = version === card.versionNo ? card.filePath : await readVersionPath(db, tenant, cardId, version)
      if (!filePath) return skipped('version_not_found')
      const modelRoute = await readQuizRoute(db, tenant, deps.decryptSecret)
      const body = await readCardBody(deps.storage, tenant, cardId, filePath)
      return { version, missing, modelRoute, context: { title: card.title, body } }
    })
    if ('skippedReason' in snapshot) return snapshot

    const model = await generateMcq(deps, snapshot.modelRoute, {
      instruction: '按指定维度各生成一道题。认知理解考查核心原理，情境应用考查实际场景中的选择或结果。',
      dimensions: snapshot.missing, count: snapshot.missing.length, context: snapshot.context,
    })
    if (model.status !== 'ready') return skipped(model.status)
    return withQuizLock(deps.dbHandle, tenant, 'no key update', async (tx) => {
      if (!(await readAutoQuizOnSave(tx, tenant))) return skipped('auto_quiz_disabled')
      const card = await readOwnedCard(tx, tenant, cardId)
      if (!card) return skipped('card_not_found')
      const missing = await getMissingDimensions(tx, tenant, cardId, snapshot.version)
      if (!missing.length) return skipped('already_covered')
      const questions = model.questions.filter(question => missing.includes(question.dimension))
      const generated = await insertQuestions(tx, tenant, cardId, snapshot.version, questions)
      return { generated: generated.length }
    })
  })
}

async function diffAlreadyGenerated(
  db: QuizReader, tenant: TenantContext, cardId: CardId, fromVersionNo: number, toVersionNo: number,
): Promise<boolean> {
  const [row] = await db.select({ id: cardQuestions.id }).from(cardQuestions).where(and(
    eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId), eq(cardQuestions.cardVersionNo, toVersionNo),
    sql`${cardQuestions.questionJson} -> 'quizDiff' @> ${JSON.stringify({ cardId, fromVersion: fromVersionNo })}::jsonb`,
  )).limit(1)
  return row !== undefined
}

export function registerDiffQuizJobHandler(jobs: DbJobQueue, deps: QuizDomainDeps): () => void {
  return jobs.registerHandler('card_diff_quiz', async (job, tenant) => {
    const { cardId, fromVersionNo, toVersionNo } = parseQuizData(DiffJob, job.payload)
    const snapshot = await withQuizLock(deps.dbHandle, tenant, 'share', async (db) => {
      if (!(await readAutoQuizOnSave(db, tenant))) return skipped('auto_quiz_disabled')
      const coverage = await listCoverage(db, tenant, cardId)
      if (coverage.length >= AUTO_QUIZ_CARD_CAP) return skipped('auto_cap_reached')
      const card = await readOwnedCard(db, tenant, cardId)
      if (!card) return skipped('card_not_found')
      const fromPath = await readVersionPath(db, tenant, cardId, fromVersionNo)
      const toPath = await readVersionPath(db, tenant, cardId, toVersionNo)
      if (!fromPath || !toPath) return skipped('version_not_found')
      const [fromBody, toBody] = await Promise.all([
        readCardBody(deps.storage, tenant, cardId, fromPath),
        readCardBody(deps.storage, tenant, cardId, toPath),
      ])
      if (normalizePlainTextForDiff(fromBody) === normalizePlainTextForDiff(toBody)) return skipped('formatting_only')
      if (await diffAlreadyGenerated(db, tenant, cardId, fromVersionNo, toVersionNo)) return skipped('already_covered')
      const modelRoute = await readQuizRoute(db, tenant, deps.decryptSecret)
      return { modelRoute, context: { fromBody, toBody, existingCoverage: coverage, remaining: AUTO_QUIZ_CARD_CAP - coverage.length } }
    })
    if ('skippedReason' in snapshot) return snapshot

    const model = await generateMcq(deps, snapshot.modelRoute, {
      instruction: '只为尚未覆盖的新知识点出题，按实际数量生成且不能超过 remaining。修正错字、润色或既有考点已覆盖时返回 {"questions":[]}。',
      context: snapshot.context,
    })
    if (model.status !== 'ready') return skipped(model.status)
    if (!model.questions.length) return skipped('already_covered')
    return withQuizLock(deps.dbHandle, tenant, 'no key update', async (tx) => {
      if (!(await readAutoQuizOnSave(tx, tenant))) return skipped('auto_quiz_disabled')
      if (!(await readOwnedCard(tx, tenant, cardId))) return skipped('card_not_found')
      const coverage = await listCoverage(tx, tenant, cardId)
      const remaining = AUTO_QUIZ_CARD_CAP - coverage.length
      if (remaining <= 0) return skipped('auto_cap_reached')
      if (await diffAlreadyGenerated(tx, tenant, cardId, fromVersionNo, toVersionNo)) return skipped('already_covered')
      const covered = new Set(coverage.map(normalizeCoverage))
      const fresh = model.questions.filter((question) => {
        const key = normalizeCoverage(question.coverageSummary)
        if (covered.has(key)) return false
        covered.add(key)
        return true
      }).slice(0, remaining)
      if (!fresh.length) return skipped('already_covered')
      const generated = await insertQuestions(tx, tenant, cardId, toVersionNo, fresh, null, fromVersionNo)
      return { generated: generated.length }
    })
  })
}
