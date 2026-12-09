import { and, asc, eq, notExists, or, sql } from 'drizzle-orm'
import { asBrand, type CardId } from '@zhizhi/brand'
import { WIKI_CARD_SOFT_MAX_CHARS, WIKI_DUPLICATE_MERGE_THRESHOLD, type TenantContext, type WikiLintResult } from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiEdges, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { scoreCardSimilarity } from './similarity.ts'

export class WikiLintService {
  constructor(private readonly deps: { readonly dbHandle: DatabaseHandle }) {}

  async lint(tenant: TenantContext): Promise<WikiLintResult> {
    const rows = await withTenant(this.deps.dbHandle, tenant, db => db.select({
      id: wikiCards.id, title: wikiCards.title, embedding: wikiCards.embedding, cardKind: wikiCards.cardKind,
      charCount: wikiCards.charCount,
      isUnsourced: sql<boolean>`${wikiCards.sourceRefsJson} = '[]'::jsonb`,
      isOrphan: sql<boolean>`${notExists(db.select({ cardId: wikiCardTopics.cardId }).from(wikiCardTopics).where(and(
        eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id),
      )))} and ${notExists(db.select({ id: wikiEdges.id }).from(wikiEdges).where(and(
        eq(wikiEdges.userId, tenant.userId), or(eq(wikiEdges.fromCardId, wikiCards.id), eq(wikiEdges.toCardId, wikiCards.id)),
      )))}`,
    }).from(wikiCards).where(eq(wikiCards.userId, tenant.userId)).orderBy(asc(wikiCards.id)))

    const result: WikiLintResult = {
      scannedCardCount: rows.length, oversizedCards: [], duplicatePairs: [], orphanCards: [], unsourcedCards: [],
    }
    const cards = rows.map(({ id, ...row }) => ({ ...row, cardId: asBrand<CardId>(id) }))
    for (const card of cards) {
      const { cardId, title, charCount, isOrphan, isUnsourced } = card
      if (charCount > WIKI_CARD_SOFT_MAX_CHARS) {
        result.oversizedCards.push({ cardId, title, charCount, softLimit: WIKI_CARD_SOFT_MAX_CHARS })
      }
      if (isOrphan) result.orphanCards.push({ cardId, title })
      if (isUnsourced) result.unsourcedCards.push({ cardId, title })
      for (const other of cards) {
        if (cardId >= other.cardId || card.cardKind !== other.cardKind) continue
        const { similarity } = scoreCardSimilarity(card, other)
        if (similarity >= WIKI_DUPLICATE_MERGE_THRESHOLD) {
          result.duplicatePairs.push({ cardAId: cardId, cardATitle: title, cardBId: other.cardId, cardBTitle: other.title, similarity })
        }
      }
    }
    return result
  }
}
