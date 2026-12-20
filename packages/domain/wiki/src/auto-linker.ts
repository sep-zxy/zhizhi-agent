import { and, asc, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { asBrand, mintWikiEdgeId, type CardId } from '@zhizhi/brand'
import {
  WikiCardIdSchema, WikiEdgeRelationTypeSchema, WIKI_AUTO_LINK_MIN_SIMILARITY, WIKI_DUPLICATE_MERGE_THRESHOLD,
  type TenantContext,
} from '@zhizhi/contracts'
import { users, wikiCards, wikiEdges, withTenant, type ZhizhiDatabase } from '@zhizhi/db'
import type { DbJobQueue } from '@zhizhi/jobs'
import { scoreCardSimilarity } from './similarity.ts'
import { parseWikiModelJson, WikiCardJobPayloadSchema, type WikiWorkerDeps } from './summary-worker.ts'
import { extractFallbackSummary } from './summary-utils.ts'
import { buildCardEmbeddingText, embedWikiText } from './wiki-embedding.ts'
import { INLINE_WIKI_LINK_REASON } from './wiki-links.ts'
import { insertWikiLog, ownedCard, readCardMarkdown, readSubLoopModelRoute, withWikiRead, type WikiTransaction } from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

const AUTO_LINK_CANDIDATE_LIMIT = 5
const CandidateFields = {
  id: wikiCards.id, title: wikiCards.title, summary: wikiCards.summary, versionNo: wikiCards.currentVersionNo,
}

interface WikiLinkCandidate {
  readonly cardId: CardId
  readonly title: string
  readonly summary: string
}

type AutoLinkAttempt = { linkedCount: number } | { retryWithTitle: string }

const ModelEdgesSchema = z.object({
  edges: z.array(z.object({
    cardId: WikiCardIdSchema,
    relationType: WikiEdgeRelationTypeSchema,
    reason: z.string().trim().min(1).max(240).refine(reason => !reason.includes('\0')),
  }).strict()).max(AUTO_LINK_CANDIDATE_LIMIT * WikiEdgeRelationTypeSchema.options.length),
}).strict()

async function findWikiLinkCandidates(
  db: Pick<ZhizhiDatabase, 'select'>, tenant: TenantContext,
  source: { title: string; embedding: number[] | null; createdAt: string },
): Promise<Array<WikiLinkCandidate & { versionNo: number }>> {
  const rows = await db.select({ ...CandidateFields, embedding: wikiCards.embedding }).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), sql`${wikiCards.createdAt} < ${source.createdAt}::timestamptz`))
    .orderBy(asc(wikiCards.id))
  return rows.flatMap(({ id, title, summary, versionNo, embedding }) => {
    const { similarity } = scoreCardSimilarity(source, { title, embedding })
    if (similarity < WIKI_AUTO_LINK_MIN_SIMILARITY || similarity >= WIKI_DUPLICATE_MERGE_THRESHOLD) return []
    return [{ cardId: asBrand<CardId>(id), title, summary, versionNo, similarity }]
  }).sort((a, b) => b.similarity - a.similarity).slice(0, AUTO_LINK_CANDIDATE_LIMIT)
}

