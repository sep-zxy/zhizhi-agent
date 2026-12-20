import { and, asc, cosineDistance, desc, eq, gt, lt, ne, notExists, or, sql } from 'drizzle-orm'
import { asBrand, type CardId, type TopicId, type TopicRunId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiTopicDecisions, wikiTopics } from '@zhizhi/db'
import { extractSearchTerms } from './search-terms.ts'
import { titleDiceSimilarity } from './similarity.ts'
import { ownedCard, ownedTopic, type WikiReader } from './wiki-store.ts'

export interface CardCandidate {
  cardId: CardId
  score: number
}

const HISTORY_THRESHOLD = 0.80

function semanticScore(field: typeof wikiCards.embedding | typeof wikiTopics.embedding, query: number[] | null) {
  if (query === null) return sql<number>`0::float8`
  const distance = cosineDistance(field, query)
  return sql<number>`CASE WHEN ${distance} < 1 THEN least(1, 1 - (${distance})) ELSE 0 END`
}

// pgvector 的单精度余弦会把 [0.8, 0.6] 对 [1, 0] 算成 0.8000000119。
// 只在门槛附近用存储分量的十进制值复算，最后仍按原始分数严格比较。
function historySimilarity(query: number[] | null) {
  const fast = semanticScore(wikiCards.embedding, query)
  if (query === null) return fast
  return sql<number>`CASE WHEN abs(${fast} - ${HISTORY_THRESHOLD}) < 0.00001 THEN (
    SELECT (sum(x*y) / nullif(sqrt(sum(x*x) * sum(y*y)), 0))::float8
    FROM unnest(${wikiCards.embedding}::real[]::text[]::numeric[],
      ${JSON.stringify(query)}::vector::real[]::text[]::numeric[]) AS components(x,y)
  ) ELSE ${fast} END`
}

// 分词沿用 Wiki 正文索引。每个词只按最强证据计一次，缺失词计零，避免仅命中“产品经理”就通过“AI 产品经理”。
function cardCoverage(words: string[]) {
  const contains = (field: typeof wikiCards.title | typeof wikiCards.summary) => sql`CASE
    WHEN word ~ '^[a-z0-9_-]+$' THEN lower(${field}) ~ ('(^|[^a-z0-9])' || word || '([^a-z0-9]|$)')
    ELSE strpos(lower(${field}), word) > 0 END`
  return sql<number>`(SELECT avg(CASE
    WHEN ${contains(wikiCards.title)} THEN 0.97
    WHEN ${contains(wikiCards.summary)} THEN 0.91
    WHEN strpos(' ' || ${wikiCards.searchTerms} || ' ', ' ' || word || ' ') > 0 THEN 0.83
    ELSE 0 END)::float8
    FROM jsonb_array_elements_text(${JSON.stringify(words)}::jsonb) AS terms(word))`
}

export async function findMatchingCards(
  db: WikiReader, tenant: TenantContext, topicId: TopicId, after: CardCandidate | undefined, limit: number,
  runId?: TopicRunId,
): Promise<CardCandidate[]> {
  const [topic] = await db.select({ title: wikiTopics.title, guide: wikiTopics.searchTerms, embedding: wikiTopics.embedding })
    .from(wikiTopics).where(ownedTopic(tenant, topicId))
  if (!topic) return []
  const terms = extractSearchTerms(topic.title).split(' ').filter(Boolean)
  const title = cardCoverage(terms.length ? terms : [topic.title.trim().toLowerCase()])
  const guide = topic.guide.split(' ').filter(Boolean)
  const guideScore = guide.length < 2 ? sql`0` : sql`0.9 * ${cardCoverage(guide)}`
  const semantic = historySimilarity(topic.embedding)
  const score = sql<number>`greatest(${title}, ${guideScore}, ${semantic})`
  const candidates = db.select({ cardId: wikiCards.id, score: score.as('score') }).from(wikiCards).where(and(
    eq(wikiCards.userId, tenant.userId),
    notExists(db.select({ id: wikiCardTopics.cardId }).from(wikiCardTopics).where(and(
      eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, topicId), eq(wikiCardTopics.cardId, wikiCards.id),
    ))),
    notExists(db.select({ id: wikiTopicDecisions.id }).from(wikiTopicDecisions).where(and(
      eq(wikiTopicDecisions.userId, tenant.userId), or(eq(wikiTopicDecisions.kind, 'exclude'),
        runId && and(eq(wikiTopicDecisions.kind, 'pair'), eq(wikiTopicDecisions.status, runId))),
      eq(wikiTopicDecisions.topicId, topicId), eq(wikiTopicDecisions.cardId, wikiCards.id),
    ))),
  )).offset(0).as('candidates')
  // 处理前一页会改变已有归属。用原始分数和编号定位下一页，避免按偏移量跳过候选。
  const next = after && or(lt(candidates.score, after.score), and(eq(candidates.score, after.score), gt(candidates.cardId, after.cardId)))
  const rows = await db.select().from(candidates).where(and(gt(candidates.score, HISTORY_THRESHOLD), next))
    .orderBy(desc(candidates.score), asc(candidates.cardId)).limit(limit)
  return rows.map(({ cardId, score }) => ({ cardId: asBrand<CardId>(cardId), score }))
}

