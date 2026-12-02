import { and, asc, count, desc, eq, exists, inArray, ne, or, sql, type SQL } from 'drizzle-orm'
import type { ModelRouteSpec } from '@zhizhi/agent-runtime'
import { asBrand, mintCardVersionId, mintWikiLogId, type CardId, type TopicId } from '@zhizhi/brand'
import {
  SetCardTopicsInputSchema,
  WIKI_CARD_SOFT_MAX_CHARS,
  WikiEdgeSchema,
  WikiSourceRefSchema,
  type DeleteCardImpact,
  type ListWikiCardsQuery,
  type TenantContext,
  type WikiCardDetail,
  type WikiCardSummary,
  type WikiEdge,
  type WikiIndexCardItem,
  type WikiLogAction,
  type WikiSourceRef,
} from '@zhizhi/contracts'
import {
  cardQuestions, quizAttempts, userApiKeys, wikiCards, wikiCardTopics, wikiCardVersions, wikiEdges,
  wikiLogs, wikiTopics, wrongBook, type ZhizhiDatabase,
} from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import { extractFallbackSummary } from './summary-utils.ts'

export type WikiTransaction = Parameters<Parameters<ZhizhiDatabase['transaction']>[0]>[0]
export type WikiReader = Pick<ZhizhiDatabase, 'select' | '$count'>
export type CardRow = typeof wikiCards.$inferSelect

export interface WikiCardProfile {
  readonly cardId: CardId
  readonly title: string
  readonly summary: string
  readonly embedding: number[] | null
}

const fallbackBody = sql<string | null>`CASE WHEN ${wikiCards.summary} = '' THEN ${wikiCards.bodyMarkdown} END`

export async function readCardProfiles(db: WikiReader, tenant: TenantContext, excludeCardId?: CardId): Promise<WikiCardProfile[]> {
  const rows = await db.select({ cardId: wikiCards.id, title: wikiCards.title, summary: wikiCards.summary,
    fallbackBody, embedding: wikiCards.embedding }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId), excludeCardId === undefined ? undefined : ne(wikiCards.id, excludeCardId),
  )).orderBy(asc(wikiCards.id))
  return rows.map(({ cardId, title, summary, fallbackBody: body, embedding }) => ({
    cardId: asBrand<CardId>(cardId), title, summary: summary || extractFallbackSummary(body ?? ''), embedding,
  }))
}

export async function readSubLoopModelRoute(db: WikiReader, tenant: TenantContext): Promise<ModelRouteSpec | undefined> {
  const [config] = await db.select().from(userApiKeys)
    .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, 'sub_loop')))
  if (!config) return undefined
  return {
    provider: config.provider, modelId: config.modelId, apiKey: config.encryptedSecret,
    ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
  }
}

export function notFound(entity: 'Card' | 'Card version' | 'Topic'): ZhizhiError {
  return new ZhizhiError({ code: 'NOT_FOUND', message: `${entity} not found` })
}

export function ownedCard(tenant: TenantContext, cardId: CardId): SQL | undefined {
  return and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, cardId))
}

export function ownedTopic(tenant: TenantContext, topicId: TopicId): SQL | undefined {
  return and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.id, topicId))
}

export function incidentEdges(tenant: TenantContext, cardId: CardId): SQL | undefined {
  return and(eq(wikiEdges.userId, tenant.userId), or(eq(wikiEdges.fromCardId, cardId), eq(wikiEdges.toCardId, cardId)))
}

export async function requireCard(db: WikiReader, tenant: TenantContext, cardId: CardId, lock = false): Promise<CardRow> {
  const query = db.select().from(wikiCards).where(ownedCard(tenant, cardId))
  const [card] = await (lock ? query.for('update') : query)
  if (!card) throw notFound('Card')
  return card
}

export async function lockMergeCards(
  tx: WikiTransaction,
  tenant: TenantContext,
  targetCardId: CardId,
  sourceCardId: CardId,
): Promise<{ target: CardRow; source: CardRow }> {
  const cards = await tx.select().from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), inArray(wikiCards.id, [targetCardId, sourceCardId])))
    .orderBy(asc(wikiCards.id)).for('update')
  const target = cards.find(card => card.id === targetCardId)
  const source = cards.find(card => card.id === sourceCardId)
  if (!target || !source) throw notFound('Card')
  return { target, source }
}