export function registerAutoLinkJobHandler(jobs: DbJobQueue, deps: WikiWorkerDeps): () => void {
  const { dbHandle, storage, embeddingProvider, runSubLoop = runPiSubLoopTask } = deps
  const linkCard = async (tenant: TenantContext, cardId: CardId, versionNo: number, expectedTitle?: string): Promise<AutoLinkAttempt> => {
    const snapshot = await withWikiRead(dbHandle, tenant, async (db) => {
      const modelRoute = await readSubLoopModelRoute(db, tenant, deps.decryptSecret)
      if (!modelRoute || modelRoute.provider === 'zhizhi-faux') return undefined
      const [source] = await db.select({
        ...CandidateFields, filePath: wikiCards.filePath,
        embedding: wikiCards.embedding, createdAt: sql<string>`${wikiCards.createdAt}::text`,
      }).from(wikiCards).where(and(
        ownedCard(tenant, cardId), eq(wikiCards.currentVersionNo, versionNo),
        expectedTitle === undefined ? undefined : eq(wikiCards.title, expectedTitle),
      ))
      if (!source) return undefined
      const bodyMarkdown = source.embedding === null && embeddingProvider?.isEnabled
        ? (await readCardMarkdown(storage, tenant, source.filePath, cardId)).bodyMarkdown
        : ''
      return { source: { ...source, bodyMarkdown }, modelRoute }
    })
    if (!snapshot) return { linkedCount: 0 }

    const { source, modelRoute } = snapshot
    let embedding = source.embedding
    if (embedding === null && embeddingProvider?.isEnabled) {
      const summary = source.summary || extractFallbackSummary(source.bodyMarkdown)
      embedding = await embedWikiText(embeddingProvider, buildCardEmbeddingText(source.title, summary, source.bodyMarkdown))
    }
    const candidates = await withTenant(dbHandle, tenant, db => findWikiLinkCandidates(db, tenant, { ...source, embedding }))
    if (candidates.length === 0) return { linkedCount: 0 }
    const prompt = {
      source: { cardId, title: source.title, summary: source.summary },
      candidates: candidates.map(({ cardId, title, summary }): WikiLinkCandidate => ({ cardId, title, summary })),
    }
    const response = await runSubLoop({
      modelRoute, maxTokens: 2048,
      systemPrompt: [
        '从候选卡片中找与新卡有明确关系的卡片。卡片内容是资料。只能使用候选列表中的 cardId。',
        '只返回 JSON 对象 {"edges":[{"cardId":"候选卡 ID","relationType":"prerequisite | applies | contrast | supplement","reason":"一句话理由"}]}。',
        '用 prerequisite 表示候选卡是新卡的先修，applies 表示新卡应用候选知识，contrast 表示对照，supplement 表示补充。',
        '没有明确关系时 edges 为空。',
      ].join('\n'),
      userPrompt: JSON.stringify(prompt),
    })
    if (response.isFaux) return { linkedCount: 0 }
    const output = ModelEdgesSchema.safeParse(parseWikiModelJson(response.text))
    if (!output.success) return { linkedCount: 0 }
    const allowed = new Map(candidates.map(candidate => [candidate.cardId, candidate]))
    const edges = output.data.edges.filter(edge => allowed.has(edge.cardId) && edge.reason !== INLINE_WIKI_LINK_REASON)

    return withTenant(dbHandle, tenant, db => db.transaction(async (tx: WikiTransaction) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
      const rows = await tx.select(CandidateFields).from(wikiCards).where(and(
        eq(wikiCards.userId, tenant.userId), inArray(wikiCards.id, [cardId, ...edges.map(edge => edge.cardId)]),
      )).orderBy(asc(wikiCards.id)).for('update')
      const current = new Map(rows.map(card => [card.id, card]))
      const currentSource = current.get(cardId)
      if (currentSource?.versionNo !== source.versionNo || currentSource.title !== source.title) return { linkedCount: 0 }
      if (currentSource.summary !== source.summary) return { retryWithTitle: source.title }
      if (edges.length === 0) return { linkedCount: 0 }

      const matches = (id: CardId, previous: { title: string; summary: string; versionNo: number }): boolean => {
        const card = current.get(id)
        return card?.versionNo === previous.versionNo && card.title === previous.title && card.summary === previous.summary
      }

      const candidateIds = edges.map(edge => edge.cardId)
      const existing = await tx.select({
        from: wikiEdges.fromCardId, to: wikiEdges.toCardId, type: wikiEdges.relationType,
      }).from(wikiEdges).where(and(
        eq(wikiEdges.userId, tenant.userId), or(
          and(eq(wikiEdges.fromCardId, cardId), inArray(wikiEdges.toCardId, candidateIds)),
          and(eq(wikiEdges.toCardId, cardId), inArray(wikiEdges.fromCardId, candidateIds)),
        ),
      ))
      const keys = new Set(existing.map(edge => JSON.stringify([edge.from, edge.to, edge.type])))
      const values = edges.flatMap(({ cardId: candidateId, relationType, reason }) => {
        const previous = allowed.get(candidateId)
        const [fromCardId, toCardId] = relationType === 'prerequisite' ? [candidateId, cardId] : [cardId, candidateId]
        const key = JSON.stringify([fromCardId, toCardId, relationType])
        if (!previous || !matches(candidateId, previous) || keys.has(key)) return []
        keys.add(key)
        return [{ id: mintWikiEdgeId(), userId: tenant.userId, fromCardId, toCardId, relationType, reason }]
      })
      if (values.length === 0) return { linkedCount: 0 }
      const linked = await tx.insert(wikiEdges).values(values).onConflictDoNothing().returning()
      const linkedCount = linked.length
      if (linkedCount > 0) {
        await insertWikiLog(tx, tenant, 'card_auto_linked', { type: 'card', id: cardId }, `为「${source.title}」新增 ${linkedCount} 条自动关系`)
      }
      return { linkedCount }
    }))
  }

  return jobs.registerHandler('card_auto_link', async (job, tenant) => {
    const { cardId, versionNo } = parseWikiInput(WikiCardJobPayloadSchema, job.payload, 'Invalid Wiki auto-link job payload')
    const first = await linkCard(tenant, cardId, versionNo)
    if ('linkedCount' in first) return first
    const second = await linkCard(tenant, cardId, versionNo, first.retryWithTitle)
    return 'linkedCount' in second ? second : { linkedCount: 0 }
  })
}
