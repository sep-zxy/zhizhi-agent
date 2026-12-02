import { and, asc, eq, sql } from 'drizzle-orm'
import { asBrand, type CardId, type WikiEdgeId } from '@zhizhi/brand'
import type { DeleteCardImpact, TenantContext } from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, wikiCardTopics, wikiCardVersions, wikiEdges, wrongBook } from '@zhizhi/db'
import { INLINE_WIKI_LINK_REASON } from './wiki-links.ts'
import { incidentEdges, type WikiTransaction } from './wiki-store.ts'

async function migrateEdges(tx: WikiTransaction, tenant: TenantContext, targetCardId: CardId, sourceCardId: CardId): Promise<number> {
  const sourceEdges = await tx.select().from(wikiEdges).where(incidentEdges(tenant, sourceCardId)).orderBy(asc(wikiEdges.id))
  const targetEdges = await tx.select().from(wikiEdges).where(incidentEdges(tenant, targetCardId))
  const edgeKey = (from: CardId, to: CardId, type: string) => JSON.stringify([from, to, type])
  const byKey = (edge: typeof wikiEdges.$inferSelect) => edgeKey(
    asBrand<CardId>(edge.fromCardId), asBrand<CardId>(edge.toCardId), edge.relationType,
  )
  const inlineEdges = targetEdges.filter(edge => edge.reason === INLINE_WIKI_LINK_REASON)
  const occupied = new Set(targetEdges.filter(edge => edge.reason !== INLINE_WIKI_LINK_REASON).map(byKey))
  let migrated = 0
  for (const edge of sourceEdges) {
    if (edge.reason === INLINE_WIKI_LINK_REASON) continue
    const fromCardId = edge.fromCardId === sourceCardId ? targetCardId : asBrand<CardId>(edge.fromCardId)
    const toCardId = edge.toCardId === sourceCardId ? targetCardId : asBrand<CardId>(edge.toCardId)
    const key = edgeKey(fromCardId, toCardId, edge.relationType)
    // Skipped edges still reference the source, so its deletion removes them.
    if (fromCardId === toCardId || occupied.has(key)) continue
    const inlineDuplicates = inlineEdges.filter(inline => byKey(inline) === key)
    for (const inline of inlineDuplicates) {
      await tx.delete(wikiEdges).where(and(eq(wikiEdges.userId, tenant.userId), eq(wikiEdges.id, asBrand<WikiEdgeId>(inline.id))))
    }
    await tx.update(wikiEdges).set({ fromCardId, toCardId })
      .where(and(eq(wikiEdges.userId, tenant.userId), eq(wikiEdges.id, asBrand<WikiEdgeId>(edge.id))))
    occupied.add(key)
    migrated += 1
  }
  return migrated
}

export async function migrateCardRelations(
  tx: WikiTransaction, tenant: TenantContext, targetCardId: CardId, sourceCardId: CardId,
): Promise<DeleteCardImpact> {
  const originalSnapshot = tx.select({
    content: sql`jsonb_build_object('title', ${wikiCardVersions.title}, 'bodyMarkdown', ${wikiCardVersions.bodyMarkdown})`,
  }).from(wikiCardVersions).where(and(
    eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, sourceCardId),
    eq(wikiCardVersions.versionNo, cardQuestions.cardVersionNo),
  ))
  const questions = await tx.update(cardQuestions).set({
    cardId: targetCardId,
    // A null snapshot records missing history without attributing a later card's version to this question.
    questionJson: sql`
      CASE WHEN jsonb_typeof(${cardQuestions.questionJson}) = 'object'
        AND NOT (${cardQuestions.questionJson} ? 'wikiOrigin')
      THEN ${cardQuestions.questionJson} || jsonb_build_object('wikiOrigin', jsonb_build_object(
        'cardId', ${cardQuestions.cardId}, 'versionNo', ${cardQuestions.cardVersionNo}, 'snapshot', (${originalSnapshot})
      ))
      ELSE ${cardQuestions.questionJson} END
    `,
  }).where(and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, sourceCardId))).returning()
  const wrongEntries = await tx.update(wrongBook).set({ cardId: targetCardId })
    .where(and(eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, sourceCardId)))
    .returning()
  const attempts = await tx.update(quizAttempts).set({ cardId: targetCardId })
    .where(and(eq(quizAttempts.userId, tenant.userId), eq(quizAttempts.cardId, sourceCardId)))
    .returning()

  const sourceTopics = await tx.select({ topicId: wikiCardTopics.topicId, sortOrder: wikiCardTopics.sortOrder })
    .from(wikiCardTopics).where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, sourceCardId)))
  const topics = sourceTopics.length === 0 ? [] : await tx.insert(wikiCardTopics)
    .values(sourceTopics.map(({ topicId, sortOrder }) => ({ userId: tenant.userId, cardId: targetCardId, topicId, sortOrder })))
    .onConflictDoNothing({ target: [wikiCardTopics.cardId, wikiCardTopics.topicId] }).returning()
  const edgeCount = await migrateEdges(tx, tenant, targetCardId, sourceCardId)
  return { questionCount: questions.length, wrongBookCount: wrongEntries.length, attemptCount: attempts.length,
    topicCount: topics.length, edgeCount }
}
