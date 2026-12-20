import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, asc, eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { CardId, TopicId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import {
  createDatabase, userApiKeys, wikiCardTopics, wikiTopicChanges, wikiTopicDecisions, wikiTopics, withTenant, type DatabaseHandle,
} from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { registerSummaryJobHandler, WikiService } from '../src/index.ts'
import { createTenant } from './fixtures.ts'

let dbHandle: DatabaseHandle
let root: string
let storage: LocalFsStorageProvider
let wiki: WikiService

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-topics-'))
  storage = new LocalFsStorageProvider(root)
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
  wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
  if (root) await fs.rm(root, { recursive: true, force: true })
})

function changes(tenant: TenantContext) {
  return withTenant(dbHandle, tenant, db => db.select().from(wikiTopicChanges)
    .where(eq(wikiTopicChanges.userId, tenant.userId)).orderBy(asc(wikiTopicChanges.seq)))
}

function excluded(tenant: TenantContext, id: CardId) {
  return withTenant(dbHandle, tenant, db => db.select({ topicId: wikiTopicDecisions.topicId }).from(wikiTopicDecisions)
    .where(and(eq(wikiTopicDecisions.userId, tenant.userId), eq(wikiTopicDecisions.cardId, id), eq(wikiTopicDecisions.kind, 'exclude'))))
}

async function addAiLink(tenant: TenantContext, cardId: CardId, topicId: TopicId) {
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(wikiCardTopics).values({ userId: tenant.userId, cardId, topicId, source: 'ai' })
  })
}

it('deduplicates descendant cards, includes old and new ancestors, and rejects invalid placements', async () => {
  const tenant = await createTenant(dbHandle)
  const a = await wiki.createTopic(tenant, { title: 'AI 产品经理' })
  const b = await wiki.createTopic(tenant, { title: '设计' })
  const child = await wiki.createTopic(tenant, { title: '分析', parentTopicId: a.id })
  const leaf = await wiki.createTopic(tenant, { title: '竞品', parentTopicId: child.id })
  const card = await wiki.createCard(tenant, { title: '竞品对照表', bodyMarkdown: '正文', topicIds: [child.id, leaf.id] })
  expect(await wiki.listCards(tenant, { topicId: a.id })).toMatchObject([{ id: card.id }])
  expect((await wiki.listTopics(tenant)).find(t => t.id === a.id)?.cardCount).toBe(1)
  expect((await wiki.listTopics(tenant)).find(t => t.id === b.id)?.cardCount).toBe(0)
  await expect(wiki.createTopic(tenant, { title: 'ＡＩ产品经理' })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(wiki.createTopic(tenant, { title: '第四层', parentTopicId: leaf.id })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(wiki.updateTopic(tenant, a.id, { parentTopicId: b.id })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(wiki.updateTopic(tenant, a.id, { parentTopicId: leaf.id })).rejects.toMatchObject({ code: 'CONFLICT' })
  const before = (await changes(tenant)).length
  await wiki.updateTopic(tenant, child.id, { parentTopicId: b.id })
  const moved = (await changes(tenant)).slice(before)
  expect(new Set(moved.filter(r => r.kind === 'review').map(r => r.objectId))).toEqual(new Set([a.id, b.id, child.id]))
  expect(await wiki.listCards(tenant, { topicId: a.id })).toEqual([])
  expect(await wiki.listCards(tenant, { topicId: b.id })).toMatchObject([{ id: card.id }])
  await wiki.deleteCard(tenant, card.id)
  const deleted = (await changes(tenant)).filter(r => r.reason === 'card_deleted')
  expect(new Set(deleted.map(r => r.objectId))).toEqual(new Set([b.id, child.id, leaf.id]))
})

it('applies explicit edits to fresh memberships and keeps AI links through content-only edits', async () => {
  const tenant = await createTenant(dbHandle)
  const first = await wiki.createTopic(tenant, { title: '旧主题' })
  const added = await wiki.createTopic(tenant, { title: '后台主题' })
  const selected = await wiki.createTopic(tenant, { title: '新选择' })
  const scheduleTopicCard = vi.fn(async () => undefined)
  const service = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), scheduleTopicCard })
  const card = await service.createCard(tenant, { title: '知识卡', bodyMarkdown: '正文', topicIds: [first.id] })
  await addAiLink(tenant, card.id, added.id)
  await service.updateCard(tenant, card.id, { title: '改标题', bodyMarkdown: '改正文' })
  const updated = await service.updateCard(tenant, card.id, { addTopicIds: [selected.id], removeTopicIds: [first.id] })
  expect(new Set(updated.topicIds)).toEqual(new Set([added.id, selected.id]))
  expect(updated.currentVersionNo).toBe(2)
  expect(await excluded(tenant, card.id)).toEqual([{ topicId: first.id }])
  await service.updateCard(tenant, card.id, { addTopicIds: [first.id] })
  expect(await excluded(tenant, card.id)).toEqual([])
  const [row] = await withTenant(dbHandle, tenant, db => db.select().from(wikiCardTopics).where(and(
    eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.cardId, card.id), eq(wikiCardTopics.topicId, added.id),
  )))
  expect(row?.source).toBe('ai')
  const before = await changes(tenant)
  await service.updateCard(tenant, card.id, { masteryLevel: 3 })
  expect(await changes(tenant)).toEqual(before)
  expect(scheduleTopicCard).toHaveBeenCalledTimes(1)
})

