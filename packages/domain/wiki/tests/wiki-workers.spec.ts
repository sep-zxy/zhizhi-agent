import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { SubLoopTaskParams } from '@zhizhi/agent-runtime'
import { mintCardId, type CardId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import { WIKI_EMBEDDING_DIMENSIONS, type TenantContext } from '@zhizhi/contracts'
import { createDatabase, userApiKeys, wikiCards, wikiLogs, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import {
  buildCardFilePath, extractSearchTerms, hashMarkdown, parseCardMarkdown, registerAutoLinkJobHandler, registerSummaryJobHandler,
  serializeCardMarkdown, WIKI_MARKDOWN_CONTENT_TYPE, WikiService,
} from '../src/index.ts'
import { extractFallbackSummary } from '../src/summary-utils.ts'
import { INLINE_WIKI_LINK_REASON } from '../src/wiki-links.ts'
import { createTenant, readEdges, seedEdge } from './fixtures.ts'

let dbHandle: DatabaseHandle
let storageRoot: string
let storage: LocalFsStorageProvider
const disabledEmbedding = new DisabledEmbeddingProvider()
const bodyMarkdown = 'PRIVATE_BODY 学习间隔与回忆练习的基础笔记。'
const fallback = extractFallbackSummary(bodyMarkdown)
const polished = '间隔复习把复习安排在不同时间，主动回忆要求学习者先尝试从记忆中提取知识，再对照资料检验。二者结合可减少机械重复并帮助发现掌握不足的内容。'

beforeAll(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-wiki-'))
  storage = new LocalFsStorageProvider(storageRoot)
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
  if (storageRoot) await fs.rm(storageRoot, { recursive: true, force: true })
})

function vector(cosine: number): number[] {
  return Array.from({ length: WIKI_EMBEDDING_DIMENSIONS }, (_, i) => i === 0 ? cosine : i === 1 ? Math.sqrt(1 - cosine ** 2) : 0)
}

function result(value: unknown, isFaux = false) {
  return { text: JSON.stringify(value), modelId: 'fixture', provider: 'test', tokensUsed: 0, isFaux }
}

async function enableModel(tenant: TenantContext): Promise<void> {
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(userApiKeys).values({
      id: `subloop-${tenant.userId}`, userId: tenant.userId, scene: 'sub_loop', modelId: 'fixture',
      provider: 'test', baseUrl: 'https://example.invalid', encryptedSecret: 'fixture',
    })
  })
}

async function seedCard(tenant: TenantContext, title: string, embedding: number[] | null = null) {
  const cardId = mintCardId()
  const updatedAt = new Date('2026-01-01T00:00:00.000Z')
  const filePath = buildCardFilePath(tenant.userId, 'concept', title, cardId)
  const document = serializeCardMarkdown({
    id: cardId, kind: 'concept', title, summary: fallback, updatedAt, bodyMarkdown, version: 1, topics: [], sources: [],
  })
  await storage.putAtKey(tenant.userId, filePath, Buffer.from(document), WIKI_MARKDOWN_CONTENT_TYPE)
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(wikiCards).values({
      id: cardId, userId: tenant.userId, title, filePath, contentHash: hashMarkdown(document), charCount: bodyMarkdown.length,
      searchTerms: extractSearchTerms(bodyMarkdown), summary: fallback, updatedAt, embedding,
    })
  })
  return { cardId, versionNo: 1, summary: fallback }
}

function readSummary(tenant: TenantContext, cardId: CardId) {
  return withTenant(dbHandle, tenant, db => db.select({ summary: wikiCards.summary, versionNo: wikiCards.currentVersionNo })
    .from(wikiCards).where(and(eq(wikiCards.id, cardId), eq(wikiCards.userId, tenant.userId))))
}

function readLogs(tenant: TenantContext, cardId: CardId) {
  return withTenant(dbHandle, tenant, db => db.select({ action: wikiLogs.action }).from(wikiLogs)
    .where(and(eq(wikiLogs.userId, tenant.userId), eq(wikiLogs.targetId, cardId))))
}

