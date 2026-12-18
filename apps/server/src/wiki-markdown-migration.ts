import { and, eq, exists, isNull, notExists, or, sql } from 'drizzle-orm'
import { asBrand, type CardId, type TopicId, type UserId } from '@zhizhi/brand'
import { WikiSourceRefSchema } from '@zhizhi/contracts'
import {
  FINALIZE_WIKI_MARKDOWN_SQL, users, wikiCards, wikiCardTopics, wikiCardVersions, wikiEdges, wikiLogs, wikiTopics,
  withTenant, type DatabaseHandle, type ZhizhiDatabase,
} from '@zhizhi/db'
import {
  buildCardFilePath, buildTopicFilePath, buildVersionHistoryFilePath, extractFallbackSummary, extractSearchTerms,
  hashMarkdown, serializeCardMarkdown, serializeTopicMarkdown, WIKI_MARKDOWN_CONTENT_TYPE,
} from '@zhizhi/domain-wiki'
import { ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'

type MigrationTransaction = Parameters<Parameters<ZhizhiDatabase['transaction']>[0]>[0]

async function migrateAutoLinkedPrerequisites(tx: MigrationTransaction, userId: UserId): Promise<void> {
  // The old auto-linker wrote the inverse edge. Both it and its audit log used the same transaction timestamp.
  const originalCardWasMerged = notExists(tx.select({ id: wikiCards.id }).from(wikiCards).where(and(
    eq(wikiCards.userId, userId), eq(wikiCards.id, wikiLogs.targetId),
  )))
  const oldAutoLink = exists(tx.select({ id: wikiLogs.id }).from(wikiLogs).where(and(
    eq(wikiLogs.userId, userId), eq(wikiLogs.action, 'card_auto_linked'), eq(wikiLogs.targetType, 'card'),
    eq(wikiLogs.createdAt, wikiEdges.createdAt), or(eq(wikiLogs.targetId, wikiEdges.fromCardId), originalCardWasMerged),
  )))
  await tx.update(wikiEdges).set({ fromCardId: sql`${wikiEdges.toCardId}`, toCardId: sql`${wikiEdges.fromCardId}` })
    .where(and(eq(wikiEdges.userId, userId), eq(wikiEdges.relationType, 'prerequisite'), oldAutoLink))
}

function requireLegacyText(value: string | null, id: string): string {
  if (value !== null) return value
  throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: `Wiki migration is missing the original text for ${id}` })
}

async function putMarkdown(storage: StorageProvider, userId: UserId, key: string, text: string): Promise<void> {
  await storage.putAtKey(userId, key, Buffer.from(text, 'utf8'), WIKI_MARKDOWN_CONTENT_TYPE)
}