const SourceRefsSchema = WikiSourceRefSchema.array()

export function parseSourceRefs(value: unknown): WikiSourceRef[] {
  const parsed = SourceRefsSchema.safeParse(value)
  if (!parsed.success) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki card source references', cause: parsed.error })
  }
  return parsed.data
}

export function cardIndexFields(db: WikiReader, tenant: TenantContext) {
  return {
    id: wikiCards.id,
    title: wikiCards.title,
    summary: wikiCards.summary,
    fallbackBody,
    currentVersionNo: wikiCards.currentVersionNo,
    // PostgreSQL counts code points. The write schema uses JavaScript UTF-16 length.
    needsSplit: sql<boolean>`length(${wikiCards.bodyMarkdown})
      + regexp_count(${wikiCards.bodyMarkdown}, ${'[\u{10000}-\u{10ffff}]'}) > ${WIKI_CARD_SOFT_MAX_CHARS}`,
    questionCount: db.$count(cardQuestions, and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, wikiCards.id))),
  }
}

type IndexCardRow = Omit<WikiIndexCardItem, 'id'> & { id: string; fallbackBody: string | null }

export function toIndexCard({ id, summary, fallbackBody: body, ...row }: IndexCardRow): WikiIndexCardItem {
  return { ...row, id: asBrand<CardId>(id), summary: summary || extractFallbackSummary(body ?? '') }
}

export function summaryFields(db: WikiReader, tenant: TenantContext) {
  return {
    ...cardIndexFields(db, tenant),
    masteryLevel: wikiCards.masteryLevel,
    createdAt: wikiCards.createdAt,
    updatedAt: wikiCards.updatedAt,
    topicIdsJson: sql`(${sql`
      SELECT coalesce(jsonb_agg(${wikiCardTopics.topicId} ORDER BY ${wikiCardTopics.sortOrder}, ${wikiCardTopics.topicId}), '[]'::jsonb)
      FROM ${wikiCardTopics}
      WHERE ${wikiCardTopics.userId} = ${tenant.userId} AND ${wikiCardTopics.cardId} = ${wikiCards.id}
    `})`,
  }
}

type SummaryRow = IndexCardRow & Pick<CardRow, 'masteryLevel' | 'createdAt' | 'updatedAt'> & {
  topicIdsJson: unknown
}

export function toSummary(row: SummaryRow): WikiCardSummary {
  const { topicIdsJson, masteryLevel, createdAt, updatedAt, ...indexCard } = row
  const parsed = SetCardTopicsInputSchema.shape.topicIds.safeParse(topicIdsJson)
  if (!parsed.success) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki card topic references', cause: parsed.error })
  }
  return {
    ...toIndexCard(indexCard),
    masteryLevel,
    topicIds: parsed.data,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  }
}

export async function readCardDetail(db: WikiReader, tenant: TenantContext, cardId: CardId): Promise<WikiCardDetail> {
  const [row] = await db.select({
    ...summaryFields(db, tenant),
    bodyMarkdown: wikiCards.bodyMarkdown,
    personalNote: wikiCards.personalNote,
    sourceRefsJson: wikiCards.sourceRefsJson,
    wrongBookCount: db.$count(wrongBook, and(
      eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, wikiCards.id), ne(wrongBook.status, 'deleted'),
    )),
  }).from(wikiCards).where(ownedCard(tenant, cardId))
  if (!row) throw notFound('Card')
  const { bodyMarkdown, personalNote, sourceRefsJson, wrongBookCount, ...summary } = row
  return { ...toSummary(summary), bodyMarkdown, personalNote, sourceRefs: parseSourceRefs(sourceRefsJson), wrongBookCount }
}

