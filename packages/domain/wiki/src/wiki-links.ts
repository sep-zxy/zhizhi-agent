import { and, eq, exists, inArray, notInArray } from 'drizzle-orm'
import { asBrand, mintWikiEdgeId, type CardId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { wikiCards, wikiEdges } from '@zhizhi/db'
import { insertWikiLog, type WikiTransaction } from './wiki-store.ts'

export const INLINE_WIKI_LINK_REASON = '正文双链引用'
export const INLINE_WIKI_LINK_PATTERN = /(\[(?:\\.|[^\]\\\r\n])+\])\(wiki:\/\/([a-zA-Z0-9_-]+)\)/g

export function extractWikiLinkCardIds(bodyMarkdown: string): CardId[] {
  const ids = new Set<CardId>()
  for (const [, , id] of bodyMarkdown.matchAll(INLINE_WIKI_LINK_PATTERN)) {
    if (id !== undefined) ids.add(asBrand<CardId>(id))
  }
  return [...ids]
}

export async function syncInlineWikiLinks(
  tx: WikiTransaction, tenant: TenantContext, cardId: CardId, bodyMarkdown: string,
): Promise<void> {
  const linkedIds = extractWikiLinkCardIds(bodyMarkdown).filter(id => id !== cardId)
  const alreadyLinked = exists(tx.select({ id: wikiEdges.id }).from(wikiEdges).where(and(
    eq(wikiEdges.userId, tenant.userId), eq(wikiEdges.fromCardId, cardId), eq(wikiEdges.toCardId, wikiCards.id),
    eq(wikiEdges.relationType, 'supplement'),
  )))
  const targets = linkedIds.length === 0 ? [] : await tx.select({ id: wikiCards.id, alreadyLinked }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId), inArray(wikiCards.id, linkedIds),
  ))
  const targetIds = targets.map(({ id }) => asBrand<CardId>(id))
  const removed = await tx.delete(wikiEdges).where(and(
    eq(wikiEdges.userId, tenant.userId), eq(wikiEdges.fromCardId, cardId),
    eq(wikiEdges.relationType, 'supplement'), eq(wikiEdges.reason, INLINE_WIKI_LINK_REASON),
    targetIds.length === 0 ? undefined : notInArray(wikiEdges.toCardId, targetIds),
  )).returning()
  const missing = targets.filter(target => !target.alreadyLinked)
  const added = missing.length === 0 ? [] : await tx.insert(wikiEdges).values(missing.map(({ id: toCardId }) => ({
    userId: tenant.userId, id: mintWikiEdgeId(), fromCardId: cardId, toCardId,
    relationType: 'supplement', reason: INLINE_WIKI_LINK_REASON,
  }))).returning()
  if (removed.length > 0 || added.length > 0) {
    await insertWikiLog(tx, tenant, 'card_edges_synced', { type: 'card', id: cardId },
      `正文双链新增 ${added.length} 条，移除 ${removed.length} 条`)
  }
}