async function migrateTenantWiki(tx: MigrationTransaction, storage: StorageProvider, userId: UserId): Promise<void> {
  const legacyCards = await tx.select({
    id: wikiCards.id, title: wikiCards.title, cardKind: wikiCards.cardKind, summary: wikiCards.summary,
    versionNo: wikiCards.currentVersionNo, sources: wikiCards.sourceRefsJson, personalNote: wikiCards.personalNote,
    updatedAt: wikiCards.updatedAt, filePath: wikiCards.filePath, contentHash: wikiCards.contentHash,
    body: sql<string | null>`to_jsonb(${wikiCards})->>'body_markdown'`,
  }).from(wikiCards).where(eq(wikiCards.userId, userId))
  const cards = legacyCards.map(card => ({ ...card, summary: card.summary || extractFallbackSummary(card.body ?? '') }))
  const topics = await tx.select({
    id: wikiTopics.id, title: wikiTopics.title, parentId: wikiTopics.parentTopicId,
    createdAt: wikiTopics.createdAt, filePath: wikiTopics.filePath,
    guide: sql<string | null>`to_jsonb(${wikiTopics})->>'guide_markdown'`,
  }).from(wikiTopics).where(eq(wikiTopics.userId, userId))
  const members = await tx.select({ cardId: wikiCardTopics.cardId, topicId: wikiCardTopics.topicId })
    .from(wikiCardTopics).where(eq(wikiCardTopics.userId, userId))
    .orderBy(wikiCardTopics.sortOrder, wikiCardTopics.topicId)
  const cardById = new Map(cards.map(card => [card.id, card]))
  const topicById = new Map(topics.map(topic => [topic.id, topic]))
  const topicsByCard = new Map<string, { id: TopicId, title: string }[]>()
  const cardsByTopic = new Map<string, { id: CardId, title: string, summary: string, cardKind: typeof wikiCards.$inferSelect.cardKind }[]>()
  for (const member of members) {
    const card = cardById.get(member.cardId)
    const topic = topicById.get(member.topicId)
    if (!card || !topic) continue
    const cardTopics = topicsByCard.get(card.id) ?? []
    cardTopics.push({ id: asBrand<TopicId>(topic.id), title: topic.title })
    topicsByCard.set(card.id, cardTopics)
    const topicCards = cardsByTopic.get(topic.id) ?? []
    topicCards.push({ id: asBrand<CardId>(card.id), title: card.title, summary: card.summary, cardKind: card.cardKind })
    cardsByTopic.set(topic.id, topicCards)
  }

  for (const card of cards) {
    if (card.filePath && card.contentHash) continue
    const id = asBrand<CardId>(card.id)
    const bodyMarkdown = requireLegacyText(card.body, id)
    const filePath = buildCardFilePath(userId, card.cardKind, card.title, id)
    const text = serializeCardMarkdown({
      id, kind: card.cardKind, title: card.title, summary: card.summary, version: card.versionNo,
      topics: topicsByCard.get(id) ?? [], sources: WikiSourceRefSchema.array().parse(card.sources),
      updatedAt: card.updatedAt, bodyMarkdown, personalNote: card.personalNote,
    })
    await putMarkdown(storage, userId, filePath, text)
    await tx.update(wikiCards).set({
      filePath, contentHash: hashMarkdown(text), charCount: bodyMarkdown.length,
      summary: card.summary, searchTerms: extractSearchTerms(bodyMarkdown),
    }).where(and(eq(wikiCards.userId, userId), eq(wikiCards.id, id)))
  }

  const versions = await tx.select({
    id: wikiCardVersions.id, cardId: wikiCardVersions.cardId, title: wikiCardVersions.title,
    versionNo: wikiCardVersions.versionNo, createdAt: wikiCardVersions.createdAt,
    body: sql<string | null>`to_jsonb(${wikiCardVersions})->>'body_markdown'`,
  }).from(wikiCardVersions).where(and(eq(wikiCardVersions.userId, userId), isNull(wikiCardVersions.filePath)))
  for (const version of versions) {
    const id = asBrand<CardId>(version.cardId)
    const card = cardById.get(id)
    if (!card) throw new ZhizhiError({ code: 'TENANT_ISOLATION_VIOLATION', message: `Wiki history owner mismatch for ${id}` })
    const filePath = buildVersionHistoryFilePath(userId, id, version.versionNo)
    await putMarkdown(storage, userId, filePath, serializeCardMarkdown({
      id, kind: card.cardKind, title: version.title, summary: '', version: version.versionNo,
      topics: [], sources: [], updatedAt: version.createdAt, bodyMarkdown: requireLegacyText(version.body, version.id),
    }))
    await tx.update(wikiCardVersions).set({ filePath })
      .where(and(eq(wikiCardVersions.userId, userId), eq(wikiCardVersions.id, version.id)))
  }

  for (const topic of topics) {
    if (topic.filePath) continue
    const id = asBrand<TopicId>(topic.id)
    const guideMarkdown = requireLegacyText(topic.guide, id)
    const filePath = buildTopicFilePath(userId, topic.title, id)
    await putMarkdown(storage, userId, filePath, serializeTopicMarkdown({
      id, title: topic.title, parentTopicId: topic.parentId === null ? null : asBrand<TopicId>(topic.parentId),
      updatedAt: topic.createdAt, guideMarkdown, cards: cardsByTopic.get(id) ?? [],
    }))
    await tx.update(wikiTopics).set({ filePath, searchTerms: extractSearchTerms(guideMarkdown) })
      .where(and(eq(wikiTopics.userId, userId), eq(wikiTopics.id, id)))
  }
}

export async function bootstrapWikiMarkdown(database: DatabaseHandle, storage: StorageProvider): Promise<void> {
  await database.bootstrap()
  await database.db.transaction(async (tx: MigrationTransaction) => {
    await tx.execute(sql`LOCK TABLE wiki_cards, wiki_card_versions, wiki_topics, wiki_edges IN ACCESS EXCLUSIVE MODE`)
    const tenants = await tx.select({ id: users.id }).from(users).where(sql`
      EXISTS (SELECT 1 FROM wiki_cards WHERE file_path IS NULL OR content_hash IS NULL)
      OR EXISTS (SELECT 1 FROM wiki_card_versions WHERE file_path IS NULL)
      OR EXISTS (SELECT 1 FROM wiki_topics WHERE file_path IS NULL)
    `)
    if (tenants.length === 0) return
    for (const { id } of tenants) {
      const tenant = { userId: asBrand<UserId>(id), role: 'admin' } as const
      await withTenant({ ...database, db: tx }, tenant, async () => {
        await migrateTenantWiki(tx, storage, tenant.userId)
        await migrateAutoLinkedPrerequisites(tx, tenant.userId)
      })
    }
    await tx.execute(sql.raw(FINALIZE_WIKI_MARKDOWN_SQL))
  })
}
