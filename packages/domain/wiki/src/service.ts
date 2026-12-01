import { createHash } from 'node:crypto'
import { and, asc, desc, eq } from 'drizzle-orm'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { asBrand, mintCardId, mintTopicId, type CardId, type CardVersionId, type TopicId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import {
  CreateWikiCardInputSchema,
  MergePreviewInputSchema,
  MergeWikiCardsInputSchema,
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
  type WikiCardSummary,
  type WikiCardVersion,
  type WikiEdge,
  type WikiLog,
  type WikiTopic,
} from '@zhizhi/contracts'
import {
  userMemories, users, wikiCards, wikiCardTopics, wikiCardVersions, wikiLogs, wikiTopics, withTenant,
  type DatabaseHandle,
} from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { DbJobQueue } from '@zhizhi/jobs'
import { generateMergeDraft, mergeSourceRefs } from './merge-draft.ts'
import { migrateCardRelations } from './merge-relations.ts'
import { confirmSplitInTransaction, generateSplitPreview } from './split-draft.ts'
import { extractFallbackSummary } from './summary-utils.ts'
import { refreshCardEmbedding, refreshTopicEmbedding, type CardEmbeddingSnapshot } from './wiki-embedding.ts'
import { syncInlineWikiLinks } from './wiki-links.ts'
import {
  assertTopicsOwned, insertCardVersion, insertWikiLog, lockMergeCards, notFound, ownedCard, ownedTopic,
  parseSourceRefs, readCardDetail, readCardEdges, readCardList, readDeleteImpact, readSubLoopModelRoute,
  replaceCardTopics, requireCard, type WikiTransaction,
} from './wiki-store.ts'
import { parseWikiInput } from './wiki-validation.ts'

export interface WikiServiceDeps {
  readonly dbHandle: DatabaseHandle
  readonly jobs: DbJobQueue
  readonly runSubLoop?: typeof runPiSubLoopTask
  readonly embeddingProvider?: EmbeddingProvider
}

type QuizHook = { jobType: 'card_auto_quiz'; cardId: CardId; versionNo: number }
  | { jobType: 'card_diff_quiz'; cardId: CardId; fromVersionNo: number; toVersionNo: number }

type MergeCardContent = Pick<WikiCardDetail, 'id' | 'currentVersionNo' | 'title' | 'bodyMarkdown' | 'personalNote' | 'sourceRefs'>

function mergeRevision(tenant: TenantContext, target: MergeCardContent, source: MergeCardContent): string {
  const content = ({ id, currentVersionNo, title, bodyMarkdown, personalNote, sourceRefs }: MergeCardContent) =>
    [id, currentVersionNo, title, bodyMarkdown, personalNote, sourceRefs] as const
  return createHash('sha256').update(JSON.stringify([tenant.userId, content(target), content(source)])).digest('hex')
}

export class WikiService {
  private readonly runSubLoop: typeof runPiSubLoopTask
  private readonly embeddingProvider: EmbeddingProvider

  constructor(private readonly deps: WikiServiceDeps) {
    this.runSubLoop = deps.runSubLoop ?? runPiSubLoopTask
    this.embeddingProvider = deps.embeddingProvider ?? new DisabledEmbeddingProvider()
  }

  async createCard(tenant: TenantContext, input: CreateWikiCardInput): Promise<WikiCardDetail> {
    input = parseWikiInput(CreateWikiCardInputSchema, input, 'Invalid Wiki card creation input')
    const cardId = mintCardId()
    const initial = { title: input.title, bodyMarkdown: input.bodyMarkdown, currentVersionNo: 1,
      summary: input.summary || extractFallbackSummary(input.bodyMarkdown) }
    const card = await this.write(tenant, async (tx) => {
      await tx.insert(wikiCards).values({
        id: cardId, userId: tenant.userId, ...initial, sourceRefsJson: input.sourceRefs ?? [], personalNote: input.personalNote ?? null,
      })
      await insertCardVersion(tx, tenant, cardId, initial, input.changeSummary)
      if (input.topicIds !== undefined) await replaceCardTopics(tx, tenant, cardId, input.topicIds)
      await syncInlineWikiLinks(tx, tenant, cardId, input.bodyMarkdown)
      await insertWikiLog(tx, tenant, 'card_created', { type: 'card', id: cardId }, input.changeSummary ?? `创建「${input.title}」`)
      return readCardDetail(tx, tenant, cardId)
    })
    this.afterNewCardCommit(tenant, { id: cardId, ...initial }, input.summary ? undefined : card.updatedAt)
    return card
  }

  listCards(tenant: TenantContext, query: ListWikiCardsQuery): Promise<WikiCardSummary[]> {
    return withTenant(this.deps.dbHandle, tenant, db => readCardList(db, tenant, query))
  }

  getCard(tenant: TenantContext, cardId: CardId): Promise<WikiCardDetail> {
    return withTenant(this.deps.dbHandle, tenant, db => readCardDetail(db, tenant, cardId))
  }

  readCardEdges(tenant: TenantContext, cardId: CardId): Promise<WikiEdge[]> {
    return this.readSnapshot(tenant, tx => readCardEdges(tx, tenant, cardId))
  }

  async updateCard(tenant: TenantContext, cardId: CardId, input: UpdateWikiCardInput): Promise<WikiCardDetail> {
    input = parseWikiInput(UpdateWikiCardInputSchema, input, 'Invalid Wiki card update input')
    const { card, previousVersionNo, bodyChanged, embeddingSnapshot, embeddingChanged } = await this.write(tenant, async (tx) => {
      const previous = await requireCard(tx, tenant, cardId, true)
      const title = input.title ?? previous.title
      const bodyMarkdown = input.bodyMarkdown ?? previous.bodyMarkdown
      const bodyChanged = bodyMarkdown !== previous.bodyMarkdown
      const contentChanged = bodyChanged || title !== previous.title
      const currentVersionNo = previous.currentVersionNo + Number(contentChanged)
      const summary = input.summary || (bodyChanged ? extractFallbackSummary(bodyMarkdown) : previous.summary)
      const embeddingChanged = contentChanged || summary !== previous.summary
      await tx.update(wikiCards).set({
        title, bodyMarkdown, summary, currentVersionNo, sourceRefsJson: input.sourceRefs, personalNote: input.personalNote,
        embedding: embeddingChanged ? null : undefined,
        masteryLevel: input.masteryLevel, updatedAt: new Date(),
      }).where(ownedCard(tenant, cardId))
      if (contentChanged) {
        await insertCardVersion(tx, tenant, cardId, { title, bodyMarkdown, currentVersionNo }, input.changeSummary)
      }
      if (input.topicIds !== undefined) await replaceCardTopics(tx, tenant, cardId, input.topicIds)
      await syncInlineWikiLinks(tx, tenant, cardId, bodyMarkdown)
      await insertWikiLog(tx, tenant, 'card_updated', { type: 'card', id: cardId }, input.changeSummary ?? `更新「${title}」`)
      const card = await readCardDetail(tx, tenant, cardId)
      return {
        card, previousVersionNo: previous.currentVersionNo, bodyChanged, embeddingChanged,
        embeddingSnapshot: { id: cardId, title, bodyMarkdown, summary, currentVersionNo },
      }
    })
    if (embeddingChanged) void this.scheduleCardEmbedding(tenant, embeddingSnapshot)
    if (bodyChanged) {
      if (!input.summary) this.scheduleSummaryJob(tenant, embeddingSnapshot, card.updatedAt)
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
    return this.write(tenant, async (tx) => {
      const card = await requireCard(tx, tenant, cardId, true)
      const impact = await readDeleteImpact(tx, tenant, cardId)
      await tx.delete(wikiCards).where(ownedCard(tenant, cardId))
      await insertWikiLog(tx, tenant, 'card_deleted', { type: 'card', id: cardId }, `删除「${card.title}」 ${JSON.stringify(impact)}`)
    })
  }

  listVersions(tenant: TenantContext, cardId: CardId): Promise<WikiCardVersion[]> {
    return this.readSnapshot(tenant, async (tx) => {
      await requireCard(tx, tenant, cardId)
      const versions = await tx.select().from(wikiCardVersions)
        .where(and(eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId)))
        .orderBy(desc(wikiCardVersions.versionNo))
      return versions.map(({ id, versionNo, title, bodyMarkdown, changeSummary, createdAt }) => ({
        id: asBrand<CardVersionId>(id), cardId, versionNo, title, bodyMarkdown, changeSummary, createdAt: createdAt.toISOString(),
      }))
    })
  }

  async rollbackCard(tenant: TenantContext, cardId: CardId, input: RollbackWikiCardInput): Promise<WikiCardDetail> {
    const { targetVersionNo } = parseWikiInput(RollbackWikiCardInputSchema, input, 'Invalid Wiki card rollback input')
    const { detail, next } = await this.write(tenant, async (tx) => {
      const card = await requireCard(tx, tenant, cardId, true)
      const [version] = await tx.select().from(wikiCardVersions).where(and(
        eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId),
        eq(wikiCardVersions.versionNo, targetVersionNo),
      ))
      if (!version) throw notFound('Card version')
      const bodyMarkdown = parseWikiInput(CreateWikiCardInputSchema.shape.bodyMarkdown, version.bodyMarkdown,
        'Wiki card rollback body exceeds the write constraints')
      const next = { title: version.title, bodyMarkdown, currentVersionNo: card.currentVersionNo + 1,
        summary: bodyMarkdown === card.bodyMarkdown ? card.summary : extractFallbackSummary(bodyMarkdown) }
      const changeSummary = input.changeSummary ?? `回退自 v${targetVersionNo}`
      await tx.update(wikiCards).set({ ...next, embedding: null, updatedAt: new Date() }).where(ownedCard(tenant, cardId))
      await insertCardVersion(tx, tenant, cardId, next, changeSummary)
      await syncInlineWikiLinks(tx, tenant, cardId, bodyMarkdown)
      await insertWikiLog(tx, tenant, 'card_rolled_back', { type: 'card', id: cardId }, changeSummary)
      return { detail: await readCardDetail(tx, tenant, cardId), next }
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
    const { target, source, impact, modelRoute } = await this.readSnapshot(tenant, async (tx) => {
      const target = await readCardDetail(tx, tenant, targetCardId)
      const source = await readCardDetail(tx, tenant, sourceCardId)
      const impact = await readDeleteImpact(tx, tenant, sourceCardId)
      const modelRoute = await readSubLoopModelRoute(tx, tenant)
      return { target, source, impact, modelRoute }
    })
    const result = await generateMergeDraft(this.runSubLoop, target, source, modelRoute, mergeInstruction)
    return { ...result, impact, revision: mergeRevision(tenant, target, source) }
  }

  async mergeCards(tenant: TenantContext, input: MergeWikiCardsInput, expectedRevision: string): Promise<MergeWikiCardsResult> {
    const { result, next, autoSummary } = await this.write(tenant, async (tx) => {
      const parsed = MergeWikiCardsInputSchema.safeParse(input)
      if (!parsed.success) {
        throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Wiki merge requires a valid confirmed title and body', cause: parsed.error })
      }
      const { targetCardId, sourceCardId, mergedTitle, mergedBodyMarkdown, mergedSummary, mergedPersonalNote, mergedSourceRefs } =
        parsed.data
      const { target, source } = await lockMergeCards(tx, tenant, targetCardId, sourceCardId)
      const targetRefs = parseSourceRefs(target.sourceRefsJson)
      const sourceRefs = parseSourceRefs(source.sourceRefsJson)
      const revision = mergeRevision(
        tenant,
        { ...target, id: targetCardId, sourceRefs: targetRefs },
        { ...source, id: sourceCardId, sourceRefs },
      )
      if (expectedRevision !== revision) {
        throw new ZhizhiError({ code: 'CONFLICT', message: 'Wiki cards changed after preview. Generate a new merge preview.' })
      }
      const bodyChanged = mergedBodyMarkdown !== target.bodyMarkdown
      const next = { title: mergedTitle, bodyMarkdown: mergedBodyMarkdown, currentVersionNo: target.currentVersionNo + 1,
        summary: mergedSummary || (bodyChanged ? extractFallbackSummary(mergedBodyMarkdown) : target.summary) }
      const changeSummary = parsed.data.changeSummary ?? `合并「${source.title}」到「${target.title}」`
      await tx.update(wikiCards).set({
        ...next, embedding: null, sourceRefsJson: mergeSourceRefs(mergedSourceRefs ?? [...targetRefs, ...sourceRefs]),
        personalNote: mergedPersonalNote, updatedAt: new Date(),
      }).where(ownedCard(tenant, targetCardId))
      await insertCardVersion(tx, tenant, targetCardId, next, changeSummary)
      const migrated = await migrateCardRelations(tx, tenant, targetCardId, sourceCardId)
      await tx.delete(wikiCards).where(ownedCard(tenant, sourceCardId))
      await syncInlineWikiLinks(tx, tenant, targetCardId, mergedBodyMarkdown)
      const details = `将「${source.title}」合入「${target.title}」，结果「${mergedTitle}」 ${JSON.stringify(migrated)}`
      await insertWikiLog(tx, tenant, 'card_merged', { type: 'card', id: targetCardId }, `${details}。${changeSummary}`)
      const result = { card: await readCardDetail(tx, tenant, targetCardId), deletedSourceCardId: sourceCardId, migrated }
      return { result, next: { id: targetCardId, ...next }, autoSummary: bodyChanged && !mergedSummary }
    })
    void this.scheduleCardEmbedding(tenant, next)
    if (autoSummary) this.scheduleSummaryJob(tenant, next, result.card.updatedAt)
    return result
  }

  previewSplit(tenant: TenantContext, cardId: CardId, input: SplitPreviewInput): Promise<SplitPreviewResult & { revision: string }> {
    return generateSplitPreview(this.deps.dbHandle, tenant, cardId, input, this.runSubLoop)
  }

  async splitCard(
    tenant: TenantContext, cardId: CardId, input: ConfirmSplitCardInput, expectedRevision: string,
  ): Promise<ConfirmSplitCardResult> {
    const result = await this.write(tenant, tx => confirmSplitInTransaction(tx, tenant, cardId, input, expectedRevision))
    for (const card of result.createdCards) this.afterNewCardCommit(tenant, card)
    return result
  }

  listTopics(tenant: TenantContext): Promise<WikiTopic[]> {
    return withTenant(this.deps.dbHandle, tenant, async (db) => {
      const topics = await db.select({
        topic: wikiTopics,
        cardCount: db.$count(wikiCardTopics, and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, wikiTopics.id))),
      }).from(wikiTopics).where(eq(wikiTopics.userId, tenant.userId)).orderBy(asc(wikiTopics.createdAt), asc(wikiTopics.id))
      return topics.map(({ topic, cardCount }) => toTopic(topic, cardCount))
    })
  }

  async createTopic(tenant: TenantContext, input: CreateWikiTopicInput): Promise<WikiTopic> {
    const result = await this.write(tenant, async (tx) => {
      if (input.parentTopicId) await assertTopicsOwned(tx, tenant, [input.parentTopicId])
      const topicId = mintTopicId()
      const [topic] = await tx.insert(wikiTopics).values({
        id: topicId, userId: tenant.userId, title: input.title, guideMarkdown: input.guideMarkdown, parentTopicId: input.parentTopicId,
      }).returning()
      if (!topic) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Wiki topic creation returned no row' })
      await insertWikiLog(tx, tenant, 'topic_created', { type: 'topic', id: topicId }, `创建主题「${topic.title}」`)
      return toTopic(topic, 0)
    })
    this.scheduleTopicEmbedding(tenant, result)
    return result
  }

  async updateTopic(tenant: TenantContext, topicId: TopicId, input: UpdateWikiTopicInput): Promise<WikiTopic> {
    const { topic, embeddingChanged } = await this.write(tenant, async (tx) => {
      const [existing] = await tx.select({ title: wikiTopics.title, guideMarkdown: wikiTopics.guideMarkdown })
        .from(wikiTopics).where(ownedTopic(tenant, topicId))
      if (!existing) throw notFound('Topic')
      if (input.parentTopicId) await assertAcyclicParent(tx, tenant, topicId, input.parentTopicId)
      const title = input.title ?? existing.title
      const guideMarkdown = input.guideMarkdown ?? existing.guideMarkdown
      const embeddingChanged = title !== existing.title || guideMarkdown !== existing.guideMarkdown
      const [updated] = await tx.update(wikiTopics).set({
        title, guideMarkdown, embedding: embeddingChanged ? null : undefined, parentTopicId: input.parentTopicId,
      }).where(ownedTopic(tenant, topicId)).returning()
      if (!updated) throw notFound('Topic')
      const cardCount = await tx.$count(wikiCardTopics, and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, topicId)))
      await insertWikiLog(tx, tenant, 'topic_updated', { type: 'topic', id: topicId }, `更新主题「${updated.title}」`)
      return { topic: toTopic(updated, cardCount), embeddingChanged }
    })
    if (embeddingChanged) this.scheduleTopicEmbedding(tenant, topic)
    return topic
  }

  deleteTopic(tenant: TenantContext, topicId: TopicId): Promise<void> {
    return this.write(tenant, async (tx) => {
      const [topic] = await tx.delete(wikiTopics).where(ownedTopic(tenant, topicId)).returning()
      if (!topic) throw notFound('Topic')
      await tx.update(wikiTopics).set({ parentTopicId: null })
        .where(and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.parentTopicId, topicId)))
      await insertWikiLog(tx, tenant, 'topic_deleted', { type: 'topic', id: topicId }, `删除主题「${topic.title}」`)
    })
  }

  setCardTopics(tenant: TenantContext, cardId: CardId, input: SetCardTopicsInput): Promise<WikiCardDetail> {
    return this.write(tenant, async (tx) => {
      const card = await requireCard(tx, tenant, cardId, true)
      await replaceCardTopics(tx, tenant, cardId, input.topicIds)
      await insertWikiLog(tx, tenant, 'card_topics_updated', { type: 'card', id: cardId }, `更新「${card.title}」的主题归类`)
      return readCardDetail(tx, tenant, cardId)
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

  private write<T>(tenant: TenantContext, fn: (tx: WikiTransaction) => Promise<T>): Promise<T> {
    return withTenant(this.deps.dbHandle, tenant, db => db.transaction(async (tx: WikiTransaction) => {
      // The owner row serializes Wiki writes across service instances, including parentless topic rows.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
      return fn(tx)
    }, { isolationLevel: 'read committed' }))
  }

  private readSnapshot<T>(tenant: TenantContext, fn: (tx: WikiTransaction) => Promise<T>): Promise<T> {
    return withTenant(this.deps.dbHandle, tenant, db => db.transaction(fn, { accessMode: 'read only', isolationLevel: 'repeatable read' }))
  }

  private afterNewCardCommit(tenant: TenantContext, card: CardEmbeddingSnapshot, autoSummaryUpdatedAt?: string): void {
    const embedding = this.scheduleCardEmbedding(tenant, card)
    const payload = { cardId: card.id, versionNo: card.currentVersionNo }
    this.scheduleQuizJob(tenant, { jobType: 'card_auto_quiz', ...payload })
    if (autoSummaryUpdatedAt !== undefined) this.scheduleSummaryJob(tenant, card, autoSummaryUpdatedAt)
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
    void refreshTopicEmbedding(this.deps.dbHandle, tenant, this.embeddingProvider, topic).catch(() => {
      console.error('Could not store Wiki topic embedding', { topicId: topic.id })
    })
  }

  private scheduleSummaryJob(tenant: TenantContext, card: CardEmbeddingSnapshot, expectedUpdatedAt: string): void {
    void this.enqueueCardJob(tenant, 'card_auto_summary', {
      cardId: card.id, versionNo: card.currentVersionNo, summary: card.summary, expectedUpdatedAt,
    }).catch(() => {
      console.error('Could not enqueue Wiki summary job', { cardId: card.id })
    })
  }

  private async enqueueCardJob(
    tenant: TenantContext, jobType: 'card_auto_summary' | 'card_auto_link',
    payload: { cardId: CardId; versionNo: number; summary?: string; expectedUpdatedAt?: string },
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

function toTopic(row: typeof wikiTopics.$inferSelect, cardCount: number): WikiTopic {
  return {
    id: asBrand<TopicId>(row.id), title: row.title, guideMarkdown: row.guideMarkdown, cardCount,
    parentTopicId: row.parentTopicId === null ? null : asBrand<TopicId>(row.parentTopicId), createdAt: row.createdAt.toISOString(),
  }
}

async function assertAcyclicParent(tx: WikiTransaction, tenant: TenantContext, topicId: TopicId, parentTopicId: TopicId): Promise<void> {
  const topics = await tx.select({ id: wikiTopics.id, parentTopicId: wikiTopics.parentTopicId }).from(wikiTopics)
    .where(eq(wikiTopics.userId, tenant.userId))
  const parents = new Map(topics.map(topic => [asBrand<TopicId>(topic.id), topic.parentTopicId]))
  if (!parents.has(parentTopicId)) throw notFound('Topic')
  const visited = new Set([topicId])
  let ancestor: TopicId | null = parentTopicId
  while (ancestor !== null) {
    if (visited.has(ancestor)) throw new ZhizhiError({ code: 'CONFLICT', message: 'Wiki topic hierarchy would contain a cycle' })
    visited.add(ancestor)
    const parent = parents.get(ancestor)
    if (parent === undefined) throw new ZhizhiError({ code: 'CONFLICT', message: 'Wiki topic hierarchy has a missing ancestor' })
    ancestor = parent === null ? null : asBrand<TopicId>(parent)
  }
}
