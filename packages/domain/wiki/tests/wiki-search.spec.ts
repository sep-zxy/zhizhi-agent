import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import type { CardId, TopicId } from '@zhizhi/brand'
import { EMBEDDING_DIMENSIONS, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import { WikiSearchResultSchema, type TenantContext } from '@zhizhi/contracts'
import { createDatabase, wikiCards, wikiTopics, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { buildCardFilePath, WikiSearchService, WikiService } from '../src/index.ts'
import { scoreCardSimilarity, titleDiceSimilarity } from '../src/similarity.ts'
import { createTenant } from './fixtures.ts'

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

const axis = (at: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) => Number(index === at))

it('searches 5000 indexed cards and reads only the Markdown for final hits', async () => {
  const tenant = await createTenant(dbHandle)
  const other = await createTenant(dbHandle)
  await withTenant(dbHandle, tenant, async (db) => {
    await db.execute(sql`
      insert into wiki_cards (id, user_id, title, file_path, content_hash, search_terms)
      select ${`bulk-${tenant.userId}-`} || n, ${tenant.userId}, '占位',
        ${`u/${tenant.userId}/wiki/concepts/fixture-`} || n || '.md', 'fixture', '稳定性 快照'
      from generate_series(1, 5000) as n
    `)
  })
  const bodyMarkdown = '复杂链路需要避免缓存穿透。队列重试会收到 409 CONFLICT，先检查幂等键。'
  const entity = await wiki.createCard(tenant, { title: '问题记录', summary: '案例', bodyMarkdown, cardKind: 'entity' })
  const concept = await wiki.createCard(tenant, { title: '其他记录', summary: '案例', bodyMarkdown })
  await wiki.createCard(other, { title: '外部记录', summary: '案例', bodyMarkdown })
  const entityPath = buildCardFilePath(tenant.userId, entity.cardKind, entity.title, entity.id)
  const conceptPath = buildCardFilePath(tenant.userId, concept.cardKind, concept.title, concept.id)
  using read = vi.spyOn(storage, 'getText')
  const search = new WikiSearchService({ dbHandle, storage })
  const chinese = await search.search(tenant, { q: '缓存穿透', cardKind: 'entity', limit: 1 })
  expect(chinese).toMatchObject({ total: 1, hits: [{ card: { id: entity.id } }] })
  expect(chinese.hits[0]?.snippet).toContain('**缓存穿透**')
  const english = await search.search(tenant, { q: '409 CONFLICT', cardKind: 'concept', limit: 1 })
  expect(english).toMatchObject({ total: 1, hits: [{ card: { id: concept.id } }] })
  expect(english.hits[0]?.snippet).toContain('**409 CONFLICT**')
  const topOne = await search.search(tenant, { q: '409 CONFLICT', limit: 1 })
  expect(topOne.total).toBe(2)
  expect(topOne.hits).toHaveLength(1)
  const topPath = topOne.hits[0]?.card.id === entity.id ? entityPath : conceptPath
  expect(read.mock.calls).toEqual([[tenant.userId, entityPath], [tenant.userId, conceptPath], [tenant.userId, topPath]])
})

it('recommends a merge only when an eligible card shares the requested kind', async () => {
  const tenant = await createTenant(dbHandle)
  const card = await wiki.createCard(tenant, { title: 'Claude Code', bodyMarkdown: '配置说明', cardKind: 'entity' })
  const search = new WikiSearchService({ dbHandle, storage, embeddingProvider: provider(async () => [axis(0)]) })
  await withTenant(dbHandle, tenant, async (db) => {
    await db.update(wikiCards).set({ embedding: [0.88, Math.sqrt(1 - 0.88 ** 2), ...axis(0).slice(2)] })
      .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, card.id)))
  })
  const draft = { title: '用 Claude Code 开 Subagent', bodyMarkdown: '启用独立编码的操作步骤。' }
  const cross = await search.checkDuplicate(tenant, { ...draft, cardKind: 'playbook' })
  expect(cross).toMatchObject({
    recommendation: 'suggest_create',
    candidates: [{ cardId: card.id, cardKind: 'entity', reason: '跨类型相关卡，建议新建并建立关联' }],
  })
  expect(cross.highestSimilarity).toBeCloseTo(0.88)
  const same = await search.checkDuplicate(tenant, { ...draft, cardKind: 'entity' })
  expect(same.recommendation).toBe('suggest_merge')
})

