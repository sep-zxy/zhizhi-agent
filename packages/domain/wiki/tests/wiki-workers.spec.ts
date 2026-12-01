import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { SubLoopTaskParams } from '@zhizhi/agent-runtime'
import { mintCardId, type CardId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider } from '@zhizhi/cap-embedding'
import { WIKI_EMBEDDING_DIMENSIONS, type TenantContext } from '@zhizhi/contracts'
import { createDatabase, userApiKeys, wikiCards, wikiLogs, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { registerAutoLinkJobHandler, registerSummaryJobHandler, WikiService } from '../src/index.ts'
import { extractFallbackSummary } from '../src/summary-utils.ts'
import { createTenant, readEdges, seedEdge } from './fixtures.ts'

let dbHandle: DatabaseHandle
const disabledEmbedding = new DisabledEmbeddingProvider()
const bodyMarkdown = 'PRIVATE_BODY 学习间隔与回忆练习的基础笔记。'
const fallback = extractFallbackSummary(bodyMarkdown)
const polished = '间隔复习把复习安排在不同时间，主动回忆要求学习者先尝试从记忆中提取知识，再对照资料检验。二者结合可减少机械重复并帮助发现掌握不足的内容。'

beforeAll(async () => {
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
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
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(wikiCards).values({ id: cardId, userId: tenant.userId, title, bodyMarkdown, summary: fallback, updatedAt, embedding })
  })
  return { cardId, versionNo: 1, summary: fallback, expectedUpdatedAt: updatedAt.toISOString() }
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
  registerSummaryJobHandler(jobs, { dbHandle, runSubLoop, embeddingProvider: disabledEmbedding })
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
  expect(await readLogs(tenant, card.cardId)).toEqual([{ action: 'card_summary_generated' }])
})

it('preserves a hand-written summary before or during an asynchronous summary job', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const alreadyEdited = await seedCard(tenant, '人工确认')
  const beingEdited = await seedCard(tenant, '请求发出后编辑')
  await withTenant(dbHandle, tenant, async (db) => {
    await db.update(wikiCards).set({ summary: fallback, updatedAt: new Date() })
      .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, alreadyEdited.cardId)))
  })
  const manual = '由用户填写的简介'
  const runSubLoop = vi.fn(async () => {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.update(wikiCards).set({ summary: manual, updatedAt: new Date() })
        .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, beingEdited.cardId)))
    })
    return result({ summary: polished })
  })
  registerSummaryJobHandler(jobs, { dbHandle, runSubLoop, embeddingProvider: disabledEmbedding })

  for (const card of [alreadyEdited, beingEdited]) {
    await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: card })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { updated: false } })
    expect(await readLogs(tenant, card.cardId)).toEqual([])
  }
  expect(runSubLoop).toHaveBeenCalledTimes(1)
  expect(await readSummary(tenant, alreadyEdited.cardId)).toEqual([{ summary: fallback, versionNo: 1 }])
  expect(await readSummary(tenant, beingEdited.cardId)).toEqual([{ summary: manual, versionNo: 1 }])
})

it('queues summary polishing from WikiService only for a card saved with the fallback', async () => {
  const tenant = await createTenant(dbHandle)
  await enableModel(tenant)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, jobs, embeddingProvider: disabledEmbedding })
  const runSubLoop = vi.fn(async () => result({ summary: polished }))
  registerSummaryJobHandler(jobs, { dbHandle, runSubLoop, embeddingProvider: disabledEmbedding })

  const autoCard = await wiki.createCard(tenant, { title: '等待润色', bodyMarkdown })
  const manualCard = await wiki.createCard(tenant, { title: '手写简介', bodyMarkdown, summary: '我自己概括。' })
  expect(autoCard.summary).toBe(fallback)
  await vi.waitFor(async () => {
    expect(await jobs.listByTenant(tenant)).toMatchObject([{
      jobType: 'card_auto_summary', payload: { cardId: autoCard.id, summary: fallback, expectedUpdatedAt: autoCard.updatedAt },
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
    edges: [related, related, existing, tooSimilar, unrelated, overflow, unowned, source, newer].map(({ cardId }) => ({
      cardId, relationType: 'contrast', reason: '二者提供不同的方法。',
    })),
  }))
  registerAutoLinkJobHandler(jobs, { dbHandle, runSubLoop })
  await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: source })
  expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { linkedCount: 0 } })
  expect(runSubLoop).not.toHaveBeenCalled()
  await enableModel(tenant)

  for (const linkedCount of [1, 0]) {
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
  ]))
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toHaveLength(2)
  expect(await readLogs(tenant, source.cardId)).toEqual([{ action: 'card_auto_linked' }])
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
  registerAutoLinkJobHandler(jobs, { dbHandle, runSubLoop })
  for (const versionNo of [2, 1]) {
    await jobs.enqueue(tenant, { jobType: 'card_auto_link', payload: { ...source, versionNo } })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { linkedCount: 0 } })
  }
  expect(runSubLoop).toHaveBeenCalledTimes(1)
  expect(await readEdges(dbHandle, tenant, [source.cardId])).toEqual([])
  expect(await readLogs(tenant, source.cardId)).toEqual([])
})
