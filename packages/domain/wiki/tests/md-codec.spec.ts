import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mintCardId, mintTopicId, mintUserId } from '@zhizhi/brand'
import type { StructuredCardDraft } from '@zhizhi/contracts'
import { createDatabase, wikiCards, type DatabaseHandle } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { buildCardFilePath, buildVersionHistoryFilePath, hashMarkdown, parseCardMarkdown, serializeCardMarkdown } from '../src/md-codec.ts'
import { renderS2BodyMarkdown } from '../src/s2-schema.ts'
import { buildTopicFilePath, extractTopicGuideFromMarkdown, parseTopicMarkdown, serializeTopicMarkdown } from '../src/topic-md.ts'
import { withWikiRead, withWikiWrite } from '../src/wiki-store.ts'
import { createTenant } from './fixtures.ts'

const userId = mintUserId()
const cardId = mintCardId()
const topicId = mintTopicId()
const updatedAt = '2026-12-07T00:00:00.000Z'
const card = {
  id: cardId,
  kind: 'concept' as const,
  title: 'No: 缓存「穿透」# "\n第二行',
  summary: 'false',
  version: 2,
  topics: [{ id: topicId, title: '主题: 一)' }],
  sources: [{ title: 'No', url: 'https://example.test/a#anchor', excerpt: '摘录\n下一行' }],
  updatedAt,
  bodyMarkdown: '## 我的标题\n\n正文保留换行。\n\n## 个人心得\n正文中也可用这个标题。\n',
}