function provider(embed: EmbeddingProvider['embed']): EmbeddingProvider {
  return { providerId: 'test', modelId: 'deterministic', dimensions: EMBEDDING_DIMENSIONS, isEnabled: true, embed }
}

function cardVector(tenant: TenantContext, id: CardId) {
  return withTenant(dbHandle, tenant, async (db) => {
    const [row] = await db.select({ vector: wikiCards.embedding }).from(wikiCards)
      .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, id)))
    return row?.vector
  })
}

function topicVector(tenant: TenantContext, id: TopicId) {
  return withTenant(dbHandle, tenant, async (db) => {
    const [row] = await db.select({ vector: wikiTopics.embedding }).from(wikiTopics)
      .where(and(eq(wikiTopics.userId, tenant.userId), eq(wikiTopics.id, id)))
    return row?.vector
  })
}

describe('整卡与主题向量写入', () => {
  it('写后发送完整 Markdown，改标题、正文、简介、导读时更新向量', async () => {
    const tenant = await createTenant(dbHandle)
    const embed = vi.fn<EmbeddingProvider['embed']>(async texts => texts.map(text => axis(text.includes('第二') ? 1 : 0)))
    const jobs = new DbJobQueue(dbHandle)
    const service = new WikiService({ dbHandle, storage, jobs, embeddingProvider: provider(embed) })
    const card = await service.createCard(tenant, { title: '第一标题', summary: '最初简介', bodyMarkdown: '第一段\n\n完整第二段' })
    expect(embed).toHaveBeenCalledWith(['标题：第一标题\n简介：最初简介\n\n第一段\n\n完整第二段'])
    await expect.poll(() => cardVector(tenant, card.id)).toEqual(axis(1))
    await service.updateCard(tenant, card.id, { title: '新版标题', bodyMarkdown: '改后的正文' })
    expect(embed).toHaveBeenLastCalledWith(['标题：新版标题\n简介：改后的正文\n\n改后的正文'])
    await expect.poll(() => cardVector(tenant, card.id)).toEqual(axis(0))
    await service.updateCard(tenant, card.id, { summary: '第二版简介' })
    await expect.poll(() => cardVector(tenant, card.id)).toEqual(axis(1))
    const topic = await service.createTopic(tenant, { title: '主题', guideMarkdown: '导读' })
    expect(embed).toHaveBeenLastCalledWith(['主题：主题\n导读：导读'])
    await expect.poll(() => topicVector(tenant, topic.id)).toEqual(axis(0))
    await service.updateTopic(tenant, topic.id, { guideMarkdown: '第二版导读' })
    await expect.poll(() => topicVector(tenant, topic.id)).toEqual(axis(1))
  })

  it('简介同版本并发时只存当前字段对应的向量，保存和投递出题不等待模型', async () => {
    const tenant = await createTenant(dbHandle)
    let resolveFirst: ((result: number[][]) => void) | undefined
    const first = new Promise<number[][]>((resolve) => { resolveFirst = resolve })
    const embed = vi.fn<EmbeddingProvider['embed']>().mockReturnValueOnce(first).mockResolvedValue([axis(1)])
    const jobs = new DbJobQueue(dbHandle)
    jobs.registerHandler('card_auto_quiz', async () => ({}))
    jobs.registerHandler('card_auto_link', async () => ({}))
    const service = new WikiService({ dbHandle, storage, jobs, embeddingProvider: provider(embed) })
    const card = await service.createCard(tenant, { title: '标题', summary: '原简介', bodyMarkdown: '正文' })
    try {
      expect(await cardVector(tenant, card.id)).toBeNull()
      await expect.poll(() => jobs.listByTenant(tenant)).toMatchObject([{ jobType: 'card_auto_quiz' }])
      const update = await service.updateCard(tenant, card.id, { summary: '新简介' })
      expect(update.currentVersionNo).toBe(card.currentVersionNo)
      await expect.poll(() => cardVector(tenant, card.id)).toEqual(axis(1))
    } finally {
      resolveFirst?.([axis(0)])
    }
    await expect.poll(() => jobs.listByTenant(tenant)).toContainEqual(expect.objectContaining({
      jobType: 'card_auto_link', payload: { cardId: card.id, versionNo: card.currentVersionNo },
    }))
    expect(await cardVector(tenant, card.id)).toEqual(axis(1))
  })

  it('向量服务故障后保留卡片并清空旧向量，搜索继续走关键词', async () => {
    const tenant = await createTenant(dbHandle)
    const embed = vi.fn<EmbeddingProvider['embed']>().mockResolvedValueOnce([axis(0)]).mockRejectedValue(new Error('test provider failure'))
    const embeddingProvider = provider(embed)
    const service = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), embeddingProvider })
    const search = new WikiSearchService({ dbHandle, storage, embeddingProvider })
    const card = await service.createCard(tenant, { title: '题目', bodyMarkdown: '原正文' })
    await expect.poll(() => cardVector(tenant, card.id)).toEqual(axis(0))
    await expect(service.updateCard(tenant, card.id, { bodyMarkdown: '更新内容' })).resolves.toMatchObject({ summary: '更新内容' })
    expect(await cardVector(tenant, card.id)).toBeNull()
    expect(await search.search(tenant, { q: '更新' })).toMatchObject({ total: 1, hits: [{ card: { id: card.id }, matchedBy: ['keyword'] }] })
  })
})