it('summarizes configured cards once without bumping the version and skips a missing model or invalid output', async () => {
  const tenant = await createTenant(dbHandle)
  const foreign = await createTenant(dbHandle)
  await enableModel(foreign)
  const jobs = new DbJobQueue(dbHandle)
  const runSubLoop = vi.fn(async (_params: SubLoopTaskParams) => result({ summary: polished }))
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop, embeddingProvider: disabledEmbedding })
  const card = await seedCard(tenant, '迭代复习')
  await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: card })
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: false } })
  expect(runSubLoop).not.toHaveBeenCalled()

  await enableModel(tenant)
  await jobs.enqueue(foreign, { jobType: 'card_auto_summary', payload: card })
  expect(await jobs.runNextForTenant(foreign)).toMatchObject({ result: { updated: false } })
  expect(runSubLoop).not.toHaveBeenCalled()

  runSubLoop.mockResolvedValueOnce(result({ summary: '太短' })).mockResolvedValueOnce(result({ summary: polished }, true))
  for (const updated of [false, false, true, false]) {
    await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: card })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated } })
  }
  expect(runSubLoop).toHaveBeenCalledTimes(3)
  expect(await readSummary(tenant, card.cardId)).toEqual([{ summary: polished, versionNo: 1 }])
  const key = buildCardFilePath(tenant.userId, 'concept', '迭代复习', card.cardId)
  expect(parseCardMarkdown(await storage.getText(tenant.userId, key))).toMatchObject({ summary: polished, bodyMarkdown, version: 1 })
  expect(await readLogs(tenant, card.cardId)).toEqual([{ action: 'card_summary_generated' }])
})

it('preserves a hand-written summary before or during an asynchronous summary job', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: disabledEmbedding })
  const alreadyEdited = await seedCard(tenant, '人工确认')
  const beingEdited = await seedCard(tenant, '请求发出后编辑')
  await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: alreadyEdited })
  await wiki.updateCard(tenant, alreadyEdited.cardId, { summary: fallback })
  const runSubLoop = vi.fn(async () => {
    await wiki.updateCard(tenant, beingEdited.cardId, { summary: fallback })
    return result({ summary: polished })
  })
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop, embeddingProvider: disabledEmbedding })
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: false } })
  expect(runSubLoop).not.toHaveBeenCalled()
  await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: beingEdited })
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: false } })

  for (const card of [alreadyEdited, beingEdited]) {
    expect(await readLogs(tenant, card.cardId)).toEqual([{ action: 'card_updated' }])
    expect(await readSummary(tenant, card.cardId)).toEqual([{ summary: fallback, versionNo: 1 }])
  }
  expect(runSubLoop).toHaveBeenCalledTimes(1)
})

it('keeps queued summary polishing eligible when only the note changes before or during the model call', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: disabledEmbedding })
  const card = await seedCard(tenant, '个人笔记和摘要')
  const runSubLoop = vi.fn(async () => {
    await wiki.updateCard(tenant, card.cardId, { personalNote: '模型运行期间的笔记' })
    return result({ summary: polished })
  })
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop, embeddingProvider: disabledEmbedding })
  await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: card })
  await wiki.updateCard(tenant, card.cardId, { personalNote: '已入队、模型运行前的笔记' })

  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: true } })
  expect(await wiki.getCard(tenant, card.cardId)).toMatchObject({
    summary: polished, personalNote: '模型运行期间的笔记', currentVersionNo: 1,
  })
  expect(runSubLoop).toHaveBeenCalledTimes(1)
})

it.each(['title', 'restored-body'] as const)('rejects an in-flight summary after a %s edit changes the version', async (edit) => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: disabledEmbedding })
  const card = await wiki.createCard(tenant, { title: '初稿', bodyMarkdown })
  const runSubLoop = vi.fn(async () => {
    if (edit === 'title') {
      await wiki.updateCard(tenant, card.id, { title: '新标题' })
    } else {
      await wiki.updateCard(tenant, card.id, { bodyMarkdown: '用户重写后的正文。' })
      await wiki.rollbackCard(tenant, card.id, { targetVersionNo: 1 })
    }
    return result({ summary: polished })
  })
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop, embeddingProvider: disabledEmbedding })
  await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: { cardId: card.id, versionNo: 1, summary: fallback } })

  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: false } })
  expect(await wiki.getCard(tenant, card.id)).toMatchObject({ bodyMarkdown, summary: fallback })
  expect(runSubLoop).toHaveBeenCalledTimes(1)
})

