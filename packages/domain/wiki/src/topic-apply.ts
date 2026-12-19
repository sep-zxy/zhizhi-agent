import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { asBrand, mintTopicId, type TopicId, type TopicRunId } from '@zhizhi/brand'
import type { TenantContext, WikiTopic } from '@zhizhi/contracts'
import { wikiCardTopics, wikiTopicChanges, wikiTopicDecisions, wikiTopics } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'
import { syncTopicDirectories, writeTopicFile } from './index-service.ts'
import { extractSearchTerms } from './search-terms.ts'
import { syncCardTopicHeader } from './service.ts'
import { assertTopicPlacement, normalizeTopicTitle, recordTopicChanges } from './topic-changes.ts'
import { buildTopicFilePath } from './topic-md.ts'
import type { TopicInput, TopicOutput } from './topic-model.ts'
import { listSuggestions, proposeTopic, rebaseSuggestions } from './topic-suggestions.ts'
import { insertWikiLog, ownedTopic, readTopicMarkdown, type WikiFileWrites, type WikiTransaction } from './wiki-store.ts'

type Assignment = TopicOutput['assignments'][number]
type Proposal = Parameters<typeof proposeTopic>[4]
interface Write {
  runId: TopicRunId | undefined
  tx: WikiTransaction
  files: WikiFileWrites
  storage: StorageProvider
  tenant: TenantContext
  changed: Set<TopicId>
  created: TopicId[]
  embeddings: WikiTopic[]
  proposals: [TopicId, Proposal][]
}

async function resolveTopic(write: Write, { title, parentTopicId, guide }: Assignment['create'][number]) {
  const { tx, files, tenant } = write
  const siblings = await tx.select({ id: wikiTopics.id, title: wikiTopics.title }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), parentTopicId === null
      ? isNull(wikiTopics.parentTopicId) : eq(wikiTopics.parentTopicId, parentTopicId)))
  const matches = siblings.filter(row => normalizeTopicTitle(row.title) === normalizeTopicTitle(title))
  const [first] = matches
  if (first) {
    const id = asBrand<TopicId>(first.id)
    if (matches.length === 1) return id
    for (const other of matches.slice(1)) {
      write.proposals.push([asBrand<TopicId>(other.id), { kind: 'merge', targetId: id, reason: '同一层级存在多个同名主题。' }])
    }
    return null
  }
  const id = mintTopicId()
  await assertTopicPlacement(tx, tenant, id, parentTopicId, title)
  const [topic] = await tx.insert(wikiTopics).values({ userId: tenant.userId, id, parentTopicId, title,
    filePath: buildTopicFilePath(tenant.userId, title, id), guideSource: 'ai', searchTerms: extractSearchTerms(guide) }).returning()
  if (!topic) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: '创建主题失败' })
  await writeTopicFile(tx, files, tenant, topic, guide)
  await insertWikiLog(tx, tenant, 'topic_created', { type: 'topic', id }, 'AI 创建主题「' + title + '」')
  write.created.push(id)
  write.embeddings.push({ id, title, parentTopicId, guideMarkdown: guide, cardCount: 1, createdAt: topic.createdAt.toISOString() })
  return id
}

async function assign(write: Write, assignment: Assignment) {
  const { tx, files, storage, tenant } = write
  const { cardId, add, remove, create } = assignment
  const { userId } = tenant
  const existing = await tx.select().from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, cardId)))
  const exclusions = await tx.select({ topic: wikiTopicDecisions.topicId }).from(wikiTopicDecisions)
    .where(and(eq(wikiTopicDecisions.userId, userId), eq(wikiTopicDecisions.kind, 'exclude'), eq(wikiTopicDecisions.cardId, cardId)))
  // A decision already made in this run wins over a later conflicting review.
  const prior = write.runId ? await tx.select({ id: wikiTopicDecisions.topicId }).from(wikiTopicDecisions).where(and(
    eq(wikiTopicDecisions.userId, userId), eq(wikiTopicDecisions.kind, 'pair'),
    eq(wikiTopicDecisions.cardId, cardId), eq(wikiTopicDecisions.status, write.runId),
  )) : []
  const decided = new Set(prior.map(row => row.id))
  const additions = new Set(add)
  for (const candidate of create) {
    const topicId = await resolveTopic(write, candidate)
    if (topicId) additions.add(topicId)
  }
  const added: TopicId[] = []
  let order = Math.max(-1, ...existing.map(e => e.sortOrder))
  for (const topicId of additions) {
    if (decided.has(topicId) || exclusions.some(e => e.topic === topicId) || existing.some(e => e.topicId === topicId)) continue
    await tx.insert(wikiCardTopics).values({ userId, cardId, topicId, source: 'ai', sortOrder: ++order })
    added.push(topicId)
  }
  const removed: TopicId[] = []
  for (const topicId of new Set(remove)) {
    const link = existing.find(e => e.topicId === topicId)
    if (!link || decided.has(topicId) || additions.has(topicId)) continue
    if (link.source === 'manual') {
      write.proposals.push([topicId, { kind: 'detach', cardId, reason: 'AI 建议取消这条人工指定的归属。' }])
      continue
    }
    if (additions.size > 0 && !added.length && !existing.some(e => additions.has(asBrand<TopicId>(e.topicId)))) continue
    await tx.delete(wikiCardTopics).where(and(eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, cardId),
      eq(wikiCardTopics.topicId, topicId), eq(wikiCardTopics.source, 'ai')))
    removed.push(topicId)
  }
  if (added.length || removed.length) {
    if (write.runId) {
      const pairs = [...added, ...removed].map(topicId => ({ userId, id: 'pair:' + cardId + ':' + topicId,
        cardId, topicId, kind: 'pair', status: write.runId }))
      await tx.insert(wikiTopicDecisions).values(pairs).onConflictDoUpdate({
        target: [wikiTopicDecisions.userId, wikiTopicDecisions.id], set: { status: write.runId },
      })
    }
    for (const id of [...added, ...removed]) write.changed.add(id)
    await syncCardTopicHeader(tx, files, storage, tenant, cardId)
    await insertWikiLog(tx, tenant, 'card_topics_updated', { type: 'card', id: cardId },
      'AI 调整归属 ' + JSON.stringify({ added, removed }))
  }
  return added
}

