import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SubLoopRegistry, fauxAssistantMessage, fauxToolCall, type runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintSourceId } from '@zhizhi/brand'
import { ListWikiLogsQuerySchema, type TenantContext, type WikiSourceRef } from '@zhizhi/contracts'
import { createDatabase, userApiKeys, wikiCards, wikiCardTopics, wikiTopics, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { and, eq } from 'drizzle-orm'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import {
  buildCardFilePath, buildTopicFilePath, buildVersionHistoryFilePath, parseCardMarkdown, WikiIndexService, WikiService,
  createWikiCardSplitSpec, lookupWikiIndex,
} from '../src/index.ts'
import { createTenant, readEdges, readPractice, seedEdge, seedPractice } from './fixtures.ts'

let dbHandle: DatabaseHandle
let storageRoot: string
let storage: LocalFsStorageProvider
let wiki: WikiService

beforeAll(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-wiki-'))
  storage = new LocalFsStorageProvider(storageRoot)
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
  wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
  if (storageRoot) await fs.rm(storageRoot, { recursive: true, force: true })
})

const logs = (tenant: TenantContext) => wiki.listLogs(tenant, ListWikiLogsQuerySchema.parse({}))

function createPair(tenant: TenantContext) {
  return Promise.all([
    wiki.createCard(tenant, { title: '保留卡', bodyMarkdown: '同一段正文', personalNote: '保留我的笔记' }),
    wiki.createCard(tenant, { title: '来源卡', bodyMarkdown: '同一段正文', personalNote: '保留我的笔记' }),
  ])
}

it('syncs card classifications, history files and the topic directory through edits and deletion', async () => {
  const tenant = await createTenant(dbHandle)
  const foreign = await createTenant(dbHandle)
  const topic = await wiki.createTopic(tenant, { title: '系统实践', guideMarkdown: '隔离事务知识' })
  const topicPath = buildTopicFilePath(tenant.userId, topic.title, topic.id)
  const sourceId = mintSourceId()
  const sources = [{ sourceId, title: '手册', url: 'https://example.invalid/handbook' }]
  const entity = await wiki.createCard(tenant, {
    cardKind: 'entity', title: '运行环境', bodyMarkdown: '介绍环境要求', topicIds: [topic.id],
  })
  const concept = await wiki.createCard(tenant, {
    title: '幂等', bodyMarkdown: '## 自定义标题\n避免重试重复执行。', topicIds: [topic.id], sourceRefs: sources,
  })
  const playbook = await wiki.createCard(tenant, {
    cardKind: 'playbook', title: '启动与恢复', bodyMarkdown: '先检查连接', topicIds: [topic.id],
  })
  const entityPath = buildCardFilePath(tenant.userId, 'entity', entity.title, entity.id)
  expect(await wiki.listCards(tenant, { sourceId })).toMatchObject([{ id: concept.id }])
  expect(await wiki.listCards(tenant, { sourceId: mintSourceId() })).toEqual([])
  expect(await wiki.listCards(foreign, { sourceId })).toEqual([])
  const conceptPath = buildCardFilePath(tenant.userId, 'concept', concept.title, concept.id)
  const playbookPath = buildCardFilePath(tenant.userId, 'playbook', playbook.title, playbook.id)
  const headingDirectory = await storage.getText(tenant.userId, topicPath)
  const categories = [['entity', '### 实体卡'], ['concept', '### 概念卡'], ['playbook', '### 操作卡']] as const
  for (const [cardKind, text] of categories) {
    expect(headingDirectory).toContain(text)
    expect(await wiki.listCards(tenant, { cardKind })).toHaveLength(1)
  }
  expect(parseCardMarkdown(await storage.getText(tenant.userId, entityPath))).toMatchObject({ kind: 'entity' })
  expect(parseCardMarkdown(await storage.getText(tenant.userId, playbookPath))).toMatchObject({ kind: 'playbook' })
  expect(parseCardMarkdown(await storage.getText(tenant.userId, conceptPath))).toMatchObject({
    kind: 'concept', topics: [`${topic.id} (系统实践)`], sources,
  })
  await expect(storage.getText(foreign.userId, conceptPath)).rejects.toMatchObject({ code: 'TENANT_ISOLATION_VIOLATION' })
  const index = new WikiIndexService({ dbHandle, storage })
  const root = await index.browseIndex(tenant, { topicId: topic.id, cardKind: 'entity' })
  expect(root).toMatchObject({ currentTopic: { directCardCount: 1 }, totalCardCount: 1, cards: [{ id: entity.id }] })

  await wiki.updateCard(tenant, concept.id, { cardKind: 'playbook', bodyMarkdown: 'v2 学习笔记' })
  const movedPath = buildCardFilePath(tenant.userId, 'playbook', concept.title, concept.id)
  await expect(storage.getText(tenant.userId, conceptPath)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(parseCardMarkdown(await storage.getText(tenant.userId, movedPath))).toMatchObject({ kind: 'playbook', version: 2 })
  const [row] = await withTenant(dbHandle, tenant, db => db.select({ key: wikiCards.filePath }).from(wikiCards)
    .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, concept.id))))
  expect(row?.key).toEqual(movedPath)
  await wiki.updateCard(tenant, concept.id, { bodyMarkdown: 'v3 学习笔记' })
  const back = await wiki.rollbackCard(tenant, concept.id, { targetVersionNo: 1 })
  expect(back).toMatchObject({ currentVersionNo: 4, bodyMarkdown: concept.bodyMarkdown })
  const history = Array.from({ length: 4 }, (_, i) => buildVersionHistoryFilePath(tenant.userId, concept.id, i + 1))
  const versions = await Promise.all(history.map(key => storage.getText(tenant.userId, key)))
  expect(versions.map(markdown => parseCardMarkdown(markdown).version)).toEqual([1, 2, 3, 4])

  await wiki.setCardTopics(tenant, concept.id, { topicIds: [] })
  expect(parseCardMarkdown(await storage.getText(tenant.userId, movedPath)).topics).toEqual([])
  expect(await storage.getText(tenant.userId, topicPath)).not.toContain(concept.id)
  const membership = await withTenant(dbHandle, tenant, db => db.select({ cardId: wikiCardTopics.cardId }).from(wikiCardTopics)
    .where(and(eq(wikiCardTopics.userId, tenant.userId), eq(wikiCardTopics.topicId, topic.id))))
  expect(membership.map(item => item.cardId).sort()).toEqual([entity.id, playbook.id].sort())
  const [topicIndex] = await withTenant(dbHandle, tenant, db => db.select({ terms: wikiTopics.searchTerms }).from(wikiTopics)
    .where(and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.id, topic.id))))
  expect(topicIndex?.terms).toContain('事务')
  expect(topicIndex?.terms).not.toContain(playbook.id)
  await wiki.deleteCard(tenant, concept.id)
  for (const key of [movedPath, ...history]) {
    await expect(storage.getText(tenant.userId, key)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  }
})

