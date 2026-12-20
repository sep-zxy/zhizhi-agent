import { createHash } from 'node:crypto'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { SubLoopRegistry, runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { asBrand, mintCardId, mintTopicId, type CardId, type CardVersionId, type TopicId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import {
  CreateWikiCardInputSchema,
  MergePreviewInputSchema,
  MergeWikiCardsInputSchema,
  SourcesFrontmatterSchema,
  RollbackWikiCardInputSchema,
  UpdateWikiCardInputSchema,
  WikiLogSchema,
  type ConfirmSplitCardInput,
  type ConfirmSplitCardResult,
  type CreateWikiCardInput,
  type CreateWikiTopicInput,
  type DeleteCardImpact,
  type ListWikiCardsQuery,
  type ListWikiLogsQuery,
  type MergePreviewInput,
  type MergePreviewResult,
  type MergeWikiCardsInput,
  type MergeWikiCardsResult,
  type RollbackWikiCardInput,
  type SetCardTopicsInput,
  type SplitPreviewInput,
  type SplitPreviewResult,
  type TenantContext,
  type UpdateWikiCardInput,
  type UpdateWikiTopicInput,
  type WikiCardDetail,
  type WikiCardKind,
  type WikiCardSummary,
  type WikiCardVersion,
  type WikiEdge,
  type WikiLog,
  type WikiSplitResult,
  type WikiSourceRef,
  type WikiTopic,
} from '@zhizhi/contracts'
import {
  rawSources, todoItems, userMemories, wikiCards, wikiCardVersions, wikiLogs, wikiTopics, withTenant,
} from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { DbJobQueue } from '@zhizhi/jobs'
import type { StorageProvider } from '@zhizhi/storage'
import { buildCardFilePath, buildVersionHistoryFilePath, hashMarkdown, serializeCardMarkdown } from './md-codec.ts'
import { generateMergeDraft, mergeSourceRefs } from './merge-draft.ts'
import { migrateCardRelations } from './merge-relations.ts'
import { createWikiCardSplitSpec } from './split-loop.ts'
import { confirmSplitInTransaction, generateSplitPreview } from './split-draft.ts'
import { extractSearchTerms } from './search-terms.ts'
import { extractFallbackSummary } from './summary-utils.ts'
import { mintManualSummaryLogId, type WikiWorkerDeps } from './summary-worker.ts'
import { readCardTopics, readTopicCards, syncTopicDirectories, writeTopicFile } from './index-service.ts'
import { buildTopicFilePath } from './topic-md.ts'
import { assertTopicPlacement, recordTopicChanges } from './topic-changes.ts'
import { refreshCardEmbedding, refreshTopicEmbedding, type CardEmbeddingSnapshot } from './wiki-embedding.ts'
import { syncInlineWikiLinks } from './wiki-links.ts'
import {
  cardTopicFilter, insertCardVersion, insertWikiLog, lockMergeCards, lookupWikiIndex, notFound, ownedCard, ownedTopic, parseSourceRefs,
  readCardDetail, readCardEdges, readCardList, readCardMarkdown, readDeleteImpact, readSubLoopModelRoute,
  readTopicMarkdown, readWikiIndex, type WikiIndexLookup,
  replaceCardTopics, requireCard, withWikiRead, withWikiWrite, type CardRow, type WikiFileWrites, type WikiTransaction,
} from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

export interface WikiServiceDeps extends WikiWorkerDeps {
  readonly jobs: DbJobQueue
  readonly subLoops?: SubLoopRegistry
  readonly scheduleTopicCard?: (tenant: TenantContext, cardId: CardId) => Promise<void>
}

type QuizHook = { jobType: 'card_auto_quiz'; cardId: CardId; versionNo: number }
  | { jobType: 'card_diff_quiz'; cardId: CardId; fromVersionNo: number; toVersionNo: number }

type MergeCardContent = Pick<WikiCardDetail, 'id' | 'cardKind' | 'currentVersionNo' | 'title' | 'bodyMarkdown' | 'personalNote' | 'sourceRefs'>

function mergeRevision(tenant: TenantContext, target: MergeCardContent, source: MergeCardContent): string {
  const content = ({ id, cardKind, currentVersionNo, title, bodyMarkdown, personalNote, sourceRefs }: MergeCardContent) =>
    [id, cardKind, currentVersionNo, title, bodyMarkdown, personalNote, sourceRefs] as const
  return createHash('sha256').update(JSON.stringify([tenant.userId, content(target), content(source)])).digest('hex')
}

export class WikiService {
  private readonly runSubLoop: typeof runPiSubLoopTask
  private readonly subLoops: SubLoopRegistry
  private readonly embeddingProvider: EmbeddingProvider

  constructor(private readonly deps: WikiServiceDeps) {
    this.runSubLoop = deps.runSubLoop ?? runPiSubLoopTask
    this.embeddingProvider = deps.embeddingProvider ?? new DisabledEmbeddingProvider()
    this.subLoops = deps.subLoops ?? new SubLoopRegistry()
    if (deps.subLoops === undefined) this.subLoops.register(createWikiCardSplitSpec(this.lookupWikiIndex))
  }

  async createCard(tenant: TenantContext, input: CreateWikiCardInput): Promise<WikiCardDetail> {
    input = parseWikiInput(CreateWikiCardInputSchema, input, 'Invalid Wiki card creation input')
    const cardId = mintCardId()
    const initial = { title: input.title, bodyMarkdown: input.bodyMarkdown, currentVersionNo: 1,
      summary: input.summary || extractFallbackSummary(input.bodyMarkdown) }
    const { card, created } = await this.write(tenant, async (tx, files) => {
      const draft = await readSourceDraft(tx, tenant, input)
      if (draft?.savedCardId !== undefined) {
        return { card: await readCardDetail(tx, this.deps.storage, tenant, draft.savedCardId), created: false }
      }
      await createStoredCard(tx, files, tenant, cardId, {
        ...initial, cardKind: input.cardKind ?? 'concept', sources: input.sourceRefs ?? [], personalNote: input.personalNote ?? null,
      }, input.topicIds ?? [], input.changeSummary)
      await syncInlineWikiLinks(tx, tenant, cardId, input.bodyMarkdown)
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, input.topicIds ?? [])
      await recordTopicChanges(tx, tenant, {
        reason: 'created', cards: [cardId], review: input.topicIds ?? [], payload: { candidateTopics: draft?.candidateTopics ?? [] },
      })
      if (input.todoId !== undefined) {
        const [todo] = await tx.update(todoItems)
          .set({ status: 'promoted', draftCardId: cardId })
          .where(and(eq(todoItems.userId, tenant.userId), eq(todoItems.id, input.todoId), inArray(todoItems.status, ['pending', 'learning'])))
          .returning()
        if (!todo) throw new ZhizhiError({ code: 'NOT_FOUND', message: '待学项不存在或已保存为知识卡' })
      }
      if (draft) {
        await tx.update(rawSources).set({
          frontmatterJson: {
            ...draft.frontmatter,
            wikiCardDrafts: draft.frontmatter.wikiCardDrafts?.map(item => item.draftId === input.sourceDraftId
              ? { ...item, savedCardId: cardId } : item),
          },
        }).where(and(eq(rawSources.userId, tenant.userId), eq(rawSources.id, draft.sourceId)))
      }
      await insertWikiLog(tx, tenant, 'card_created', { type: 'card', id: cardId }, input.changeSummary ?? `创建「${input.title}」`)
      return { card: await readCardDetail(tx, this.deps.storage, tenant, cardId), created: true }
    })
    if (created) this.afterNewCardCommit(tenant, { id: cardId, ...initial }, !input.summary)
    return card
  }

  listCards(tenant: TenantContext, query: ListWikiCardsQuery): Promise<WikiCardSummary[]> {
    return withTenant(this.deps.dbHandle, tenant, db => readCardList(db, tenant, query))
  }

  getCard(tenant: TenantContext, cardId: CardId): Promise<WikiCardDetail> {
    return this.readSnapshot(tenant, tx => readCardDetail(tx, this.deps.storage, tenant, cardId))
  }

  readCardEdges(tenant: TenantContext, cardId: CardId): Promise<WikiEdge[]> {
    return this.readSnapshot(tenant, tx => readCardEdges(tx, tenant, cardId))
  }

  readonly lookupWikiIndex: WikiIndexLookup = (tenant, input) => lookupWikiIndex(this.deps.dbHandle, tenant, input)

  async previewSplitCard(tenant: TenantContext, cardId: CardId): Promise<WikiSplitResult> {
    const { card, neighbors, modelRoute } = await this.readSnapshot(tenant, async (tx) => {
      const card = await readCardDetail(tx, this.deps.storage, tenant, cardId)
      const neighbors = await readWikiIndex(tx, tenant, { query: card.title }, {
        excludeCardId: card.id, topicIds: card.topicIds,
      })
      const modelRoute = await readSubLoopModelRoute(tx, tenant, this.deps.decryptSecret)
      return { card, neighbors, modelRoute }
    })
    const { output } = await this.subLoops.run<WikiSplitResult>('wiki_card_split', { card, neighbors }, {
      tenant, ...(modelRoute === undefined ? {} : { modelRoute }),
    })
    return output
  }

  async updateCard(tenant: TenantContext, cardId: CardId, input: UpdateWikiCardInput): Promise<WikiCardDetail> {
    input = parseWikiInput(UpdateWikiCardInputSchema, input, 'Invalid Wiki card update input')
    const { card, previousVersionNo, bodyChanged, embeddingSnapshot, embeddingChanged } = await this.write(tenant, async (tx, files) => {
      const previous = await requireCard(tx, tenant, cardId, true)
      const previousMarkdown = await readCardMarkdown(this.deps.storage, tenant, previous.filePath, cardId)
      const previousTopics = await readCardTopicIds(tx, tenant, cardId)
      const title = input.title ?? previous.title
      const cardKind = input.cardKind ?? previous.cardKind
      const bodyMarkdown = input.bodyMarkdown ?? previousMarkdown.bodyMarkdown
      const bodyChanged = bodyMarkdown !== previousMarkdown.bodyMarkdown
      const contentChanged = bodyChanged || title !== previous.title
      const newVersion = contentChanged || cardKind !== previous.cardKind
      const currentVersionNo = previous.currentVersionNo + Number(newVersion)
      const summary = input.summary || (bodyChanged ? extractFallbackSummary(bodyMarkdown) : previous.summary)
      const embeddingChanged = newVersion || summary !== previous.summary
      const updatedAt = new Date()
      const sources = input.sourceRefs ?? previousMarkdown.sources
      const personalNote = input.personalNote === undefined ? previousMarkdown.personalNote : input.personalNote
      const changedTopics = await editCardTopics(tx, tenant, cardId, previousTopics, input)
      await tx.update(wikiCards).set({
        title, cardKind, summary, currentVersionNo, sourceRefsJson: sources, personalNote,
        embedding: embeddingChanged ? null : undefined,
        masteryLevel: input.masteryLevel, updatedAt,
      }).where(ownedCard(tenant, cardId))
      await persistCardMarkdown(tx, files, tenant, cardId, {
        title, cardKind, bodyMarkdown, summary, currentVersionNo, sources, personalNote, updatedAt,
      }, previous.filePath, newVersion ? { changeSummary: input.changeSummary } : undefined)
      await syncInlineWikiLinks(tx, tenant, cardId, bodyMarkdown)
      if (embeddingChanged || changedTopics.length) {
        const review = embeddingChanged ? [...previousTopics, ...changedTopics] : changedTopics
        await syncTopicDirectories(tx, files, this.deps.storage, tenant, review)
        await recordTopicChanges(tx, tenant, {
          reason: embeddingChanged ? 'updated' : 'membership', cards: embeddingChanged ? [cardId] : [], review,
          payload: { cardId, previousTopics, changedTopics },
        })
      }
      await insertWikiLog(
        tx, tenant, 'card_updated', { type: 'card', id: cardId }, input.changeSummary ?? `更新「${title}」`,
        input.summary ? mintManualSummaryLogId(currentVersionNo) : undefined,
      )
      const card = await readCardDetail(tx, this.deps.storage, tenant, cardId)
      return {
        card, previousVersionNo: previous.currentVersionNo, bodyChanged, embeddingChanged,
        embeddingSnapshot: { id: cardId, title, bodyMarkdown, summary, currentVersionNo },
      }
    })
    if (embeddingChanged) void this.scheduleCardEmbedding(tenant, embeddingSnapshot)
    if (bodyChanged) {
      if (!input.summary) this.scheduleSummaryJob(tenant, embeddingSnapshot)
      this.scheduleQuizJob(tenant, {
        jobType: 'card_diff_quiz', cardId, fromVersionNo: previousVersionNo, toVersionNo: card.currentVersionNo,
      })
    }
    return card
  }

  getDeleteImpact(tenant: TenantContext, cardId: CardId): Promise<DeleteCardImpact> {
    return withTenant(this.deps.dbHandle, tenant, db => readDeleteImpact(db, tenant, cardId))
  }

  deleteCard(tenant: TenantContext, cardId: CardId): Promise<void> {
    return this.write(tenant, async (tx, files) => {
      const card = await requireCard(tx, tenant, cardId, true)
      const impact = await readDeleteImpact(tx, tenant, cardId)
      const topics = await readCardTopicIds(tx, tenant, cardId)
      await tx.delete(wikiCards).where(ownedCard(tenant, cardId))
      await recordTopicChanges(tx, tenant, { reason: 'card_deleted', review: topics, payload: { cardId, topics } })
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, topics)
      scheduleCardFileDeletion(files, tenant, cardId, card.filePath)
      await insertWikiLog(tx, tenant, 'card_deleted', { type: 'card', id: cardId }, `删除「${card.title}」 ${JSON.stringify(impact)}`)
    })
  }

  listVersions(tenant: TenantContext, cardId: CardId): Promise<WikiCardVersion[]> {
    return this.readSnapshot(tenant, async (tx) => {
      await requireCard(tx, tenant, cardId)
      const versions = await tx.select().from(wikiCardVersions)
        .where(and(eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId)))
        .orderBy(desc(wikiCardVersions.versionNo))
      return Promise.all(versions.map(async ({ id, versionNo, title, filePath, changeSummary, createdAt }) => {
        const { bodyMarkdown } = await readCardMarkdown(this.deps.storage, tenant, filePath, cardId)
        return { id: asBrand<CardVersionId>(id), cardId, versionNo, title, bodyMarkdown, changeSummary, createdAt: createdAt.toISOString() }
      }))
    })
  }

  async rollbackCard(tenant: TenantContext, cardId: CardId, input: RollbackWikiCardInput): Promise<WikiCardDetail> {
    const { targetVersionNo } = parseWikiInput(RollbackWikiCardInputSchema, input, 'Invalid Wiki card rollback input')
    const { detail, next } = await this.write(tenant, async (tx, files) => {
      const card = await requireCard(tx, tenant, cardId, true)
      const [version] = await tx.select().from(wikiCardVersions).where(and(
        eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId),
        eq(wikiCardVersions.versionNo, targetVersionNo),
      ))
      if (!version) throw notFound('Card version')
      const current = await readCardMarkdown(this.deps.storage, tenant, card.filePath, cardId)
      const historical = await readCardMarkdown(this.deps.storage, tenant, version.filePath, cardId)
      const bodyMarkdown = parseWikiInput(CreateWikiCardInputSchema.shape.bodyMarkdown, historical.bodyMarkdown,
        'Wiki card rollback body exceeds the write constraints')
      const next = { title: version.title, currentVersionNo: card.currentVersionNo + 1,
        summary: bodyMarkdown === current.bodyMarkdown ? card.summary : extractFallbackSummary(bodyMarkdown) }
      const changeSummary = input.changeSummary ?? `回退自 v${targetVersionNo}`
      const updatedAt = new Date()
      await tx.update(wikiCards).set({ ...next, embedding: null, updatedAt }).where(ownedCard(tenant, cardId))
      await persistCardMarkdown(tx, files, tenant, cardId, {
        ...next, bodyMarkdown, cardKind: card.cardKind, sources: current.sources, personalNote: current.personalNote, updatedAt,
      }, card.filePath, { changeSummary })
      await syncInlineWikiLinks(tx, tenant, cardId, bodyMarkdown)
      const topics = await readCardTopicIds(tx, tenant, cardId)
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, topics)
      await recordTopicChanges(tx, tenant, { reason: 'rollback', cards: [cardId], review: topics })
      await insertWikiLog(tx, tenant, 'card_rolled_back', { type: 'card', id: cardId }, changeSummary)
      return { detail: await readCardDetail(tx, this.deps.storage, tenant, cardId), next: { ...next, bodyMarkdown } }
    })
    void this.scheduleCardEmbedding(tenant, { id: cardId, ...next })
    return detail
  }

  async previewMerge(tenant: TenantContext, input: MergePreviewInput): Promise<MergePreviewResult & { revision: string }> {
    const parsed = MergePreviewInputSchema.safeParse(input)
    if (!parsed.success) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid Wiki merge preview input', cause: parsed.error })
    }
    const { targetCardId, sourceCardId, mergeInstruction } = parsed.data
    const { target, source, impact, modelRoute, allowedTargets } = await this.readSnapshot(tenant, async (tx) => {
      const target = await readCardDetail(tx, this.deps.storage, tenant, targetCardId)
      const source = await readCardDetail(tx, this.deps.storage, tenant, sourceCardId)
      const impact = await readDeleteImpact(tx, tenant, sourceCardId)
      const modelRoute = await readSubLoopModelRoute(tx, tenant, this.deps.decryptSecret)
      const cards = await tx.select({ id: wikiCards.id }).from(wikiCards).where(eq(wikiCards.userId, tenant.userId))
      const allowedTargets = new Set(cards.map(({ id }) => id).filter(id => id !== sourceCardId && id !== targetCardId))
      return { target, source, impact, modelRoute, allowedTargets }
    })
    const result = await generateMergeDraft(this.runSubLoop, target, source, modelRoute, mergeInstruction, allowedTargets)
    return { ...result, impact, revision: mergeRevision(tenant, target, source) }
  }

  async mergeCards(tenant: TenantContext, input: MergeWikiCardsInput, expectedRevision: string): Promise<MergeWikiCardsResult> {
    const { result } = await this.write(tenant, async (tx, files) => {
      const parsed = MergeWikiCardsInputSchema.safeParse(input)
      if (!parsed.success) {
        throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Wiki merge requires a valid confirmed title and body', cause: parsed.error })
      }
      const { targetCardId, sourceCardId, mergedTitle, mergedBodyMarkdown, mergedSummary, mergedPersonalNote, mergedSourceRefs } =
        parsed.data
      const { target, source } = await lockMergeCards(tx, tenant, targetCardId, sourceCardId)
      const targetMarkdown = await readCardMarkdown(this.deps.storage, tenant, target.filePath, targetCardId)
      const sourceMarkdown = await readCardMarkdown(this.deps.storage, tenant, source.filePath, sourceCardId)
      const targetRefs = parseSourceRefs(target.sourceRefsJson)
      const sourceRefs = parseSourceRefs(source.sourceRefsJson)
      const revision = mergeRevision(
        tenant,
        { ...target, id: targetCardId, bodyMarkdown: targetMarkdown.bodyMarkdown, sourceRefs: targetRefs },
        { ...source, id: sourceCardId, bodyMarkdown: sourceMarkdown.bodyMarkdown, sourceRefs },
      )
      if (expectedRevision !== revision) {
        throw new ZhizhiError({ code: 'CONFLICT', message: 'Wiki cards changed after preview. Generate a new merge preview.' })
      }
      const bodyChanged = mergedBodyMarkdown !== targetMarkdown.bodyMarkdown
      const next = { title: mergedTitle, currentVersionNo: target.currentVersionNo + 1,
        summary: mergedSummary || (bodyChanged ? extractFallbackSummary(mergedBodyMarkdown) : target.summary) }
      const changeSummary = parsed.data.changeSummary ?? `合并「${source.title}」到「${target.title}」`
      const updatedAt = new Date()
      const cardKind = parsed.data.cardKind ?? target.cardKind
      const sources = mergeSourceRefs(mergedSourceRefs ?? [...targetRefs, ...sourceRefs])
      const personalNote = mergedPersonalNote === undefined ? target.personalNote : mergedPersonalNote
      await tx.update(wikiCards).set({
        ...next, cardKind, embedding: null, sourceRefsJson: sources, personalNote, updatedAt,
      }).where(ownedCard(tenant, targetCardId))
      const oldTopics = [...await readCardTopicIds(tx, tenant, sourceCardId), ...await readCardTopicIds(tx, tenant, targetCardId)]
      const migrated = await migrateCardRelations(tx, this.deps.storage, tenant, targetCardId, sourceCardId)
      await tx.delete(wikiCards).where(ownedCard(tenant, sourceCardId))
      scheduleCardFileDeletion(files, tenant, sourceCardId, source.filePath)
      await persistCardMarkdown(tx, files, tenant, targetCardId, {
        ...next, cardKind, bodyMarkdown: mergedBodyMarkdown, sources, personalNote, updatedAt,
      }, target.filePath, { changeSummary })
      await syncInlineWikiLinks(tx, tenant, targetCardId, mergedBodyMarkdown)
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, oldTopics)
      await recordTopicChanges(tx, tenant, {
        reason: 'merge', cards: [targetCardId], review: oldTopics, payload: { sourceCardId, targetCardId, oldTopics },
      })
      const details = `将「${source.title}」合入「${target.title}」，结果「${mergedTitle}」 ${JSON.stringify(migrated)}`
      await insertWikiLog(tx, tenant, 'card_merged', { type: 'card', id: targetCardId }, `${details}。${changeSummary}`)
      const card = await readCardDetail(tx, this.deps.storage, tenant, targetCardId)
      const result = { card, deletedSourceCardId: sourceCardId, migrated }
      return { result, next: { id: targetCardId, ...next, bodyMarkdown: mergedBodyMarkdown }, autoSummary: bodyChanged && !mergedSummary }
    }, ({ next, autoSummary }) => {
      void this.scheduleCardEmbedding(tenant, next)
      if (autoSummary) this.scheduleSummaryJob(tenant, next)
    })
    return result
  }

  previewSplit(tenant: TenantContext, cardId: CardId, input: SplitPreviewInput): Promise<SplitPreviewResult & { revision: string }> {
    return generateSplitPreview(this.deps.dbHandle, this.deps.storage, tenant, cardId, input, this.runSubLoop, this.deps.decryptSecret)
  }

  splitCard(
    tenant: TenantContext, cardId: CardId, input: ConfirmSplitCardInput, expectedRevision: string,
  ): Promise<ConfirmSplitCardResult> {
    return this.write(tenant, async (tx, files) => {
      const source = await requireCard(tx, tenant, cardId, true)
      const originalTopics = await readCardTopicIds(tx, tenant, cardId)
      const split = await confirmSplitInTransaction(
        tx, this.deps.storage, tenant, cardId, input, expectedRevision,
        (id, card, topics, changeSummary) =>
          createStoredCard(tx, files, tenant, id, { ...card, currentVersionNo: 1 }, topics, changeSummary, cardId),
      )
      const updatedTopics = [...originalTopics, ...split.createdCards.flatMap(card => card.topicIds)]
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, updatedTopics)
      await recordTopicChanges(tx, tenant, {
        reason: 'created', cards: split.createdCards.map(card => card.id), review: updatedTopics,
        payload: { sourceCardId: cardId, originalTopics, candidateTopics: [] },
      })
      scheduleCardFileDeletion(files, tenant, cardId, source.filePath)
      return split
    }, ({ createdCards }) => {
      for (const card of createdCards) this.afterNewCardCommit(tenant, card)
    })
  }

  listTopics(tenant: TenantContext): Promise<WikiTopic[]> {
    return this.readSnapshot(tenant, async (db) => {
      const topics = await db.select({
        topic: wikiTopics,
        cardCount: db.$count(wikiCards, and(eq(wikiCards.userId, tenant.userId), cardTopicFilter(db, tenant, wikiTopics.id))),
      }).from(wikiTopics).where(eq(wikiTopics.userId, tenant.userId)).orderBy(asc(wikiTopics.createdAt), asc(wikiTopics.id))
      return Promise.all(topics.map(async ({ topic, cardCount }) => {
        const { guideMarkdown } = await readTopicMarkdown(this.deps.storage, tenant, topic.filePath, asBrand<TopicId>(topic.id))
        return toTopic(topic, guideMarkdown, cardCount)
      }))
    })
  }

  async createTopic(tenant: TenantContext, input: CreateWikiTopicInput): Promise<WikiTopic> {
    const result = await this.write(tenant, async (tx, files) => {
      const topicId = mintTopicId()
      await assertTopicPlacement(tx, tenant, topicId, input.parentTopicId ?? null, input.title)
      const guideMarkdown = input.guideMarkdown ?? ''
      const filePath = buildTopicFilePath(tenant.userId, input.title, topicId)
      const [topic] = await tx.insert(wikiTopics).values({
        id: topicId, userId: tenant.userId, title: input.title, filePath, searchTerms: extractSearchTerms(guideMarkdown),
        parentTopicId: input.parentTopicId, guideSource: guideMarkdown.trim() ? 'manual' : 'empty',
      }).returning()
      if (!topic) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Wiki topic creation returned no row' })
      await writeTopicFile(tx, files, tenant, topic, guideMarkdown)
      await recordTopicChanges(tx, tenant, { reason: 'topic_created', match: [topicId] })
      await insertWikiLog(tx, tenant, 'topic_created', { type: 'topic', id: topicId }, `创建主题「${topic.title}」`)
      return toTopic(topic, guideMarkdown, 0)
    })
    this.scheduleTopicEmbedding(tenant, result)
    return result
  }

  async updateTopic(tenant: TenantContext, topicId: TopicId, input: UpdateWikiTopicInput): Promise<WikiTopic> {
    const { topic, embeddingChanged } = await this.write(tenant, async (tx, files) => {
      const [existing] = await tx.select()
        .from(wikiTopics).where(ownedTopic(tenant, topicId))
      if (!existing) throw notFound('Topic')
      const previous = await readTopicMarkdown(this.deps.storage, tenant, existing.filePath, topicId)
      const title = input.title ?? existing.title
      const oldParent = existing.parentTopicId === null ? null : asBrand<TopicId>(existing.parentTopicId)
      const parentTopicId = input.parentTopicId === undefined ? oldParent : input.parentTopicId
      if (title !== existing.title || oldParent !== parentTopicId) {
        await assertTopicPlacement(tx, tenant, topicId, parentTopicId, title)
      }
      const guideMarkdown = input.guideMarkdown ?? previous.guideMarkdown
      const embeddingChanged = title !== existing.title || guideMarkdown !== previous.guideMarkdown
      const filePath = buildTopicFilePath(tenant.userId, title, topicId)
      const [updated] = await tx.update(wikiTopics).set({
        title, filePath, searchTerms: extractSearchTerms(guideMarkdown), embedding: embeddingChanged ? null : undefined,
        parentTopicId, guideSource: guideMarkdown === previous.guideMarkdown ? existing.guideSource : guideMarkdown.trim() ? 'manual' : 'empty',
      }).where(ownedTopic(tenant, topicId)).returning()
      if (!updated) throw notFound('Topic')
      if (filePath !== existing.filePath) await files.move(existing.filePath, filePath)
      const members = await writeTopicFile(tx, files, tenant, updated, guideMarkdown)
      if (title !== existing.title) {
        for (const member of members) await syncCardTopicHeader(tx, files, this.deps.storage, tenant, member.id)
      }
      if (embeddingChanged || oldParent !== parentTopicId) {
        await recordTopicChanges(tx, tenant, {
          reason: 'topic_updated', match: [topicId], review: oldParent ? [oldParent] : [],
          payload: { oldParent, parentTopicId, previousTitle: existing.title },
        })
      }
      await insertWikiLog(tx, tenant, 'topic_updated', { type: 'topic', id: topicId }, `更新主题「${updated.title}」`)
      const cardCount = await tx.$count(wikiCards, and(eq(wikiCards.userId, tenant.userId), cardTopicFilter(tx, tenant, topicId)))
      return { topic: toTopic(updated, guideMarkdown, cardCount), embeddingChanged }
    })
    if (embeddingChanged) this.scheduleTopicEmbedding(tenant, topic)
    return topic
  }

  deleteTopic(tenant: TenantContext, topicId: TopicId): Promise<void> {
    return this.write(tenant, async (tx, files) => {
      const members = await readTopicCards(tx, tenant, topicId)
      const [topic] = await tx.delete(wikiTopics).where(ownedTopic(tenant, topicId)).returning()
      if (!topic) throw notFound('Topic')
      const children = await tx.update(wikiTopics).set({ parentTopicId: null })
        .where(and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.parentTopicId, topicId))).returning()
      const childIds = children.map(({ id }) => asBrand<TopicId>(id))
      const cardIds = members.map(member => member.id)
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, childIds)
      for (const id of cardIds) await syncCardTopicHeader(tx, files, this.deps.storage, tenant, id)
      await recordTopicChanges(tx, tenant, {
        reason: 'topic_deleted', match: childIds, review: topic.parentTopicId ? [asBrand<TopicId>(topic.parentTopicId)] : [],
        cards: cardIds, payload: { topicId, childIds, oldParent: topic.parentTopicId },
      })
      files.deleteAfterCommit(topic.filePath)
      await insertWikiLog(tx, tenant, 'topic_deleted', { type: 'topic', id: topicId }, `删除主题「${topic.title}」`)
    })
  }

  setCardTopics(tenant: TenantContext, cardId: CardId, input: SetCardTopicsInput): Promise<WikiCardDetail> {
    return this.write(tenant, async (tx, files) => {
      const card = await requireCard(tx, tenant, cardId, true)
      const previousTopics = await readCardTopicIds(tx, tenant, cardId)
      const changedTopics = await replaceCardTopics(tx, tenant, cardId, input.topicIds)
      if (changedTopics.length === 0) return readCardDetail(tx, this.deps.storage, tenant, cardId)
      await syncCardTopicHeader(tx, files, this.deps.storage, tenant, cardId)
      await syncTopicDirectories(tx, files, this.deps.storage, tenant, changedTopics)
      await recordTopicChanges(tx, tenant, {
        reason: 'membership', review: changedTopics, payload: { cardId, previousTopics, topicIds: input.topicIds },
      })
      await insertWikiLog(tx, tenant, 'card_topics_updated', { type: 'card', id: cardId }, `更新「${card.title}」的主题归类`)
      return readCardDetail(tx, this.deps.storage, tenant, cardId)
    })
  }

  listLogs(tenant: TenantContext, query: ListWikiLogsQuery): Promise<WikiLog[]> {
    return withTenant(this.deps.dbHandle, tenant, async (db) => {
      const targetFilter = query.targetId === undefined ? undefined : eq(wikiLogs.targetId, query.targetId)
      const logs = await db.select().from(wikiLogs).where(and(eq(wikiLogs.userId, tenant.userId), targetFilter))
        .orderBy(desc(wikiLogs.createdAt), desc(wikiLogs.id)).limit(query.limit)
      return logs.map((log) => {
        const parsed = WikiLogSchema.safeParse({ ...log, createdAt: log.createdAt.toISOString() })
        if (!parsed.success) {
          throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki log record', cause: parsed.error })
        }
        return parsed.data
      })
    })
  }

  private write<T>(
    tenant: TenantContext, fn: (tx: WikiTransaction, files: WikiFileWrites) => Promise<T>, onCommit?: (result: T) => void,
  ): Promise<T> {
    return withWikiWrite(this.deps.dbHandle, this.deps.storage, tenant, fn, onCommit)
  }

  private readSnapshot<T>(tenant: TenantContext, fn: (tx: WikiTransaction) => Promise<T>): Promise<T> {
    return withWikiRead(this.deps.dbHandle, tenant, fn)
  }

  private afterNewCardCommit(tenant: TenantContext, card: CardEmbeddingSnapshot, autoSummary = false): void {
    const embedding = this.scheduleCardEmbedding(tenant, card)
    if (this.deps.scheduleTopicCard) {
      void embedding.then(() => this.deps.scheduleTopicCard?.(tenant, card.id)).catch(() => {
        console.error('Could not enqueue Wiki topic classification', { cardId: card.id })
      })
    }
    const payload = { cardId: card.id, versionNo: card.currentVersionNo }
    this.scheduleQuizJob(tenant, { jobType: 'card_auto_quiz', ...payload })
    if (autoSummary) this.scheduleSummaryJob(tenant, card)
    if (this.deps.jobs.hasHandler('card_auto_link')) {
      void embedding.then(() => this.enqueueCardJob(tenant, 'card_auto_link', payload)).catch(() => {
        console.error('Could not enqueue Wiki auto-link job', { cardId: card.id })
      })
    }
  }

  private scheduleCardEmbedding(tenant: TenantContext, card: CardEmbeddingSnapshot): Promise<void> {
    return refreshCardEmbedding(this.deps.dbHandle, tenant, this.embeddingProvider, card).catch(() => {
      console.error('Could not store Wiki card embedding', { cardId: card.id })
    })
  }

  private scheduleTopicEmbedding(tenant: TenantContext, topic: WikiTopic): void {
    void refreshTopicEmbedding(this.deps.dbHandle, tenant, this.embeddingProvider, topic, this.deps.storage).catch(() => {
      console.error('Could not store Wiki topic embedding', { topicId: topic.id })
    })
  }

  private scheduleSummaryJob(tenant: TenantContext, card: CardEmbeddingSnapshot): void {
    void this.enqueueCardJob(tenant, 'card_auto_summary', {
      cardId: card.id, versionNo: card.currentVersionNo, summary: card.summary,
    }).catch(() => {
      console.error('Could not enqueue Wiki summary job', { cardId: card.id })
    })
  }

  private async enqueueCardJob(
    tenant: TenantContext, jobType: 'card_auto_summary' | 'card_auto_link',
    payload: { cardId: CardId; versionNo: number; summary?: string },
  ): Promise<void> {
    if (!this.deps.jobs.hasHandler(jobType)) return
    const { cardId, versionNo } = payload
    await this.deps.jobs.enqueue(tenant, {
      jobType, payload, dedupeKey: `${jobType}:${cardId}:${versionNo}`,
    })
  }

  private scheduleQuizJob(tenant: TenantContext, hook: QuizHook): void {
    void this.maybeEnqueueQuizJob(tenant, hook).catch(() => {
      console.error('Could not enqueue Wiki quiz job', { jobType: hook.jobType, cardId: hook.cardId })
    })
  }

  private async maybeEnqueueQuizJob(tenant: TenantContext, hook: QuizHook): Promise<void> {
    const { jobs, dbHandle } = this.deps
    const { jobType, ...payload } = hook
    if (!jobs.hasHandler(jobType)) return
    if (jobType === 'card_auto_quiz') {
      const enabled = await withTenant(dbHandle, tenant, async (db) => {
        const [memory] = await db.select({ enabled: userMemories.autoQuizOnSave }).from(userMemories)
          .where(eq(userMemories.userId, tenant.userId))
        return memory?.enabled !== false
      })
      if (!enabled || !jobs.hasHandler(jobType)) return
    }
    const versionNo = hook.jobType === 'card_auto_quiz' ? hook.versionNo : hook.toVersionNo
    await jobs.enqueue(tenant, { jobType, payload, dedupeKey: `${jobType}:${hook.cardId}:${versionNo}` })
  }
}