it('carries manual exclusions through card merge and split, overriding stale AI labels', async () => {
  const tenant = await createTenant(dbHandle)
  const topic = await wiki.createTopic(tenant, { title: '人工智能' })
  const other = await wiki.createTopic(tenant, { title: '产品经理' })
  const target = await wiki.createCard(tenant, { title: '甲', bodyMarkdown: '正文', topicIds: [topic.id] })
  const source = await wiki.createCard(tenant, { title: '乙', bodyMarkdown: '正文', topicIds: [other.id] })
  await wiki.updateCard(tenant, target.id, { removeTopicIds: [topic.id] })
  await wiki.setCardTopics(tenant, source.id, { topicIds: [] })
  await addAiLink(tenant, source.id, topic.id)
  await addAiLink(tenant, target.id, other.id)
  const pair = { targetCardId: target.id, sourceCardId: source.id }
  const preview = await wiki.previewMerge(tenant, pair)
  const merged = await wiki.mergeCards(tenant, {
    ...pair, mergedTitle: '甲乙', mergedBodyMarkdown: '## 甲\n第一部分。\n\n## 乙\n第二部分。',
  }, preview.revision)
  expect(merged.card.topicIds).toEqual([])
  const split = await wiki.previewSplit(tenant, target.id, {})
  const result = await wiki.splitCard(tenant, target.id, { cards: split.draftCards, edges: [] }, split.revision)
  expect(result.createdCards.length).toBeGreaterThan(1)
  for (const card of result.createdCards) {
    expect(card.topicIds).toEqual([])
    expect(new Set((await excluded(tenant, card.id)).map(r => r.topicId))).toEqual(new Set([topic.id, other.id]))
  }
})

it('marks a same-version summary once and protects manual topic guides', async () => {
  const tenant = await createTenant(dbHandle)
  const parent = await wiki.createTopic(tenant, { title: '学习方法', guideMarkdown: '手写' })
  const child = await wiki.createTopic(tenant, { title: '复习', parentTopicId: parent.id })
  const card = await wiki.createCard(tenant, { title: '间隔复习', bodyMarkdown: '正文', topicIds: [child.id] })
  const jobs = new DbJobQueue(dbHandle)
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(userApiKeys).values({
      id: tenant.userId, userId: tenant.userId, scene: 'sub_loop', modelId: 'fixture', provider: 'test', encryptedSecret: 'fixture',
    })
  })
  registerSummaryJobHandler(jobs, {
    dbHandle, storage, decryptSecret: () => 'fixture',
    runSubLoop: async () => ({ text: JSON.stringify({ summary: '间隔复习方法。'.repeat(9) }), modelId: 'fixture', provider: 'test', tokensUsed: 0, isFaux: false }),
  })
  for (const updated of [true, false]) {
    await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: { cardId: card.id, versionNo: 1, summary: card.summary } })
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ result: { updated } })
  }
  const rows = (await changes(tenant)).filter(row => row.reason === 'summary')
  expect(rows.map(r => r.objectId).sort()).toEqual([parent.id, child.id, card.id].sort())
  const guides = await withTenant(dbHandle, tenant, db => db.select().from(wikiTopics).where(eq(wikiTopics.userId, tenant.userId)))
  expect(guides.find(row => row.id === parent.id)?.guideSource).toBe('manual')
  expect(guides.find(row => row.id === child.id)?.guideSource).toBe('empty')
})
