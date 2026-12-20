import { createHash } from 'node:crypto'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { asBrand, assertNever, type CardId, type TopicId, type TopicSuggestionId } from '@zhizhi/brand'
import {
  WikiTopicSuggestionSchema, type TenantContext, type WikiTopic, type WikiTopicDecision, type WikiTopicSuggestion,
} from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiTopicDecisions, wikiTopics } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'
import { syncTopicDirectories, writeTopicFile } from './index-service.ts'
import { extractSearchTerms } from './search-terms.ts'
import { syncCardTopicHeader } from './service.ts'
import type { WikiWorkerDeps } from './summary-worker.ts'
import { assertTopicPlacement, recordTopicChanges } from './topic-changes.ts'
import { buildTopicFilePath } from './topic-md.ts'
import type { TopicOutput } from './topic-model.ts'
import { refreshTopicEmbedding } from './wiki-embedding.ts'
import {
  applyTopicExclusions, insertWikiLog, ownedTopic, readTopicMarkdown, withWikiWrite, type WikiFileWrites, type WikiTransaction,
} from './wiki-store.ts'

type Proposal = TopicOutput['suggestions'][number]
  | { kind: 'guide'; guide: string; reason: string }
  | { kind: 'detach'; cardId: CardId; reason: string }

const PreviewSchema = WikiTopicSuggestionSchema.extend({ sourceVersion: z.int(), targetVersion: z.int().nullable() })
type Preview = z.infer<typeof PreviewSchema>

async function snapshot(tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, topicId: TopicId) {
  const [row] = await tx.select().from(wikiTopics).where(ownedTopic(tenant, topicId))
  if (!row) return undefined
  const { guideMarkdown } = await readTopicMarkdown(storage, tenant, row.filePath, topicId)
  const parent = row.parentTopicId === null ? null : asBrand<TopicId>(row.parentTopicId)
  const members = await tx.select({
    cardId: wikiCardTopics.cardId, source: wikiCardTopics.source, sortOrder: wikiCardTopics.sortOrder, title: wikiCards.title,
  }).from(wikiCardTopics).innerJoin(wikiCards, and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, wikiCardTopics.cardId)))
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, topicId))).orderBy(asc(wikiCardTopics.cardId))
  const children = await tx.select({ id: wikiTopics.id, title: wikiTopics.title }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.parentTopicId, topicId))).orderBy(asc(wikiTopics.id))
  return { row, guideMarkdown, parent, members, children, topicId }
}
type Snapshot = NonNullable<Awaited<ReturnType<typeof snapshot>>>

async function describe(tx: WikiTransaction, tenant: TenantContext, source: Snapshot, target: Snapshot | undefined, proposal: Proposal) {
  const { row, parent, topicId, members, children, guideMarkdown } = source
  const count = `涉及 ${members.length} 张直挂知识卡和 ${children.length} 个直接子主题。`
  switch (proposal.kind) {
    case 'rename': {
      const title = proposal.title
      if (!title || title === row.title) return
      await assertTopicPlacement(tx, tenant, topicId, parent, title)
      return { targetTitle: title, impact: count + '同步更新卡片上的主题名称。' }
    }
    case 'move': {
      if (proposal.targetId === undefined || proposal.targetId === parent) return
      await assertTopicPlacement(tx, tenant, topicId, proposal.targetId, row.title)
      return { targetId: proposal.targetId, targetTitle: target?.row.title ?? '顶层', impact: count + '整个分支一起移动。' }
    }
    case 'delete':
      if (members.length || children.length) return
      return { proposedGuide: '', impact: '删除空主题及其导读。' }
    case 'guide':
      if (!proposal.guide.trim() || proposal.guide === guideMarkdown) return
      return { proposedGuide: proposal.guide, impact: '替换当前手写导读，后续由 AI 随内容更新。' }
    case 'detach': {
      const card = members.find(link => link.cardId === proposal.cardId && link.source === 'manual')
      if (!card) return
      return { cardId: proposal.cardId, impact: `移除「${card.title}」的这条归属，保留知识卡及其其他主题。` }
    }
    case 'merge': {
      if (!target || target.topicId === topicId) return
      for (const child of children) {
        await assertTopicPlacement(tx, tenant, asBrand<TopicId>(child.id), target.topicId, child.title)
      }
      const total = new Set([...members, ...target.members].map(link => link.cardId)).size
      const proposedGuide = [...new Set([target.guideMarkdown, guideMarkdown].filter(Boolean))].join('\n\n')
      const impact = `双方各有 ${members.length} 和 ${target.members.length} 张直挂卡，合并去重后共 ${total} 张。`
        + `${children.length} 个子主题移入「${target.row.title}」，保留子主题的归属。`
      return { targetId: target.topicId, targetTitle: target.row.title, currentGuide: target.guideMarkdown, proposedGuide, impact }
    }
    default: return assertNever(proposal)
  }
}

