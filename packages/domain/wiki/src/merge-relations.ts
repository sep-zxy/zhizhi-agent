import { and, asc, eq, exists, inArray, sql } from 'drizzle-orm'
import { asBrand, type CardId, type TopicId, type WikiEdgeId } from '@zhizhi/brand'
import type { DeleteCardImpact, TenantContext } from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, wikiCards, wikiCardTopics, wikiCardVersions, wikiEdges, wikiTopics, wrongBook } from '@zhizhi/db'
import type { StorageProvider } from '@zhizhi/storage'
import { INLINE_WIKI_LINK_REASON } from './wiki-links.ts'
import { applyTopicExclusions, incidentEdges, readCardMarkdown, readTopicExclusions, type WikiTransaction } from './wiki-store.ts'

async function migrateTopics(tx: WikiTransaction, tenant: TenantContext, target: CardId, source: CardId): Promise<number> {
  const { userId } = tenant
  const rows = await tx.select({
    topicId: wikiCardTopics.topicId, cardId: wikiCardTopics.cardId, sortOrder: wikiCardTopics.sortOrder, source: wikiCardTopics.source,
  }).from(wikiCardTopics)
    .innerJoin(wikiTopics, and(eq(wikiTopics.userId, userId), eq(wikiTopics.id, wikiCardTopics.topicId)))
    .where(and(eq(wikiCardTopics.userId, userId), inArray(wikiCardTopics.cardId, [target, source])))
  const existing = new Map(rows.filter(r => r.cardId === target).map(r => [r.topicId, r.source]))
  // The retained card's manual decisions win ties. Either card's explicit choice outranks AI.
  const blocked = new Set(await readTopicExclusions(tx, tenant, target))
  const inherited = (await readTopicExclusions(tx, tenant, source)).filter(id => existing.get(id) !== 'manual')
  const targetLinks = and(eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, target))
  if (inherited.length) {
    await tx.delete(wikiCardTopics).where(and(targetLinks, inArray(wikiCardTopics.topicId, inherited)))
    await applyTopicExclusions(tx, tenant, target, inherited, [])
  }
  const incoming = rows.filter(row => row.cardId === source && !blocked.has(asBrand<TopicId>(row.topicId)))
  const upgrades = incoming.filter(row => row.source === 'manual' && existing.get(row.topicId) === 'ai')
  if (upgrades.length) {
    await tx.update(wikiCardTopics).set({ source: 'manual' })
      .where(and(targetLinks, inArray(wikiCardTopics.topicId, upgrades.map(row => row.topicId))))
  }
  const added = incoming.filter(row => !existing.has(row.topicId))
  if (added.length) await tx.insert(wikiCardTopics).values(added.map(row => ({ ...row, userId, cardId: target })))
  return added.length
}

async function migrateEdges(tx: WikiTransaction, tenant: TenantContext, targetCardId: CardId, sourceCardId: CardId): Promise<number> {
  const ownedPeer = exists(tx.select({ id: wikiCards.id }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId),
    eq(wikiCards.id, sql`CASE WHEN ${wikiEdges.fromCardId} = ${sourceCardId} THEN ${wikiEdges.toCardId} ELSE ${wikiEdges.fromCardId} END`),
  )))
  const sourceEdges = await tx.select().from(wikiEdges).where(and(incidentEdges(tenant, sourceCardId), ownedPeer))
    .orderBy(asc(wikiEdges.id))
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
  tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, targetCardId: CardId, sourceCardId: CardId,
): Promise<DeleteCardImpact> {
  const needsSnapshot = sql`jsonb_typeof(${cardQuestions.questionJson}) = 'object' AND NOT (${cardQuestions.questionJson} ? 'wikiOrigin')`
  const versions = await tx.selectDistinct({
    versionNo: wikiCardVersions.versionNo, title: wikiCardVersions.title, filePath: wikiCardVersions.filePath,
  }).from(wikiCardVersions).innerJoin(cardQuestions, and(
    eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, sourceCardId),
    eq(wikiCardVersions.versionNo, cardQuestions.cardVersionNo), needsSnapshot,
  )).where(and(eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, sourceCardId)))
  const snapshots = Object.fromEntries(await Promise.all(versions.map(async ({ versionNo, title, filePath }) => {
    try {
      const { bodyMarkdown } = await readCardMarkdown(storage, tenant, filePath, sourceCardId)
      return [versionNo, { title, bodyMarkdown }] as const
    } catch (_error) {
      // Preserve the question's provenance even if its historical file is missing or unreadable.
      return [versionNo, null] as const
    }
  })))
  const questions = await tx.update(cardQuestions).set({
    cardId: targetCardId,
    // A null snapshot records missing history without attributing a later card's version to this question.
    questionJson: sql`
      CASE WHEN ${needsSnapshot}
      THEN ${cardQuestions.questionJson} || jsonb_build_object('wikiOrigin', jsonb_build_object(
        'cardId', ${cardQuestions.cardId}, 'versionNo', ${cardQuestions.cardVersionNo},
        'snapshot', (${JSON.stringify(snapshots)}::jsonb -> ${cardQuestions.cardVersionNo}::text)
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

  const topicCount = await migrateTopics(tx, tenant, targetCardId, sourceCardId)
  const edgeCount = await migrateEdges(tx, tenant, targetCardId, sourceCardId)
  return { questionCount: questions.length, wrongBookCount: wrongEntries.length, attemptCount: attempts.length,
    topicCount, edgeCount }
}
