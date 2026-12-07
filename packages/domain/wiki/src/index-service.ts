import { and, asc, count, eq, inArray, isNull, notExists, sql } from 'drizzle-orm'
import { asBrand, type CardId, type TopicId } from '@zhizhi/brand'
import { WikiIndexQuerySchema, type TenantContext, type WikiIndexResult, type WikiIndexTopicNode } from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiTopics, type DatabaseHandle } from '@zhizhi/db'
import type { StorageProvider } from '@zhizhi/storage'
import { alias } from 'drizzle-orm/pg-core'
import type { z } from 'zod'
import { serializeTopicMarkdown } from './topic-md.ts'
import { cardIndexFields, cardTopicFilter, notFound, readTopicMarkdown, toIndexCard, withWikiRead, type WikiFileWrites, type WikiTransaction } from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

const ROOT_CARD_PREVIEW_LIMIT = 30
const childTopics = alias(wikiTopics, 'child_topics')

export class WikiIndexService {
  constructor(private readonly deps: { readonly dbHandle: DatabaseHandle; readonly storage: StorageProvider }) {}

  async browseIndex(tenant: TenantContext, input: z.input<typeof WikiIndexQuerySchema> = {}): Promise<WikiIndexResult> {
    const { topicId, includeUncategorized, cardKind } = parseWikiInput(WikiIndexQuerySchema, input, 'Invalid Wiki index query')
    return withWikiRead(this.deps.dbHandle, tenant, async (tx) => {
      const ownedTopic = eq(wikiTopics.userId, tenant.userId)
      const countChildren = tx.select({ count: count() }).from(childTopics)
        .where(and(eq(childTopics.userId, tenant.userId), eq(childTopics.parentTopicId, wikiTopics.id)))
      const topicFields = {
        id: wikiTopics.id,
        title: wikiTopics.title,
        filePath: wikiTopics.filePath,
        parentTopicId: wikiTopics.parentTopicId,
        childTopicCount: sql<number>`(${countChildren})`.mapWith(Number),
        directCardCount: sql<number>`(${tx.select({ count: count() }).from(wikiCardTopics)
          .innerJoin(wikiCards, and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, wikiCardTopics.cardId)))
          .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, wikiTopics.id),
            cardKind === undefined ? undefined : eq(wikiCards.cardKind, cardKind)))})`.mapWith(Number),
      }
      const toTopicNode = async ({ id: rawId, filePath, parentTopicId, ...row }: Omit<WikiIndexTopicNode, 'id' | 'parentTopicId' | 'guideMarkdown'> & {
        id: string; filePath: string; parentTopicId: string | null
      }): Promise<WikiIndexTopicNode> => {
        const id = asBrand<TopicId>(rawId)
        const { guideMarkdown } = await readTopicMarkdown(this.deps.storage, tenant, filePath, id)
        return { ...row, id, guideMarkdown, parentTopicId: parentTopicId === null ? null : asBrand<TopicId>(parentTopicId) }
      }
      let currentTopic: WikiIndexTopicNode | null = null
      if (topicId !== undefined) {
        const [row] = await tx.select(topicFields).from(wikiTopics).where(and(ownedTopic, eq(wikiTopics.id, topicId)))
        if (!row) throw notFound('Topic')
        currentTopic = await toTopicNode(row)
      }
      const children = await tx.select(topicFields).from(wikiTopics)
        .where(and(ownedTopic, topicId === undefined ? isNull(wikiTopics.parentTopicId) : eq(wikiTopics.parentTopicId, topicId)))
        .orderBy(asc(wikiTopics.createdAt), asc(wikiTopics.id))
      const ownedCard = and(eq(wikiCards.userId, tenant.userId), cardKind === undefined ? undefined : eq(wikiCards.cardKind, cardKind))
      const uncategorized = notExists(tx.select({ id: wikiCardTopics.topicId }).from(wikiCardTopics).where(and(
        eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id),
      )))
      const totalCardCount = await tx.$count(wikiCards, ownedCard)
      const uncategorizedCardCount = await tx.$count(wikiCards, and(ownedCard, uncategorized))
      const includeCards = topicId !== undefined || (includeUncategorized && totalCardCount <= ROOT_CARD_PREVIEW_LIMIT)
      const cards = includeCards ? await tx.select(cardIndexFields(tx, tenant)).from(wikiCards).where(and(
        ownedCard, topicId === undefined ? uncategorized : cardTopicFilter(tx, tenant, topicId),
      )).orderBy(asc(wikiCards.title), asc(wikiCards.id)) : []
      return {
        level: topicId === undefined ? 'root' : 'topic', currentTopic, childTopics: await Promise.all(children.map(toTopicNode)),
        cards: cards.map(toIndexCard), totalCardCount, uncategorizedCardCount,
      }
    })
  }
}

export async function readTopicCards(tx: WikiTransaction, tenant: TenantContext, topicId: TopicId) {
  const cards = await tx.select({
    id: wikiCards.id, title: wikiCards.title, summary: wikiCards.summary, cardKind: wikiCards.cardKind,
  }).from(wikiCardTopics)
    .innerJoin(wikiCards, and(eq(wikiCards.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id)))
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, topicId)))
    .orderBy(asc(wikiCardTopics.sortOrder), asc(wikiCards.title), asc(wikiCards.id))
  return cards.map(({ id, ...card }) => ({ ...card, id: asBrand<CardId>(id) }))
}

export async function writeTopicFile(
  tx: WikiTransaction, files: WikiFileWrites, tenant: TenantContext, topic: typeof wikiTopics.$inferSelect, guideMarkdown: string,
) {
  const id = asBrand<TopicId>(topic.id)
  const cards = await readTopicCards(tx, tenant, id)
  await files.put(topic.filePath, serializeTopicMarkdown({
    id, title: topic.title, parentTopicId: topic.parentTopicId === null ? null : asBrand<TopicId>(topic.parentTopicId),
    updatedAt: new Date(), guideMarkdown, cards,
  }))
  return cards
}

export async function syncTopicDirectories(
  tx: WikiTransaction, files: WikiFileWrites, storage: StorageProvider, tenant: TenantContext, topicIds: readonly TopicId[],
): Promise<void> {
  if (topicIds.length === 0) return
  const topics = await tx.select().from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), inArray(wikiTopics.id, [...new Set(topicIds)])))
  for (const topic of topics) {
    const { guideMarkdown } = await readTopicMarkdown(storage, tenant, topic.filePath, asBrand<TopicId>(topic.id))
    await writeTopicFile(tx, files, tenant, topic, guideMarkdown)
  }
}


export async function readCardTopics(tx: WikiTransaction, tenant: TenantContext, cardId: CardId) {
  const topics = await tx.select({ id: wikiTopics.id, title: wikiTopics.title }).from(wikiCardTopics)
    .innerJoin(wikiTopics, and(eq(wikiTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, wikiTopics.id)))
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, cardId)))
    .orderBy(asc(wikiCardTopics.sortOrder), asc(wikiTopics.id))
  return topics.map(({ id, title }) => ({ id: asBrand<TopicId>(id), title }))
}