it('preserves a same-value manual summary when the original background job enqueues later', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: disabledEmbedding })
  const runSubLoop = vi.fn(async () => result({ summary: polished }))
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop, embeddingProvider: disabledEmbedding })
  let releaseEnqueue = () => {}
  const enqueueGate = new Promise<void>((resolve) => { releaseEnqueue = resolve })
  const enqueue = jobs.enqueue.bind(jobs)
  const delayedEnqueue = vi.spyOn(jobs, 'enqueue').mockImplementation(async (owner, input) => {
    await enqueueGate
    return enqueue(owner, input)
  })
  const card = await wiki.createCard(tenant, { title: '后台投递晚于人工编辑', bodyMarkdown })
  try {
    expect(delayedEnqueue).toHaveBeenCalledTimes(1)
    await wiki.updateCard(tenant, card.id, { summary: fallback })
    expect(await jobs.listByTenant(tenant)).toEqual([])
  } finally {
    releaseEnqueue()
  }
  await vi.waitFor(async () => expect(await jobs.listByTenant(tenant)).toHaveLength(1))
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: false } })
  expect(await wiki.getCard(tenant, card.id)).toMatchObject({ summary: fallback, currentVersionNo: 1 })
  expect(runSubLoop).not.toHaveBeenCalled()
})

it('queues summary polishing from WikiService only for a card saved with the fallback', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: disabledEmbedding })
  const runSubLoop = vi.fn(async () => result({ summary: polished }))
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop, embeddingProvider: disabledEmbedding })

  const autoCard = await wiki.createCard(tenant, { title: '等待润色', bodyMarkdown })
  const manualCard = await wiki.createCard(tenant, { title: '手写简介', bodyMarkdown, summary: '我自己概括。' })
  expect(autoCard.summary).toBe(fallback)
  await vi.waitFor(async () => {
    expect(await jobs.listByTenant(tenant)).toMatchObject([{
      jobType: 'card_auto_summary', payload: { cardId: autoCard.id, summary: fallback, versionNo: autoCard.currentVersionNo },
    }])
  })
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: true } })
  expect(await jobs.runNextForTenant(tenant)).toBeNull()
  expect(await wiki.getCard(tenant, autoCard.id)).toMatchObject({ summary: polished, currentVersionNo: 1 })
  expect(await wiki.getCard(tenant, manualCard.id)).toMatchObject({ summary: '我自己概括。', currentVersionNo: 1 })
  expect(runSubLoop).toHaveBeenCalledTimes(1)
})

