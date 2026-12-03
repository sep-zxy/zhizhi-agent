import { and, eq, notExists, sql } from 'drizzle-orm'
import { z } from 'zod'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintId, type CardId, type WikiLogId } from '@zhizhi/brand'
import type { EmbeddingProvider } from '@zhizhi/cap-embedding'
import { WikiCardIdSchema, WikiSummaryTextSchema, type TenantContext } from '@zhizhi/contracts'
import { users, wikiCards, wikiLogs, withTenant, type DatabaseHandle, type ZhizhiDatabase } from '@zhizhi/db'
import type { DbJobQueue } from '@zhizhi/jobs'
import { refreshCardEmbedding } from './wiki-embedding.ts'
import { insertWikiLog, ownedCard, readSubLoopModelRoute, type WikiTransaction } from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

export interface WikiWorkerDeps {
  readonly dbHandle: DatabaseHandle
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
  const { dbHandle, embeddingProvider, runSubLoop = runPiSubLoopTask } = deps
  return jobs.registerHandler('card_auto_summary', async (job, tenant) => {
    const payload = parseWikiInput(SummaryJobPayloadSchema, job.payload, 'Invalid Wiki summary job payload')
    const { cardId, versionNo, summary: queuedSummary } = payload
    const snapshot = await withTenant(dbHandle, tenant, async (db) => {
      const [card] = await db.select({
        summary: wikiCards.summary, bodyMarkdown: wikiCards.bodyMarkdown,
      }).from(wikiCards).where(and(
        ownedCard(tenant, cardId), eq(wikiCards.summary, queuedSummary), summaryJobStillApplies(db, tenant, cardId, versionNo),
      ))
      if (!card) return undefined
      const modelRoute = await readSubLoopModelRoute(db, tenant)
      return modelRoute && modelRoute.provider !== 'zhizhi-faux' ? { card, modelRoute } : undefined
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

    const updated = await withTenant(dbHandle, tenant, db => db.transaction(async (tx: WikiTransaction) => {
      // Share WikiService's lock so the card update and the manual-summary log are checked together.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
      const [row] = await tx.update(wikiCards).set({ summary, ...(embeddingProvider?.isEnabled ? { embedding: null } : {}) })
        .where(and(
          ownedCard(tenant, cardId), eq(wikiCards.summary, card.summary), eq(wikiCards.bodyMarkdown, card.bodyMarkdown),
          summaryJobStillApplies(tx, tenant, cardId, versionNo),
        )).returning()
      if (!row) return undefined
      await insertWikiLog(tx, tenant, 'card_summary_generated', { type: 'card', id: cardId }, `为「${row.title}」生成简介`)
      return row
    }))
    if (updated && embeddingProvider?.isEnabled) {
      await refreshCardEmbedding(dbHandle, tenant, embeddingProvider, {
        ...updated, id: cardId,
      })
    }
    return { updated: updated !== undefined }
  })
}
