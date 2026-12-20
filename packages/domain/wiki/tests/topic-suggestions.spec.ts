import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { TopicId } from '@zhizhi/brand'
import type { TenantContext, WikiTopicSuggestion } from '@zhizhi/contracts'
import { createDatabase, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { WikiService } from '../src/service.ts'
import { recordTopicChanges } from '../src/topic-changes.ts'
import { decideSuggestion, listSuggestions, proposeTopic, rebaseSuggestions } from '../src/topic-suggestions.ts'
import { readCardMarkdown, readTopicExclusions, requireCard, withWikiRead, withWikiWrite } from '../src/wiki-store.ts'
import { createTenant } from './fixtures.ts'

let dbHandle: DatabaseHandle
let root: string
let storage: LocalFsStorageProvider
let wiki: WikiService

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-suggestions-'))
  storage = new LocalFsStorageProvider(root)
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
  wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
  if (root) await fs.rm(root, { recursive: true, force: true })
})

const list = (tenant: TenantContext) => withWikiRead(dbHandle, tenant, tx => listSuggestions(tx, tenant))

async function propose(tenant: TenantContext, topicId: TopicId, proposal: Parameters<typeof proposeTopic>[4]) {
  await withWikiWrite(dbHandle, storage, tenant, tx => proposeTopic(tx, storage, tenant, topicId, proposal))
  const [item] = await list(tenant)
  if (!item) throw new Error('Missing proposal')
  return item
}

function decide(tenant: TenantContext, item: WikiTopicSuggestion, action: 'accept' | 'ignore' = 'accept') {
  return decideSuggestion({ dbHandle, storage }, tenant, item.id, { action, revision: item.revision })
}

it('合并只迁移当前直挂成员，保留两篇导读、子主题与人工排除，写入故障后允许再次确认', async () => {
  const tenant = await createTenant(dbHandle)
  const a = await wiki.createTopic(tenant, { title: '人工智能', guideMarkdown: '原主题导读' })
  const b = await wiki.createTopic(tenant, { title: 'AI', guideMarkdown: '目标导读' })
  const c = await wiki.createTopic(tenant, { title: '产品经理' })
  const child = await wiki.createTopic(tenant, { title: '智能体', parentTopicId: a.id })
  const card = (title: string, ...topicIds: TopicId[]) => wiki.createCard(tenant, { title, bodyMarkdown: title, topicIds })
  const moved = await card('产品经理如何使用 AI', a.id)
  await wiki.setCardTopics(tenant, moved.id, { topicIds: [c.id] })
  const shared = await card('共享', a.id, b.id)
  const single = await card('仅原主题', a.id)
  const kept = await card('仅目标主题', b.id)
  const sub = await card('仅子主题', child.id)
  const item = await propose(tenant, a.id, { kind: 'merge', targetId: b.id, reason: '同义词' })
  expect(item.impact).toContain('去重后共 3 张')
  expect(item.proposedGuide).toBe('目标导读\n\n原主题导读')
  const before = await wiki.listTopics(tenant)
  const original = storage.putAtKey.bind(storage)
  const failure = vi.spyOn(storage, 'putAtKey').mockImplementationOnce(original).mockRejectedValueOnce(new Error('磁盘写入失败'))
  try {
    await expect(decide(tenant, item)).rejects.toThrow('磁盘写入失败')
  } finally {
    failure.mockRestore()
  }
  expect(await wiki.listTopics(tenant)).toEqual(before)
  expect(await list(tenant)).toEqual([item])
  await decide(tenant, item)
  expect((await wiki.getCard(tenant, moved.id)).topicIds).toEqual([c.id])
  expect((await wiki.getCard(tenant, sub.id)).topicIds).toEqual([child.id])
  for (const { id } of [shared, single, kept]) {
    const card = await wiki.getCard(tenant, id)
    expect(card.topicIds).toEqual([b.id])
    expect(card.currentVersionNo).toBe(1)
  }
  const topics = await wiki.listTopics(tenant)
  expect(topics.find(row => row.id === child.id)?.parentTopicId).toBe(b.id)
  expect(topics.find(row => row.id === b.id)).toMatchObject({ guideMarkdown: item.proposedGuide, cardCount: 4 })
  await withWikiRead(dbHandle, tenant, async (tx) => {
    expect(await readTopicExclusions(tx, tenant, moved.id)).toEqual([b.id])
    const row = await requireCard(tx, tenant, single.id)
    const doc = await readCardMarkdown(storage, tenant, row.filePath, single.id)
    expect(doc.topics).toEqual([`${b.id} (${b.title})`])
  })
})