it('links only the five closest mid-range owned candidates and keeps manually created edges', async () => {
  const tenant = await createTenant(dbHandle)
  const foreign = await createTenant(dbHandle)
  const jobs = new DbJobQueue(dbHandle)
  const related = await seedCard(tenant, '材料准备', vector(0.74))
  const existing = await seedCard(tenant, '工作习惯', vector(0.71))
  const tooSimilar = await seedCard(tenant, '间隔记忆', vector(0.9))
  const unrelated = await seedCard(tenant, '课程反馈', vector(0.4))
  const overflow = await seedCard(tenant, '关键案例', vector(0.66))
  const unowned = await seedCard(foreign, '题库说明', vector(0.74))
  for (const [title, similarity] of [['人生目标', 0.7], ['身心护理', 0.69], ['读图笔记', 0.68]] as const) {
    await seedCard(tenant, title, vector(similarity))
  }
  const source = await seedCard(tenant, '读书实验', vector(1))
  const newer = await seedCard(tenant, '后续尝试', vector(0.8))
  await seedEdge(dbHandle, tenant, source.cardId, existing.cardId, 'contrast')
  const runSubLoop = vi.fn(async (_params: SubLoopTaskParams) => result({
    edges: [
      ...[related, related, existing, tooSimilar, unrelated, overflow, unowned, source, newer].map(({ cardId }) => ({
        cardId, relationType: 'contrast', reason: '二者提供不同的方法。',
      })),
      { cardId: related.cardId, relationType: 'applies', reason: '这里用到了材料准备的流程。' },
      { cardId: related.cardId, relationType: 'prerequisite', reason: '材料准备是实验的先修。' },
      { cardId: related.cardId, relationType: 'supplement', reason: ` ${INLINE_WIKI_LINK_REASON} ` },
    ],
  }))
  registerAutoLinkJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop })
  await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: source })
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { linkedCount: 0 } })
  expect(runSubLoop).not.toHaveBeenCalled()
  await enableModel(tenant)

  for (const linkedCount of [3, 0]) {
    await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: source })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { linkedCount } })
  }
  const prompt = runSubLoop.mock.calls[0]?.[0].userPrompt
  expect(prompt).toContain(related.cardId)
  expect(prompt).not.toContain('bodyMarkdown')
  expect(prompt).not.toContain(overflow.cardId)
  expect(prompt).not.toContain(unowned.cardId)
  expect(prompt).not.toContain(newer.cardId)
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toEqual(expect.arrayContaining([
    expect.objectContaining({ toCardId: related.cardId, relationType: 'contrast' }),
    expect.objectContaining({ toCardId: existing.cardId, reason: '测试关系' }),
    expect.objectContaining({ fromCardId: source.cardId, toCardId: related.cardId, relationType: 'applies' }),
    expect.objectContaining({ fromCardId: related.cardId, toCardId: source.cardId, relationType: 'prerequisite' }),
  ]))
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toHaveLength(4)
  expect(await readLogs(tenant, source.cardId)).toEqual([{ action: 'card_auto_linked' }])
})

it('still finds the 0.74 candidate while the updated summary is waiting for its vector to be stored', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const related = await seedCard(tenant, '材料准备', vector(0.74))
  const source = await seedCard(tenant, '读书实验', vector(0))
  let releaseRefresh = () => {}
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
  const refresh = vi.fn(async () => {
    await refreshGate
    return [vector(1)]
  })
  const embedForLink = vi.fn(async (_texts: readonly string[]) => [vector(1)])
  const provider: EmbeddingProvider = {
    dimensions: WIKI_EMBEDDING_DIMENSIONS, modelId: 'fixture', providerId: 'fixture', isEnabled: true, embed: refresh,
  }
  const runSubLoop = vi.fn(async (_params: SubLoopTaskParams) => result({
    edges: [{ cardId: related.cardId, relationType: 'supplement', reason: '补充准备方式。' }],
  }))
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', embeddingProvider: provider, runSubLoop: async () => result({ summary: polished }) })
  registerAutoLinkJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', embeddingProvider: { ...provider, embed: embedForLink }, runSubLoop })
  await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: source })
  const summaryJob = jobs.runNextForTenant(tenant)
  try {
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const card = await withTenant(dbHandle, tenant, db => db.select({ embedding: wikiCards.embedding, summary: wikiCards.summary })
      .from(wikiCards).where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, source.cardId))))
    expect(card).toEqual([{ summary: polished, embedding: null }])
    await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: source })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { linkedCount: 1 } })
    expect(embedForLink).toHaveBeenCalledExactlyOnceWith([`标题：读书实验\n简介：${polished}\n\n${bodyMarkdown}`])
    expect(runSubLoop.mock.calls[0]?.[0].userPrompt).toContain(related.cardId)
    expect(await readEdges(dbHandle, tenant, [source.cardId])).toMatchObject([{ toCardId: related.cardId }])
  } finally {
    releaseRefresh()
    await summaryJob
  }
  expect(await summaryJob).toMatchObject({ status: 'succeeded', result: { updated: true } })
})

