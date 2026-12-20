import { and, asc, count, desc, eq, exists, inArray, ne, or, sql, type SQL } from 'drizzle-orm'
import type { ModelRouteSpec } from '@zhizhi/agent-runtime'
import { asBrand, mintCardVersionId, mintWikiLogId, type CardId, type TopicId } from '@zhizhi/brand'
import {
  SetCardTopicsInputSchema,
  WikiLookupResultSchema,
  WIKI_CARD_SOFT_MAX_CHARS,
  WikiCardRelationsViewSchema,
  WikiEdgeRelationTypeSchema,
  WikiEdgeSchema,
  WikiSourceRefSchema,
  type DeleteCardImpact,
  type ListWikiCardsQuery,
  type TenantContext,
  type WikiCardDetail,
  type WikiCardKind,
  type WikiCardRelationsView,
  type WikiCardSummary,
  type WikiLookupQuery,
  type WikiLookupResult,
  type WikiEdge,
  type WikiIndexCardItem,
  type WikiLogAction,
  type WikiSourceRef,
} from '@zhizhi/contracts'
import {
  cardQuestions, quizAttempts, userApiKeys, users, wikiCards, wikiCardTopics, wikiCardVersions, wikiEdges,
  wikiLogs, wikiTopicDecisions, wikiTopics, withTenant, wrongBook, type DatabaseHandle, type ZhizhiDatabase,
} from '@zhizhi/db'
import { isZhizhiError, ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'
import { cardKeywordQuery } from './keyword-query.ts'
import { parseCardMarkdown, WIKI_MARKDOWN_CONTENT_TYPE } from './md-codec.ts'
import { extractSearchTerms } from './search-terms.ts'
import { topicScope } from './topic-changes.ts'
import { parseTopicMarkdown } from './topic-md.ts'

export type WikiTransaction = Parameters<Parameters<ZhizhiDatabase['transaction']>[0]>[0]
export type WikiReader = Pick<ZhizhiDatabase, 'select' | '$count'>
export type CardRow = typeof wikiCards.$inferSelect

export interface WikiFileWrites {
  put(key: string, text: string): Promise<void>
  move(from: string, to: string): Promise<void>
  deleteAfterCommit(key: string): void
  deletePrefixAfterCommit(prefix: string): void
}

async function withWikiLock<T>(
  dbHandle: DatabaseHandle, tenant: TenantContext, strength: 'share' | 'no key update', fn: (tx: WikiTransaction) => Promise<T>,
): Promise<T> {
  return withTenant(dbHandle, tenant, db => db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for(strength)
    return fn(tx)
  }, { isolationLevel: 'read committed' }))
}

export function withWikiRead<T>(
  dbHandle: DatabaseHandle, tenant: TenantContext, fn: (tx: WikiTransaction) => Promise<T>,
): Promise<T> {
  return withWikiLock(dbHandle, tenant, 'share', fn)
}