interface TopicQuery {
  title: string
  searchTerms: string
  embedding: number[] | null
  cardId?: CardId
  topicId?: TopicId
}

// 卡片找主题和主题查重共用索引。只在数据库计算向量距离，避免搬运全部向量和正文。
async function rankTopics(db: WikiReader, tenant: TenantContext, query: TopicQuery): Promise<TopicId[]> {
  const { cardId, topicId, title, searchTerms, embedding } = query
  const rows = await db.select({
    id: wikiTopics.id, title: wikiTopics.title, guide: wikiTopics.searchTerms, semantic: semanticScore(wikiTopics.embedding, embedding),
  }).from(wikiTopics).where(and(
    eq(wikiTopics.userId, tenant.userId),
    topicId && ne(wikiTopics.id, topicId),
    cardId && notExists(db.select({ id: wikiTopicDecisions.id }).from(wikiTopicDecisions).where(and(
      eq(wikiTopicDecisions.userId, tenant.userId), eq(wikiTopicDecisions.kind, 'exclude'),
      eq(wikiTopicDecisions.cardId, cardId), eq(wikiTopicDecisions.topicId, wikiTopics.id),
    ))),
  )).orderBy(asc(wikiTopics.id))
  const input = new Set([...extractSearchTerms(title).split(' '), ...searchTerms.split(' ')])
  const coverage = (index: string) => {
    const words = index.split(' ').filter(Boolean)
    return words.length === 0 ? 0 : words.filter(word => input.has(word)).length / words.length
  }
  return rows.map(row => ({
    id: asBrand<TopicId>(row.id),
    score: Math.max(
      row.semantic, titleDiceSimilarity(title, row.title), coverage(extractSearchTerms(row.title)), 0.9 * coverage(row.guide),
    ),
  })).filter(row => row.score >= 0.30).sort((a, b) => b.score - a.score).map(row => row.id)
}

export async function findMatchingTopics(db: WikiReader, tenant: TenantContext, cardId: CardId): Promise<TopicId[]> {
  const [card] = await db.select({
    title: wikiCards.title, summary: wikiCards.summary, searchTerms: wikiCards.searchTerms, embedding: wikiCards.embedding,
  }).from(wikiCards).where(ownedCard(tenant, cardId))
  if (!card) return []
  return rankTopics(db, tenant, { ...card, cardId, searchTerms: `${card.searchTerms} ${extractSearchTerms(card.summary)}` })
}

export async function findSimilarTopics(db: WikiReader, tenant: TenantContext, topicId: TopicId): Promise<TopicId[]> {
  const [topic] = await db.select({ title: wikiTopics.title, searchTerms: wikiTopics.searchTerms, embedding: wikiTopics.embedding })
    .from(wikiTopics).where(ownedTopic(tenant, topicId))
  return topic ? rankTopics(db, tenant, { ...topic, topicId }) : []
}
