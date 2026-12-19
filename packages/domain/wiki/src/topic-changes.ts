import { and, eq, inArray, sql } from 'drizzle-orm'
import { asBrand, type CardId, type TopicId, type TopicRunId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { wikiTopicChanges, wikiTopics } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { WikiTransaction } from './wiki-store.ts'

export function normalizeTopicTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
}

export async function assertTopicPlacement(
  tx: WikiTransaction, tenant: TenantContext, topicId: TopicId, parentTopicId: TopicId | null, title: string,
): Promise<void> {
  const topics = await tx.select({ id: wikiTopics.id, parent: wikiTopics.parentTopicId, title: wikiTopics.title })
    .from(wikiTopics).where(eq(wikiTopics.userId, tenant.userId))
  const parents = new Map(topics.map(topic => [topic.id, topic.parent]))
  if (parentTopicId !== null && !parents.has(parentTopicId)) {
    throw new ZhizhiError({ code: 'NOT_FOUND', message: '父主题不存在' })
  }
  const key = normalizeTopicTitle(title)
  if (topics.some(topic => topic.id !== topicId && topic.parent === parentTopicId && normalizeTopicTitle(topic.title) === key)) {
    throw new ZhizhiError({ code: 'CONFLICT', message: '该层级已有同名主题' })
  }
  // Allow old deep branches to be read or renamed without making the tree deeper.
  if (parents.get(topicId) === parentTopicId) return
  const path = new Set<string>([topicId])
  let ancestor: string | null = parentTopicId
  while (ancestor !== null) {
    if (path.has(ancestor)) throw new ZhizhiError({ code: 'CONFLICT', message: '主题不能移动到自己或自己的子主题下' })
    path.add(ancestor)
    const next = parents.get(ancestor)
    if (next === undefined) throw new ZhizhiError({ code: 'CONFLICT', message: '父主题路径不完整' })
    ancestor = next
  }
  // Moving a branch must also leave room for its deepest descendant.
  let branch = new Set<string>([topicId])
  for (let depth = path.size; branch.size > 0; depth += 1) {
    if (depth > 3) throw new ZhizhiError({ code: 'CONFLICT', message: '主题最多支持三级' })
    branch = new Set(topics.filter(t => t.parent !== null && branch.has(t.parent)).map(t => t.id))
  }
}

// UNION also terminates for a cyclic branch in imported data.
export function topicScope(tenant: TenantContext, root: TopicId | typeof wikiTopics.id) {
  return sql`(WITH RECURSIVE scope(id) AS (
    SELECT t.id FROM wiki_topics t WHERE t.user_id = ${tenant.userId} AND t.id = ${root}
    UNION
    SELECT t.id FROM wiki_topics t JOIN scope s ON t.parent_topic_id = s.id WHERE t.user_id = ${tenant.userId}
  ) SELECT id FROM scope)`
}

interface TopicChanges {
  reason: string
  cards?: readonly CardId[]
  match?: readonly TopicId[]
  review?: readonly TopicId[]
  payload?: Record<string, unknown>
  runId?: TopicRunId
}

/** Use the same transaction as the content change, including the old parent on moves. */
export async function recordTopicChanges(tx: WikiTransaction, tenant: TenantContext, input: TopicChanges): Promise<void> {
  const { userId } = tenant
  const { reason, runId, payload = {} } = input
  const match = new Set(input.match)
  const affected = [...new Set([...match, ...(input.review ?? [])])]
  const reviewed = affected.length === 0 ? [] : await tx.update(wikiTopics)
    .set({ revision: sql`${wikiTopics.revision} + 1` })
    .where(and(eq(wikiTopics.userId, userId), inArray(wikiTopics.id, sql`(
      WITH RECURSIVE affected(id, parent_id) AS (
        SELECT id, parent_topic_id FROM wiki_topics WHERE user_id = ${userId} AND id IN ${affected}
        UNION
        SELECT t.id, t.parent_topic_id FROM wiki_topics t JOIN affected a ON t.id = a.parent_id WHERE t.user_id = ${userId}
      ) SELECT id FROM affected
    )`))).returning()
  const rows: (typeof wikiTopicChanges.$inferInsert)[] = []
  for (const objectId of new Set(input.cards)) rows.push({ userId, runId, kind: 'card', objectId, reason, payload })
  for (const { id: objectId } of reviewed) {
    if (match.has(asBrand<TopicId>(objectId))) rows.push({ userId, runId, kind: 'match', objectId, reason, payload })
    rows.push({ userId, runId, kind: 'review', objectId, reason, payload })
  }
  if (rows.length > 0) await tx.insert(wikiTopicChanges).values(rows)
}
