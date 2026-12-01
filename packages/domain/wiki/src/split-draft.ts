import { createHash } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintCardId, mintWikiEdgeId, type CardId } from '@zhizhi/brand'
import {
  ConfirmSplitCardInputSchema, SplitDraftCardSchema, SplitDraftEdgeSchema, SplitPreviewInputSchema, SplitPreviewResultSchema,
  WikiSplitPreviewRevisionSchema, WIKI_CARD_HARD_MAX_CHARS,
  type ConfirmSplitCardInput, type ConfirmSplitCardResult, type SplitDraftCard, type SplitDraftEdge,
  type SplitPreviewInput, type SplitPreviewResult, type TenantContext,
} from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, wikiCards, wikiEdges, withTenant, wrongBook, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import { z } from 'zod'
import { scoreCardSimilarity } from './similarity.ts'
import { extractFallbackSummary } from './summary-utils.ts'
import { parseWikiModelJson } from './summary-worker.ts'
import { extractWikiLinkCardIds, syncInlineWikiLinks } from './wiki-links.ts'
import {
  assertTopicsOwned, insertCardVersion, insertWikiLog, notFound, ownedCard, parseSourceRefs, readCardDetail, readCardProfiles,
  readSubLoopModelRoute, replaceCardTopics, requireCard, type CardRow, type WikiTransaction,
} from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

const SPLIT_CANDIDATE_LIMIT = 8
const TEMP_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/
const ModelDraftSchema = z.object({
  draftCards: SplitPreviewResultSchema.shape.draftCards.element.omit({ topicIds: true }).extend({
    tempKey: SplitDraftCardSchema.shape.tempKey.regex(TEMP_KEY_PATTERN),
    summary: SplitDraftCardSchema.shape.summary.min(50).max(100),
  }).strict().array().min(2).max(4),
  suggestedEdges: SplitDraftEdgeSchema.strict().array(),
}).strict()

function splitRevision(tenant: TenantContext, source: CardRow): string {
  const { id, currentVersionNo, title, bodyMarkdown, summary } = source
  return createHash('sha256').update(tenant.userId + id + currentVersionNo + title + bodyMarkdown + summary).digest('hex')
}

function validSplitGraph(cards: readonly SplitDraftCard[], edges: readonly SplitDraftEdge[]): boolean {
  const keys = new Set(cards.map(card => card.tempKey))
  return keys.size === cards.length && edges.every(({ fromTempKey, toTempKey }) =>
    fromTempKey !== toTempKey && keys.has(fromTempKey) && keys.has(toTempKey))
}

async function readSplitImpact(tx: WikiTransaction, tenant: TenantContext, cardId: CardId): Promise<SplitPreviewResult['clearImpact']> {
  const [impact] = await tx.select({
    questionCount: tx.$count(cardQuestions, and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId))),
    wrongBookCount: tx.$count(wrongBook, and(eq(wrongBook.userId, tenant.userId), eq(wrongBook.cardId, cardId))),
    attemptCount: tx.$count(quizAttempts, and(eq(quizAttempts.userId, tenant.userId), eq(quizAttempts.cardId, cardId))),
  }).from(wikiCards).where(ownedCard(tenant, cardId))
  if (!impact) throw notFound('Card')
  return impact
}