async function readSourceDraft(tx: WikiTransaction, tenant: TenantContext, input: CreateWikiCardInput) {
  if (input.sourceDraftId === undefined) return undefined
  const sourceId = input.sourceRefs?.[0]?.sourceId
  if (!sourceId) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '保存候选卡时需要来源引用' })
  const [row] = await tx.select({ frontmatter: rawSources.frontmatterJson }).from(rawSources)
    .where(and(eq(rawSources.userId, tenant.userId), eq(rawSources.id, sourceId))).for('update')
  if (!row) throw new ZhizhiError({ code: 'NOT_FOUND', message: '候选卡来源不存在' })
  const parsed = SourcesFrontmatterSchema.safeParse(row.frontmatter)
  if (!parsed.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: '来源元数据无效', cause: parsed.error })
  const draft = parsed.data.wikiCardDrafts?.find(item => item.draftId === input.sourceDraftId)
  if (!draft) throw new ZhizhiError({ code: 'NOT_FOUND', message: '候选卡不存在' })
  return { sourceId, frontmatter: parsed.data, savedCardId: draft.savedCardId, candidateTopics: draft.candidateTopics }
}

interface StoredCardContent {
  title: string
  summary: string
  bodyMarkdown: string
  cardKind: WikiCardKind
  sources: readonly WikiSourceRef[]
  personalNote: string | null
  currentVersionNo: number
}

