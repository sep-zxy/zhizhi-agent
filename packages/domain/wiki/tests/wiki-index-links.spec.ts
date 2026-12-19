import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { mintCardId } from '@zhizhi/brand'
import { createDatabase, wikiCards, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { buildCardFilePath, buildVersionHistoryFilePath, serializeCardMarkdown, WIKI_MARKDOWN_CONTENT_TYPE, WikiIndexService, WikiService } from '../src/index.ts'
import { extractFallbackSummary } from '../src/summary-utils.ts'
import { extractWikiLinkCardIds } from '../src/wiki-links.ts'
import { createTenant, seedEdge, seedPractice } from './fixtures.ts'

let dbHandle: DatabaseHandle
let storageRoot: string
let storage: LocalFsStorageProvider
let wiki: WikiService
let index: WikiIndexService

beforeAll(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-wiki-'))
  storage = new LocalFsStorageProvider(storageRoot)
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
  wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  index = new WikiIndexService({ dbHandle, storage })
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
  if (storageRoot) await fs.rm(storageRoot, { recursive: true, force: true })
})

describe('Wiki 摘要、正文长度和双链', () => {
  it('清理首段语法并截取 80 字', () => {
    expect(extractFallbackSummary('## 核心定义与解决的问题\n\n确认号表示期望收到的下一个序号。\n\n## 关键机制与权衡')).toBe('确认号表示期望收到的下一个序号。')
    expect(extractFallbackSummary('![图](https://example.invalid)\n\n# 标题   [链接](wiki://crd_1)\n\n后文')).toBe('标题 链接')
    expect(extractFallbackSummary('```ts\nconst  value = 1\n```\n\n后文')).toBe('const value = 1')
    expect(extractFallbackSummary('第一段\n\n# 另一个标题')).toBe('第一段')
    expect(extractFallbackSummary(`${'字'.repeat(81)}\n\n后文`)).toBe(`${'字'.repeat(80)}...`)
  })

  it('返回确定的摘要和拆分标记，只有变更正文且缺简介时才投递摘要任务', async () => {
    const tenant = await createTenant(dbHandle)
    const jobs = new DbJobQueue(dbHandle)
    jobs.registerHandler('card_auto_summary', async () => ({}))
    const service = new WikiService({ dbHandle, storage, jobs })
    const long = '字'.repeat(3600)
    const card = await service.createCard(tenant, { title: '长卡', bodyMarkdown: long })
    expect(card).toMatchObject({ summary: `${'字'.repeat(80)}...`, needsSplit: true })
    await expect.poll(() => jobs.listByTenant(tenant)).toMatchObject([
      { jobType: 'card_auto_summary', payload: { cardId: card.id, versionNo: 1, summary: card.summary } },
    ])
    const withSummary = await service.createCard(tenant, { title: '手填卡', bodyMarkdown: '手填卡正文', summary: ' 简介 ' })
    expect(withSummary.summary).toBe('简介')
    const renamed = await service.updateCard(tenant, withSummary.id, { title: '新标题' })
    expect(renamed.summary).toBe('简介')
    await expect(service.updateCard(tenant, withSummary.id, { summary: '新简介' }))
      .resolves.toMatchObject({ currentVersionNo: renamed.currentVersionNo, summary: '新简介' })
    expect(await jobs.listByTenant(tenant)).toHaveLength(1)
    const updated = await service.updateCard(tenant, withSummary.id, { bodyMarkdown: '新正文\n\n第二段' })
    expect(updated).toMatchObject({ summary: '新正文', needsSplit: false })
    await expect.poll(() => jobs.listByTenant(tenant)).toContainEqual(expect.objectContaining({
      jobType: 'card_auto_summary',
      payload: { cardId: withSummary.id, versionNo: updated.currentVersionNo, summary: '新正文' },
    }))

    const ids = { targetCardId: card.id, sourceCardId: withSummary.id }
    const preview = await service.previewMerge(tenant, ids)
    expect(preview.draft.summary).toBe(card.summary)
    const oversized = '字'.repeat(6001)
    const errors = [
      service.createCard(tenant, { title: '超长', bodyMarkdown: oversized }),
      service.updateCard(tenant, card.id, { bodyMarkdown: oversized }),
      service.mergeCards(tenant, { ...ids, mergedTitle: '超长', mergedBodyMarkdown: oversized }, preview.revision),
    ]
    await Promise.all(errors.map(error => expect(error).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })))
    const merged = await service.mergeCards(tenant, {
      ...ids, mergedTitle: '合并', mergedBodyMarkdown: '合并正文', mergedSummary: '合并简介',
    }, preview.revision)
    expect(merged.card).toMatchObject({ summary: '合并简介', needsSplit: false })
  })

  it('能读历史超长正文，回退写入遵守硬上限', async () => {
    const tenant = await createTenant(dbHandle)
    const card = await wiki.createCard(tenant, { title: '历史卡片', bodyMarkdown: '原始正文' })
    const legacyBody = `# 历史首段\n\n${'字'.repeat(6001)}`
    await withTenant(dbHandle, tenant, async (db) => {
      await db.update(wikiCards).set({ summary: '历史首段', charCount: legacyBody.length })
        .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, card.id)))
    })
    const document = serializeCardMarkdown({
      id: card.id, kind: card.cardKind, title: card.title, summary: '历史首段', updatedAt: card.updatedAt,
      bodyMarkdown: legacyBody, version: 1, topics: [], sources: [],
    })
    const currentPath = buildCardFilePath(tenant.userId, card.cardKind, card.title, card.id)
    for (const key of [currentPath, buildVersionHistoryFilePath(tenant.userId, card.id, 1)]) {
      await storage.putAtKey(tenant.userId, key, Buffer.from(document), WIKI_MARKDOWN_CONTENT_TYPE)
    }
    await expect(wiki.getCard(tenant, card.id)).resolves.toMatchObject({ bodyMarkdown: legacyBody, summary: '历史首段', needsSplit: true })
    await expect(wiki.listCards(tenant, {})).resolves.toMatchObject([{ summary: '历史首段', needsSplit: true }])
    await expect(wiki.listVersions(tenant, card.id)).resolves.toMatchObject([{ bodyMarkdown: legacyBody }])
    await expect(wiki.updateCard(tenant, card.id, { personalNote: '可编辑笔记' })).resolves.toMatchObject({ summary: '历史首段' })
    await expect(wiki.rollbackCard(tenant, card.id, { targetVersionNo: 1 })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    const emoji = await wiki.createCard(tenant, { title: 'Unicode', bodyMarkdown: '📚'.repeat(1751) })
    expect(emoji.needsSplit).toBe(true)
  })

  it('只同步属于本租户的目标，删除正文链接时保留独立的语义边，回退时恢复正文边', async () => {
    const tenant = await createTenant(dbHandle)
    const foreign = await createTenant(dbHandle)
    const card = await wiki.createCard(tenant, { title: '目标卡', bodyMarkdown: '目标正文' })
    const foreignCard = await wiki.createCard(foreign, { title: '外国卡', bodyMarkdown: '私有正文' })
    const missingId = mintCardId()
    const links = `[目标](wiki://${card.id}) [重复](wiki://${card.id}) [外国](wiki://${foreignCard.id}) [失效](wiki://${missingId})`
    expect(extractWikiLinkCardIds(links)).toEqual([card.id, foreignCard.id, missingId])
    const source = await wiki.createCard(tenant, { title: '带双链', bodyMarkdown: links })
    expect(await wiki.readCardEdges(tenant, source.id)).toMatchObject([
      { fromCardId: source.id, toCardId: card.id, relationType: 'supplement', reason: '正文双链引用' },
    ])
    await seedEdge(dbHandle, tenant, source.id, card.id, 'contrast')
    await seedEdge(dbHandle, tenant, source.id, foreignCard.id, 'contrast')
    await wiki.updateCard(tenant, source.id, { bodyMarkdown: `[自己](wiki://${source.id})` })
    expect(await wiki.readCardEdges(tenant, source.id)).toMatchObject([{ relationType: 'contrast', reason: '测试关系' }])
    await wiki.rollbackCard(tenant, source.id, { targetVersionNo: 1 })
    expect(await wiki.readCardEdges(tenant, card.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ fromCardId: source.id, relationType: 'supplement', reason: '正文双链引用' }),
      expect.objectContaining({ fromCardId: source.id, relationType: 'contrast', reason: '测试关系' }),
    ]))
    await expect(wiki.readCardEdges(foreign, source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('合卡按最终正文重建双链，并保留迁移过来的显式语义边', async () => {
    const tenant = await createTenant(dbHandle)
    const keep = await wiki.createCard(tenant, { title: '正文保留', bodyMarkdown: '正文' })
    const stale = await wiki.createCard(tenant, { title: '旧正文', bodyMarkdown: '正文' })
    const dropped = await wiki.createCard(tenant, { title: '被删的旧链', bodyMarkdown: '正文' })
    const target = await wiki.createCard(tenant, { title: '合入卡', bodyMarkdown: `[重复](wiki://${stale.id})` })
    const source = await wiki.createCard(tenant, { title: '待移除卡', bodyMarkdown: `[旧链](wiki://${keep.id}) [移除](wiki://${dropped.id})` })
    const incoming = await wiki.createCard(tenant, { title: '入边卡', bodyMarkdown: `[旧目标](wiki://${source.id})` })
    await seedEdge(dbHandle, tenant, source.id, stale.id, 'supplement')
    const cards = { targetCardId: target.id, sourceCardId: source.id }
    const { revision } = await wiki.previewMerge(tenant, cards)
    const { migrated } = await wiki.mergeCards(tenant, {
      ...cards, mergedTitle: '合并卡', mergedBodyMarkdown: `[保留](wiki://${keep.id})`,
    }, revision)
    expect(migrated.edgeCount).toBe(1)
    expect(await wiki.readCardEdges(tenant, target.id)).toMatchObject([
      { toCardId: stale.id, reason: '测试关系' }, { toCardId: keep.id, reason: '正文双链引用' },
    ])
    expect(await wiki.readCardEdges(tenant, incoming.id)).toEqual([])
  })
})

