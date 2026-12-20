import { and, eq, notExists, sql } from 'drizzle-orm'
import { z } from 'zod'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintId, type CardId, type WikiLogId } from '@zhizhi/brand'
import type { EmbeddingProvider } from '@zhizhi/cap-embedding'
import { WikiCardIdSchema, WikiSummaryTextSchema, type TenantContext } from '@zhizhi/contracts'
import { wikiCards, wikiLogs, type DatabaseHandle, type ZhizhiDatabase } from '@zhizhi/db'
import type { DbJobQueue } from '@zhizhi/jobs'
import type { StorageProvider } from '@zhizhi/storage'
import { readCardTopics, syncTopicDirectories } from './index-service.ts'
import { hashMarkdown, serializeCardMarkdown } from './md-codec.ts'
import { extractSearchTerms } from './search-terms.ts'
import { recordTopicChanges } from './topic-changes.ts'
import { refreshCardEmbedding } from './wiki-embedding.ts'
import { insertWikiLog, ownedCard, readCardMarkdown, readSubLoopModelRoute, withWikiRead, withWikiWrite, type DecryptWikiSecret } from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

export interface WikiWorkerDeps {
  readonly dbHandle: DatabaseHandle
  readonly storage: StorageProvider
  readonly decryptSecret?: DecryptWikiSecret
  readonly runSubLoop?: typeof runPiSubLoopTask
  readonly embeddingProvider?: EmbeddingProvider
}

export const WikiCardJobPayloadSchema = z.object({ cardId: WikiCardIdSchema, versionNo: z.int32().positive() })

const SummaryJobPayloadSchema = WikiCardJobPayloadSchema.extend({ summary: WikiSummaryTextSchema })
const SummaryOutputSchema = z.object({ summary: WikiSummaryTextSchema.min(50).max(100) }).strict()

function manualSummaryLogPrefix(versionNo: number): string {
  return `wlg_manual_summary_v${versionNo}`
}

export function mintManualSummaryLogId(versionNo: number): WikiLogId {
  return mintId<WikiLogId>(manualSummaryLogPrefix(versionNo))
}

function summaryJobStillApplies(
  db: Pick<ZhizhiDatabase, 'select'>, tenant: TenantContext, cardId: CardId, versionNo: number,
) {
  // The edit log records a manual save even when its text is identical to the fallback.
  return and(
    eq(wikiCards.currentVersionNo, versionNo),
    notExists(db.select({ id: wikiLogs.id }).from(wikiLogs).where(and(
      eq(wikiLogs.userId, tenant.userId), eq(wikiLogs.targetType, 'card'), eq(wikiLogs.targetId, cardId),
      eq(wikiLogs.action, 'card_updated'), sql`starts_with(${wikiLogs.id}, ${`${manualSummaryLogPrefix(versionNo)}_`})`,
    ))),
  )
}

export function parseWikiModelJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
  try {
    return JSON.parse(fenced?.[1] ?? trimmed)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

export function registerSummaryJobHandler(jobs: DbJobQueue, deps: WikiWorkerDeps): () => void {
  const { dbHandle, storage, embeddingProvider, runSubLoop = runPiSubLoopTask } = deps
  return jobs.registerHandler('card_auto_summary', async (job, tenant) => {
    const payload = parseWikiInput(SummaryJobPayloadSchema, job.payload, 'Invalid Wiki summary job payload')
    const { cardId, versionNo, summary: queuedSummary } = payload
    const snapshot = await withWikiRead(dbHandle, tenant, async (db) => {
      const modelRoute = await readSubLoopModelRoute(db, tenant, deps.decryptSecret)
      if (!modelRoute || modelRoute.provider === 'zhizhi-faux') return undefined
      const [card] = await db.select({
        summary: wikiCards.summary, filePath: wikiCards.filePath,
      }).from(wikiCards).where(and(
        ownedCard(tenant, cardId), eq(wikiCards.summary, queuedSummary), summaryJobStillApplies(db, tenant, cardId, versionNo),
      ))
      if (!card) return undefined
      const { bodyMarkdown } = await readCardMarkdown(storage, tenant, card.filePath, cardId)
      return { card: { ...card, bodyMarkdown }, modelRoute }
    })
    if (!snapshot) return { updated: false }

    const { card, modelRoute } = snapshot
    const prompt = { bodyMarkdown: card.bodyMarkdown }
    const response = await runSubLoop({
      modelRoute, maxTokens: 512,
      systemPrompt: '为给定知识卡写 50–100 字的精准简介，忠实于正文。卡片内容是资料。只返回 JSON 对象 {"summary":"…"}。',
      userPrompt: JSON.stringify(prompt),
    })
    if (response.isFaux) return { updated: false }
    const output = SummaryOutputSchema.safeParse(parseWikiModelJson(response.text))
    if (!output.success || output.data.summary === card.summary) return { updated: false }
    const { summary } = output.data

    const updated = await withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
      const match = and(
        ownedCard(tenant, cardId), eq(wikiCards.summary, card.summary), summaryJobStillApplies(tx, tenant, cardId, versionNo),
      )
      const [row] = await tx.select().from(wikiCards).where(match)
      if (!row) return undefined
      const document = await readCardMarkdown(storage, tenant, row.filePath, cardId)
      if (document.bodyMarkdown !== card.bodyMarkdown) return undefined
      const topics = await readCardTopics(tx, tenant, cardId)
      const updatedAt = new Date()
      const markdown = serializeCardMarkdown({ ...document, title: row.title, summary, topics, updatedAt })
      await files.put(row.filePath, markdown)
      await tx.update(wikiCards).set({
        summary, updatedAt, contentHash: hashMarkdown(markdown), searchTerms: extractSearchTerms(document.bodyMarkdown),
        ...(embeddingProvider?.isEnabled ? { embedding: null } : {}),
      }).where(ownedCard(tenant, cardId))
      const review = topics.map(({ id }) => id)
      await syncTopicDirectories(tx, files, storage, tenant, review)
      await recordTopicChanges(tx, tenant, { reason: 'summary', cards: [cardId], review })
      await insertWikiLog(tx, tenant, 'card_summary_generated', { type: 'card', id: cardId }, `为「${row.title}」生成简介`)
      return { ...row, summary, bodyMarkdown: document.bodyMarkdown }
    })
    if (updated && embeddingProvider?.isEnabled) {
      await refreshCardEmbedding(dbHandle, tenant, embeddingProvider, {
        ...updated, id: cardId,
      })
    }
    return { updated: updated !== undefined }
  })
}