describe('Wiki Markdown codec', () => {
  it('uses stable tenant and kind directories with an ID suffix', () => {
    expect(buildCardFilePath(userId, 'entity', ' 中文 Kafka: 测试 ', cardId))
      .toBe(`u/${userId}/wiki/entities/中文-Kafka-测试-${cardId}.md`)
    expect(buildCardFilePath(userId, 'concept', '!!!', cardId)).toBe(`u/${userId}/wiki/concepts/card-${cardId}.md`)
    expect(buildCardFilePath(userId, 'playbook', '中'.repeat(41), cardId))
      .toBe(`u/${userId}/wiki/playbooks/${'中'.repeat(40)}-${cardId}.md`)
    expect(buildVersionHistoryFilePath(userId, cardId, 2)).toBe(`u/${userId}/wiki/.history/${cardId}/v2.md`)
    expect(buildTopicFilePath(userId, '*', topicId)).toBe(`u/${userId}/wiki/topics/topic-${topicId}.md`)
  })

  it('round trips multiline metadata, the manual body, and a separate personal note', () => {
    const personalNote = '我自己的经验。\n## 个人心得\n<!-- zhizhi:personal-note -->'
    const markdown = serializeCardMarkdown({ ...card, personalNote })
    expect(markdown).toContain('# No: 缓存「穿透」# " 第二行')
    expect(markdown).toContain('kind: concept')
    expect(parseCardMarkdown(markdown)).toEqual({ ...card, topics: [`${topicId} (主题: 一))`], personalNote })
    expect(parseCardMarkdown(serializeCardMarkdown(card))).toMatchObject({ bodyMarkdown: card.bodyMarkdown, personalNote: null })
    expect(hashMarkdown(markdown)).toMatch(/^[a-f0-9]{64}$/)
    expect(hashMarkdown(markdown)).not.toBe(hashMarkdown(`${markdown}x`))
  })

  it('preserves the draft title without writing duplicate top-level headings', () => {
    const bodyMarkdown = '# 缓存穿透\n\n## 自选章节\n\n自由正文'
    const markdown = serializeCardMarkdown({ ...card, title: '缓存穿透', bodyMarkdown })
    expect(markdown.match(/^# /gm)).toHaveLength(1)
    expect(parseCardMarkdown(markdown).bodyMarkdown).toBe(bodyMarkdown)
  })

  it('rejects malformed frontmatter with a structured error', () => {
    expect(() => parseCardMarkdown('---\nkind: playbook\n---\n\n正文')).toThrow(
      expect.objectContaining({ code: 'SCHEMA_INVALID' }),
    )
  })

  it('accepts Windows line endings without changing manual body text', () => {
    const bodyMarkdown = '正文。\r\n## 个人心得\r\n正文中也使用了这个标题'
    const personalNote = '我的学习记录。\r\n第二行'
    const file = serializeCardMarkdown({ ...card, bodyMarkdown, personalNote })
    expect(parseCardMarkdown(file).bodyMarkdown).toBe(bodyMarkdown)
    expect(parseCardMarkdown(file.replace(/\r?\n/g, '\r\n'))).toMatchObject({ bodyMarkdown, personalNote })
    const topic = serializeTopicMarkdown({
      id: topicId, title: '主题', parentTopicId: null, updatedAt, guideMarkdown: bodyMarkdown, cards: [],
    })
    expect(extractTopicGuideFromMarkdown(topic.replace(/\r?\n/g, '\r\n'))).toBe(bodyMarkdown)
  })

  it('round trips the guide and groups only assigned cards in type order', () => {
    const guideMarkdown = '欢迎。\n## 本主题知识卡目录\n这段属于导读。'
    const parentTopicId = mintTopicId()
    const markdown = serializeTopicMarkdown({
      id: topicId, title: '缓存', parentTopicId, updatedAt, guideMarkdown,
      cards: [
        { id: cardId, title: '缓存[穿透]', summary: '卡片简介', cardKind: 'playbook' },
        { id: mintCardId(), title: 'Redis', summary: '', cardKind: 'entity' },
      ],
    })
    expect(markdown).toContain('### 实体卡')
    expect(markdown).toContain(`### 操作卡\n- [缓存\\[穿透\\]](wiki://${cardId}) — 卡片简介`)
    expect(markdown).not.toContain('### 概念卡')
    expect(markdown.indexOf('### 实体卡')).toBeLessThan(markdown.indexOf('### 操作卡'))
    expect(parseTopicMarkdown(markdown)).toEqual({ id: topicId, kind: 'topic', title: '缓存', parentTopicId, updatedAt, guideMarkdown })
    expect(extractTopicGuideFromMarkdown(markdown)).toBe(guideMarkdown)
  })
})

const paragraph = '这里应该说明信息如何减少缓存未命中的额外开销并给出使用背景。'
const sections = [{ heading: '具体例子', body: paragraph }]
const base = { title: '缓存穿透', summary: '缓存穿透简介', sections }
const concept = { ...base, kind: 'concept', definition: paragraph, boundariesAndPitfalls: paragraph } satisfies StructuredCardDraft

describe('Wiki S2 structured card rendering', () => {
  it.each([
    [concept, '概念定义', '适用边界与常见误区'],
    [{ ...base, kind: 'entity', whatItIs: paragraph, prosAndLimits: paragraph }, '它是什么', '优点与局限'],
    [{ ...base, kind: 'playbook', whenAndPrereqs: paragraph, pitfallsAndTroubleshoot: paragraph }, '适用场景与准备工作', '常见踩坑与排查'],
  ] as const)('renders the first and last sections %#', (draft, first, last) => {
    const result = renderS2BodyMarkdown(draft, new Set())
    expect(result.cardKind).toBe(draft.kind)
    expect(result.bodyMarkdown.match(/^## (.+)$/gm)).toEqual([`## ${first}`, '## 具体例子', `## ${last}`])
    expect(result.needsSplit).toBe(false)
  })

  it.each([
    { ...concept, definition: '  ' },
    { ...concept, definition: '待补充 '.repeat(12) },
    { ...concept, boundariesAndPitfalls: '短句' },
    { ...concept, sections: [] },
    { ...concept, sections: [{ heading: ' 概念定义 ', body: paragraph }] },
    { ...concept, sections: [{ heading: '**概念定义**', body: paragraph }] },
    { ...concept, definition: '[短](wiki://crd_fake_very_long)' },
    { ...concept, sections: [{ heading: 'Section A', body: paragraph }, { heading: 'ＳＥＣＴＩＯＮ A', body: paragraph }] },
  ])('rejects missing, empty, placeholder, or repeated sections %#', (draft) => {
    expect(() => renderS2BodyMarkdown(draft, new Set())).toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }))
  })

  it('normalizes headings and keeps only wiki links in the allowlist', () => {
    const body = [
      paragraph, '# 小节的一级标题', '## 小节的二级标题', `[保留](wiki://${cardId}) [假卡](wiki://crd_fake)`, '[同批](wiki://part-2)',
    ].join('\n')
    const result = renderS2BodyMarkdown({
      ...concept,
      definition: `# 首段一级标题\n${paragraph}`,
      sections: [{ heading: '具体例子', body }],
      boundariesAndPitfalls: `## 尾段二级标题\n${paragraph}`,
    }, new Set([cardId, 'part-2']))
    expect(result.bodyMarkdown.match(/^# /gm)).toHaveLength(1)
    expect(result.bodyMarkdown).toContain('### 首段一级标题')
    expect(result.bodyMarkdown).toContain('### 小节的一级标题\n### 小节的二级标题')
    expect(result.bodyMarkdown).toContain('### 尾段二级标题')
    expect(result.bodyMarkdown).toContain(`[保留](wiki://${cardId}) 假卡`)
    expect(result.bodyMarkdown).toContain('[同批](wiki://part-2)')
    expect(result.bodyMarkdown).not.toContain('crd_fake')
  })

  it('marks a soft limit and rejects a hard limit after rendering', () => {
    expect(renderS2BodyMarkdown({ ...concept, definition: '中'.repeat(3500) }, new Set()).needsSplit).toBe(true)
    expect(() => renderS2BodyMarkdown({ ...concept, definition: '中'.repeat(6000) }, new Set()))
      .toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }))
  })

  it('normalizes underlined headings and closes code fences before fixed sections', () => {
    const result = renderS2BodyMarkdown({
      ...concept, definition: `${paragraph}\n\n标题\n====\n\n~~~sh\n## shell comment\n[假卡](<wiki://crd_fake>)`,
    }, new Set())
    expect(result.bodyMarkdown).toContain('### 标题')
    expect(result.bodyMarkdown).toContain('~~~sh\n## shell comment\n假卡\n~~~\n\n## 具体例子')
  })
})