describe('Wiki 逐层目录', () => {
  it('实时返回两层主题、汇总卡和题数，并隔离租户', async () => {
    const owner = await createTenant(dbHandle)
    const foreign = await createTenant(dbHandle)
    const foreignTopic = await wiki.createTopic(foreign, { title: '私有主题' })
    await wiki.createCard(foreign, { title: '私有卡', bodyMarkdown: '正文' })
    const roots = []
    for (const rootNo of [1, 2]) {
      const root = await wiki.createTopic(owner, { title: `一级 ${rootNo}` })
      roots.push(root)
      for (const childNo of [1, 2]) {
        const child = await wiki.createTopic(owner, { title: `二级 ${rootNo}.${childNo}`, parentTopicId: root.id })
        for (const cardNo of [1, 2, 3]) {
          const card = await wiki.createCard(owner, {
            title: `卡 ${cardNo}`, summary: '目录简介', bodyMarkdown: cardNo === 1 ? '字'.repeat(3600) : '正文', topicIds: [child.id],
          })
          if (cardNo === 1) await seedPractice(dbHandle, owner, card.id, 1)
        }
      }
    }
    const unfiled = await wiki.createCard(owner, { title: '未归类', bodyMarkdown: '首段' })
    const rootIndex = await index.browseIndex(owner)
    expect(rootIndex).toMatchObject({ level: 'root', currentTopic: null, totalCardCount: 13, uncategorizedCardCount: 1,
      childTopics: roots.map(root => ({ id: root.id, childTopicCount: 2, directCardCount: 0 })), cards: [{ id: unfiled.id }] })
    expect((await index.browseIndex(owner, { includeUncategorized: 'false' })).cards).toEqual([])
    for (const root of roots) {
      const branch = await index.browseIndex(owner, { topicId: root.id })
      expect(branch).toMatchObject({ level: 'topic', currentTopic: { id: root.id } })
      expect(branch.cards).toHaveLength(6)
      expect(branch.childTopics).toHaveLength(2)
      for (const child of branch.childTopics) {
        const leaf = await index.browseIndex(owner, { topicId: child.id })
        expect(leaf).toMatchObject({ currentTopic: { directCardCount: 3 }, childTopics: [], cards: [
          { summary: '目录简介', questionCount: 3, needsSplit: true },
          { summary: '目录简介', questionCount: 0, needsSplit: false },
          { summary: '目录简介', questionCount: 0, needsSplit: false },
        ] })
      }
    }
    await expect(index.browseIndex(owner, { topicId: foreignTopic.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await withTenant(dbHandle, owner, async (db) => {
      await db.insert(wikiCards).values(Array.from({ length: 18 }, (_, number) => {
        const id = mintCardId()
        const title = `未归类 ${number}`
        return { id, userId: owner.userId, title, filePath: buildCardFilePath(owner.userId, 'concept', title, id), contentHash: '' }
      }))
    })
    expect(await index.browseIndex(owner)).toMatchObject({ totalCardCount: 31, uncategorizedCardCount: 19, cards: [] })
  })
})
