import { and, asc, cosineDistance, desc, eq, exists, inArray, isNotNull, sql, type SQL } from 'drizzle-orm'
import { asBrand, type CardId, type TopicId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import {
  CheckDuplicateInputSchema, WIKI_DUPLICATE_MERGE_THRESHOLD, WIKI_RRF_K, WIKI_RRF_WEIGHT_KEYWORD,
  WIKI_RRF_WEIGHT_TOPIC, WIKI_RRF_WEIGHT_VECTOR, WikiSearchQuerySchema,
  type CheckDuplicateResult, type TenantContext, type WikiSearchHit, type WikiSearchMatchedBy, type WikiSearchResult,
} from '@zhizhi/contracts'
import { wikiCards, wikiCardTopics, wikiTopics, withTenant, type DatabaseHandle } from '@zhizhi/db'
import type { StorageProvider } from '@zhizhi/storage'
import type { z } from 'zod'
import { NoopReranker, type RerankerProvider } from './reranker.ts'
import { extractSearchTerms } from './search-terms.ts'
import { scoreCardSimilarity } from './similarity.ts'
import { extractFallbackSummary } from './summary-utils.ts'
import { buildCardEmbeddingText, embedWikiText } from './wiki-embedding.ts'
import {
  cardTopicFilter, readCardMarkdown, readCardProfiles, summaryFields, toSummary, withWikiRead, type WikiReader,
} from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

const CARD_RECALL_LIMIT = 20
const TOPIC_RECALL_LIMIT = 5
const SNIPPET_CONTEXT = 60
const WEIGHTS = { keyword: WIKI_RRF_WEIGHT_KEYWORD, vector: WIKI_RRF_WEIGHT_VECTOR, topic: WIKI_RRF_WEIGHT_TOPIC }
type RankedCard = { cardId: CardId; score: number }
type FusionScore = Pick<WikiSearchHit, 'matchedBy' | 'scores'>

export interface WikiSearchServiceDeps {
  readonly dbHandle: DatabaseHandle
  readonly storage: StorageProvider
  readonly embeddingProvider?: EmbeddingProvider
  readonly reranker?: RerankerProvider
}

export class WikiSearchService {
  private readonly embeddingProvider: EmbeddingProvider
  private readonly reranker: RerankerProvider

  constructor(private readonly deps: WikiSearchServiceDeps) {
    this.embeddingProvider = deps.embeddingProvider ?? new DisabledEmbeddingProvider()
    this.reranker = deps.reranker ?? new NoopReranker()
  }

  async search(tenant: TenantContext, input: z.input<typeof WikiSearchQuerySchema>): Promise<WikiSearchResult> {
    const { q, limit, topicId, cardKind } = parseWikiInput(WikiSearchQuerySchema, input, 'Invalid Wiki search query')
    const words = searchWords(q)
    const terms = extractSearchTerms(q).split(' ').filter(Boolean)
    const queryVector = await embedWikiText(this.embeddingProvider, q)
    return withWikiRead(this.deps.dbHandle, tenant, async (tx) => {
      const topicFilter = topicId === undefined ? undefined : cardTopicFilter(tx, tenant, topicId)
      const kindFilter = cardKind === undefined ? undefined : eq(wikiCards.cardKind, cardKind)
      const scope = and(topicFilter, kindFilter)
      const owned = and(eq(wikiCards.userId, tenant.userId), scope)
      const keyword = await keywordRank(tx, owned, words, terms)
      const vector = queryVector === null ? [] : await vectorRank(tx, owned, queryVector)
      const topic = await topicRank(tx, tenant, owned, words, terms, queryVector, scope)
      const scores = new Map<CardId, FusionScore>()
      addRank(scores, 'keyword', keyword)
      addRank(scores, 'vector', vector)
      addRank(scores, 'topic', topic)
      if (scores.size === 0) return { query: q, total: 0, hits: [] }
      const rows = await tx.select({ ...summaryFields(tx, tenant), filePath: wikiCards.filePath }).from(wikiCards)
        .where(and(owned, inArray(wikiCards.id, [...scores.keys()])))
      const candidates = rows.flatMap(({ filePath, ...row }) => {
        const card = toSummary(row)
        const match = scores.get(card.id)
        const snippet = keywordSnippet(card.summary, words) ?? keywordSnippet(card.title, words) ?? card.summary
        return match ? [{ card, snippet, filePath, ...match }] : []
      }).sort((left, right) => right.scores.rrf - left.scores.rrf || left.card.id.localeCompare(right.card.id))
      const reranked = await this.reranker.rerank(q, candidates)
      const remaining = new Map(candidates.map(hit => [hit.card.id, hit]))
      const ordered = []
      for (const { card } of reranked) {
        const hit = remaining.get(card.id)
        if (hit) ordered.push(hit)
        remaining.delete(card.id)
      }
      ordered.push(...remaining.values())
      const hits = await Promise.all(ordered.slice(0, limit).map(async ({ filePath, ...hit }) => {
        const { bodyMarkdown } = await readCardMarkdown(this.deps.storage, tenant, filePath, hit.card.id)
        return { ...hit, snippet: keywordSnippet(bodyMarkdown, words) ?? hit.snippet }
      }))
      return { query: q, total: candidates.length, hits }
    })
  }

  async checkDuplicate(tenant: TenantContext, input: z.input<typeof CheckDuplicateInputSchema>): Promise<CheckDuplicateResult> {
    const { title, bodyMarkdown, cardKind, excludeCardId, limit } =
      parseWikiInput(CheckDuplicateInputSchema, input, 'Invalid Wiki duplicate check input')
    const summary = extractFallbackSummary(bodyMarkdown)
    const embedding = await embedWikiText(this.embeddingProvider, buildCardEmbeddingText(title, summary, bodyMarkdown))
    const profiles = await withTenant(this.deps.dbHandle, tenant, db => readCardProfiles(db, tenant, excludeCardId))
    const ranked = profiles.map((profile) => {
      const score = scoreCardSimilarity({ title, embedding }, profile)
      const crossKind = cardKind !== undefined && profile.cardKind !== cardKind
      const reason = crossKind ? '跨类型相关卡，建议新建并建立关联'
        : score.vectorSimilarity === null ? '按标题相似度匹配' : '按整卡语义与标题相似度匹配'
      return { cardId: profile.cardId, cardKind: profile.cardKind, title: profile.title, summary: profile.summary, ...score, reason }
    }).sort((left, right) => right.similarity - left.similarity || left.cardId.localeCompare(right.cardId))
    const highestSimilarity = ranked[0]?.similarity ?? 0
    const threshold = WIKI_DUPLICATE_MERGE_THRESHOLD
    const mergeCandidate = ranked.find(candidate => candidate.similarity >= threshold
      && (cardKind === undefined || cardKind === candidate.cardKind))
    const candidates = ranked.slice(0, limit)
    if (mergeCandidate && !candidates.includes(mergeCandidate)) candidates.splice(limit - 1, 1, mergeCandidate)
    return { recommendation: mergeCandidate ? 'suggest_merge' : 'suggest_create', highestSimilarity, threshold, candidates }
  }
}

function searchWords(query: string): string[] {
  const lower = query.toLowerCase()
  const words = new Set([lower, ...lower.split(/\s+/)])
  for (const [run] of lower.matchAll(/\p{Script=Han}+/gu)) {
    const chars = Array.from(run)
    for (let offset = 0; offset < chars.length - 1; offset += 1) {
      words.add(chars.slice(offset, offset + 2).join(''))
    }
  }
  return [...words].sort((left, right) => right.length - left.length)
}

function keywordSnippet(text: string, words: readonly string[]): string | undefined {
  const lower = text.toLowerCase()
  for (const word of words) {
    const index = lower.indexOf(word)
    if (index < 0) continue
    const start = Math.max(0, index - SNIPPET_CONTEXT)
    const matchEnd = index + word.length
    const end = Math.min(text.length, matchEnd + SNIPPET_CONTEXT)
    const excerpt = `${text.slice(start, index)}**${text.slice(index, matchEnd)}**${text.slice(matchEnd, end)}`
    return `${start > 0 ? '…' : ''}${excerpt}${end < text.length ? '…' : ''}`
  }
  return undefined
}

function hasKeyword(field: SQL, words: readonly string[]): SQL {
  return sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(words)}::jsonb) AS tokens(word)
    WHERE strpos(lower(${field}), tokens.word) > 0
  )`
}

function hasTerm(field: SQL, terms: readonly string[]): SQL {
  return sql`(string_to_array(${field}, ' ') && ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(terms)}::jsonb)))`
}

async function keywordRank(
  db: WikiReader, owned: SQL | undefined, words: readonly string[], terms: readonly string[],
): Promise<RankedCard[]> {
  const title = hasKeyword(sql`${wikiCards.title}`, words)
  const summary = hasKeyword(sql`${wikiCards.summary}`, words)
  const body = hasTerm(sql`${wikiCards.searchTerms}`, terms)
  const score = sql<number>`(${title}::int * 3 + ${summary}::int * 2 + ${body}::int)`
  const rows = await db.select({ cardId: wikiCards.id, score }).from(wikiCards).where(and(owned, sql`${score} > 0`))
    .orderBy(desc(score), asc(wikiCards.id)).limit(CARD_RECALL_LIMIT)
  return rows.map(({ cardId, score }) => ({ cardId: asBrand<CardId>(cardId), score }))
}

async function vectorRank(db: WikiReader, owned: SQL | undefined, queryVector: number[]): Promise<RankedCard[]> {
  const distance = cosineDistance(wikiCards.embedding, queryVector)
  const rows = await db.select({ cardId: wikiCards.id, score: sql<number>`1 - (${distance})` }).from(wikiCards)
    .where(and(owned, isNotNull(wikiCards.embedding), sql`${distance} < 'Infinity'::float8`))
    .orderBy(asc(distance), asc(wikiCards.id)).limit(CARD_RECALL_LIMIT)
  return rows.map(({ cardId, score }) => ({ cardId: asBrand<CardId>(cardId), score }))
}

async function topicRank(
  db: WikiReader, tenant: TenantContext, owned: SQL | undefined, words: readonly string[], terms: readonly string[],
  queryVector: number[] | null, topicFilter: SQL | undefined,
): Promise<RankedCard[]> {
  const title = hasKeyword(sql`${wikiTopics.title}`, words)
  const guide = hasTerm(sql`${wikiTopics.searchTerms}`, terms)
  const distance = queryVector === null ? null : cosineDistance(wikiTopics.embedding, queryVector)
  const semantic = distance === null ? sql`0`
    : sql`CASE WHEN ${distance} < 1 THEN least(1, 1 - (${distance})) ELSE 0 END`
  const score = sql<number>`((${title}::int + ${guide}::int) * 0.5 + ${semantic})`
  const cardMembership = and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, wikiCards.id))
  const inScope = topicFilter === undefined ? undefined : exists(db.select({ cardId: wikiCards.id }).from(wikiCards)
    .innerJoin(wikiCardTopics, cardMembership).where(and(owned, eq(wikiCardTopics.topicId, wikiTopics.id))))
  const topics = await db.select({ id: wikiTopics.id, score }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), inScope, sql`${score} > 0`))
    .orderBy(desc(score), asc(wikiTopics.id)).limit(TOPIC_RECALL_LIMIT)
  if (topics.length === 0) return []
  const topicScores = new Map(topics.map(topic => [asBrand<TopicId>(topic.id), topic.score]))
  const rows = await db.select({ cardId: wikiCards.id, topicId: wikiCardTopics.topicId }).from(wikiCards)
    .innerJoin(wikiCardTopics, cardMembership)
    .where(and(owned, inArray(wikiCardTopics.topicId, [...topicScores.keys()])))
  const cardScores = new Map<CardId, number>()
  for (const { cardId, topicId } of rows) {
    const id = asBrand<CardId>(cardId)
    const topicScore = topicScores.get(asBrand<TopicId>(topicId)) ?? 0
    cardScores.set(id, Math.max(cardScores.get(id) ?? 0, topicScore))
  }
  return [...cardScores.entries()].map(([cardId, score]) => ({ cardId, score }))
    .sort((left, right) => right.score - left.score || left.cardId.localeCompare(right.cardId))
}

function addRank(fusion: Map<CardId, FusionScore>, route: WikiSearchMatchedBy, rows: readonly RankedCard[]): void {
  for (const [index, { cardId, score }] of rows.entries()) {
    const match = fusion.get(cardId) ?? { matchedBy: [], scores: { rrf: 0, keyword: null, vector: null, topic: null } }
    match.matchedBy.push(route)
    match.scores[route] = score
    match.scores.rrf += WEIGHTS[route] / (WIKI_RRF_K + index + 1)
    fusion.set(cardId, match)
  }
}