it('rechecks candidates when summary polishing commits during the auto-link model call', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const oldCandidate = await seedCard(tenant, '准备材料', vector(0.74))
  const newCandidate = await seedCard(tenant, '主动回忆', [0, 0, ...vector(0.74).slice(0, -2)])
  const source = await seedCard(tenant, '读书计划', vector(1))
  const embeddingProvider: EmbeddingProvider = {
    dimensions: WIKI_EMBEDDING_DIMENSIONS, modelId: 'fixture', providerId: 'fixture', isEnabled: true,
    embed: async () => [[0, 0, ...vector(1).slice(0, -2)]],
  }
  let releaseModel = () => {}
  const modelGate = new Promise<void>((resolve) => { releaseModel = resolve })
  const runSubLoop = vi.fn(async (_params: SubLoopTaskParams) => result({
    edges: [{ cardId: newCandidate.cardId, relationType: 'supplement', reason: '补充回忆练习。' }],
  })).mockImplementationOnce(async () => {
    await modelGate
    return result({ edges: [{ cardId: oldCandidate.cardId, relationType: 'supplement', reason: '补充准备方法。' }] })
  })
  registerSummaryJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', embeddingProvider, runSubLoop: async () => result({ summary: polished }) })
  registerAutoLinkJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', embeddingProvider, runSubLoop })
  const linkId = await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: source })
  const linkJob = jobs.runNextForTenant(tenant, linkId)
  try {
    await vi.waitFor(() => expect(runSubLoop).toHaveBeenCalledTimes(1))
    expect(runSubLoop.mock.calls[0]?.[0].userPrompt).toContain(oldCandidate.cardId)
    const summaryId = await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: source })
    expect(await jobs.runNextForTenant(tenant, summaryId)).toMatchObject({ status: 'succeeded', result: { updated: true } })
    expect(await readSummary(tenant, source.cardId)).toEqual([{ summary: polished, versionNo: 1 }])
  } finally {
    releaseModel()
    await linkJob
  }

  expect(await linkJob).toMatchObject({ status: 'succeeded', result: { linkedCount: 1 } })
  expect(runSubLoop).toHaveBeenCalledTimes(2)
  expect(runSubLoop.mock.calls[1]?.[0].userPrompt).toContain(polished)
  expect(runSubLoop.mock.calls[1]?.[0].userPrompt).toContain(newCandidate.cardId)
  expect(runSubLoop.mock.calls[1]?.[0].userPrompt).not.toContain(oldCandidate.cardId)
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toMatchObject([{ toCardId: newCandidate.cardId }])
})

it('drops an in-flight auto-link result when a source edit bumps the body version', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: disabledEmbedding })
  const related = await seedCard(tenant, '材料准备', vector(0.74))
  const source = await seedCard(tenant, '读书计划', vector(1))
  const runSubLoop = vi.fn(async () => {
    const edited = await wiki.updateCard(tenant, source.cardId, { bodyMarkdown: '用户重写的读书计划。' })
    expect(edited.currentVersionNo).toBe(2)
    return result({ edges: [{ cardId: related.cardId, relationType: 'supplement', reason: '补充准备方式。' }] })
  })
  registerAutoLinkJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop })
  const linkId = await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: source })

  expect(await jobs.runNextForTenant(tenant, linkId)).toMatchObject({ status: 'succeeded', result: { linkedCount: 0 } })
  expect(runSubLoop).toHaveBeenCalledTimes(1)
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toEqual([])
})

it('skips a stale auto-link job or a candidate whose content changed while the model was running', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const related = await seedCard(tenant, '目标', vector(0.74))
  const source = await seedCard(tenant, '源卡', vector(1))
  const runSubLoop = vi.fn(async () => {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.update(wikiCards).set({ summary: '候选卡更新' })
        .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, related.cardId)))
    })
    return result({ edges: [{ cardId: related.cardId, relationType: 'prerequisite', reason: '这是起点。' }] })
  })
  registerAutoLinkJobHandler(jobs, { dbHandle, storage, decryptSecret: () => 'fixture', runSubLoop })
  for (const versionNo of [2, 1]) {
    await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: { ...source, versionNo } })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { linkedCount: 0 } })
  }
  expect(runSubLoop).toHaveBeenCalledTimes(1)
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toEqual([])
  expect(await readLogs(tenant, source.cardId)).toEqual([])
})
