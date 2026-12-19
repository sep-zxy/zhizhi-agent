import { and, asc, eq, gt, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { asBrand, type CardId, type TopicId, type TopicRunId } from '@zhizhi/brand'
import { WikiCardIdSchema, type TenantContext } from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiTopicChanges, wikiTopics } from '@zhizhi/db'
import type { StorageProvider } from '@zhizhi/storage'
import { findMatchingCards, findMatchingTopics, findSimilarTopics } from './topic-candidates.ts'
import type { TopicInput } from './topic-model.ts'
import { ownedTopic, readCardMarkdown, readTopicExclusions, readTopicMarkdown, type WikiTransaction } from './wiki-store.ts'

export type Change = typeof wikiTopicChanges.$inferSelect
const Progress = z.object({
  after: z.object({ score: z.number(), cardId: WikiCardIdSchema }).optional(),
  member: WikiCardIdSchema.optional(),
  draft: z.string().optional(),
  candidateTopics: z.array(z.string()).optional(),
}).passthrough()
const batch = 10

// Check the exact model inputs again after releasing the account lock for inference.
export async function revisionOf(tx: WikiTransaction, tenant: TenantContext, input: TopicInput) {
  const cardIds = input.cards.map(c => c.id)
  const ids = input.topics.map(t => t.id)
  const cards = await tx.select({ id: wikiCards.id, hash: wikiCards.contentHash, version: wikiCards.currentVersionNo,
    title: wikiCards.title, summary: wikiCards.summary }).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), inArray(wikiCards.id, cardIds))).orderBy(asc(wikiCards.id))
  const links = await tx.select().from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, tenant.userId), inArray(wikiCardTopics.cardId, cardIds)))
    .orderBy(asc(wikiCardTopics.cardId), asc(wikiCardTopics.topicId))
  const topics = await tx.select({ id: wikiTopics.id, revision: wikiTopics.revision }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), inArray(wikiTopics.id, ids))).orderBy(asc(wikiTopics.id))
  return JSON.stringify([cards, links, topics])
}

async function readCards(tx: WikiTransaction, tenant: TenantContext, storage: StorageProvider, ids: CardId[], body: boolean) {
  const rows = await tx.select({ id: wikiCards.id, title: wikiCards.title, summary: wikiCards.summary, path: wikiCards.filePath })
    .from(wikiCards).where(and(eq(wikiCards.userId, tenant.userId), inArray(wikiCards.id, ids)))
  const links = await tx.select().from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, tenant.userId), inArray(wikiCardTopics.cardId, ids))).orderBy(asc(wikiCardTopics.topicId))
  const cards: TopicInput['cards'] = []
  for (const id of ids) {
    const row = rows.find(c => c.id === id)
    if (!row) continue
    const topicIds = links.filter(l => l.cardId === id).map(l => asBrand<TopicId>(l.topicId))
    const card = { id, title: row.title, summary: row.summary, topicIds }
    cards.push(body ? { ...card, body: (await readCardMarkdown(storage, tenant, row.path, id)).bodyMarkdown } : card)
  }
  return cards
}

async function readTopics(tx: WikiTransaction, tenant: TenantContext, storage: StorageProvider, ids: TopicId[]) {
  const topics: TopicInput['topics'] = []
  const rows = await tx.select({ id: wikiTopics.id, title: wikiTopics.title, parent: wikiTopics.parentTopicId, path: wikiTopics.filePath })
    .from(wikiTopics).where(and(eq(wikiTopics.userId, tenant.userId), inArray(wikiTopics.id, ids)))
  for (const id of new Set(ids)) {
    const row = rows.find(t => t.id === id)
    if (!row) continue
    const { guideMarkdown } = await readTopicMarkdown(storage, tenant, row.path, id)
    topics.push({ id, title: row.title, guide: guideMarkdown.slice(0, 600),
      parentTopicId: row.parent === null ? null : asBrand<TopicId>(row.parent) })
  }
  return topics
}

export async function prepareTopicInput(
  tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, change: Change, runId?: TopicRunId,
) {
  const { kind: mode, objectId } = change
  const progress = Progress.parse(change.payload)
  const input: TopicInput = { mode, cards: [], topics: [] }
  let candidates: Awaited<ReturnType<typeof findMatchingCards>> = []
  let more = false
  let hasChildren = false
  if (mode === 'card') {
    const cardId = asBrand<CardId>(objectId)
    input.cards = await readCards(tx, tenant, storage, [cardId], true)
    const card = input.cards[0]
    if (!card) return null
    if (progress.candidateTopics?.length) card.hints = progress.candidateTopics
    const topics = await findMatchingTopics(tx, tenant, cardId)
    // A specific skill can belong to a broader field with no words in common.
    if (topics.length < 20) {
      const blocked = new Set(await readTopicExclusions(tx, tenant, cardId))
      const roots = await tx.select({ id: wikiTopics.id }).from(wikiTopics)
        .where(and(eq(wikiTopics.userId, tenant.userId), isNull(wikiTopics.parentTopicId)))
        .orderBy(asc(wikiTopics.title), asc(wikiTopics.id)).limit(20)
      for (const root of roots) {
        const id = asBrand<TopicId>(root.id)
        if (!blocked.has(id) && !topics.includes(id)) topics.push(id)
      }
    }
    input.topics = await readTopics(tx, tenant, storage, [...card.topicIds, ...topics.slice(0, 20)])
  } else {
    const focus = asBrand<TopicId>(objectId)
    input.focus = focus
    const [topic] = await tx.select({ parent: wikiTopics.parentTopicId }).from(wikiTopics).where(ownedTopic(tenant, focus))
    if (!topic) return null
    if (mode === 'match') {
      candidates = await findMatchingCards(tx, tenant, focus, progress.after, batch + 1, runId)
      if (!candidates.length) return null
      more = candidates.length > batch
      input.cards = await readCards(tx, tenant, storage, candidates.slice(0, batch).map(c => c.cardId), false)
      input.topics = await readTopics(tx, tenant, storage, [focus])
    } else {
      const members = await tx.select({ id: wikiCardTopics.cardId }).from(wikiCardTopics)
        .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, focus),
          progress.member ? gt(wikiCardTopics.cardId, progress.member) : undefined))
        .orderBy(asc(wikiCardTopics.cardId)).limit(batch + 1)
      more = members.length > batch
      const children = await tx.select({ id: wikiTopics.id }).from(wikiTopics)
        .where(and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.parentTopicId, focus))).orderBy(asc(wikiTopics.id))
      hasChildren = children.length > 0
      const similar = await findSimilarTopics(tx, tenant, focus)
      if (!members.length && !hasChildren && !similar.length && !progress.draft) return null
      input.cards = await readCards(tx, tenant, storage, members.slice(0, batch).map(c => asBrand<CardId>(c.id)), false)
      input.topics = await readTopics(tx, tenant, storage, [focus, ...(topic.parent ? [asBrand<TopicId>(topic.parent)] : []),
        ...children.map(c => asBrand<TopicId>(c.id)), ...similar.slice(0, 12)])
      const current = input.topics[0]
      if (progress.draft && current) current.guide = progress.draft
    }
  }
  const fullSize = input.cards.length
  function nextPage(guide?: string) {
    if (!more && fullSize === input.cards.length) return null
    if (mode === 'match') return { ...progress, after: candidates[input.cards.length - 1] }
    return { ...progress, member: input.cards.at(-1)?.id, draft: guide ?? progress.draft }
  }
  return { input, hasChildren, nextPage }
}
