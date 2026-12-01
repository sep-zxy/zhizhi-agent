import { and, asc, count, eq, isNull, notExists, sql } from 'drizzle-orm'
import { asBrand, type TopicId } from '@zhizhi/brand'
import { WikiIndexQuerySchema, type TenantContext, type WikiIndexResult, type WikiIndexTopicNode } from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiTopics, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { alias } from 'drizzle-orm/pg-core'
import type { z } from 'zod'
import { cardIndexFields, cardTopicFilter, notFound, toIndexCard } from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

const ROOT_CARD_PREVIEW_LIMIT = 30
const childTopics = alias(wikiTopics, 'child_topics')

export class WikiIndexService {
  constructor(private readonly deps: { readonly dbHandle: DatabaseHandle }) {}

  async browseIndex(tenant: TenantContext, input: z.input<typeof WikiIndexQuerySchema> = {}): Promise<WikiIndexResult> {
    const { topicId, includeUncategorized } = parseWikiInput(WikiIndexQuerySchema, input, 'Invalid Wiki index query')
    return withTenant(this.deps.dbHandle, tenant, db => db.transaction(async (tx) => {
      const ownedTopic = eq(wikiTopics.userId, tenant.userId)
      const countChildren = tx.select({ count: count() }).from(childTopics)
        .where(and(eq(childTopics.userId, tenant.userId), eq(childTopics.parentTopicId, wikiTopics.id)))
      const topicFields = {
        id: wikiTopics.id,
        title: wikiTopics.title,
        guideMarkdown: wikiTopics.guideMarkdown,
        parentTopicId: wikiTopics.parentTopicId,
        childTopicCount: sql<number>`(${countChildren})`.mapWith(Number),
        directCardCount: tx.$count(wikiCardTopics, and(
          eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, wikiTopics.id),
        )),
      }
      const toTopicNode = ({ id, parentTopicId, ...row }: Omit<WikiIndexTopicNode, 'id' | 'parentTopicId'> & {
        id: string; parentTopicId: string | null
      }): WikiIndexTopicNode => ({
        ...row, id: asBrand<TopicId>(id), parentTopicId: parentTopicId === null ? null : asBrand<TopicId>(parentTopicId),
      })
      let currentTopic: WikiIndexTopicNode | null = null
      if (topicId !== undefined) {
        const [row] = await tx.select(topicFields).from(wikiTopics).where(and(ownedTopic, eq(wikiTopics.id, topicId)))
        if (!row) throw notFound('Topic')
        currentTopic = toTopicNode(row)
      }
      const children = await tx.select(topicFields).from(wikiTopics)
        .where(and(ownedTopic, topicId === undefined ? isNull(wikiTopics.parentTopicId) : eq(wikiTopics.parentTopicId, topicId)))
        .orderBy(asc(wikiTopics.createdAt), asc(wikiTopics.id))
      const ownedCard = eq(wikiCards.userId, tenant.userId)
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
        level: topicId === undefined ? 'root' : 'topic', currentTopic, childTopics: children.map(toTopicNode),
        cards: cards.map(toIndexCard), totalCardCount, uncategorizedCardCount,
      }
    }, { accessMode: 'read only', isolationLevel: 'repeatable read' }))
  }
}