it('预览与决定按账号隔离，成员变化后拒绝旧预览，忽略同一输入后只在新版本重提', async () => {
  const tenant = await createTenant(dbHandle)
  const other = await createTenant(dbHandle)
  const a = await wiki.createTopic(tenant, { title: '资料整理' })
  const b = await wiki.createTopic(tenant, { title: '资料管理' })
  const proposal = { kind: 'merge' as const, targetId: b.id, reason: '相似' }
  const item = await propose(tenant, a.id, proposal)
  expect(await list(other)).toEqual([])
  await expect(decide(other, item)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await wiki.createCard(tenant, { title: '笔记', bodyMarkdown: '正文', topicIds: [b.id] })
  await expect(decide(tenant, item)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await list(tenant)).toEqual([])
  const next = await propose(tenant, a.id, proposal)
  await decide(tenant, next, 'ignore')
  await withWikiWrite(dbHandle, storage, tenant, tx => proposeTopic(tx, storage, tenant, a.id, { ...proposal, reason: '理由改写' }))
  expect(await list(tenant)).toEqual([])
  await wiki.updateTopic(tenant, a.id, { title: '收集资料' })
  expect((await propose(tenant, a.id, proposal)).revision).not.toBe(next.revision)
})

it('同轮多页自动写入后刷新仍有效的建议，保留忽略决定和人工改动的失效状态', async () => {
  const tenant = await createTenant(dbHandle)
  const a = await wiki.createTopic(tenant, { title: '用户体验' })
  const b = await wiki.createTopic(tenant, { title: '交互设计' })
  const c = await wiki.createTopic(tenant, { title: '视觉设计' })
  const rename = (title: string) => ({ kind: 'rename' as const, title, reason: '更清晰' })
  const ignored = await propose(tenant, a.id, rename('体验设计'))
  await decide(tenant, ignored, 'ignore')
  await propose(tenant, b.id, rename('交互'))
  await wiki.updateTopic(tenant, b.id, { title: '界面交互' })
  const valid = await propose(tenant, c.id, rename('视觉'))
  await withWikiWrite(dbHandle, storage, tenant, async (tx) => {
    const before = await listSuggestions(tx, tenant)
    await recordTopicChanges(tx, tenant, { reason: 'ai', review: [a.id, b.id, c.id] })
    await rebaseSuggestions(tx, storage, tenant, before)
  })
  const current = await list(tenant)
  expect(current).toMatchObject([{ topicId: c.id, targetTitle: '视觉' }])
  expect(current[0]?.revision).not.toBe(valid.revision)
  await expect(decide(tenant, valid)).rejects.toMatchObject({ code: 'CONFLICT' })
})

it('拒绝环、第四层、重名和有内容的删除建议，逐次确认改名、移动、导读替换和人工归属调整', async () => {
  const tenant = await createTenant(dbHandle)
  const a = await wiki.createTopic(tenant, { title: '产品', guideMarkdown: '用户手写' })
  const b = await wiki.createTopic(tenant, { title: '用户研究', parentTopicId: a.id })
  const c = await wiki.createTopic(tenant, { title: '访谈', parentTopicId: b.id })
  const d = await wiki.createTopic(tenant, { title: '测试' })
  const card = await wiki.createCard(tenant, { title: '产品设计', bodyMarkdown: '资料', topicIds: [a.id] })
  const reason = '测试'
  await withWikiWrite(dbHandle, storage, tenant, async (tx) => {
    await proposeTopic(tx, storage, tenant, a.id, { kind: 'merge', targetId: c.id, reason })
    await proposeTopic(tx, storage, tenant, d.id, { kind: 'move', targetId: c.id, reason })
    await proposeTopic(tx, storage, tenant, a.id, { kind: 'rename', title: '测 试', reason })
    await proposeTopic(tx, storage, tenant, a.id, { kind: 'delete', reason })
  })
  expect(await list(tenant)).toEqual([])
  await decide(tenant, await propose(tenant, a.id, { kind: 'rename', title: '产品管理', reason }))
  await decide(tenant, await propose(tenant, c.id, { kind: 'move', targetId: null, reason }))
  const replacement = await propose(tenant, a.id, { kind: 'guide', guide: '新导读', reason })
  expect(replacement.currentGuide).toBe('用户手写')
  await decide(tenant, replacement)
  await decide(tenant, await propose(tenant, a.id, { kind: 'detach', cardId: card.id, reason }))
  await decide(tenant, await propose(tenant, d.id, { kind: 'delete', reason }))
  const topics = await wiki.listTopics(tenant)
  expect(topics.find(t => t.id === a.id)).toMatchObject({ title: '产品管理', guideMarkdown: '新导读', cardCount: 0 })
  expect(topics.find(t => t.id === c.id)?.parentTopicId).toBeNull()
  expect(topics.find(t => t.id === d.id)).toBeUndefined()
  expect((await wiki.getCard(tenant, card.id)).topicIds).toEqual([])
  expect(await list(tenant)).toEqual([])
})