describe('三路召回和两档查重', () => {
  it('在截取候选前优先匹配完整短语及跨字段全部词，知识库列表遵循相同顺序', async () => {
    const tenant = await createTenant(dbHandle)
    const search = new WikiSearchService({ dbHandle, storage })
    const remote = await wiki.createCard(tenant, {
      title: 'clone、fetch 与 pull', summary: 'Git 远端同步', bodyMarkdown: '先用 git fetch 下载，再决定是否合并。',
    })
    const phrase = await wiki.createCard(tenant, {
      title: 'git fetch 用法', summary: '远端更新', bodyMarkdown: '只下载，不合并。',
    })
    for (let index = 0; index < 21; index += 1) {
      await wiki.createCard(tenant, {
        title: `Git 工作流 ${index}`, summary: 'Git 入门', bodyMarkdown: 'Git add、commit、push',
      })
    }
    const q = 'GIT   fetch'
    const result = await search.search(tenant, { q, limit: 2 })
    expect(result.hits.map(hit => hit.card.id)).toEqual([phrase.id, remote.id])
    expect(result.hits[1]?.snippet).toContain('**git fetch**')
    const cards = await wiki.listCards(tenant, { q })
    expect(cards.slice(0, 2).map(card => card.id)).toEqual([phrase.id, remote.id])
    expect(cards).toHaveLength(23)
  })

  it('中文连续词在正文索引中完整命中优先于标题和摘要只匹配一个双字词', async () => {
    const tenant = await createTenant(dbHandle)
    const search = new WikiSearchService({ dbHandle, storage })
    await wiki.createCard(tenant, { title: '缓存', summary: '分布式缓存', bodyMarkdown: '缓存雪崩' })
    const target = await wiki.createCard(tenant, { title: '防护', summary: '拦截', bodyMarkdown: '用布隆过滤器避免缓存穿透。' })
    const q = '缓存穿透'
    expect((await search.search(tenant, { q })).hits[0]?.card.id).toBe(target.id)
    expect((await wiki.listCards(tenant, { q }))[0]?.id).toBe(target.id)
  })

  it('支持标题、简介和正文权重、中英文词片和命中上下文', async () => {
    const tenant = await createTenant(dbHandle)
    const search = new WikiSearchService({ dbHandle, storage })
    const title = await wiki.createCard(tenant, { title: 'Cache 索引', summary: '手填简介', bodyMarkdown: '独立正文' })
    const summary = await wiki.createCard(tenant, { title: '解释', summary: 'Cache 调优', bodyMarkdown: '正文' })
    const body = await wiki.createCard(tenant, { title: '故障', summary: '摘要', bodyMarkdown: `${'字'.repeat(70)}Cache 故障${'字'.repeat(70)}` })
    const result = await search.search(tenant, { q: '  cache 分布式索引  ' })
    expect(WikiSearchResultSchema.parse(result)).toMatchObject({ query: 'cache 分布式索引', total: 3 })
    expect(result.hits).toMatchObject([
      { card: { id: title.id }, scores: { keyword: 3 }, matchedBy: ['keyword'] },
      { card: { id: summary.id }, scores: { keyword: 2 }, matchedBy: ['keyword'] },
      { card: { id: body.id }, scores: { keyword: 1 }, matchedBy: ['keyword'], snippet: `…${'字'.repeat(60)}**Cache** 故障${'字'.repeat(57)}…` },
    ])
    expect((await search.search(tenant, { q: '分布式索引' })).hits).toMatchObject([{ card: { id: title.id } }])
  })

  it('从向量和主题召回字面不同的卡片，融合多路得分并应用重排', async () => {
    const tenant = await createTenant(dbHandle)
    const foreign = await createTenant(dbHandle)
    const embed = vi.fn<EmbeddingProvider['embed']>(async texts => texts.map(() => axis(0)))
    const embeddingProvider = provider(embed)
    const service = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), embeddingProvider })
    const search = new WikiSearchService({ dbHandle, storage, embeddingProvider })
    const topic = await service.createTopic(tenant, { title: '分布式并发控制' })
    const semantic = await service.createCard(tenant, { title: '租约', bodyMarkdown: '到期失效' })
    const relevant = await service.createCard(tenant, { title: '跨机协调', bodyMarkdown: '排他执行', topicIds: [topic.id] })
    const topicOnly = await wiki.createCard(tenant, { title: 'Redlock 踩坑', bodyMarkdown: '时间偏差', topicIds: [topic.id] })
    const privateCard = await service.createCard(foreign, { title: '跨机协调', bodyMarkdown: '私有卡' })
    await expect.poll(() => topicVector(tenant, topic.id)).toEqual(axis(0))
    for (const card of [semantic, relevant]) await expect.poll(() => cardVector(tenant, card.id)).toEqual(axis(0))
    await expect.poll(() => cardVector(foreign, privateCard.id)).toEqual(axis(0))
    const result = await search.search(tenant, { q: '跨机协调' })
    expect(result.hits).toMatchObject([
      { card: { id: relevant.id }, matchedBy: ['keyword', 'vector', 'topic'] },
      { card: { id: semantic.id }, matchedBy: ['vector'], snippet: '到期失效' },
      { card: { id: topicOnly.id }, matchedBy: ['topic'] },
    ])
    expect(result.hits[0]?.scores.rrf).toBeGreaterThan(1.2 / 61)
    const reranked = new WikiSearchService({ dbHandle, storage, embeddingProvider, reranker: { rerank: (_, hits) => [...hits].reverse() } })
    expect(await reranked.search(tenant, { q: '跨机协调', limit: 1 })).toMatchObject({ total: 3, hits: [{ card: { id: topicOnly.id } }] })
    expect(await search.search(tenant, { q: '跨机协调', topicId: topic.id })).toMatchObject({ total: 2 })
    expect(await search.search(foreign, { q: 'Redlock' })).toMatchObject({ hits: [{ card: { id: privateCard.id } }] })
  })

  it('先限定有范围内卡片的主题再取 Top 5，保留多主题归类的命中', async () => {
    const tenant = await createTenant(dbHandle)
    const search = new WikiSearchService({ dbHandle, storage })
    const scope = await wiki.createTopic(tenant, { title: '团队笔记' })
    const relevant = await wiki.createTopic(tenant, { title: '译文', guideMarkdown: 'Consensus' })
    const card = await wiki.createCard(tenant, { title: '投票轮次', bodyMarkdown: '成员确认', topicIds: [scope.id, relevant.id] })
    for (let number = 1; number <= 5; number += 1) {
      const outside = await wiki.createTopic(tenant, { title: `Consensus ${number}`, guideMarkdown: 'Consensus' })
      await wiki.createCard(tenant, { title: `其他卡 ${number}`, bodyMarkdown: '不同范围', topicIds: [outside.id] })
    }
    expect(await search.search(tenant, { q: 'consensus' })).toMatchObject({ total: 5 })
    expect(await search.search(tenant, { q: 'consensus', topicId: scope.id })).toMatchObject({
      total: 1, hits: [{ card: { id: card.id }, matchedBy: ['topic'] }],
    })
  })

  it('用固定公式判定相似度，按租户限制查重结果并支持排除当前卡', async () => {
    const tenant = await createTenant(dbHandle)
    const foreign = await createTenant(dbHandle)
    expect(titleDiceSimilarity('ＡＡＡＢ', ' aa bc ')).toBeCloseTo(2 / 3)
    const ninety = [0.9, Math.sqrt(1 - 0.9 ** 2), ...axis(0).slice(2)]
    const sixty = [0.6, 0.8, ...axis(0).slice(2)]
    expect(scoreCardSimilarity({ title: '主题', embedding: axis(0) }, { title: '主题', embedding: ninety }).similarity).toBeCloseTo(0.93)
    expect(scoreCardSimilarity({ title: '甲', embedding: axis(0) }, { title: '乙', embedding: ninety }).similarity).toBeCloseTo(0.9)
    const embeddingProvider = provider(async texts => texts.map((text) => {
      if (text.includes('同义卡')) return ninety
      if (text.includes('低相似')) return sixty
      return axis(0)
    }))
    const service = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), embeddingProvider })
    const search = new WikiSearchService({ dbHandle, storage, embeddingProvider })
    const near = await service.createCard(tenant, { title: '同义卡', bodyMarkdown: '已保存' })
    const low = await service.createCard(tenant, { title: '低相似', bodyMarkdown: '已保存' })
    await wiki.createCard(tenant, { title: '无向量一', bodyMarkdown: '正文' })
    await wiki.createCard(tenant, { title: '无向量二', bodyMarkdown: '正文' })
    await service.createCard(foreign, { title: '待检索', bodyMarkdown: '已保存' })
    await expect.poll(() => cardVector(tenant, near.id)).not.toBeNull()
    await expect.poll(() => cardVector(tenant, low.id)).not.toBeNull()
    const draft = { title: '待检索', bodyMarkdown: '待保存' }
    const result = await search.checkDuplicate(tenant, draft)
    expect(result).toMatchObject({ recommendation: 'suggest_merge', threshold: 0.82, candidates: [{ cardId: near.id }, { cardId: low.id }, {}] })
    expect(result.highestSimilarity).toBeCloseTo(0.9)
    expect(await search.checkDuplicate(tenant, { ...draft, excludeCardId: near.id, limit: 1 })).toMatchObject({
      recommendation: 'suggest_create', candidates: [{ cardId: low.id }],
    })
    const keywordOnly = new WikiSearchService({ dbHandle, storage })
    expect(await keywordOnly.checkDuplicate(tenant, { ...draft, title: near.title })).toMatchObject({
      recommendation: 'suggest_merge', highestSimilarity: 1, candidates: [{ vectorSimilarity: null }, {}, {}],
    })
  })
})
