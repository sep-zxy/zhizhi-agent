import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { mintCardId, mintCardVersionId, mintTopicId, mintUserId, mintWikiEdgeId, mintWikiLogId } from '@zhizhi/brand'
import { createDatabase, wikiCards, wikiCardVersions, wikiEdges, wikiTopics, type DatabaseHandle } from '@zhizhi/db'
import { parseCardMarkdown, parseTopicMarkdown } from '@zhizhi/domain-wiki'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { bootstrapWikiMarkdown } from '../src/wiki-markdown-migration.ts'

const owner = mintUserId()
const other = mintUserId()
const cardId = mintCardId()
const prerequisiteId = mintCardId()
const otherCardId = mintCardId()
const topicId = mintTopicId()
const automaticEdge = mintWikiEdgeId()
const explicitEdge = mintWikiEdgeId()
const body = '## Markdown 原文\n\n缓存穿透与 409 CONFLICT'
const original = 'v1 正文，含保留的旧内容'
const guide = '主题导读：数据库事务。'

async function seedLegacyWiki(database: DatabaseHandle): Promise<void> {
  await database.bootstrap()
  const { db } = database
  await db.execute(sql`ALTER TABLE wiki_cards DROP COLUMN file_path, DROP COLUMN content_hash,
    DROP COLUMN search_terms, DROP COLUMN card_kind, DROP COLUMN char_count, ADD COLUMN body_markdown TEXT NOT NULL`)
  await db.execute(sql`ALTER TABLE wiki_card_versions DROP COLUMN file_path, ADD COLUMN body_markdown TEXT NOT NULL`)
  await db.execute(sql`ALTER TABLE wiki_topics DROP COLUMN file_path, DROP COLUMN search_terms, ADD COLUMN guide_markdown TEXT NOT NULL`)
  await db.execute(sql`INSERT INTO users (id, email, display_name, password_hash)
    VALUES (${owner}, 'legacy-owner@example.invalid', 'Owner', 'unused'),
           (${other}, 'legacy-other@example.invalid', 'Other', 'unused')`)
  await db.execute(sql`INSERT INTO wiki_cards (id, user_id, title, body_markdown, current_version_no, personal_note)
    VALUES (${cardId}, ${owner}, '知识卡', ${body}, 2, '个人心得'),
           (${prerequisiteId}, ${owner}, '先修知识', '先修正文', 1, NULL),
           (${otherCardId}, ${other}, '同名知识卡', '另一租户的内容', 1, NULL)`)
  await db.execute(sql`INSERT INTO wiki_card_versions (id, user_id, card_id, version_no, title, body_markdown)
    VALUES (${mintCardVersionId()}, ${owner}, ${cardId}, 1, '旧标题', ${original}),
           (${mintCardVersionId()}, ${owner}, ${cardId}, 2, '知识卡', ${body})`)
  await db.execute(sql`INSERT INTO wiki_topics (id, user_id, title, guide_markdown)
    VALUES (${topicId}, ${owner}, '数据库', ${guide})`)
  await db.execute(sql`INSERT INTO wiki_card_topics (user_id, card_id, topic_id)
    VALUES (${owner}, ${cardId}, ${topicId})`)
  await db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO wiki_edges (id, user_id, from_card_id, to_card_id, relation_type, reason)
      VALUES (${automaticEdge}, ${owner}, ${cardId}, ${prerequisiteId}, 'prerequisite', '旧版自动先修')`)
    await tx.execute(sql`INSERT INTO wiki_logs (id, user_id, action, target_type, target_id, summary)
      VALUES (${mintWikiLogId()}, ${owner}, 'card_auto_linked', 'card', ${cardId}, '为知识卡新增 1 条自动关系')`)
  })
  await db.execute(sql`INSERT INTO wiki_edges (id, user_id, from_card_id, to_card_id, relation_type, reason)
    VALUES (${explicitEdge}, ${owner}, ${cardId}, ${prerequisiteId}, 'prerequisite', '手工确认')`)
}

async function getLegacyColumns(database: DatabaseHandle) {
  const result = await database.db.execute(sql`SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name IN ('wiki_cards', 'wiki_card_versions', 'wiki_topics')
    AND column_name IN ('body_markdown', 'guide_markdown') ORDER BY column_name`)
  return z.object({ rows: z.object({ column_name: z.string() }).array() }).parse(result).rows.map(row => row.column_name)
}

describe('Wiki legacy Markdown migration', () => {
  let database: DatabaseHandle
  let root: string
  let storage: LocalFsStorageProvider

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-wiki-migration-'))
    storage = new LocalFsStorageProvider(root)
    database = await createDatabase({ databaseUrl: 'memory://' })
  }, 30_000)

  afterAll(async () => {
    await database?.close()
    if (root) await fs.rm(root, { recursive: true, force: true })
  })

  it('bootstraps a fresh database without Wiki text columns', async () => {
    await bootstrapWikiMarkdown(database, storage)
    expect(await getLegacyColumns(database)).toEqual([])
  })

  it('keeps original data after a write failure and migrates safely on retry', async () => {
    await seedLegacyWiki(database)
    const put = storage.putAtKey.bind(storage)
    const failing = vi.spyOn(storage, 'putAtKey').mockImplementationOnce(put)
      .mockRejectedValueOnce(new Error('simulated storage write failure'))
    await expect(bootstrapWikiMarkdown(database, storage)).rejects.toThrow('simulated storage write failure')
    failing.mockRestore()
    expect(await getLegacyColumns(database)).toEqual(['body_markdown', 'body_markdown', 'guide_markdown'])

    await bootstrapWikiMarkdown(database, storage)
    await bootstrapWikiMarkdown(database, storage)
    expect(await getLegacyColumns(database)).toEqual([])
    const cards = await database.db.select().from(wikiCards).orderBy(wikiCards.id)
    const card = cards.find(row => row.id === cardId)
    const otherCard = cards.find(row => row.id === otherCardId)
    expect(card?.charCount).toBe(body.length)
    expect(card?.summary).toBe('Markdown 原文')
    expect(card?.searchTerms).toContain('conflict')
    expect(card?.searchTerms).toContain('缓存')
    const markdown = await storage.getText(owner, card?.filePath ?? '')
    expect(parseCardMarkdown(markdown)).toMatchObject({ version: 2, bodyMarkdown: body, summary: 'Markdown 原文' })
    expect(markdown).toContain(topicId)
    expect(markdown).toContain('个人心得')
    await expect(storage.getText(other, card?.filePath ?? '')).rejects.toMatchObject({ code: 'TENANT_ISOLATION_VIOLATION' })
    expect(parseCardMarkdown(await storage.getText(other, otherCard?.filePath ?? '')).bodyMarkdown).toBe('另一租户的内容')

    const versions = await database.db.select().from(wikiCardVersions).orderBy(wikiCardVersions.versionNo)
    expect(versions).toHaveLength(2)
    expect(versions[0]?.filePath).toContain(`/.history/${cardId}/v1.md`)
    expect(parseCardMarkdown(await storage.getText(owner, versions[0]?.filePath ?? '')).bodyMarkdown).toBe(original)
    expect(parseCardMarkdown(await storage.getText(owner, versions[1]?.filePath ?? '')).bodyMarkdown).toBe(body)

    const [topic] = await database.db.select().from(wikiTopics)
    const topicMarkdown = await storage.getText(owner, topic?.filePath ?? '')
    expect(parseTopicMarkdown(topicMarkdown)).toMatchObject({ guideMarkdown: guide })
    expect(topicMarkdown).toContain(`wiki://${cardId}) — Markdown 原文`)
    expect(topic?.searchTerms).toContain('事务')
    const edges = await database.db.select().from(wikiEdges)
    expect(edges.find(edge => edge.id === automaticEdge)).toMatchObject({ fromCardId: prerequisiteId, toCardId: cardId })
    expect(edges.find(edge => edge.id === explicitEdge)).toMatchObject({ fromCardId: cardId, toCardId: prerequisiteId })
  })
})
