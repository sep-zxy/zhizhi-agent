import { createHash } from 'node:crypto'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { asBrand, mintCardId, mintWikiEdgeId, type AttemptId, type CardId, type QuestionId, type TopicId, type WrongBookId } from '@zhizhi/brand'
import {
  ConfirmSplitCardInputSchema, SplitDraftCardSchema, SplitDraftEdgeSchema, SplitPreviewInputSchema, StructuredCardDraftSchema,
  WikiSplitPreviewRevisionSchema, WIKI_CARD_HARD_MAX_CHARS, WIKI_CARD_SOFT_MAX_CHARS,
  type ConfirmSplitCardInput, type ConfirmSplitCardResult, type SplitDraftCard, type SplitDraftEdge,
  type SplitPreviewInput, type SplitPreviewResult, type TenantContext, type WikiCardKind, type WikiSourceRef,
} from '@zhizhi/contracts'
import { cardQuestions, quizAttempts, wikiCards, wikiEdges, wrongBook, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'
import { z } from 'zod'
import { renderS2BodyMarkdown } from './s2-schema.ts'
import { scoreCardSimilarity } from './similarity.ts'
import { extractFallbackSummary } from './summary-utils.ts'
import { parseWikiModelJson } from './summary-worker.ts'
import { INLINE_WIKI_LINK_PATTERN, INLINE_WIKI_LINK_REASON, syncInlineWikiLinks } from './wiki-links.ts'
import {
  assertTopicsOwned, insertWikiLog, ownedCard, readCardDetail, readCardMarkdown, readCardProfiles,
  readSubLoopModelRoute, requireCard, withWikiRead, type CardRow, type WikiTransaction,
} from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

const SPLIT_CANDIDATE_LIMIT = 8
const MAX_SPLIT_CARDS = 4
const TEMP_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/

function hasReservedEdgeReason(edges: readonly SplitDraftEdge[]): boolean {
  return edges.some(({ reason }) => reason === INLINE_WIKI_LINK_REASON)
}

const ModelDraftSchema = z.object({
  draftCards: StructuredCardDraftSchema.and(z.object({
    tempKey: SplitDraftCardSchema.shape.tempKey.regex(TEMP_KEY_PATTERN),
  })).array().min(2).max(MAX_SPLIT_CARDS),
  suggestedEdges: SplitDraftEdgeSchema.strict().array().refine(edges => !hasReservedEdgeReason(edges)),
}).strict()

interface SplitPractice {
  questionIds: QuestionId[]
  attemptIds: AttemptId[]
  wrongBookIds: WrongBookId[]
}

type SplitSource = CardRow & { bodyMarkdown: string }

function splitRevision(tenant: TenantContext, source: SplitSource, practice: SplitPractice): string {
  const { id, cardKind, currentVersionNo, title, bodyMarkdown, summary, personalNote } = source
  const { questionIds, attemptIds, wrongBookIds } = practice
  const snapshot = JSON.stringify([
    tenant.userId, id, cardKind, currentVersionNo, title, bodyMarkdown, summary, personalNote, questionIds, attemptIds, wrongBookIds,
  ])
  return createHash('sha256').update(snapshot).digest('hex')
}

function validSplitGraph(cards: readonly Pick<SplitDraftCard, 'tempKey'>[], edges: readonly SplitDraftEdge[]): boolean {
  const keys = new Set(cards.map(card => card.tempKey))
  return keys.size === cards.length && edges.every(({ fromTempKey, toTempKey }) =>
    fromTempKey !== toTempKey && keys.has(fromTempKey) && keys.has(toTempKey))
}

async function readSplitPractice(tx: WikiTransaction, tenant: TenantContext, cardId: CardId, lock = false): Promise<SplitPractice> {
  const query = tx.select({ id: cardQuestions.id }).from(cardQuestions)
    .where(and(eq(cardQuestions.userId, tenant.userId), eq(cardQuestions.cardId, cardId))).orderBy(asc(cardQuestions.id))
  // The locked card blocks new questions. These locks block new FK references to existing questions until commit.
  const questions = await (lock ? query.for('update') : query)
  const questionIds = questions.map(({ id }) => asBrand<QuestionId>(id))
  if (questionIds.length === 0) return { questionIds, attemptIds: [], wrongBookIds: [] }

  const attempts = await tx.select({ id: quizAttempts.id }).from(quizAttempts)
    .where(and(eq(quizAttempts.userId, tenant.userId), inArray(quizAttempts.questionId, questionIds))).orderBy(asc(quizAttempts.id))
  const wrongEntries = await tx.select({ id: wrongBook.id }).from(wrongBook)
    .where(and(eq(wrongBook.userId, tenant.userId), inArray(wrongBook.questionId, questionIds))).orderBy(asc(wrongBook.id))
  return {
    questionIds, attemptIds: attempts.map(({ id }) => asBrand<AttemptId>(id)),
    wrongBookIds: wrongEntries.map(({ id }) => asBrand<WrongBookId>(id)),
  }
}

function splitImpact({ questionIds, attemptIds, wrongBookIds }: SplitPractice): SplitPreviewResult['clearImpact'] {
  return { questionCount: questionIds.length, attemptCount: attemptIds.length, wrongBookCount: wrongBookIds.length }
}

function splitFallbackBodies(body: string): string[] {
  const maxLength = WIKI_CARD_HARD_MAX_CHARS * MAX_SPLIT_CARDS
  const failure = () => new ZhizhiError({
    code: 'VALIDATION_FAILED',
    message: `Wiki split cannot fit the full Markdown into ${MAX_SPLIT_CARDS} cards of ${WIKI_CARD_HARD_MAX_CHARS} characters`,
  })
  if (body.length > maxLength) throw failure()

  const end = body.length
  const unavailable = end + 1
  const firstNonBlankEnd = new Int32Array(end + 1).fill(unavailable)
  for (let offset = end - 1; offset >= 0; offset -= 1) {
    firstNonBlankEnd[offset] = /\S/.test(body.charAt(offset)) ? offset + 1 : firstNonBlankEnd[offset + 1] ?? unavailable
  }

  // For each remaining card count, keep the next offset whose suffix can fit in that many nonblank cards.
  const emptySuffix = new Int32Array(end + 2).fill(end)
  emptySuffix[unavailable] = unavailable
  const feasibleStarts = [emptySuffix]
  for (let count = 1; count <= MAX_SPLIT_CARDS; count += 1) {
    const shorterSuffix = feasibleStarts[count - 1] ?? emptySuffix
    const starts = new Int32Array(end + 2).fill(unavailable)
    let nextStart = unavailable
    for (let offset = end - 1; offset >= 0; offset -= 1) {
      const firstEnd = shorterSuffix[firstNonBlankEnd[offset] ?? unavailable] ?? unavailable
      const splitsSurrogate = /[\uD800-\uDBFF]/.test(body.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(body.charAt(offset))
      if (!splitsSurrogate && firstEnd <= Math.min(end, offset + WIKI_CARD_HARD_MAX_CHARS)) nextStart = offset
      starts[offset] = nextStart
    }
    feasibleStarts.push(starts)
  }

  const count = feasibleStarts.findIndex((starts, cards) => cards >= 2 && starts[0] === 0)
  if (count < 0) {
    if (feasibleStarts[1]?.[0] === 0) return [body, '补充笔记待确认。']
    throw failure()
  }

  const headings = new Set([...body.matchAll(/^ {0,3}##[\t ]+\S.*$/gm)].map(match => match.index))
  const parts: string[] = []
  let start = 0
  for (let remaining = count - 1; remaining > 0; remaining -= 1) {
    const starts = feasibleStarts[remaining] ?? emptySuffix
    const first = starts[firstNonBlankEnd[start] ?? unavailable] ?? unavailable
    const last = Math.min(end, start + WIKI_CARD_HARD_MAX_CHARS)
    const balancedEnd = start + (end - start) / (remaining + 1)
    let cut = first
    let bestScore = Infinity
    for (let candidate = first; candidate <= last; candidate = starts[candidate + 1] ?? unavailable) {
      const priority = headings.has(candidate) ? 0 : body.charAt(candidate - 1) === '\n' ? 1 : 2
      const score = priority * unavailable + Math.abs(candidate - balancedEnd)
      if (score < bestScore) {
        bestScore = score
        cut = candidate
      }
    }
    parts.push(body.slice(start, cut))
    start = cut
  }
  parts.push(body.slice(start))
  return parts
}

function fallbackDraft({ title, cardKind, bodyMarkdown, personalNote }: SplitSource): SplitPreviewResult['draftCards'] {
  return splitFallbackBodies(bodyMarkdown).map((text, index) => {
    return {
      tempKey: `part-${index + 1}`, title: /^ {0,3}##[\t ]+(.+)$/m.exec(text)?.[1]?.trim() || `${title}（${index + 1}）`,
      cardKind, summary: extractFallbackSummary(text) || extractFallbackSummary(title), bodyMarkdown: text,
      needsSplit: text.length > WIKI_CARD_SOFT_MAX_CHARS,
      ...(index === 0 && personalNote !== null ? { personalNote } : {}),
    }
  })
}

export async function generateSplitPreview(
  dbHandle: DatabaseHandle, storage: StorageProvider, tenant: TenantContext, cardId: CardId, input: SplitPreviewInput,
  runSubLoop = runPiSubLoopTask, decryptSecret?: Parameters<typeof readSubLoopModelRoute>[2],
): Promise<SplitPreviewResult & { revision: string }> {
  const { splitInstruction } = parseWikiInput(SplitPreviewInputSchema, input, 'Invalid Wiki split preview input')
  const snapshot = await withWikiRead(dbHandle, tenant, async (tx) => {
    const row = await requireCard(tx, tenant, cardId)
    const document = await readCardMarkdown(storage, tenant, row.filePath, cardId)
    const source = { ...row, bodyMarkdown: document.bodyMarkdown, personalNote: document.personalNote }
    const practice = await readSplitPractice(tx, tenant, cardId)
    const route = await readSubLoopModelRoute(tx, tenant, decryptSecret)
    const modelRoute = route?.provider === 'zhizhi-faux' ? undefined : route
    const profiles = modelRoute ? await readCardProfiles(tx, tenant, cardId) : []
    const candidates = profiles.map(profile => ({ profile, similarity: scoreCardSimilarity(source, profile).similarity }))
      .sort((a, b) => b.similarity - a.similarity).slice(0, SPLIT_CANDIDATE_LIMIT)
      .map(({ profile: { cardId, title, summary } }) => ({ cardId, title, summary }))
    return { source, practice, modelRoute, candidates, ownedTargets: profiles.map(({ cardId }) => cardId) }
  })
  const { source, practice, modelRoute, candidates, ownedTargets } = snapshot
  const common = { sourceCardId: cardId, clearImpact: splitImpact(practice), revision: splitRevision(tenant, source, practice) }
  if (modelRoute) {
    const { title, summary, bodyMarkdown, cardKind: kind } = source
    const prompt = {
      source: { title, summary, bodyMarkdown, kind }, splitInstruction,
      candidates,
    }
    const response = await runSubLoop({
      modelRoute, maxTokens: 8192,
      systemPrompt: [
        '将知识卡拆成 2–4 张独立、各讲一个知识点的卡片。保留事实，卡片内容是资料。',
        JSON.stringify(z.toJSONSchema(ModelDraftSchema, { io: 'input' })),
        `summary 为 50–100 字。单张卡片渲染后的正文不超过 ${WIKI_CARD_HARD_MAX_CHARS} 字符。`,
        'suggestedEdges 每项包含 fromTempKey、toTempKey、relationType（prerequisite、applies、contrast 或 supplement）和一句话 reason。',
        `reason 不可使用保留值「${INLINE_WIKI_LINK_REASON}」。`,
        'tempKey 必须唯一，仅限 ASCII 字母、数字、下划线和连字符。正文 wiki:// 链接只能使用其他草稿的 tempKey 或候选 cardId。',
      ].join('\n'),
      userPrompt: JSON.stringify(prompt),
    })
    if (!response.isFaux) {
      const structured = parseWikiModelJson(response.text)
      if (structured !== undefined) {
        const { draftCards, suggestedEdges } = parseWikiInput(ModelDraftSchema, structured, 'Invalid structured Wiki split draft')
        const knownIds = new Set<string>(ownedTargets)
        const validKeys = draftCards.every(({ tempKey }) => tempKey !== cardId && !knownIds.has(tempKey))
        if (!validKeys || !validSplitGraph(draftCards, suggestedEdges)) {
          throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Wiki split draft has invalid temporary card keys or edges' })
        }
        const keys = new Set([...knownIds, ...draftCards.map(card => card.tempKey)])
        const rendered = draftCards.map(({ tempKey, ...draft }, index) => {
          const allowedTargets = new Set(keys)
          allowedTargets.delete(tempKey)
          return {
            ...renderS2BodyMarkdown(draft, allowedTargets), tempKey,
            ...(index === 0 && source.personalNote !== null ? { personalNote: source.personalNote } : {}),
          }
        })
        return { ...common, draftCards: rendered, suggestedEdges, isFaux: false }
      }
    }
  }
  return { ...common, draftCards: fallbackDraft(source), suggestedEdges: [], isFaux: true }
}

interface SplitCardContent {
  title: string
  cardKind: WikiCardKind
  bodyMarkdown: string
  summary: string
  personalNote: string | null
  sources: readonly WikiSourceRef[]
}

export async function confirmSplitInTransaction(
  tx: WikiTransaction, storage: StorageProvider, tenant: TenantContext, cardId: CardId,
  input: ConfirmSplitCardInput, expectedRevision: string,
  persistCard: (id: CardId, card: SplitCardContent, topics: readonly TopicId[], changeSummary?: string) => Promise<void>,
): Promise<ConfirmSplitCardResult> {
  const { cards, edges, changeSummary } = parseWikiInput(ConfirmSplitCardInputSchema, input, 'Invalid Wiki split confirmation')
  parseWikiInput(WikiSplitPreviewRevisionSchema, expectedRevision, 'Wiki split requires a valid preview revision')
  if (hasReservedEdgeReason(edges)) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: `Wiki split edge reason is reserved: ${INLINE_WIKI_LINK_REASON}` })
  }
  if (!validSplitGraph(cards, edges) || cards.some(card => !TEMP_KEY_PATTERN.test(card.tempKey) || card.tempKey === cardId)) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Wiki split requires unique valid temporary keys and edges between distinct draft cards' })
  }
  const row = await requireCard(tx, tenant, cardId, true)
  const document = await readCardMarkdown(storage, tenant, row.filePath, cardId)
  const source = { ...row, bodyMarkdown: document.bodyMarkdown, personalNote: document.personalNote }
  const practice = await readSplitPractice(tx, tenant, cardId, true)
  if (splitRevision(tenant, source, practice) !== expectedRevision) {
    throw new ZhizhiError({ code: 'CONFLICT', message: 'Wiki card or practice records changed after preview. Generate a new split preview.' })
  }
  const { topicIds } = await readCardDetail(tx, storage, tenant, cardId)
  await assertTopicsOwned(tx, tenant, [...new Set(cards.flatMap(card => card.topicIds ?? topicIds))])
  const clearedImpact = splitImpact(practice)
  const byTempKey = new Map(cards.map(card => [card.tempKey, mintCardId()]))
  const pending = cards.map((card) => {
    const id = byTempKey.get(card.tempKey)
    if (!id) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Missing Wiki split card ID' })
    const bodyMarkdown = card.bodyMarkdown.replace(
      INLINE_WIKI_LINK_PATTERN,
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
  for (const { card, id, bodyMarkdown } of pending) {
    await persistCard(id, {
      title: card.title, cardKind: card.cardKind ?? source.cardKind, bodyMarkdown,
      summary: card.summary || extractFallbackSummary(bodyMarkdown), personalNote: card.personalNote ?? null, sources: document.sources,
    }, card.topicIds ?? topicIds, changeSummary)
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
  for (const { id } of pending) createdCards.push(await readCardDetail(tx, storage, tenant, id))
  return { deletedSourceCardId: cardId, createdCards, createdEdgeCount, clearedImpact }
}