async function createStoredCard(
  tx: WikiTransaction, files: WikiFileWrites, tenant: TenantContext, id: CardId,
  card: StoredCardContent, topicIds: readonly TopicId[], changeSummary?: string, inheritFrom?: CardId,
): Promise<void> {
  const { title, summary, cardKind, currentVersionNo, sources, personalNote } = card
  const updatedAt = new Date()
  await tx.insert(wikiCards).values({
    id, userId: tenant.userId, title, summary, cardKind, currentVersionNo, sourceRefsJson: sources, personalNote, updatedAt,
    filePath: buildCardFilePath(tenant.userId, cardKind, title, id), contentHash: '',
  })
  if (topicIds.length > 0 || inheritFrom) await replaceCardTopics(tx, tenant, id, topicIds, inheritFrom ? { inheritFrom } : {})
  await persistCardMarkdown(tx, files, tenant, id, { ...card, updatedAt }, null, { changeSummary })
}

async function persistCardMarkdown(
  tx: WikiTransaction, files: WikiFileWrites, tenant: TenantContext, id: CardId,
  card: StoredCardContent & Pick<CardRow, 'updatedAt'>, previousPath: string | null,
  history?: { changeSummary: string | undefined },
): Promise<void> {
  const topics = await readCardTopics(tx, tenant, id)
  const { cardKind, title, currentVersionNo, bodyMarkdown } = card
  const filePath = buildCardFilePath(tenant.userId, cardKind, title, id)
  const markdown = serializeCardMarkdown({ ...card, id, kind: cardKind, version: currentVersionNo, topics })
  if (previousPath !== null && filePath !== previousPath) await files.move(previousPath, filePath)
  await files.put(filePath, markdown)
  await tx.update(wikiCards).set({
    filePath, contentHash: hashMarkdown(markdown), charCount: bodyMarkdown.length, searchTerms: extractSearchTerms(bodyMarkdown),
  }).where(ownedCard(tenant, id))
  if (history) {
    const historyPath = buildVersionHistoryFilePath(tenant.userId, id, currentVersionNo)
    await files.put(historyPath, markdown)
    await insertCardVersion(tx, tenant, id, { title, currentVersionNo, filePath: historyPath }, history.changeSummary)
  }
}