async function preview(
  tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, topicId: TopicId, proposal: Proposal,
) {
  const source = await snapshot(tx, storage, tenant, topicId)
  if (!source) return
  const targetId = 'targetId' in proposal ? proposal.targetId : undefined
  const target = targetId ? await snapshot(tx, storage, tenant, targetId) : undefined
  if (targetId && !target) return
  const details = await describe(tx, tenant, source, target, proposal).catch((error: unknown) => {
    if (error instanceof ZhizhiError && (error.code === 'CONFLICT' || error.code === 'NOT_FOUND')) return undefined
    throw error
  })
  if (!details) return
  // 模型理由可能改写，只有操作、内容或相关版本改变后才再次展示已忽略的建议。
  const version = ({ row, members, children, guideMarkdown }: Snapshot) =>
    [row.id, row.title, row.parentTopicId, row.revision, members, children, guideMarkdown]
  const revision = createHash('sha256').update(JSON.stringify([
    tenant.userId, proposal.kind, details, version(source), target && version(target),
  ])).digest('hex')
  const item: Preview = {
    id: asBrand<TopicSuggestionId>('suggest_' + revision), revision, topicId, title: source.row.title,
    kind: proposal.kind, reason: proposal.reason, sourceVersion: source.row.revision, targetVersion: target?.row.revision ?? null,
    currentGuide: source.guideMarkdown, proposedGuide: source.guideMarkdown, ...details,
  }
  return { item, source, target }
}

export async function proposeTopic(
  tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, topicId: TopicId, proposal: Proposal,
): Promise<void> {
  const result = await preview(tx, storage, tenant, topicId, proposal)
  if (!result) return
  const { item } = result
  await tx.insert(wikiTopicDecisions).values({
    userId: tenant.userId, kind: 'suggestion', id: item.id, topicId, cardId: item.cardId, payload: item,
  }).onConflictDoNothing()
}

export async function listSuggestions(tx: WikiTransaction, tenant: TenantContext): Promise<WikiTopicSuggestion[]> {
  const rows = await tx.select({ payload: wikiTopicDecisions.payload }).from(wikiTopicDecisions).where(and(
    eq(wikiTopicDecisions.userId, tenant.userId), eq(wikiTopicDecisions.kind, 'suggestion'), eq(wikiTopicDecisions.status, 'pending'),
  )).orderBy(asc(wikiTopicDecisions.id))
  if (!rows.length) return []
  const items = rows.map(({ payload }) => PreviewSchema.parse(payload))
  const ids = new Set(items.flatMap(item => item.targetId ? [item.topicId, item.targetId] : [item.topicId]))
  const versions = await tx.select({ id: wikiTopics.id, version: wikiTopics.revision }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), inArray(wikiTopics.id, [...ids])))
  const current = new Map(versions.map(({ id, version }) => [id, version]))
  return items.filter(item => current.get(item.topicId) === item.sourceVersion &&
    (!item.targetId || current.get(item.targetId) === item.targetVersion)).map(item => WikiTopicSuggestionSchema.parse(item))
}

function stale(): never {
  throw new ZhizhiError({ code: 'CONFLICT', message: '主题或成员已有变化，请重新整理后查看建议。' })
}