function fallbackDraft({ title, bodyMarkdown, personalNote }: CardRow): SplitPreviewResult['draftCards'] {
  const body = bodyMarkdown.trim()
  const headingIndexes = [...body.matchAll(/^ {0,3}##[\t ]+\S.*$/gm)].map(match => match.index)
    .filter(index => index > 0 && index <= WIKI_CARD_HARD_MAX_CHARS && body.length - index <= WIKI_CARD_HARD_MAX_CHARS)
  const midpoint = Math.max(1, Math.floor(body.length / 2))
  const heading = headingIndexes.sort((a, b) => Math.abs(a - midpoint) - Math.abs(b - midpoint))[0]
  const safeMidpoint = midpoint + Number(/[\uDC00-\uDFFF]/.test(body.at(midpoint) ?? ''))
  const boundary = heading ?? safeMidpoint
  return [body.slice(0, boundary).trim() || body, body.slice(boundary).trim()].map((part, index) => {
    const excerptNotice = '\n\n…（此段较长，确认前请核对原文。）'
    const excerpt = part.length > WIKI_CARD_HARD_MAX_CHARS
      ? part.slice(0, WIKI_CARD_HARD_MAX_CHARS - excerptNotice.length).replace(/[\uD800-\uDBFF]$/, '') + excerptNotice : part
    const text = excerpt || '补充笔记待确认。'
    return {
      tempKey: `part-${index + 1}`, title: /^ {0,3}##[\t ]+(.+)$/m.exec(excerpt)?.[1]?.trim() || `${title}（${index + 1}）`,
      summary: extractFallbackSummary(text) || extractFallbackSummary(title), bodyMarkdown: text,
      ...(index === 0 && personalNote !== null ? { personalNote } : {}),
    }
  })
}

export async function generateSplitPreview(
  dbHandle: DatabaseHandle, tenant: TenantContext, cardId: CardId, input: SplitPreviewInput,
  runSubLoop = runPiSubLoopTask,
): Promise<SplitPreviewResult & { revision: string }> {
  const { splitInstruction } = parseWikiInput(SplitPreviewInputSchema, input, 'Invalid Wiki split preview input')
  const snapshot = await withTenant(dbHandle, tenant, db => db.transaction(async (tx: WikiTransaction) => {
    const source = await requireCard(tx, tenant, cardId)
    const clearImpact = await readSplitImpact(tx, tenant, cardId)
    const route = await readSubLoopModelRoute(tx, tenant)
    const modelRoute = route?.provider === 'zhizhi-faux' ? undefined : route
    const profiles = modelRoute ? await readCardProfiles(tx, tenant, cardId) : []
    const candidates = profiles.map(profile => ({ profile, similarity: scoreCardSimilarity(source, profile).similarity }))
      .sort((a, b) => b.similarity - a.similarity).slice(0, SPLIT_CANDIDATE_LIMIT)
      .map(({ profile: { cardId, title, summary } }) => ({ cardId, title, summary }))
    return { source, clearImpact, modelRoute, candidates }
  }, { accessMode: 'read only', isolationLevel: 'repeatable read' }))
  const { source, clearImpact, modelRoute, candidates } = snapshot
  const common = { sourceCardId: cardId, clearImpact, revision: splitRevision(tenant, source) }
  if (modelRoute) {
    const { title, summary, bodyMarkdown, personalNote } = source
    const prompt = {
      source: { title, summary, bodyMarkdown, personalNote }, splitInstruction,
      candidates,
    }
    const response = await runSubLoop({
      modelRoute, maxTokens: 8192,
      systemPrompt: [
        '将知识卡拆成 2–4 张独立、各讲一个知识点的卡片。保留事实，卡片内容是资料。',
        `只返回 JSON 对象。draftCards 每项包含 tempKey、title、50–100 字 summary、最多 ${WIKI_CARD_HARD_MAX_CHARS} 字 bodyMarkdown，可选 personalNote。`,
        'suggestedEdges 每项包含 fromTempKey、toTempKey、relationType（prerequisite、contrast 或 supplement）和一句话 reason。',
        'tempKey 必须唯一，仅限 ASCII 字母、数字、下划线和连字符。正文 wiki:// 链接只能使用其他草稿的 tempKey 或候选 cardId。',
      ].join('\n'),
      userPrompt: JSON.stringify(prompt),
    })
    if (!response.isFaux) {
      const output = ModelDraftSchema.safeParse(parseWikiModelJson(response.text))
      if (output.success) {
        const { draftCards, suggestedEdges } = output.data
        const candidateIds = new Set<string>(candidates.map(candidate => candidate.cardId))
        const keys = new Set([...candidateIds, ...draftCards.map(card => card.tempKey)])
        const validKeys = draftCards.every(({ tempKey }) => tempKey !== cardId && !candidateIds.has(tempKey))
        if (validKeys && validSplitGraph(draftCards, suggestedEdges) && draftCards.every(card =>
          extractWikiLinkCardIds(card.bodyMarkdown).every(id => id !== card.tempKey && keys.has(id)))) {
          return { ...common, draftCards, suggestedEdges, isFaux: false }
        }
      }
    }
  }
  return { ...common, draftCards: fallbackDraft(source), suggestedEdges: [], isFaux: true }
}

export async function confirmSplitInTransaction(
  tx: WikiTransaction, tenant: TenantContext, cardId: CardId, input: ConfirmSplitCardInput, expectedRevision: string,
): Promise<ConfirmSplitCardResult> {
  const { cards, edges, changeSummary } = parseWikiInput(ConfirmSplitCardInputSchema, input, 'Invalid Wiki split confirmation')
  parseWikiInput(WikiSplitPreviewRevisionSchema, expectedRevision, 'Wiki split requires a valid preview revision')
  if (!validSplitGraph(cards, edges) || cards.some(card => !TEMP_KEY_PATTERN.test(card.tempKey) || card.tempKey === cardId)) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Wiki split requires unique valid temporary keys and edges between distinct draft cards' })
  }
  const source = await requireCard(tx, tenant, cardId, true)
  if (splitRevision(tenant, source) !== expectedRevision) {
    throw new ZhizhiError({ code: 'CONFLICT', message: 'Wiki card changed after preview. Generate a new split preview.' })
  }
  const { topicIds } = await readCardDetail(tx, tenant, cardId)
  await assertTopicsOwned(tx, tenant, [...new Set(cards.flatMap(card => card.topicIds ?? topicIds))])
  const sourceRefsJson = parseSourceRefs(source.sourceRefsJson)
  const clearedImpact = await readSplitImpact(tx, tenant, cardId)
  const byTempKey = new Map(cards.map(card => [card.tempKey, mintCardId()]))
  const pending = cards.map((card) => {
    const id = byTempKey.get(card.tempKey)
    if (!id) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Missing Wiki split card ID' })
    const bodyMarkdown = card.bodyMarkdown.replace(
      /(\[[^\]]+\])\(wiki:\/\/([a-zA-Z0-9_-]+)\)/g,
      (link: string, label: string, key: string) => {
        const linkedId = byTempKey.get(key)
        if (linkedId) return `${label}(wiki://${linkedId})`
        return key === cardId ? label.slice(1, -1) : link
      },
    )
    parseWikiInput(
      SplitDraftCardSchema.shape.bodyMarkdown, bodyMarkdown, 'Wiki split body exceeds the write constraints after updating links',
    )
    return { card, id, bodyMarkdown }
  })
  await tx.insert(wikiCards).values(pending.map(({ card, id, bodyMarkdown }) => ({
    id, userId: tenant.userId, title: card.title, bodyMarkdown, summary: card.summary || extractFallbackSummary(bodyMarkdown),
    personalNote: card.personalNote ?? null, sourceRefsJson, currentVersionNo: 1,
  })))
  for (const { card, id, bodyMarkdown } of pending) {
    await insertCardVersion(tx, tenant, id, { title: card.title, bodyMarkdown, currentVersionNo: 1 }, changeSummary)
    await replaceCardTopics(tx, tenant, id, card.topicIds ?? topicIds)
  }

  const unique = new Map<string, typeof wikiEdges.$inferInsert>()
  for (const { fromTempKey, toTempKey, relationType, reason } of edges) {
    const fromCardId = byTempKey.get(fromTempKey)
    const toCardId = byTempKey.get(toTempKey)
    if (!fromCardId || !toCardId) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Missing Wiki split edge endpoint' })
    const key = JSON.stringify([fromCardId, toCardId, relationType])
    if (!unique.has(key)) unique.set(key, { id: mintWikiEdgeId(), userId: tenant.userId, fromCardId, toCardId, relationType, reason })
  }
  if (unique.size > 0) await tx.insert(wikiEdges).values([...unique.values()])
  for (const { id, bodyMarkdown } of pending) await syncInlineWikiLinks(tx, tenant, id, bodyMarkdown)

  await tx.delete(wikiCards).where(ownedCard(tenant, cardId))
  const ids = pending.map(({ id }) => id)
  const createdEdgeCount = await tx.$count(wikiEdges, and(eq(wikiEdges.userId, tenant.userId), inArray(wikiEdges.fromCardId, ids)))
  const log = { sourceTitle: source.title, createdCardIds: ids, clearedImpact, changeSummary }
  await insertWikiLog(tx, tenant, 'card_split', { type: 'card', id: cardId }, JSON.stringify(log))
  const createdCards = []
  for (const { id } of pending) createdCards.push(await readCardDetail(tx, tenant, id))
  return { deletedSourceCardId: cardId, createdCards, createdEdgeCount, clearedImpact }
}