async function readCardTopicIds(tx: WikiTransaction, tenant: TenantContext, cardId: CardId): Promise<TopicId[]> {
  return (await readCardTopics(tx, tenant, cardId)).map(({ id }) => id)
}

function scheduleCardFileDeletion(files: WikiFileWrites, tenant: TenantContext, id: CardId, path: string): void {
  files.deleteAfterCommit(path)
  const firstVersionPath = buildVersionHistoryFilePath(tenant.userId, id, 1)
  files.deletePrefixAfterCommit(firstVersionPath.slice(0, firstVersionPath.lastIndexOf('/') + 1))
}

function toTopic(row: typeof wikiTopics.$inferSelect, guideMarkdown: string, cardCount: number): WikiTopic {
  return {
    id: asBrand<TopicId>(row.id), title: row.title, guideMarkdown, cardCount,
    parentTopicId: row.parentTopicId === null ? null : asBrand<TopicId>(row.parentTopicId), createdAt: row.createdAt.toISOString(),
  }
}

export async function syncCardTopicHeader(
  tx: WikiTransaction, files: WikiFileWrites, storage: StorageProvider, tenant: TenantContext, cardId: CardId,
): Promise<void> {
  const card = await requireCard(tx, tenant, cardId)
  const { bodyMarkdown, personalNote, sources } = await readCardMarkdown(storage, tenant, card.filePath, cardId)
  const updatedAt = new Date()
  await tx.update(wikiCards).set({ updatedAt }).where(ownedCard(tenant, cardId))
  await persistCardMarkdown(tx, files, tenant, cardId, { ...card, bodyMarkdown, personalNote, sources, updatedAt }, card.filePath)
}

async function editCardTopics(
  tx: WikiTransaction, tenant: TenantContext, cardId: CardId, previousTopics: TopicId[], input: UpdateWikiCardInput,
): Promise<TopicId[]> {
  const { topicIds, addTopicIds: add = [], removeTopicIds: remove = [] } = input
  if ((topicIds && (add.length || remove.length)) || add.some(id => remove.includes(id))) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '主题增删指令冲突' })
  }
  if (topicIds) return replaceCardTopics(tx, tenant, cardId, topicIds)
  if (!add.length && !remove.length) return []
  const next = [...previousTopics.filter(id => !remove.includes(id)), ...add]
  return replaceCardTopics(tx, tenant, cardId, next, { add, remove })
}
