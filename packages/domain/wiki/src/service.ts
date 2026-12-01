import { createHash } from 'node:crypto'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { SubLoopRegistry, runPiSubLoopTask, type ModelRouteSpec } from '@zhizhi/agent-runtime'
import { asBrand, mintCardId, mintTopicId, type CardId, type CardVersionId, type TopicId } from '@zhizhi/brand'
import {
  MergePreviewInputSchema,
  MergeWikiCardsInputSchema,
  SourcesFrontmatterSchema,
  WikiLogSchema,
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
  type TenantContext,
  type UpdateWikiCardInput,
  type UpdateWikiTopicInput,
  type WikiCardDetail,
  type WikiCardSummary,
  type WikiCardVersion,
  type WikiLog,
  type WikiSplitResult,
  type WikiTopic,
} from '@zhizhi/contracts'
import {
  rawSources, todoItems, userApiKeys, userMemories, users, wikiCards, wikiCardTopics, wikiCardVersions, wikiLogs, wikiTopics, withTenant,
  type DatabaseHandle,
} from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { DbJobQueue } from '@zhizhi/jobs'
import { generateMergeDraft, mergeSourceRefs } from './merge-draft.ts'
import { migrateCardRelations } from './merge-relations.ts'
import { createWikiCardSplitSpec } from './split-draft.ts'
import {
  assertTopicsOwned, insertCardVersion, insertWikiLog, lockMergeCards, lookupWikiIndex, notFound, ownedCard, ownedTopic,
  parseSourceRefs, readCardDetail, readCardList, readDeleteImpact, readWikiIndex, replaceCardTopics, requireCard,
  type WikiIndexLookup, type WikiTransaction,
} from './wiki-store.ts'

export interface WikiServiceDeps {
  readonly dbHandle: DatabaseHandle
  readonly jobs: DbJobQueue
  readonly runSubLoop?: typeof runPiSubLoopTask
  readonly subLoops?: SubLoopRegistry
  readonly decryptSecret?: (secret: string, tenant: TenantContext, scene: 'sub_loop') => string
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
  private readonly subLoops: SubLoopRegistry

  constructor(private readonly deps: WikiServiceDeps) {
    this.runSubLoop = deps.runSubLoop ?? runPiSubLoopTask
    this.subLoops = deps.subLoops ?? new SubLoopRegistry()
    if (deps.subLoops === undefined) this.subLoops.register(createWikiCardSplitSpec(this.lookupWikiIndex))
  }

  async createCard(tenant: TenantContext, input: CreateWikiCardInput): Promise<WikiCardDetail> {
    const cardId = mintCardId()
    const { card, created } = await this.write(tenant, async (tx) => {
      const draft = await readSourceDraft(tx, tenant, input)
      if (draft?.savedCardId !== undefined) {
        return { card: await readCardDetail(tx, tenant, draft.savedCardId), created: false }
      }
      const initial = { title: input.title, bodyMarkdown: input.bodyMarkdown, currentVersionNo: 1 }
      await tx.insert(wikiCards).values({
        id: cardId, userId: tenant.userId, ...initial, sourceRefsJson: input.sourceRefs ?? [], personalNote: input.personalNote ?? null,
      })
      await insertCardVersion(tx, tenant, cardId, initial, input.changeSummary)
      if (input.topicIds !== undefined) await replaceCardTopics(tx, tenant, cardId, input.topicIds)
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
      return { card: await readCardDetail(tx, tenant, cardId), created: true }
    })
    if (created) this.scheduleQuizJob(tenant, { jobType: 'card_auto_quiz', cardId, versionNo: card.currentVersionNo })
    return card
  }

  listCards(tenant: TenantContext, query: ListWikiCardsQuery): Promise<WikiCardSummary[]> {
    return withTenant(this.deps.dbHandle, tenant, db => readCardList(db, tenant, query))
  }

  getCard(tenant: TenantContext, cardId: CardId): Promise<WikiCardDetail> {
    return withTenant(this.deps.dbHandle, tenant, db => readCardDetail(db, tenant, cardId))
  }

  readonly lookupWikiIndex: WikiIndexLookup = (tenant, input) => lookupWikiIndex(this.deps.dbHandle, tenant, input)

