import { and, asc, count, desc, eq, exists, inArray, ne, or, sql, type SQL } from 'drizzle-orm'
import { asBrand, mintCardVersionId, mintWikiLogId, type CardId, type TopicId } from '@zhizhi/brand'
import {
  SetCardTopicsInputSchema,
  WikiIndexResultSchema,
  WikiSourceRefSchema,
  type DeleteCardImpact,
  type ListWikiCardsQuery,
  type TenantContext,
  type WikiCardDetail,
  type WikiCardSummary,
  type WikiIndexQuery,
  type WikiIndexResult,
  type WikiLogAction,
  type WikiSourceRef,
} from '@zhizhi/contracts'
import {
  cardQuestions, quizAttempts, wikiCards, wikiCardTopics, wikiCardVersions, wikiEdges,
  wikiLogs, wikiTopics, withTenant, wrongBook, type DatabaseHandle, type ZhizhiDatabase,
} from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'

export type WikiTransaction = Parameters<Parameters<ZhizhiDatabase['transaction']>[0]>[0]
type WikiReader = Pick<ZhizhiDatabase, 'select' | '$count'>
export type CardRow = typeof wikiCards.$inferSelect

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

function summaryFields(db: WikiReader, tenant: TenantContext) {
  return {
    id: wikiCards.id,
    title: wikiCards.title,
    currentVersionNo: wikiCards.currentVersionNo,
    masteryLevel: wikiCards.masteryLevel,
    createdAt: wikiCards.createdAt,
    updatedAt: wikiCards.updatedAt,
    topicIdsJson: sql`(${sql`
      SELECT coalesce(jsonb_agg(${wikiCardTopics.topicId} ORDER BY ${wikiCardTopics.sortOrder}, ${wikiCardTopics.topicId}), '[]'::jsonb)
      FROM ${wikiCardTopics}
      WHERE ${wikiCardTopics.userId} = ${tenant.userId} AND ${wikiCardTopics.cardId} = ${wikiCards.id}
    `})`,
    questionCount: db.$count(cardQuestions, and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, wikiCards.id))),
  }
}

type SummaryRow = Pick<CardRow, 'id' | 'title' | 'currentVersionNo' | 'masteryLevel' | 'createdAt' | 'updatedAt'> & {
  topicIdsJson: unknown
  questionCount: number
}

function toSummary(row: SummaryRow): WikiCardSummary {
  const { topicIdsJson, ...summary } = row
  const parsed = SetCardTopicsInputSchema.shape.topicIds.safeParse(topicIdsJson)
  if (!parsed.success) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki card topic references', cause: parsed.error })
  }
  return {
    ...summary,
    id: asBrand<CardId>(row.id),
    topicIds: parsed.data,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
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

export async function readCardList(db: WikiReader, tenant: TenantContext, query: ListWikiCardsQuery): Promise<WikiCardSummary[]> {
  const { q, topicId } = query
  const topicFilter = topicId === undefined ? undefined : exists(db.select({ id: wikiCardTopics.topicId }).from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id), eq(wikiCardTopics.topicId, topicId))))
  const keywordFilter = q ? or(
    sql`strpos(lower(${wikiCards.title}), lower(${q})) > 0`,
    sql`strpos(lower(${wikiCards.bodyMarkdown}), lower(${q})) > 0`,
  ) : undefined
  const rows = await db.select(summaryFields(db, tenant)).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), topicFilter, keywordFilter))
    .orderBy(desc(wikiCards.updatedAt), asc(wikiCards.id))
  return rows.map(toSummary)
}

const WIKI_INDEX_TOP_K = 8

export type WikiIndexLookup = (tenant: TenantContext, input: WikiIndexQuery) => Promise<WikiIndexResult>

export function lookupWikiIndex(dbHandle: DatabaseHandle, tenant: TenantContext, input: WikiIndexQuery): Promise<WikiIndexResult> {
  return withTenant(dbHandle, tenant, db => readWikiIndex(db, tenant, input))
}

export async function readWikiIndex(
  db: WikiReader,
  tenant: TenantContext,
  { query, candidateTopics = [] }: WikiIndexQuery,
  neighbors?: { excludeCardId: CardId; topicIds: readonly TopicId[] },
): Promise<WikiIndexResult> {
  const terms = [...new Set([query, ...query.split(/[\s,，、。；;]+/u).filter(Boolean), ...candidateTopics])]
  const containsTerm = (column: typeof wikiCards.title | typeof wikiCards.bodyMarkdown | typeof wikiTopics.title) =>
    sql`(${sql.join(terms.map(term => sql`strpos(lower(${column}), lower(${term})) > 0`), sql` OR `)})`
  const topicTitleMatch = containsTerm(wikiTopics.title)
  const titleMatch = containsTerm(wikiCards.title)
  const linkedTopics = and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id))
  const ownedTopics = and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.id, wikiCardTopics.topicId))
  const neighborTopics = neighbors?.topicIds ?? []
  const sameTopic = neighborTopics.length > 0 ? inArray(wikiTopics.id, neighborTopics) : undefined
  const topicMatch = exists(db.select({ id: wikiTopics.id }).from(wikiCardTopics)
    .innerJoin(wikiTopics, ownedTopics).where(and(linkedTopics, topicTitleMatch)))
  const topics = await db.select({ id: wikiTopics.id, title: wikiTopics.title }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), or(topicTitleMatch, sameTopic)))
    .orderBy(asc(wikiTopics.title), asc(wikiTopics.id)).limit(WIKI_INDEX_TOP_K)
  const cards = await db.select({
    id: wikiCards.id,
    title: wikiCards.title,
    summary: sql<string>`left(${wikiCards.bodyMarkdown}, 360)`,
    topics: sql`(${sql`
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', ${wikiTopics.id}, 'title', ${wikiTopics.title})
        ORDER BY ${wikiCardTopics.sortOrder}, ${wikiTopics.id}), '[]'::jsonb)
      FROM ${wikiCardTopics}
      JOIN ${wikiTopics} ON ${ownedTopics}
      WHERE ${linkedTopics}
    `})`,
  }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId),
    neighbors && ne(wikiCards.id, neighbors.excludeCardId),
    sameTopic === undefined ? or(titleMatch, topicMatch, containsTerm(wikiCards.bodyMarkdown))
      : exists(db.select({ id: wikiTopics.id }).from(wikiCardTopics)
        .innerJoin(wikiTopics, ownedTopics).where(and(linkedTopics, sameTopic))),
  )).orderBy(
    desc(sql`strpos(lower(${wikiCards.title}), lower(${query})) > 0`),
    desc(titleMatch),
    desc(wikiCards.updatedAt),
    asc(wikiCards.id),
  ).limit(WIKI_INDEX_TOP_K)
  const parsed = WikiIndexResultSchema.safeParse({ topics, cards })
  if (!parsed.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki index result', cause: parsed.error })
  return parsed.data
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
): Promise<void> {
  await tx.insert(wikiLogs).values({
    id: mintWikiLogId(), userId: tenant.userId, action, targetType: target.type, targetId: target.id, summary,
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