export async function readCardEdges(db: WikiReader, tenant: TenantContext, cardId: CardId): Promise<WikiEdge[]> {
  const [card] = await db.select({ id: wikiCards.id }).from(wikiCards).where(ownedCard(tenant, cardId))
  if (!card) throw notFound('Card')
  const ownedPeer = exists(db.select({ id: wikiCards.id }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId),
    eq(wikiCards.id, sql`CASE WHEN ${wikiEdges.fromCardId} = ${cardId} THEN ${wikiEdges.toCardId} ELSE ${wikiEdges.fromCardId} END`),
  )))
  const edges = await db.select().from(wikiEdges).where(and(incidentEdges(tenant, cardId), ownedPeer))
    .orderBy(asc(wikiEdges.createdAt), asc(wikiEdges.id))
  return edges.map((edge) => {
    const parsed = WikiEdgeSchema.safeParse({ ...edge, createdAt: edge.createdAt.toISOString() })
    if (!parsed.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki edge', cause: parsed.error })
    return parsed.data
  })
}

export function cardTopicFilter(db: WikiReader, tenant: TenantContext, topicId: TopicId): SQL {
  return exists(db.select({ id: wikiCardTopics.topicId }).from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id), eq(wikiCardTopics.topicId, topicId))))
}

export async function readCardList(db: WikiReader, tenant: TenantContext, query: ListWikiCardsQuery): Promise<WikiCardSummary[]> {
  const { q, topicId } = query
  const topicFilter = topicId === undefined ? undefined : cardTopicFilter(db, tenant, topicId)
  const keywordFilter = q ? or(
    sql`strpos(lower(${wikiCards.title}), lower(${q})) > 0`,
    sql`strpos(lower(${wikiCards.bodyMarkdown}), lower(${q})) > 0`,
  ) : undefined
  const rows = await db.select(summaryFields(db, tenant)).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), topicFilter, keywordFilter))
    .orderBy(desc(wikiCards.updatedAt), asc(wikiCards.id))
  return rows.map(toSummary)
}

export async function readDeleteImpact(db: WikiReader, tenant: TenantContext, cardId: CardId): Promise<DeleteCardImpact> {
  const [row] = await db.select({
    questionCount: db.$count(cardQuestions, and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId))),
    wrongBookCount: db.$count(wrongBook, and(eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, cardId),
      ne(wrongBook.status, 'deleted'))),
    attemptCount: db.$count(quizAttempts, and(eq(quizAttempts.userId, tenant.userId), eq(quizAttempts.cardId, cardId))),
    topicCount: db.$count(wikiCardTopics, and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, cardId))),
    edgeCount: db.$count(wikiEdges, incidentEdges(tenant, cardId)),
  }).from(wikiCards).where(ownedCard(tenant, cardId))
  if (!row) throw notFound('Card')
  return row
}

export async function assertTopicsOwned(tx: WikiTransaction, tenant: TenantContext, topicIds: TopicId[]): Promise<void> {
  if (topicIds.length === 0) return
  const [owned] = await tx.select({ total: count() }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), inArray(wikiTopics.id, topicIds)))
  if (owned?.total !== topicIds.length) throw notFound('Topic')
}

export async function replaceCardTopics(
  tx: WikiTransaction, tenant: TenantContext, cardId: CardId, requestedIds: readonly TopicId[],
): Promise<void> {
  const topicIds = [...new Set(requestedIds)]
  await assertTopicsOwned(tx, tenant, topicIds)
  await tx.delete(wikiCardTopics).where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, cardId)))
  if (topicIds.length > 0) {
    await tx.insert(wikiCardTopics).values(topicIds.map((topicId, sortOrder) => ({ userId: tenant.userId, cardId, topicId, sortOrder })))
  }
}

export async function insertWikiLog(
  tx: WikiTransaction,
  tenant: TenantContext,
  action: WikiLogAction,
  target: { type: 'card'; id: CardId } | { type: 'topic'; id: TopicId },
  summary: string,
  id = mintWikiLogId(),
): Promise<void> {
  await tx.insert(wikiLogs).values({
    id, userId: tenant.userId, action, targetType: target.type, targetId: target.id, summary,
  })
}

export async function insertCardVersion(
  tx: WikiTransaction,
  tenant: TenantContext,
  cardId: CardId,
  card: Pick<CardRow, 'currentVersionNo' | 'title' | 'bodyMarkdown'>,
  changeSummary: string | undefined,
): Promise<void> {
  await tx.insert(wikiCardVersions).values({
    id: mintCardVersionId(), userId: tenant.userId, cardId, versionNo: card.currentVersionNo,
    title: card.title, bodyMarkdown: card.bodyMarkdown, changeSummary: changeSummary ?? null,
  })
}