describe('WikiService', () => {
  it('creates version 1, filters by topic and literal text, and rolls back as a new version', async () => {
    const tenant = await createTenant(dbHandle)
    const topic = await wiki.createTopic(tenant, { title: '新主题' })
    const card = await wiki.createCard(tenant, {
      title: '原始标题', bodyMarkdown: 'Learn 100% of the basics', topicIds: [topic.id, topic.id], changeSummary: '第一版',
    })
    await wiki.createCard(tenant, { title: '其他卡', bodyMarkdown: 'Learn some basics' })
    expect(card).toMatchObject({ currentVersionNo: 1, topicIds: [topic.id], questionCount: 0, wrongBookCount: 0 })
    expect(await wiki.listVersions(tenant, card.id)).toMatchObject([{ versionNo: 1, changeSummary: '第一版' }])
    expect(await wiki.listCards(tenant, { topicId: topic.id, q: 'LEARN 100%' })).toMatchObject([{ id: card.id, topicIds: [topic.id] }])
    expect(await wiki.listCards(tenant, { q: '%' })).toMatchObject([{ id: card.id }])
    expect(await wiki.listCards(tenant, { q: '原始标' })).toMatchObject([{ id: card.id }])

    expect(await wiki.updateCard(tenant, card.id, { bodyMarkdown: '更新正文' })).toMatchObject({ currentVersionNo: 2 })
    expect(await wiki.updateCard(tenant, card.id, { personalNote: '新笔记', masteryLevel: 2, topicIds: [] }))
      .toMatchObject({ currentVersionNo: 2, personalNote: '新笔记', masteryLevel: 2, topicIds: [] })
    expect(await wiki.updateCard(tenant, card.id, { title: '标题第三版' })).toMatchObject({ currentVersionNo: 3 })
    await expect(wiki.rollbackCard(tenant, card.id, { targetVersionNo: 99 })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await wiki.rollbackCard(tenant, card.id, { targetVersionNo: 1 })).toMatchObject({
      title: '原始标题', bodyMarkdown: 'Learn 100% of the basics', currentVersionNo: 4, personalNote: '新笔记',
    })
    const versions = await wiki.listVersions(tenant, card.id)
    expect(versions.map(version => version.versionNo)).toEqual([4, 3, 2, 1])
    expect(versions[0]?.changeSummary).toBe('回退自 v1')
    const filteredLogs = await wiki.listLogs(tenant, { limit: 2, targetId: card.id })
    expect(filteredLogs.map(log => log.action)).toEqual(['card_rolled_back', 'card_updated'])
    expect((await logs(tenant)).some(log => log.action === 'card_created' && log.targetId === card.id)).toBe(true)
  })

  it('counts delete impact and cascades through questions even for deleted wrong-book entries', async () => {
    const tenant = await createTenant(dbHandle)
    const topic = await wiki.createTopic(tenant, { title: '归类' })
    const card = await wiki.createCard(tenant, { title: '要删除', bodyMarkdown: '正文', topicIds: [topic.id] })
    const other = await wiki.createCard(tenant, { title: '另一张', bodyMarkdown: '仍然保留' })
    await seedPractice(dbHandle, tenant, card.id, 1)
    await seedEdge(dbHandle, tenant, other.id, card.id)
    expect(await wiki.getCard(tenant, card.id)).toMatchObject({ questionCount: 3, wrongBookCount: 2 })
    expect(await wiki.getDeleteImpact(tenant, card.id)).toEqual({
      questionCount: 3, wrongBookCount: 2, attemptCount: 1, topicCount: 1, edgeCount: 1,
    })
    await wiki.deleteCard(tenant, card.id)
    await expect(wiki.listVersions(tenant, card.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await readPractice(dbHandle, tenant, [card.id])).toEqual({ questions: [], attempts: [], wrongEntries: [] })
    expect(await readEdges(dbHandle, tenant, [other.id])).toEqual([])
    expect(await wiki.listTopics(tenant)).toMatchObject([{ id: topic.id, cardCount: 0 }])
    expect(await wiki.listCards(tenant, {})).toMatchObject([{ id: other.id }])
    expect(await wiki.listLogs(tenant, { targetId: card.id, limit: 1 })).toMatchObject([{ action: 'card_deleted' }])
  })

  it('checks the topic hierarchy, replaces card assignments, and keeps cards and child topics after deleting a topic', async () => {
    const tenant = await createTenant(dbHandle)
    const parent = await wiki.createTopic(tenant, { title: '父主题' })
    const child = await wiki.createTopic(tenant, { title: '子主题', parentTopicId: parent.id })
    const leaf = await wiki.createTopic(tenant, { title: '孙主题', parentTopicId: child.id })
    await expect(wiki.updateTopic(tenant, parent.id, { parentTopicId: parent.id })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(wiki.updateTopic(tenant, parent.id, { parentTopicId: leaf.id })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await wiki.updateTopic(tenant, child.id, { title: '改名', guideMarkdown: '复习重点' }))
      .toMatchObject({ title: '改名', guideMarkdown: '复习重点', parentTopicId: parent.id })
    expect(await wiki.updateTopic(tenant, leaf.id, {})).toEqual(leaf)
    const card = await wiki.createCard(tenant, { title: '仍要保留', bodyMarkdown: '正文' })
    expect(await wiki.setCardTopics(tenant, card.id, { topicIds: [parent.id, child.id, parent.id] }))
      .toMatchObject({ currentVersionNo: 1, topicIds: [parent.id, child.id] })
    expect(await wiki.listTopics(tenant)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: parent.id, cardCount: 1 }), expect.objectContaining({ id: child.id, cardCount: 1 }),
    ]))
    await wiki.deleteTopic(tenant, parent.id)
    expect(await wiki.getCard(tenant, card.id)).toMatchObject({ topicIds: [child.id] })
    expect(await wiki.listTopics(tenant)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: child.id, parentTopicId: null }), expect.objectContaining({ id: leaf.id, parentTopicId: child.id }),
    ]))
    expect(await wiki.listLogs(tenant, { limit: 1, targetId: parent.id })).toMatchObject([{ action: 'topic_deleted' }])
  })

  it('previews in faux mode without writes and uses a deduped source union when confirmation omits sources', async () => {
    const tenant = await createTenant(dbHandle)
    const [target, source] = await createPair(tenant)
    const shared: WikiSourceRef = { sourceId: mintSourceId(), url: 'https://example.com/a', title: '原始来源' }
    const extra = { title: '仅来源卡有的出处' }
    await wiki.updateCard(tenant, target.id, { sourceRefs: [shared] })
    await wiki.updateCard(tenant, source.id, { sourceRefs: [{ title: '重复来源', url: shared.url }, extra] })
    const mergeIds = { targetCardId: target.id, sourceCardId: source.id }
    const beforeCards = await wiki.listCards(tenant, {})
    const beforeLogs = await logs(tenant)
    const preview = await wiki.previewMerge(tenant, mergeIds)
    expect(await wiki.previewMerge(tenant, mergeIds)).toEqual(preview)
    expect(preview).toMatchObject({ isFaux: true, draft: { sourceRefs: [shared, extra], personalNote: '保留我的笔记' } })
    expect(preview.draft.bodyMarkdown).toBe('[预览草稿]\n\n同一段正文')
    expect(await wiki.listCards(tenant, {})).toEqual(beforeCards)
    expect(await logs(tenant)).toEqual(beforeLogs)
    expect(await wiki.listVersions(tenant, target.id)).toHaveLength(1)
    await expect(wiki.previewMerge(tenant, { targetCardId: target.id, sourceCardId: target.id }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(wiki.mergeCards(tenant, { ...mergeIds, mergedTitle: '确认标题', mergedBodyMarkdown: '   ' }, preview.revision))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    const result = await wiki.mergeCards(tenant, { ...mergeIds, mergedTitle: '确认标题', mergedBodyMarkdown: '确认正文' }, preview.revision)
    expect(result).toMatchObject({ deletedSourceCardId: source.id, card: {
      id: target.id, sourceRefs: [shared, extra], bodyMarkdown: '确认正文', currentVersionNo: 2,
    } })
    await expect(wiki.getCard(tenant, source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('fills partial references and preserves separate captures of the same URL', async () => {
    const tenant = await createTenant(dbHandle)
    const [target, source] = await createPair(tenant)
    const idOnly = { sourceId: mintSourceId(), title: '最先记录的标题', excerpt: '原摘录' }
    const urlOnly = { url: 'https://example.com/url-only', title: '先只有链接' }
    const addedUrl = 'https://example.com/from-id'
    const addedId = mintSourceId()
    const distinctUrl = { url: 'https://example.com/distinct', title: '另一条链接' }
    const distinctId = { sourceId: mintSourceId(), title: '另一个来源编号' }
    const partialId = { sourceId: mintSourceId(), title: '只有来源编号' }
    const partialUrl = { url: 'https://example.com/partial', title: '只有链接', excerpt: '原文摘录' }
    const incoming = [
      { sourceId: idOnly.sourceId, url: addedUrl, title: '后来的标题', excerpt: '覆盖尝试' },
      { sourceId: idOnly.sourceId, url: distinctUrl.url, title: '冲突链接' },
      { sourceId: distinctId.sourceId, url: addedUrl, title: '冲突编号' },
      { ...urlOnly, sourceId: addedId, excerpt: '补齐的摘录' },
      { sourceId: addedId, title: '按补齐的编号再次匹配' },
      { sourceId: idOnly.sourceId, url: urlOnly.url, title: '同时匹配两个互相冲突的来源' },
      { sourceId: partialId.sourceId, url: partialUrl.url, title: '同时匹配两份可以合并的出处' },
      distinctUrl,
      { ...distinctId, url: addedUrl, excerpt: '另一次采集的摘录' },
    ]
    const targetRefs = [idOnly, urlOnly, partialId, partialUrl]
    await wiki.updateCard(tenant, target.id, { sourceRefs: targetRefs })
    await wiki.updateCard(tenant, source.id, { sourceRefs: incoming })
    const mergeIds = { targetCardId: target.id, sourceCardId: source.id }
    const expectedRefs = [
      { ...idOnly, url: addedUrl },
      { ...urlOnly, sourceId: addedId, excerpt: '补齐的摘录' },
      { ...partialId, url: partialUrl.url, excerpt: partialUrl.excerpt },
      { ...distinctId, url: addedUrl, title: '冲突编号', excerpt: '另一次采集的摘录' },
      distinctUrl,
    ]
    const preview = await wiki.previewMerge(tenant, mergeIds)
    expect(preview.draft.sourceRefs).toEqual(expectedRefs)
    const result = await wiki.mergeCards(tenant, {
      ...mergeIds, mergedTitle: '确认标题', mergedBodyMarkdown: '确认正文', mergedSourceRefs: [...targetRefs, ...incoming],
    }, preview.revision)
    expect(result.card.sourceRefs).toEqual(expectedRefs)
  })

  it('uses only the tenant sub-loop route and validates model JSON before accepting a draft', async () => {
    const tenant = await createTenant(dbHandle)
    const foreign = await createTenant(dbHandle)
    for (const owner of [tenant, foreign]) {
      await withTenant(dbHandle, owner, async (db) => {
        await db.insert(userApiKeys).values({
          id: `test-sub-${owner.userId}`, userId: owner.userId, scene: 'sub_loop', provider: 'fake',
          modelId: owner.userId, baseUrl: 'https://example.invalid', encryptedSecret: 'placeholder',
        })
      })
    }
    const [target, source] = await createPair(tenant)
    const runSubLoop = vi.fn<typeof runPiSubLoopTask>(async () => ({
      text: JSON.stringify({
        kind: 'concept', title: '模型标题', summary: '模型简介',
        definition: '把两张相关的知识卡合在一起，集中解释它们共享的概念。',
        sections: [{ heading: '例子', body: '把分别解释缓存查询和更新的流程写在一张卡上，便于练习。' }],
        boundariesAndPitfalls: '合并前要核对两个知识点的边界，避免把不同概念强行混为一谈。',
      }),
      isFaux: false, modelId: 'fake', provider: 'fake', tokensUsed: 42,
    }))
    const decryptSecret = vi.fn(() => 'decrypted-key')
    const injected = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), runSubLoop, decryptSecret })
    const mergeIds = { targetCardId: target.id, sourceCardId: source.id }
    const preview = await injected.previewMerge(tenant, { ...mergeIds, mergeInstruction: '保留完整示例' })
    expect(preview).toMatchObject({
      isFaux: false, draft: { title: '模型标题', summary: '模型简介', cardKind: 'concept', personalNote: '保留我的笔记' },
    })
    expect(preview.draft.bodyMarkdown).toContain('## 概念定义')
    expect(runSubLoop).toHaveBeenCalledWith(expect.objectContaining({
      modelRoute: { provider: 'fake', modelId: tenant.userId, baseUrl: 'https://example.invalid', apiKey: 'decrypted-key' },
    }))
    expect(decryptSecret).toHaveBeenCalledWith('placeholder', tenant, 'sub_loop')
    expect(runSubLoop.mock.calls[0]?.[0].userPrompt).toContain('保留完整示例')
    runSubLoop.mockResolvedValueOnce({ text: '{"title":3}', isFaux: false, modelId: 'fake', provider: 'fake', tokensUsed: 42 })
    await expect(injected.previewMerge(tenant, mergeIds)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(injected.previewMerge(foreign, mergeIds)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(runSubLoop).toHaveBeenCalledTimes(2)
  })

  it('runs wiki_card_split sub-loop slot to preview atomic cards with tenant isolation', async () => {
    const tenantA = await createTenant(dbHandle)
    const tenantB = await createTenant(dbHandle)
    const sourceRefs = [{ sourceId: mintSourceId(), title: '缓存设计参考资料' }]
    const topic = await wiki.createTopic(tenantA, { title: '缓存' })
    const card = await wiki.createCard(tenantA, {
      title: '缓存设计',
      bodyMarkdown: `${'过期策略保证旧数据在合适时间失效。'.repeat(100)}\n\n${'淘汰策略决定容量不足时移除哪些条目。'.repeat(100)}`,
      sourceRefs,
      topicIds: [topic.id],
    })
    const neighbor = await wiki.createCard(tenantA, { title: '缓存命中', bodyMarkdown: '记录命中率。', topicIds: [topic.id] })
    await withTenant(dbHandle, tenantA, async (db) => {
      await db.insert(userApiKeys).values({
        id: `test-sub-${tenantA.userId}`, userId: tenantA.userId, scene: 'sub_loop', provider: 'zhizhi-faux',
        modelId: 'zhizhi-dev-mock', encryptedSecret: 'test-only',
      })
    })
    const subLoops = new SubLoopRegistry()
    const spec = createWikiCardSplitSpec((tenant, input) => lookupWikiIndex(dbHandle, tenant, input))
    const drafts = [
      { title: '缓存过期策略', bodyMarkdown: '定时让旧数据失效。' },
      { title: '缓存淘汰策略', bodyMarkdown: '容量不足时先淘汰冷数据。' },
    ]
    const edges = [{ fromDraftIndex: 0, toDraftIndex: 1, relationType: 'supplement' }]
    subLoops.register({
      ...spec,
      buildFauxResponses: () => [fauxAssistantMessage([fauxToolCall('submit_split_cards', { drafts, edges })])],
    })
    const run = vi.spyOn(subLoops, 'run')
    const service = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), subLoops, decryptSecret: () => 'test-only' })
    const preview = await service.previewSplitCard(tenantA, card.id)
    expect(run).toHaveBeenCalledWith('wiki_card_split', {
      card,
      neighbors: {
        topics: [{ id: topic.id, title: topic.title }],
        cards: [{ id: neighbor.id, title: neighbor.title, summary: neighbor.bodyMarkdown, topics: [{ id: topic.id, title: topic.title }] }],
      },
    }, expect.objectContaining({ tenant: tenantA }))
    expect(preview).toEqual({ drafts: drafts.map(draft => ({ ...draft, sourceRefs })), edges })
    expect(await service.getCard(tenantA, card.id)).toMatchObject({
      bodyMarkdown: card.bodyMarkdown, currentVersionNo: card.currentVersionNo,
    })
    await expect(service.previewSplitCard(tenantB, card.id)).rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('returns no foreign cards, topics or logs and rejects foreign IDs in writes and reads', async () => {
    const owner = await createTenant(dbHandle)
    const stranger = await createTenant(dbHandle)
    const [target, source] = await createPair(owner)
    const topic = await wiki.createTopic(owner, { title: '私有主题' })
    const ownTopic = await wiki.createTopic(stranger, { title: '自己的主题' })
    const ownCard = await wiki.createCard(stranger, { title: '自己的知识卡', bodyMarkdown: '正文' })
    const { id } = target
    expect(await wiki.listCards(stranger, { topicId: topic.id })).toEqual([])
    expect(await wiki.listCards(stranger, {})).toMatchObject([{ id: ownCard.id }])
    expect(await wiki.listTopics(stranger)).toMatchObject([{ id: ownTopic.id }])
    expect(await wiki.listLogs(stranger, { limit: 50, targetId: id })).toEqual([])
    const inaccessible = [
      () => wiki.getCard(stranger, id),
      () => wiki.updateCard(stranger, id, { title: '越权' }),
      () => wiki.listVersions(stranger, id),
      () => wiki.rollbackCard(stranger, id, { targetVersionNo: 1 }),
      () => wiki.getDeleteImpact(stranger, id),
      () => wiki.deleteCard(stranger, id),
      () => wiki.setCardTopics(stranger, id, { topicIds: [ownTopic.id] }),
      () => wiki.setCardTopics(stranger, ownCard.id, { topicIds: [topic.id] }),
      () => wiki.previewMerge(stranger, { targetCardId: ownCard.id, sourceCardId: source.id }),
      () => wiki.mergeCards(stranger, {
        targetCardId: ownCard.id, sourceCardId: source.id, mergedTitle: '测试', mergedBodyMarkdown: '正文',
      }, '0'.repeat(64)),
      () => wiki.createCard(stranger, { title: '跨租户主题', bodyMarkdown: '正文', topicIds: [topic.id] }),
      () => wiki.createTopic(stranger, { title: '跨租户子主题', parentTopicId: topic.id }),
      () => wiki.updateTopic(stranger, topic.id, { title: '越权' }),
      () => wiki.updateTopic(stranger, ownTopic.id, { parentTopicId: topic.id }),
      () => wiki.deleteTopic(stranger, topic.id),
    ]
    for (const attempt of inaccessible) await expect(attempt()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await wiki.getCard(owner, id)).toEqual(target)
    expect(await wiki.getCard(stranger, ownCard.id)).toEqual(ownCard)
    expect(await wiki.listCards(stranger, {})).toHaveLength(1)
  })
})