  async previewSplitCard(tenant: TenantContext, cardId: CardId): Promise<WikiSplitResult> {
    const { card, neighbors, modelRoute } = await this.readSnapshot(tenant, async (tx) => {
      const card = await readCardDetail(tx, tenant, cardId)
      const neighbors = await readWikiIndex(tx, tenant, { query: card.title }, {
        excludeCardId: card.id, topicIds: card.topicIds,
      })
      const modelRoute = await this.readSubLoopModelRoute(tx, tenant)
      return { card, neighbors, modelRoute }
    })
    const { output } = await this.subLoops.run<WikiSplitResult>('wiki_card_split', { card, neighbors }, {
      tenant, ...(modelRoute === undefined ? {} : { modelRoute }),
    })
    return output
  }

  async updateCard(tenant: TenantContext, cardId: CardId, input: UpdateWikiCardInput): Promise<WikiCardDetail> {
    const { card, previousVersionNo, bodyChanged } = await this.write(tenant, async (tx) => {
      const previous = await requireCard(tx, tenant, cardId, true)
      const title = input.title ?? previous.title
      const bodyMarkdown = input.bodyMarkdown ?? previous.bodyMarkdown
      const bodyChanged = bodyMarkdown !== previous.bodyMarkdown
      const contentChanged = bodyChanged || title !== previous.title
      const currentVersionNo = previous.currentVersionNo + Number(contentChanged)
      await tx.update(wikiCards).set({
        title, bodyMarkdown, currentVersionNo, sourceRefsJson: input.sourceRefs, personalNote: input.personalNote,
        masteryLevel: input.masteryLevel, updatedAt: new Date(),
      }).where(ownedCard(tenant, cardId))
      if (contentChanged) {
        await insertCardVersion(tx, tenant, cardId, { title, bodyMarkdown, currentVersionNo }, input.changeSummary)
      }
      if (input.topicIds !== undefined) await replaceCardTopics(tx, tenant, cardId, input.topicIds)
      await insertWikiLog(tx, tenant, 'card_updated', { type: 'card', id: cardId }, input.changeSummary ?? `更新「${title}」`)
      const card = await readCardDetail(tx, tenant, cardId)
      return { card, previousVersionNo: previous.currentVersionNo, bodyChanged }
    })
    if (bodyChanged) {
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

  rollbackCard(tenant: TenantContext, cardId: CardId, input: RollbackWikiCardInput): Promise<WikiCardDetail> {
    return this.write(tenant, async (tx) => {
      const card = await requireCard(tx, tenant, cardId, true)
      const [version] = await tx.select().from(wikiCardVersions).where(and(
        eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId),
        eq(wikiCardVersions.versionNo, input.targetVersionNo),
      ))
      if (!version) throw notFound('Card version')
      const next = { title: version.title, bodyMarkdown: version.bodyMarkdown, currentVersionNo: card.currentVersionNo + 1 }
      const summary = input.changeSummary ?? `回退自 v${input.targetVersionNo}`
      await tx.update(wikiCards).set({ ...next, updatedAt: new Date() }).where(ownedCard(tenant, cardId))
      await insertCardVersion(tx, tenant, cardId, next, summary)
      await insertWikiLog(tx, tenant, 'card_rolled_back', { type: 'card', id: cardId }, summary)
      return readCardDetail(tx, tenant, cardId)
    })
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
      const modelRoute = await this.readSubLoopModelRoute(tx, tenant)
      return { target, source, impact, modelRoute }
    })
    const result = await generateMergeDraft(this.runSubLoop, target, source, modelRoute, mergeInstruction)
    return { ...result, impact, revision: mergeRevision(tenant, target, source) }
  }

  mergeCards(tenant: TenantContext, input: MergeWikiCardsInput, expectedRevision: string): Promise<MergeWikiCardsResult> {
    return this.write(tenant, async (tx) => {
      const parsed = MergeWikiCardsInputSchema.safeParse(input)
      if (!parsed.success) {
        throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Wiki merge requires a valid confirmed title and body', cause: parsed.error })
      }
      const { targetCardId, sourceCardId, mergedTitle, mergedBodyMarkdown, mergedPersonalNote, mergedSourceRefs } = parsed.data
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
      const next = { title: mergedTitle, bodyMarkdown: mergedBodyMarkdown, currentVersionNo: target.currentVersionNo + 1 }
      const summary = parsed.data.changeSummary ?? `合并「${source.title}」到「${target.title}」`
      await tx.update(wikiCards).set({
        ...next, sourceRefsJson: mergeSourceRefs(mergedSourceRefs ?? [...targetRefs, ...sourceRefs]),
        personalNote: mergedPersonalNote, updatedAt: new Date(),
      }).where(ownedCard(tenant, targetCardId))
      await insertCardVersion(tx, tenant, targetCardId, next, summary)
      const migrated = await migrateCardRelations(tx, tenant, targetCardId, sourceCardId)
      await tx.delete(wikiCards).where(ownedCard(tenant, sourceCardId))
      const details = `将「${source.title}」合入「${target.title}」，结果「${mergedTitle}」 ${JSON.stringify(migrated)}`
      await insertWikiLog(tx, tenant, 'card_merged', { type: 'card', id: targetCardId }, `${details}。${summary}`)
      return { card: await readCardDetail(tx, tenant, targetCardId), deletedSourceCardId: sourceCardId, migrated }
    })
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

  createTopic(tenant: TenantContext, input: CreateWikiTopicInput): Promise<WikiTopic> {
    return this.write(tenant, async (tx) => {
      if (input.parentTopicId) await assertTopicsOwned(tx, tenant, [input.parentTopicId])
      const topicId = mintTopicId()
      const [topic] = await tx.insert(wikiTopics).values({
        id: topicId, userId: tenant.userId, title: input.title, guideMarkdown: input.guideMarkdown, parentTopicId: input.parentTopicId,
      }).returning()
      if (!topic) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Wiki topic creation returned no row' })
      await insertWikiLog(tx, tenant, 'topic_created', { type: 'topic', id: topicId }, `创建主题「${topic.title}」`)
      return toTopic(topic, 0)
    })
  }

  updateTopic(tenant: TenantContext, topicId: TopicId, input: UpdateWikiTopicInput): Promise<WikiTopic> {
    return this.write(tenant, async (tx) => {
      const [existing] = await tx.select({ title: wikiTopics.title }).from(wikiTopics).where(ownedTopic(tenant, topicId))
      if (!existing) throw notFound('Topic')
      if (input.parentTopicId) await assertAcyclicParent(tx, tenant, topicId, input.parentTopicId)
      const [updated] = await tx.update(wikiTopics).set({
        title: input.title ?? existing.title, guideMarkdown: input.guideMarkdown,
        parentTopicId: input.parentTopicId,
      }).where(ownedTopic(tenant, topicId)).returning()
      if (!updated) throw notFound('Topic')
      const cardCount = await tx.$count(wikiCardTopics, and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, topicId)))
      await insertWikiLog(tx, tenant, 'topic_updated', { type: 'topic', id: topicId }, `更新主题「${updated.title}」`)
      return toTopic(updated, cardCount)
    })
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

  private async readSubLoopModelRoute(tx: WikiTransaction, tenant: TenantContext): Promise<ModelRouteSpec | undefined> {
    const [config] = await tx.select().from(userApiKeys)
      .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, 'sub_loop')))
    if (!config) return undefined
    const { decryptSecret } = this.deps
    if (!decryptSecret) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Model credential decryption is unavailable' })
    return {
      provider: config.provider, modelId: config.modelId,
      apiKey: decryptSecret(config.encryptedSecret, tenant, 'sub_loop'),
      ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
    }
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
    .where(and(eq(rawSources.userId, tenant.userId), eq(rawSources.id, sourceId)))
  if (!row) throw new ZhizhiError({ code: 'NOT_FOUND', message: '候选卡来源不存在' })
  const parsed = SourcesFrontmatterSchema.safeParse(row.frontmatter)
  if (!parsed.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: '来源元数据无效', cause: parsed.error })
  const draft = parsed.data.wikiCardDrafts?.find(item => item.draftId === input.sourceDraftId)
  if (!draft) throw new ZhizhiError({ code: 'NOT_FOUND', message: '候选卡不存在' })
  return { sourceId, frontmatter: parsed.data, savedCardId: draft.savedCardId }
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