function proposalFrom(item: WikiTopicSuggestion): Proposal {
  const { reason, kind, targetId, targetTitle } = item
  if (kind === 'guide') return { kind, guide: item.proposedGuide, reason }
  if (kind === 'detach') return { kind, cardId: item.cardId ?? stale(), reason }
  if (kind === 'rename') return { kind, title: targetTitle, reason }
  return { kind, reason, targetId }
}

// before 由同一写事务在 AI 更新前读取。人工改动导致的过期项和已忽略项均已从中剔除。
export async function rebaseSuggestions(
  tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, before: WikiTopicSuggestion[],
): Promise<void> {
  if (!before.length) return
  const fresh = await listSuggestions(tx, tenant)
  for (const previous of before) {
    const covered = fresh.some(item => item.topicId === previous.topicId && item.kind === previous.kind &&
      item.cardId === previous.cardId && item.targetId === previous.targetId)
    if (covered) continue
    await proposeTopic(tx, storage, tenant, previous.topicId, proposalFrom(previous))
  }
}

interface Write {
  tx: WikiTransaction
  files: WikiFileWrites
  storage: StorageProvider
  tenant: TenantContext
}

async function merge(write: Write, source: Snapshot, target: Snapshot) {
  const { tx, files, tenant, storage } = write
  const { userId } = tenant
  const topicId = target.topicId
  // 任一侧为人工归属时继续保护。合并只读取当前关系，历史排除单独继承。
  await tx.execute(sql`
    INSERT INTO wiki_card_topics (user_id, topic_id, card_id, source, sort_order)
    SELECT user_id, ${topicId}, card_id, source, sort_order FROM wiki_card_topics
      WHERE user_id = ${userId} AND topic_id = ${source.topicId}
    ON CONFLICT (card_id, topic_id) DO UPDATE SET source = 'manual'
      WHERE wiki_card_topics.user_id = ${userId} AND excluded.source = 'manual'
  `)
  await tx.execute(sql`
    INSERT INTO wiki_topic_decisions (user_id, id, kind, card_id, topic_id, status)
    SELECT user_id, 'exclude:' || card_id || ':' || ${topicId}, 'exclude', card_id, ${topicId}, 'accepted'
    FROM wiki_topic_decisions d
    WHERE user_id = ${userId} AND topic_id = ${source.topicId} AND kind = 'exclude' AND card_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM wiki_card_topics c
        WHERE c.user_id = ${userId} AND c.topic_id = ${topicId} AND c.card_id = d.card_id)
    ON CONFLICT DO NOTHING
  `)
  await tx.update(wikiTopics).set({ parentTopicId: topicId })
    .where(and(eq(wikiTopics.userId, userId), eq(wikiTopics.parentTopicId, source.topicId)))
  const childIds = source.children.map(({ id }) => asBrand<TopicId>(id))
  await syncTopicDirectories(tx, files, storage, tenant, childIds)
  return childIds
}

