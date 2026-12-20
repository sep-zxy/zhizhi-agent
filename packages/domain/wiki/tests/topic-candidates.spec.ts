import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { mintCardId, mintTopicId } from '@zhizhi/brand'
import { WIKI_EMBEDDING_DIMENSIONS } from '@zhizhi/contracts'
import { createDatabase, wikiCards, wikiCardTopics, wikiTopicDecisions, wikiTopics, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { findMatchingCards, findMatchingTopics, findSimilarTopics } from '../src/topic-candidates.ts'
import { extractSearchTerms } from '../src/search-terms.ts'
import { createTenant } from './fixtures.ts'

let handle: DatabaseHandle
beforeAll(async () => {
  handle = await createDatabase({ databaseUrl: 'memory://' })
  await handle.bootstrap()
}, 30_000)
afterAll(async () => { await handle?.close() })

it('在 5000 张中连续选出 83 张，前 40 张已归类后按原分数和编号续做', async () => {
  const tenant = await createTenant(handle)
  const { userId } = tenant
  const topicId = mintTopicId()
  await withTenant(handle, tenant, async (db) => {
    await db.insert(wikiTopics).values({ userId, id: topicId, title: 'AI 产品经理', filePath: topicId })
    await db.execute(sql`
      INSERT INTO wiki_cards (id, user_id, title, summary, file_path, content_hash)
      SELECT ${userId} || '-' || lpad(n::text, 4, '0'), ${userId},
        CASE WHEN n <= 50 THEN '产品经理如何使用 AI' ELSE '产品经理的职业发展' END,
        CASE WHEN n <= 83 THEN 'AI 规划' ELSE '' END, 'test-' || n, 'fixture'
      FROM generate_series(1, 5000) AS n`)
    let after
    const pages: number[] = []
    const found: string[] = []
    for (let page = 0; page < 10; page++) {
      const rows = await findMatchingCards(db, tenant, topicId, after, 10)
      if (!rows.length) break
      pages.push(rows.length)
      found.push(...rows.map(row => row.cardId))
      await db.insert(wikiCardTopics).values(rows.map(({ cardId }) => ({ cardId, userId, topicId })))
      after = rows.at(-1)
    }
    expect(pages).toEqual([10, 10, 10, 10, 10, 10, 10, 10, 3])
    expect(found).toEqual(Array.from({ length: 83 }, (_, i) => `${userId}-${String(i + 1).padStart(4, '0')}`))
  })
}, 30_000)

function vector(x: number, y: number) {
  return [x, y, ...Array.from({ length: WIKI_EMBEDDING_DIMENSIONS - 2 }, () => 0)]
}

it('按原始相关度排除 79.99%、80.00%，保留 80.01%，多路命中始终只有一个编号', async () => {
  const tenant = await createTenant(handle)
  const { userId } = tenant
  const topicId = mintTopicId()
  await withTenant(handle, tenant, async (db) => {
    await db.insert(wikiTopics).values({ userId, id: topicId, title: '竞品分析', filePath: topicId, embedding: vector(1, 0) })
    const records = [0.7999, 0.80, 0.8001, 1, 0.80, 0.800001].map((x, index) => ({
      id: mintCardId(), userId, title: index === 3 ? '竞品分析' : '同类工具比较', filePath: mintCardId(), contentHash: 'fixture',
      embedding: index === 1 ? vector(4, 3) : vector(x, Math.sqrt(1 - x * x)),
    }))
    await db.insert(wikiCards).values(records)
    const rows = await findMatchingCards(db, tenant, topicId, undefined, 10)
    expect(rows.map(row => row.cardId)).toEqual([records[3]?.id, records[2]?.id, records[5]?.id])
    expect(rows[1]?.score).toBeCloseTo(0.8001, 5)
  })
})

it('无向量时按已标注的正负例检查覆盖和误选，新卡与历史卡都尊重手动排除和租户边界', async () => {
  const tenant = await createTenant(handle)
  const other = await createTenant(handle)
  const { userId } = tenant
  const topicId = mintTopicId()
  const similar = mintTopicId()
  const heldOut = [
    { title: '用 AI 辅助产品经理做用户调研', relevant: true },
    { title: '工具实践', summary: 'AI产品经理模型评估', relevant: true },
    { title: '职业技能', body: '产品经理使用 AI 实现自动化分析', relevant: true },
    { title: '如何做好产品经理', relevant: false },
    { title: '产品经理的 Email 礼仪', relevant: false },
    { title: 'AI 绘画提示词', relevant: false },
    { title: '机器学习', body: '训练参数调整', relevant: false },
  ].map(({ body, ...row }) => ({ ...row, id: mintCardId(), searchTerms: extractSearchTerms(body ?? '') }))
  const blocked = mintCardId()
  await withTenant(handle, tenant, async (db) => {
    await db.insert(wikiTopics).values([
      { id: topicId, title: 'AI 产品经理', userId, filePath: topicId },
      { id: similar, title: '产品经理', userId, filePath: similar },
    ])
    await db.insert(wikiCards).values([
      ...heldOut.map(({ id, title, searchTerms, summary }) => ({ id, title, summary, searchTerms, userId, filePath: id, contentHash: id })),
      { id: blocked, title: 'AI 产品经理需要哪些技能', userId, filePath: blocked, contentHash: blocked },
    ])
    await db.insert(wikiTopicDecisions).values({ kind: 'exclude', id: 'blocked', userId, cardId: blocked, topicId })
    const hits = await findMatchingCards(db, tenant, topicId, undefined, 10)
    expect(hits.map(hit => hit.cardId)).toEqual(heldOut.filter(row => row.relevant).map(row => row.id))
    expect(await findMatchingTopics(db, tenant, blocked)).toEqual([similar])
    expect(await findSimilarTopics(db, tenant, topicId)).toEqual([similar])
  })
  await withTenant(handle, other, async (db) => {
    await db.insert(wikiCards).values({ id: mintCardId(), userId: other.userId, title: 'AI 产品经理', filePath: 'f', contentHash: 'f' })
    expect(await findMatchingCards(db, other, topicId, undefined, 10)).toEqual([])
    expect(await findMatchingTopics(db, other, blocked)).toEqual([])
    expect(await findSimilarTopics(db, other, similar)).toEqual([])
  })
})