async function updateGuide(write: Write, id: TopicId, guide: string) {
  const { tx, files, storage, tenant } = write
  const [topic] = await tx.select().from(wikiTopics).where(ownedTopic(tenant, id))
  if (!topic) return
  const previous = await readTopicMarkdown(storage, tenant, topic.filePath, id)
  if (previous.guideMarkdown.trim() === guide.trim()) return
  if (topic.guideSource === 'manual' && previous.guideMarkdown.trim()) {
    write.proposals.push([id, { kind: 'guide', guide, reason: '主题内容有变化，建议更新手写导读。' }])
    return
  }
  await tx.update(wikiTopics).set({ guideSource: 'ai', searchTerms: extractSearchTerms(guide), embedding: null,
    revision: sql`${wikiTopics.revision} + 1` }).where(ownedTopic(tenant, id))
  const cards = await writeTopicFile(tx, files, tenant, topic, guide)
  await insertWikiLog(tx, tenant, 'topic_updated', { type: 'topic', id }, 'AI 更新导读 ' + JSON.stringify({ before: previous.guideMarkdown }))
  write.embeddings.push({ id, title: topic.title, parentTopicId: topic.parentTopicId ? asBrand<TopicId>(topic.parentTopicId) : null,
    guideMarkdown: guide, createdAt: topic.createdAt.toISOString(), cardCount: cards.length })
}

export async function applyTopics(
  tx: WikiTransaction, files: WikiFileWrites, storage: StorageProvider, tenant: TenantContext,
  input: TopicInput, output: TopicOutput, runId: TopicRunId | undefined, writeGuide: boolean,
) {
  const write: Write = { tx, files, storage, tenant, runId, changed: new Set(), created: [], embeddings: [], proposals: [] }
  const before = await listSuggestions(tx, tenant)
  const assignments = []
  for (const assignment of output.assignments) {
    const added = await assign(write, assignment)
    const card = input.cards.find(c => c.id === assignment.cardId)
    if (!card) continue
    for (const topicId of added) {
      const [topic] = await tx.select({ title: wikiTopics.title }).from(wikiTopics).where(ownedTopic(tenant, topicId))
      if (topic) assignments.push({ cardId: card.id, cardTitle: card.title, topicId, topicTitle: topic.title })
    }
  }
  // When both sides changed, the card decision already considered these pending topics.
  const card = input.cards[0]
  if (runId && input.mode === 'card' && card && input.topics.length) {
    const matches = await tx.selectDistinct({ topicId: wikiTopicChanges.objectId }).from(wikiTopicChanges).where(and(
      eq(wikiTopicChanges.userId, tenant.userId), eq(wikiTopicChanges.kind, 'match'), eq(wikiTopicChanges.done, false),
      inArray(wikiTopicChanges.objectId, input.topics.map(topic => topic.id)),
    ))
    if (matches.length) {
      await tx.insert(wikiTopicDecisions).values(matches.map(({ topicId }) => ({
        userId: tenant.userId, id: 'pair:' + card.id + ':' + topicId, kind: 'pair', status: runId, cardId: card.id, topicId,
      }))).onConflictDoUpdate({ target: [wikiTopicDecisions.userId, wikiTopicDecisions.id], set: { status: runId } })
    }
  }
  if (write.changed.size) {
    await syncTopicDirectories(tx, files, storage, tenant, [...write.changed])
    await recordTopicChanges(tx, tenant, { reason: 'ai', match: write.created, review: [...write.changed], ...(runId && { runId }) })
  }
  if (input.focus && input.mode === 'review') {
    if (writeGuide && output.guide) await updateGuide(write, input.focus, output.guide)
    for (const suggestion of output.suggestions) write.proposals.push([input.focus, suggestion])
  }
  for (const [topicId, proposal] of write.proposals) await proposeTopic(tx, storage, tenant, topicId, proposal)
  if (before.length) await rebaseSuggestions(tx, storage, tenant, before)
  return { assignments, created: write.created.length, embeddings: write.embeddings }
}