async function apply(
  write: Write, { source, target, item }: NonNullable<Awaited<ReturnType<typeof preview>>>,
): Promise<WikiTopic | undefined> {
  const { tx, files, storage, tenant } = write
  const { kind, topicId, proposedGuide } = item
  const reason = 'accepted_' + kind
  const review = source.parent ? [source.parent] : []
  if (kind === 'detach') {
    const cardId = item.cardId ?? stale()
    await tx.delete(wikiCardTopics).where(and(eq(wikiCardTopics.userId, tenant.userId),
      eq(wikiCardTopics.cardId, cardId), eq(wikiCardTopics.topicId, topicId)))
    await applyTopicExclusions(tx, tenant, cardId, [topicId], [])
    await syncCardTopicHeader(tx, files, storage, tenant, cardId)
    await syncTopicDirectories(tx, files, storage, tenant, [topicId])
    await recordTopicChanges(tx, tenant, { reason, review: [topicId], payload: { cardId } })
    await insertWikiLog(tx, tenant, 'card_topics_updated', { type: 'card', id: cardId }, '确认移除归属「' + item.title + '」')
    return
  }
  if (kind === 'merge') review.push(...await merge(write, source, target ?? stale()))
  if (kind === 'delete' || kind === 'merge') {
    await tx.delete(wikiTopics).where(ownedTopic(tenant, topicId))
    files.deleteAfterCommit(source.row.filePath)
    await insertWikiLog(tx, tenant, 'topic_deleted', { type: 'topic', id: topicId }, '确认移除主题「' + item.title + '」。' + item.impact)
  }
  if (kind === 'delete') {
    await recordTopicChanges(tx, tenant, { reason, review, payload: { topicId } })
    return
  }
  const kept = kind === 'merge' ? target ?? stale() : source
  const { row, topicId: id } = kept
  const title = kind === 'rename' ? item.targetTitle ?? stale() : row.title
  const filePath = buildTopicFilePath(tenant.userId, title, id)
  const parentTopicId = kind === 'move' ? item.targetId ?? null : kept.parent
  const embeddingChanged = title !== row.title || proposedGuide !== kept.guideMarkdown
  const manualGuide = [source, kept].some(topic => topic.guideMarkdown.trim() && topic.row.guideSource === 'manual')
  const guideSource = kind === 'guide' ? 'ai' : !proposedGuide ? 'empty' : manualGuide ? 'manual' : 'ai'
  const [updated] = await tx.update(wikiTopics).set({
    title, parentTopicId, filePath, guideSource, searchTerms: extractSearchTerms(proposedGuide),
    embedding: embeddingChanged ? null : undefined,
  }).where(ownedTopic(tenant, id)).returning()
  if (!updated) stale()
  if (filePath !== row.filePath) await files.move(row.filePath, filePath)
  const cards = await writeTopicFile(tx, files, tenant, updated, proposedGuide)
  if (kind === 'rename' || kind === 'merge') {
    for (const member of source.members) await syncCardTopicHeader(tx, files, storage, tenant, asBrand<CardId>(member.cardId))
  }
  const match = kind === 'merge' ? [] : [id]
  await recordTopicChanges(tx, tenant, {
    reason, review: [...review, id], match,
    payload: { topicId, previousTitle: source.row.title, previousParent: source.parent, previousGuide: kept.guideMarkdown },
  })
  await insertWikiLog(tx, tenant, 'topic_updated', { type: 'topic', id }, '确认更新「' + title + '」。' + item.impact)
  if (embeddingChanged) {
    return { id, title, guideMarkdown: proposedGuide, parentTopicId, createdAt: row.createdAt.toISOString(), cardCount: cards.length }
  }
}

export async function decideSuggestion(
  deps: WikiWorkerDeps, tenant: TenantContext, id: TopicSuggestionId, input: WikiTopicDecision,
): Promise<void> {
  const { dbHandle, storage, embeddingProvider } = deps
  const changed = await withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
    const where = and(eq(wikiTopicDecisions.userId, tenant.userId), eq(wikiTopicDecisions.kind, 'suggestion'),
      eq(wikiTopicDecisions.id, id), eq(wikiTopicDecisions.status, 'pending'))
    const [row] = await tx.select({ payload: wikiTopicDecisions.payload }).from(wikiTopicDecisions).where(where)
    if (!row) throw new ZhizhiError({ code: 'NOT_FOUND', message: '主题建议不存在或已处理。' })
    const previous = PreviewSchema.parse(row.payload)
    if (previous.revision !== input.revision) stale()
    const current = await preview(tx, storage, tenant, previous.topicId, proposalFrom(previous))
    if (!current || current.item.revision !== input.revision) stale()
    const status = input.action === 'accept' ? 'accepted' : 'ignored'
    await tx.update(wikiTopicDecisions).set({ status }).where(where)
    if (status === 'accepted') return apply({ tx, files, storage, tenant }, current)
    return undefined
  })
  if (changed && embeddingProvider?.isEnabled) {
    void refreshTopicEmbedding(dbHandle, tenant, embeddingProvider, changed, storage).catch(() => {
      console.error('Could not store Wiki topic embedding', { topicId: changed.id })
    })
  }
}