describe('Wiki Markdown write consistency', () => {
  let root: string
  let storage: LocalFsStorageProvider
  let dbHandle: DatabaseHandle

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-file-undo-'))
    storage = new LocalFsStorageProvider(root)
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
  }, 30_000)

  afterAll(async () => {
    await dbHandle.close()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('restores moved and overwritten files, removes new files and rolls back the index', async () => {
    const tenant = await createTenant(dbHandle)
    const { userId: owner } = tenant
    const existing = buildCardFilePath(owner, 'concept', '缓存', cardId)
    const moved = buildCardFilePath(owner, 'playbook', '缓存', cardId)
    const history = buildVersionHistoryFilePath(owner, cardId, 1)
    await storage.putAtKey(owner, existing, Buffer.from('旧正文'), 'text/markdown')
    await storage.putAtKey(owner, history, Buffer.from('旧历史'), 'text/markdown')

    await expect(withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
      await files.put(existing, '改写')
      await files.move(existing, moved)
      await tx.insert(wikiCards).values({
        id: cardId, userId: owner, title: '缓存', filePath: moved, contentHash: 'test',
      })
      files.deleteAfterCommit(history)
      throw new Error('failed to update the Wiki index')
    })).rejects.toThrow('failed to update the Wiki index')

    await expect(storage.getText(owner, existing)).resolves.toBe('旧正文')
    await expect(storage.getText(owner, moved)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(storage.getText(owner, history)).resolves.toBe('旧历史')
    const rows = await withWikiRead(dbHandle, tenant, tx => tx.select({ id: wikiCards.id }).from(wikiCards)
      .where(and(eq(wikiCards.userId, owner), eq(wikiCards.id, cardId))))
    expect(rows).toEqual([])
  })

  it('clears both current and historical files after a committed deletion', async () => {
    const tenant = await createTenant(dbHandle)
    const { userId: owner } = tenant
    const id = mintCardId()
    const current = buildCardFilePath(owner, 'concept', '缓存', id)
    const history = buildVersionHistoryFilePath(owner, id, 1)
    await withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
      await files.put(current, '正文')
      await files.put(history, '历史正文')
      await tx.insert(wikiCards).values({ id, userId: owner, title: '缓存', filePath: current, contentHash: 'test' })
    })
    const remove = vi.spyOn(storage, 'delete')
    try {
      await withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
        await tx.delete(wikiCards).where(and(eq(wikiCards.userId, owner), eq(wikiCards.id, id)))
        files.deleteAfterCommit(current)
        files.deletePrefixAfterCommit(`u/${owner}/wiki/.history/${id}`)
        expect(remove).not.toHaveBeenCalled()
        await expect(storage.getText(owner, history)).resolves.toBe('历史正文')
      })
      expect(remove).toHaveBeenCalledWith(owner, current)
      await expect(storage.getText(owner, current)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(storage.getText(owner, history)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      remove.mockRestore()
    }
  })

  it('recovers files when a deferred foreign key rejects a completed write', async () => {
    const tenant = await createTenant(dbHandle)
    const { userId: owner } = tenant
    const id = mintCardId()
    const current = buildCardFilePath(owner, 'concept', '缓存', id)
    const history = buildVersionHistoryFilePath(owner, id, 2)
    await withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
      await files.put(current, '旧正文')
      await tx.insert(wikiCards).values({ id, userId: owner, title: '缓存', filePath: current, contentHash: 'old' })
    })
    let callbackCompleted = false
    await expect(withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
      await files.put(current, '新正文')
      await files.put(history, '新历史')
      await tx.update(wikiCards).set({ contentHash: 'new' }).where(and(eq(wikiCards.userId, owner), eq(wikiCards.id, id)))
      await tx.execute(sql`CREATE TEMP TABLE wiki_deferred_parent (id TEXT PRIMARY KEY)`)
      await tx.execute(sql`CREATE TEMP TABLE wiki_deferred_check (
        user_id TEXT REFERENCES wiki_deferred_parent(id) DEFERRABLE INITIALLY DEFERRED
      )`)
      await tx.execute(sql`INSERT INTO wiki_deferred_check (user_id) VALUES (${mintUserId()})`)
      callbackCompleted = true
    })).rejects.toMatchObject({ cause: { code: '23503' } })
    expect(callbackCompleted).toBe(true)
    await expect(storage.getText(owner, current)).resolves.toBe('旧正文')
    await expect(storage.getText(owner, history)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const [row] = await withWikiRead(dbHandle, tenant, tx => tx.select({ contentHash: wikiCards.contentHash }).from(wikiCards)
      .where(and(eq(wikiCards.userId, owner), eq(wikiCards.id, id))))
    expect(row?.contentHash).toBe('old')
  })

  it('runs the onCommit hook even when Markdown cleanup fails', async () => {
    const tenant = await createTenant(dbHandle)
    const { userId: owner } = tenant
    const id = mintCardId()
    const current = buildCardFilePath(owner, 'concept', '缓存', id)
    const onCommit = vi.fn()
    const remove = vi.spyOn(storage, 'delete').mockImplementationOnce(async () => {
      expect(onCommit).toHaveBeenCalledWith(id)
      throw new Error('configured cleanup failure')
    })
    try {
      await expect(withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
        await files.put(current, '正文')
        await tx.insert(wikiCards).values({ id, userId: owner, title: '缓存', filePath: current, contentHash: 'test' })
        files.deleteAfterCommit(buildVersionHistoryFilePath(owner, id, 1))
        return id
      }, onCommit)).rejects.toMatchObject({
        message: 'Wiki change committed but Markdown cleanup failed', details: { committed: true },
      })
      const [row] = await withWikiRead(dbHandle, tenant, tx => tx.select({ id: wikiCards.id }).from(wikiCards)
        .where(and(eq(wikiCards.userId, owner), eq(wikiCards.id, id))))
      expect(row?.id).toBe(id)
    } finally {
      remove.mockRestore()
    }
  })
})