export async function withWikiWrite<T>(
  dbHandle: DatabaseHandle,
  storage: StorageProvider,
  tenant: TenantContext,
  fn: (tx: WikiTransaction, files: WikiFileWrites) => Promise<T>,
  onCommit?: (result: T) => void,
): Promise<T> {
  const { userId } = tenant
  const undo = new Map<string, Uint8Array | undefined>()
  const cleanup: (() => Promise<void>)[] = []

  async function remember(key: string): Promise<void> {
    if (undo.has(key)) return
    try {
      undo.set(key, await storage.get(userId, key))
    } catch (error) {
      if (!isZhizhiError(error) || error.code !== 'NOT_FOUND') throw error
      undo.set(key, undefined)
    }
  }

  const files: WikiFileWrites = {
    async put(key, text) {
      await remember(key)
      await storage.putAtKey(userId, key, Buffer.from(text, 'utf8'), WIKI_MARKDOWN_CONTENT_TYPE)
    },
    async move(from, to) {
      if (from === to) return
      await remember(from)
      await remember(to)
      await storage.moveKey(userId, from, to, WIKI_MARKDOWN_CONTENT_TYPE)
    },
    deleteAfterCommit(key) {
      cleanup.push(() => storage.delete(userId, key))
    },
    deletePrefixAfterCommit(prefix) {
      cleanup.push(() => storage.deletePrefix(userId, prefix))
    },
  }

  let awaitingCommit = false
  const result = await withWikiLock(dbHandle, tenant, 'no key update', async (tx) => {
    try {
      const value = await fn(tx, files)
      // Check deferred constraints while the tenant lock still protects file recovery.
      await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`)
      awaitingCommit = true
      return value
    } catch (error) {
      const failures: unknown[] = []
      for (const [key, previous] of [...undo].reverse()) {
        try {
          if (previous === undefined) await storage.delete(userId, key)
          else await storage.putAtKey(userId, key, previous, WIKI_MARKDOWN_CONTENT_TYPE)
        } catch (cause) {
          failures.push(new Error(`Failed to restore Wiki Markdown file: ${key}`, { cause }))
        }
      }
      if (failures.length > 0) {
        throw new ZhizhiError({
          code: 'INTERNAL_ERROR', message: 'Wiki write failed and could not restore all Markdown files',
          cause: new AggregateError(failures, 'Markdown file rollback failed', { cause: error }),
        })
      }
      throw error
    }
  }).catch((error: unknown) => {
    if (!awaitingCommit || (undo.size === 0 && cleanup.length === 0)) throw error
    // A lost COMMIT response can also mean success. Restoring here could overwrite a committed or newer write.
    throw new ZhizhiError({
      code: 'INTERNAL_ERROR', message: 'Wiki database commit could not be confirmed',
      details: { commitStatus: 'unknown' }, cause: error,
    })
  })

  const failures: unknown[] = []
  try {
    onCommit?.(result)
  } catch (error) {
    failures.push(error)
  }
  const cleanupResults = await Promise.allSettled(cleanup.map(async remove => remove()))
  let cleanupFailed = false
  for (const entry of cleanupResults) {
    if (entry.status === 'rejected') {
      cleanupFailed = true
      failures.push(entry.reason)
    }
  }
  if (failures.length > 0) {
    throw new ZhizhiError({
      code: 'INTERNAL_ERROR',
      message: cleanupFailed ? 'Wiki change committed but Markdown cleanup failed' : 'Wiki change committed but its follow-up action failed',
      details: { committed: true }, cause: new AggregateError(failures),
    })
  }
  return result
}

export interface WikiCardProfile {
  readonly cardId: CardId
  readonly cardKind: WikiCardKind
  readonly title: string
  readonly summary: string
  readonly embedding: number[] | null
}

export async function readCardProfiles(db: WikiReader, tenant: TenantContext, excludeCardId?: CardId): Promise<WikiCardProfile[]> {
  const rows = await db.select({
    cardId: wikiCards.id, cardKind: wikiCards.cardKind, title: wikiCards.title, summary: wikiCards.summary, embedding: wikiCards.embedding,
  }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId), excludeCardId === undefined ? undefined : ne(wikiCards.id, excludeCardId),
  )).orderBy(asc(wikiCards.id))
  return rows.map(({ cardId, ...row }) => ({ ...row, cardId: asBrand<CardId>(cardId) }))
}

export type DecryptWikiSecret = (secret: string, tenant: TenantContext, scene: 'sub_loop') => string

export async function readSubLoopModelRoute(
  db: WikiReader, tenant: TenantContext, decryptSecret?: DecryptWikiSecret,
): Promise<ModelRouteSpec | undefined> {
  const [config] = await db.select().from(userApiKeys)
    .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, 'sub_loop')))
  if (!config) return undefined
  if (!decryptSecret) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Model credential decryption is unavailable' })
  return {
    provider: config.provider, modelId: config.modelId, apiKey: decryptSecret(config.encryptedSecret, tenant, 'sub_loop'),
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
    cardKind: wikiCards.cardKind,
    title: wikiCards.title,
    summary: wikiCards.summary,
    currentVersionNo: wikiCards.currentVersionNo,
    needsSplit: sql<boolean>`${wikiCards.charCount} > ${WIKI_CARD_SOFT_MAX_CHARS}`,
    questionCount: db.$count(cardQuestions, and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, wikiCards.id))),
  }
}

type IndexCardRow = Omit<WikiIndexCardItem, 'id'> & { id: string }

export function toIndexCard({ id, ...row }: IndexCardRow): WikiIndexCardItem {
  return { ...row, id: asBrand<CardId>(id) }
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

export async function readCardMarkdown(
  storage: StorageProvider, tenant: TenantContext, filePath: string, cardId: CardId,
): Promise<ReturnType<typeof parseCardMarkdown>> {
  const markdown = parseCardMarkdown(await storage.getText(tenant.userId, filePath))
  if (markdown.id !== cardId) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Wiki Markdown card ID does not match its index' })
  }
  return markdown
}

export async function readTopicMarkdown(
  storage: StorageProvider, tenant: TenantContext, filePath: string, topicId: TopicId,
): Promise<ReturnType<typeof parseTopicMarkdown>> {
  const markdown = parseTopicMarkdown(await storage.getText(tenant.userId, filePath))
  if (markdown.id !== topicId) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Wiki Markdown topic ID does not match its index' })
  }
  return markdown
}

export async function readCardDetail(
  db: WikiReader, storage: StorageProvider, tenant: TenantContext, cardId: CardId,
): Promise<WikiCardDetail> {
  const [row] = await db.select({
    ...summaryFields(db, tenant),
    filePath: wikiCards.filePath,
    personalNote: wikiCards.personalNote,
    sourceRefsJson: wikiCards.sourceRefsJson,
    wrongBookCount: db.$count(wrongBook, and(
      eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, wikiCards.id), ne(wrongBook.status, 'deleted'),
    )),
  }).from(wikiCards).where(ownedCard(tenant, cardId))
  if (!row) throw notFound('Card')
  const { filePath, personalNote, sourceRefsJson, wrongBookCount, ...summary } = row
  const [{ bodyMarkdown }, relations] = await Promise.all([
    readCardMarkdown(storage, tenant, filePath, cardId),
    readCardRelationsView(db, tenant, cardId),
  ])
  return { ...toSummary(summary), bodyMarkdown, personalNote, sourceRefs: parseSourceRefs(sourceRefsJson), wrongBookCount, relations }
}

export async function readCardRelationsView(db: WikiReader, tenant: TenantContext, cardId: CardId): Promise<WikiCardRelationsView> {
  const rows = await db.select({
    cardId: wikiCards.id,
    title: wikiCards.title,
    cardKind: wikiCards.cardKind,
    fromCardId: wikiEdges.fromCardId,
    relationType: wikiEdges.relationType,
    reason: wikiEdges.reason,
  }).from(wikiEdges).innerJoin(wikiCards, and(
    eq(wikiCards.userId, tenant.userId),
    ne(wikiCards.id, cardId),
    eq(wikiCards.id, sql`CASE WHEN ${wikiEdges.fromCardId} = ${cardId} THEN ${wikiEdges.toCardId} ELSE ${wikiEdges.fromCardId} END`),
  )).where(incidentEdges(tenant, cardId)).orderBy(asc(wikiEdges.createdAt), asc(wikiEdges.id))

  const related: WikiCardRelationsView = {
    prerequisites: [], followups: [], appliesTo: [], appliedBy: [], contrasts: [], supplements: [],
  }
  for (const { fromCardId, relationType, ...item } of rows) {
    const type = WikiEdgeRelationTypeSchema.safeParse(relationType)
    if (!type.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki edge type', cause: type.error })
    const outgoing = fromCardId === cardId
    const group = {
      prerequisite: outgoing ? related.followups : related.prerequisites,
      applies: outgoing ? related.appliesTo : related.appliedBy,
      contrast: related.contrasts,
      supplement: related.supplements,
    }[type.data]
    if (!group.some(neighbor => neighbor.cardId === item.cardId)) group.push({ ...item, cardId: asBrand<CardId>(item.cardId) })
  }
  return WikiCardRelationsViewSchema.parse(related)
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

export function cardTopicFilter(db: WikiReader, tenant: TenantContext, topicId: TopicId | typeof wikiTopics.id): SQL {
  return exists(db.select({ id: wikiCardTopics.topicId }).from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id),
      inArray(wikiCardTopics.topicId, topicScope(tenant, topicId)))))
}

export async function readCardList(db: WikiReader, tenant: TenantContext, query: ListWikiCardsQuery): Promise<WikiCardSummary[]> {
  const { q, topicId, cardKind, sourceId } = query
  const sourceFilter = sourceId === undefined ? undefined : sql`${wikiCards.sourceRefsJson} @> ${JSON.stringify([{ sourceId }])}::jsonb`
  const topicFilter = topicId === undefined ? undefined : cardTopicFilter(db, tenant, topicId)
  const kindFilter = cardKind === undefined ? undefined : eq(wikiCards.cardKind, cardKind)
  const keyword = q ? cardKeywordQuery(q) : undefined
  const rows = await db.select(summaryFields(db, tenant)).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), topicFilter, kindFilter, keyword?.match, sourceFilter))
    .orderBy(...(keyword ? [desc(keyword.score)] : []), desc(wikiCards.updatedAt), asc(wikiCards.id))
  return rows.map(toSummary)
}

const WIKI_INDEX_TOP_K = 8

export type WikiIndexLookup = (tenant: TenantContext, input: WikiLookupQuery) => Promise<WikiLookupResult>

export function lookupWikiIndex(dbHandle: DatabaseHandle, tenant: TenantContext, input: WikiLookupQuery): Promise<WikiLookupResult> {
  return withTenant(dbHandle, tenant, db => readWikiIndex(db, tenant, input))
}

export async function readWikiIndex(
  db: WikiReader,
  tenant: TenantContext,
  { query, candidateTopics = [] }: WikiLookupQuery,
  neighbors?: { excludeCardId: CardId; topicIds: readonly TopicId[] },
): Promise<WikiLookupResult> {
  const terms = [...new Set([query, ...query.split(/[\s,，、。；;]+/u).filter(Boolean), ...candidateTopics])]
  const containsTerm = (column: typeof wikiCards.title | typeof wikiCards.summary | typeof wikiTopics.title) =>
    sql`(${sql.join(terms.map(term => sql`strpos(lower(${column}), lower(${term})) > 0`), sql` OR `)})`
  const bodyMatches = extractSearchTerms(terms.join(' ')).split(' ').filter(Boolean)
    .map(term => sql`strpos(' ' || ${wikiCards.searchTerms} || ' ', ${` ${term} `}) > 0`)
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
    summary: wikiCards.summary,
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
    sameTopic === undefined ? or(titleMatch, topicMatch, containsTerm(wikiCards.summary), ...bodyMatches)
      : exists(db.select({ id: wikiTopics.id }).from(wikiCardTopics)
        .innerJoin(wikiTopics, ownedTopics).where(and(linkedTopics, sameTopic))),
  )).orderBy(
    desc(sql`strpos(lower(${wikiCards.title}), lower(${query})) > 0`),
    desc(titleMatch),
    desc(wikiCards.updatedAt),
    asc(wikiCards.id),
  ).limit(WIKI_INDEX_TOP_K)
  const parsed = WikiLookupResultSchema.safeParse({ topics, cards })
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

export async function applyTopicExclusions(
  tx: WikiTransaction, { userId }: TenantContext, cardId: CardId, excluded: readonly TopicId[], included: readonly TopicId[],
): Promise<void> {
  if (included.length) {
    await tx.delete(wikiTopicDecisions).where(and(
      eq(wikiTopicDecisions.userId, userId), eq(wikiTopicDecisions.kind, 'exclude'),
      eq(wikiTopicDecisions.cardId, cardId), inArray(wikiTopicDecisions.topicId, included),
    ))
  }
  if (excluded.length) {
    await tx.insert(wikiTopicDecisions).values(excluded.map(topicId => ({
      userId, id: `exclude:${cardId}:${topicId}`, kind: 'exclude', status: 'accepted', cardId, topicId,
    }))).onConflictDoNothing()
  }
}

export async function readTopicExclusions(tx: WikiTransaction, tenant: TenantContext, cardId: CardId): Promise<TopicId[]> {
  const rows = await tx.select({ id: wikiTopicDecisions.topicId }).from(wikiTopicDecisions)
    .innerJoin(wikiTopics, and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.id, wikiTopicDecisions.topicId)))
    .where(and(eq(wikiTopicDecisions.userId, tenant.userId), eq(wikiTopicDecisions.cardId, cardId), eq(wikiTopicDecisions.kind, 'exclude')))
  return rows.flatMap(({ id }) => id === null ? [] : [asBrand<TopicId>(id)])
}

export async function replaceCardTopics(
  tx: WikiTransaction, tenant: TenantContext, cardId: CardId, requestedIds: readonly TopicId[],
  options: { add?: readonly TopicId[]; remove?: readonly TopicId[]; inheritFrom?: CardId } = {},
): Promise<TopicId[]> {
  const { userId } = tenant
  const topicIds = [...new Set(requestedIds)]
  await assertTopicsOwned(tx, tenant, [...new Set([...topicIds, ...(options.remove ?? [])])])
  const rows = await tx.select().from(wikiCardTopics).where(and(
    eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, options.inheritFrom ?? cardId),
  ))
  const sources = new Map(rows.map(row => [asBrand<TopicId>(row.topicId), row.source]))
  const added = topicIds.filter(id => !sources.has(id) || (options.add?.includes(id) && sources.get(id) === 'ai'))
  const removed = [...sources.keys()].filter(id => !topicIds.includes(id))
  const excluded = new Set([...removed, ...(options.remove ?? [])])
  if (options.inheritFrom) {
    for (const id of await readTopicExclusions(tx, tenant, options.inheritFrom)) {
      if (!topicIds.includes(id)) excluded.add(id)
    }
  }
  await applyTopicExclusions(tx, tenant, cardId, [...excluded], added)
  const changed = [...new Set([...added, ...excluded])]
  if (changed.length === 0 && !options.inheritFrom) return []
  if (removed.length && !options.inheritFrom) {
    await tx.delete(wikiCardTopics).where(and(eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, cardId),
      inArray(wikiCardTopics.topicId, removed)))
  }
  const entries = topicIds.flatMap((topicId, sortOrder) => {
    if (!options.inheritFrom && !added.includes(topicId)) return []
    const source = options.inheritFrom ? sources.get(topicId) ?? 'manual' : 'manual'
    return [{ userId, cardId, topicId, sortOrder, source }]
  })
  if (entries.length) await tx.insert(wikiCardTopics).values(entries).onConflictDoUpdate({
    target: [wikiCardTopics.cardId, wikiCardTopics.topicId], set: { source: 'manual' },
    setWhere: eq(wikiCardTopics.userId, userId),
  })
  return changed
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
  card: Pick<CardRow, 'currentVersionNo' | 'title' | 'filePath'>,
  changeSummary: string | undefined,
): Promise<void> {
  await tx.insert(wikiCardVersions).values({
    id: mintCardVersionId(), userId: tenant.userId, cardId, versionNo: card.currentVersionNo,
    title: card.title, filePath: card.filePath, changeSummary: changeSummary ?? null,
  })
}
