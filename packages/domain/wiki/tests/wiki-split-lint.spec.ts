import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { SubLoopTaskParams } from '@zhizhi/agent-runtime'
import { mintAttemptId, mintCardId, mintQuestionId, mintWrongBookId, type CardId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import {
  SplitPreviewResultSchema, WIKI_CARD_HARD_MAX_CHARS, WIKI_EMBEDDING_DIMENSIONS, WikiLintResultSchema,
  WikiSourceRefSchema,
  type ConfirmSplitCardInput, type TenantContext,
} from '@zhizhi/contracts'
import {
  cardQuestions, createDatabase, quizAttempts, userApiKeys, userMemories, wikiCards, withTenant, wrongBook,
  type DatabaseHandle,
} from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import {
  buildCardFilePath, buildVersionHistoryFilePath, extractSearchTerms, hashMarkdown, serializeCardMarkdown,
  WIKI_MARKDOWN_CONTENT_TYPE, WikiLintService, WikiService,
} from '../src/index.ts'
import { INLINE_WIKI_LINK_REASON } from '../src/wiki-links.ts'
import { insertCardVersion, type WikiTransaction } from '../src/wiki-store.ts'
import { createTenant, fixtureQuestionPayload, readEdges, readPractice, seedEdge, seedPractice } from './fixtures.ts'

let dbHandle: DatabaseHandle
let storageRoot: string
let storage: LocalFsStorageProvider
const sourceBody = '## 基础知识\n\n基础知识和示例。\n\n## 进阶练习\n\n练习方法和示例。'
const longSummary = '将练习安排在几个分开的时间点，每次先尝试回忆，再对照原资料查找遗漏。做题后记录造成错误的判断依据，下一次练习时优先检查这些地方。'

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

async function seedCard(tenant: TenantContext, input: Pick<typeof wikiCards.$inferInsert, 'title' | 'embedding' | 'summary' | 'personalNote' | 'sourceRefsJson'>
  & { bodyMarkdown: string }): Promise<CardId> {
  const id = mintCardId()
  const { bodyMarkdown, ...card } = input
  const filePath = buildCardFilePath(tenant.userId, 'concept', card.title, id)
  const historyPath = buildVersionHistoryFilePath(tenant.userId, id, 1)
  const document = serializeCardMarkdown({
    id, kind: 'concept', title: card.title, summary: card.summary ?? '', version: 1, updatedAt: new Date(),
    bodyMarkdown, topics: [], sources: WikiSourceRefSchema.array().parse(card.sourceRefsJson ?? []),
    personalNote: card.personalNote ?? null,
  })
  for (const key of [filePath, historyPath]) {
    await storage.putAtKey(tenant.userId, key, Buffer.from(document), WIKI_MARKDOWN_CONTENT_TYPE)
  }
  await withTenant(dbHandle, tenant, db => db.transaction(async (tx: WikiTransaction) => {
    await tx.insert(wikiCards).values({
      id, userId: tenant.userId, ...card, filePath,
      contentHash: hashMarkdown(document), charCount: bodyMarkdown.length, searchTerms: extractSearchTerms(bodyMarkdown),
    })
    await insertCardVersion(tx, tenant, id, { ...card, filePath: historyPath, currentVersionNo: 1 }, undefined)
  }))
  return id
}

it('previews without writes, detects changes without a version bump, and atomically replaces only the owned card and its practice', async () => {
  const tenant = await createTenant(dbHandle)
  const other = await createTenant(dbHandle)
  const source = await seedCard(tenant, {
    title: '知识与练习', bodyMarkdown: sourceBody, sourceRefsJson: [{ title: '讲义' }], personalNote: '用户自己的笔记',
  })
  const foreignCard = await seedCard(other, { title: '其他用户', bodyMarkdown: sourceBody })
  await seedPractice(dbHandle, tenant, source, 1)
  await seedPractice(dbHandle, other, foreignCard, 1)
  const fixtureWiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const { id: topicId } = await fixtureWiki.createTopic(tenant, { title: '本人主题' })
  await fixtureWiki.setCardTopics(tenant, source, { topicIds: [topicId] })
  const { id: foreignTopicId } = await fixtureWiki.createTopic(other, { title: '其他用户主题' })
  const jobs = new DbJobQueue(dbHandle)
  jobs.registerHandler('card_auto_quiz', async () => ({}))
  jobs.registerHandler('card_auto_link', async () => ({}))
  const embedding = Array.from({ length: WIKI_EMBEDDING_DIMENSIONS }, (_, i) => Number(i === 0))
  const embeddingProvider: EmbeddingProvider = {
    providerId: 'test', modelId: 'fixture', dimensions: WIKI_EMBEDDING_DIMENSIONS, isEnabled: true,
    embed: vi.fn(async () => [embedding]),
  }
  const runSubLoop = vi.fn(async () => ({ text: '', modelId: 'fixture', provider: 'test', tokensUsed: 0, isFaux: true }))
  const wiki = new WikiService({ dbHandle, storage, jobs, runSubLoop, embeddingProvider })
  const getSource = () => wiki.getCard(tenant, source)
  const original = await getSource()
  const practice = await readPractice(dbHandle, tenant, [source])
  const foreignPractice = await readPractice(dbHandle, other, [foreignCard])
  const preview = await wiki.previewSplit(tenant, source, {})
  expect(SplitPreviewResultSchema.safeParse(preview).success).toBe(true)
  expect(preview).toMatchObject({ isFaux: true, clearImpact: { questionCount: 3, wrongBookCount: 3, attemptCount: 1 } })
  expect(preview.draftCards.map(card => card.title)).toEqual(['基础知识', '进阶练习'])
  expect(preview.revision).toMatch(/^[0-9a-f]{64}$/)
  expect(runSubLoop).not.toHaveBeenCalled()
  expect(await getSource()).toEqual(original)
  expect(await readPractice(dbHandle, tenant, [source])).toEqual(practice)
  await expect(wiki.previewSplit(other, source, {})).rejects.toMatchObject({ code: 'NOT_FOUND' })

  const confirmed: ConfirmSplitCardInput = {
    cards: preview.draftCards.map((card, i) => i === 0 ? {
      ...card, bodyMarkdown: `${card.bodyMarkdown}\n[进阶](wiki://part-2) [原卡](wiki://${source})`,
    } : card),
    edges: [{ fromTempKey: 'part-1', toTempKey: 'part-2', relationType: 'contrast', reason: '两条不同的学习方法' }],
  }
  await expect(wiki.splitCard(other, source, confirmed, preview.revision)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await withTenant(dbHandle, tenant, async (db) => {
    await db.update(wikiCards).set({ summary: '用户新写的简介' }).where(and(eq(wikiCards.id, source), eq(wikiCards.userId, tenant.userId)))
  })
  await expect(wiki.splitCard(tenant, source, confirmed, preview.revision)).rejects.toMatchObject({ code: 'CONFLICT' })
  const { revision } = await wiki.previewSplit(tenant, source, {})
  await expect(wiki.splitCard(tenant, source, {
    ...confirmed, cards: confirmed.cards.map(card => ({ ...card, topicIds: [foreignTopicId] })),
  }, revision)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(wiki.splitCard(tenant, source, {
    ...confirmed, cards: confirmed.cards.map(card => ({ ...card, tempKey: 'same-key' })),
  }, revision)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  await expect(wiki.splitCard(tenant, source, {
    ...confirmed, cards: confirmed.cards.map(card => ({ ...card, bodyMarkdown: '大'.repeat(WIKI_CARD_HARD_MAX_CHARS + 1) })),
  }, revision)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })

  try {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.execute(sql`alter table wiki_logs add constraint reject_split_test check (action <> 'card_split')`)
    })
    await expect(wiki.splitCard(tenant, source, confirmed, revision)).rejects.toMatchObject({
      cause: { code: '23514', constraint: 'reject_split_test' },
    })
    expect((await getSource()).currentVersionNo).toBe(1)
    expect(await readPractice(dbHandle, tenant, [source])).toEqual(practice)
    const rows = await withTenant(dbHandle, tenant, db => db.select({ id: wikiCards.id }).from(wikiCards)
      .where(eq(wikiCards.userId, tenant.userId)))
    expect(rows).toEqual([{ id: source }])
  } finally {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.execute(sql`alter table wiki_logs drop constraint if exists reject_split_test`)
    })
  }

  expect(await jobs.listByTenant(tenant)).toEqual([])
  const result = await wiki.splitCard(tenant, source, confirmed, revision)
  const [first, second] = result.createdCards
  expect(result).toMatchObject({ deletedSourceCardId: source, createdEdgeCount: 2, clearedImpact: preview.clearImpact })
  expect(result.createdCards).toHaveLength(2)
  for (const card of result.createdCards) {
    expect(card).toMatchObject({ currentVersionNo: 1, questionCount: 0, topicIds: [topicId], sourceRefs: [{ title: '讲义' }] })
    expect(await wiki.listVersions(tenant, card.id)).toMatchObject([{ versionNo: 1, bodyMarkdown: card.bodyMarkdown }])
  }
  expect(first?.bodyMarkdown).toContain(`[进阶](wiki://${second?.id})`)
  expect(first?.bodyMarkdown).not.toContain(`wiki://${source}`)
  expect(first?.personalNote).toBe('用户自己的笔记')
  expect(await readEdges(dbHandle, tenant, result.createdCards.map(card => card.id))).toEqual(expect.arrayContaining([
    expect.objectContaining({ fromCardId: first?.id, toCardId: second?.id, relationType: 'contrast' }),
    expect.objectContaining({ fromCardId: first?.id, toCardId: second?.id, relationType: 'supplement' }),
  ]))
  await expect(getSource()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await readPractice(dbHandle, tenant, [source])).toEqual({ questions: [], attempts: [], wrongEntries: [] })
  expect(await readPractice(dbHandle, other, [foreignCard])).toEqual(foreignPractice)
  await vi.waitFor(async () => {
    const queued = await jobs.listByTenant(tenant)
    expect(queued).toHaveLength(4)
    for (const card of result.createdCards) {
      expect(queued.filter(job => job.payload['cardId'] === card.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobType: 'card_auto_quiz', payload: { cardId: card.id, versionNo: 1 } }),
        expect.objectContaining({ jobType: 'card_auto_link', payload: { cardId: card.id, versionNo: 1 } }),
      ]))
    }
  })
  const vectors = await withTenant(dbHandle, tenant, db => db.select({ embedding: wikiCards.embedding }).from(wikiCards)
    .where(eq(wikiCards.userId, tenant.userId)))
  expect(vectors).toEqual([{ embedding }, { embedding }])
})

it('rejects an invalid temp key or a final body exceeding the hard limit after link rewriting before writing anything', async () => {
  const tenant = await createTenant(dbHandle)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: new DisabledEmbeddingProvider() })
  const source = await seedCard(tenant, { title: '长度边界', bodyMarkdown: sourceBody })
  await seedPractice(dbHandle, tenant, source, 1)
  const before = await wiki.getCard(tenant, source)
  const practice = await readPractice(dbHandle, tenant, [source])
  const preview = await wiki.previewSplit(tenant, source, {})
  const invalidKeys = { cards: preview.draftCards.map((card, i) => i === 0 ? { ...card, tempKey: 'bad key' } : card), edges: [] }
  await expect(wiki.splitCard(tenant, source, invalidKeys, preview.revision)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })

  const link = '[第二张](wiki://b)'
  const bodyMarkdown = '字'.repeat(WIKI_CARD_HARD_MAX_CHARS - link.length) + link
  expect(bodyMarkdown).toHaveLength(WIKI_CARD_HARD_MAX_CHARS)
  const cards = preview.draftCards.map((card, i) => i === 0 ? { ...card, bodyMarkdown } : { ...card, tempKey: 'b' })
  await expect(wiki.splitCard(tenant, source, { cards, edges: [] }, preview.revision)).rejects.toMatchObject({
    code: 'VALIDATION_FAILED', message: 'Wiki split body exceeds the write constraints after updating links',
  })
  expect(await wiki.getCard(tenant, source)).toEqual(before)
  expect(await wiki.listCards(tenant, {})).toMatchObject([{ id: source }])
  expect(await readPractice(dbHandle, tenant, [source])).toEqual(practice)
  expect(await jobs.listByTenant(tenant)).toEqual([])
})

it('rejects a stale split revision after a personal-note-only edit and preserves the new note', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const source = await seedCard(tenant, { title: '知识与练习', bodyMarkdown: sourceBody, personalNote: '旧笔记' })
  const preview = await wiki.previewSplit(tenant, source, {})
  expect(preview.draftCards[0]?.personalNote).toBe('旧笔记')

  const updated = await wiki.updateCard(tenant, source, { personalNote: '改后的笔记' })
  expect(updated.currentVersionNo).toBe(1)
  await expect(wiki.splitCard(tenant, source, { cards: preview.draftCards, edges: [] }, preview.revision))
    .rejects.toMatchObject({ code: 'CONFLICT', httpStatus: 409 })
  expect(await wiki.getCard(tenant, source)).toEqual(updated)
  expect(await wiki.listCards(tenant, {})).toMatchObject([{ id: source }])
  const fresh = await wiki.previewSplit(tenant, source, {})
  expect(fresh.revision).toMatch(/^[0-9a-f]{64}$/)
  expect(fresh.revision).not.toBe(preview.revision)
  expect(fresh.draftCards[0]?.personalNote).toBe('改后的笔记')
})

it('invalidates a split preview when any practice record that would be deleted changes', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const source = await seedCard(tenant, { title: '待拆卡', bodyMarkdown: sourceBody })
  const other = await seedCard(tenant, { title: '另一张卡', bodyMarkdown: sourceBody })
  const questionId = mintQuestionId()
  const attemptId = mintAttemptId()
  const wrongEntryId = mintWrongBookId()
  const replacementId = mintWrongBookId()
  const preview = () => wiki.previewSplit(tenant, source, {})
  const confirm = ({ draftCards, revision }: Awaited<ReturnType<typeof preview>>) =>
    wiki.splitCard(tenant, source, { cards: draftCards, edges: [] }, revision)
  const stale = { code: 'CONFLICT', httpStatus: 409 }

  const empty = await preview()
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(cardQuestions).values({
      id: questionId, userId: tenant.userId, cardId: source, cardVersionNo: 1, toolType: 'mcq',
      dimension: 'understanding', coverageSummary: '练习覆盖', questionJson: fixtureQuestionPayload,
    })
  })
  await expect(confirm(empty)).rejects.toMatchObject(stale)
  const withQuestion = await preview()
  expect(withQuestion.clearImpact).toEqual({ questionCount: 1, attemptCount: 0, wrongBookCount: 0 })

  // These legacy rows point at the source question but carry a different card_id.
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(quizAttempts).values({
      id: attemptId, userId: tenant.userId, questionId, cardId: other, cardVersionNo: 1, userAnswerJson: { answer: 'B' }, isCorrect: false,
    })
  })
  await expect(confirm(withQuestion)).rejects.toMatchObject(stale)
  const withAttempt = await preview()
  expect(withAttempt.clearImpact).toEqual({ questionCount: 1, attemptCount: 1, wrongBookCount: 0 })

  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(wrongBook).values({
      id: wrongEntryId, userId: tenant.userId, questionId, cardId: other, cardVersionNo: 1, status: 'deleted',
    })
  })
  await expect(confirm(withAttempt)).rejects.toMatchObject(stale)
  const withWrongEntry = await preview()
  expect(withWrongEntry.clearImpact).toEqual({ questionCount: 1, attemptCount: 1, wrongBookCount: 1 })

  await withTenant(dbHandle, tenant, async (db) => {
    await db.delete(wrongBook).where(and(eq(wrongBook.userId, tenant.userId), eq(wrongBook.id, wrongEntryId)))
    await db.insert(wrongBook).values({
      id: replacementId, userId: tenant.userId, questionId, cardId: other, cardVersionNo: 1, status: 'deleted',
    })
  })
  const fresh = await preview()
  expect(fresh.clearImpact).toEqual(withWrongEntry.clearImpact)
  await expect(confirm(withWrongEntry)).rejects.toMatchObject(stale)
  expect(await readPractice(dbHandle, tenant, [source, other])).toMatchObject({
    questions: [{ id: questionId }], attempts: [{ id: attemptId }], wrongEntries: [{ id: replacementId }],
  })
  await expect(confirm(fresh)).resolves.toMatchObject({ clearedImpact: fresh.clearImpact })
  expect(await readPractice(dbHandle, tenant, [source, other])).toEqual({ questions: [], attempts: [], wrongEntries: [] })
  await expect(wiki.getCard(tenant, other)).resolves.toMatchObject({ id: other })
})

it('preserves all 13,900 characters of a legacy card in fallback preview and confirmed cards', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const first = `\n  \n## 第一节\n\n${'甲'.repeat(4500)}\r\n\r\n`
  const second = `## 第二节\n\n${'乙'.repeat(4500)}\n\n`
  const thirdHeading = '## 第三节\n\n'
  const suffix = ' \n'
  const third = thirdHeading + '丙'.repeat(13_900 - first.length - second.length - thirdHeading.length - suffix.length) + suffix
  const bodyMarkdown = first + second + third
  const source = await seedCard(tenant, { title: '旧库长卡', bodyMarkdown })
  expect(bodyMarkdown).toHaveLength(13_900)

  const preview = await wiki.previewSplit(tenant, source, {})
  expect(SplitPreviewResultSchema.safeParse(preview).success).toBe(true)
  expect(preview.isFaux).toBe(true)
  expect(preview.draftCards.map(card => card.title)).toEqual(['第一节', '第二节', '第三节'])
  expect(preview.draftCards.map(card => card.bodyMarkdown)).toEqual([first, second, third])
  expect((await wiki.getCard(tenant, source)).bodyMarkdown).toBe(bodyMarkdown)

  const result = await wiki.splitCard(tenant, source, { cards: preview.draftCards, edges: [] }, preview.revision)
  expect(result.createdCards.map(card => card.bodyMarkdown).join('')).toBe(bodyMarkdown)
})

it('uses a safe boundary for supplementary Unicode without a heading and supports exactly four full cards', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const flank = '字'.repeat(WIKI_CARD_HARD_MAX_CHARS / 2)
  const emojiBody = `${flank}📚${flank}`
  const source = await seedCard(tenant, { title: '无标题长卡', bodyMarkdown: emojiBody })
  const { draftCards } = await wiki.previewSplit(tenant, source, {})
  const [left, right] = draftCards.map(card => card.bodyMarkdown)
  expect(draftCards).toHaveLength(2)
  expect(draftCards.map(card => card.bodyMarkdown).join('')).toBe(emojiBody)
  expect(left?.endsWith('📚') || right?.startsWith('📚')).toBe(true)

  const fullBody = '满'.repeat(4 * WIKI_CARD_HARD_MAX_CHARS)
  const fullCard = await seedCard(tenant, { title: '四卡上限', bodyMarkdown: fullBody })
  const full = await wiki.previewSplit(tenant, fullCard, {})
  expect(full.draftCards.map(card => card.bodyMarkdown.length)).toEqual(Array.from({ length: 4 }, () => WIKI_CARD_HARD_MAX_CHARS))
  expect(full.draftCards.map(card => card.bodyMarkdown).join('')).toBe(fullBody)
})

it('rejects a legacy card larger than four full cards without creating a truncated preview', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const bodyMarkdown = '字'.repeat(4 * WIKI_CARD_HARD_MAX_CHARS + 1)
  const source = await seedCard(tenant, { title: '超过四卡容量', bodyMarkdown })
  await expect(wiki.previewSplit(tenant, source, {})).rejects.toMatchObject({
    code: 'VALIDATION_FAILED', httpStatus: 400,
    message: `Wiki split cannot fit the full Markdown into 4 cards of ${WIKI_CARD_HARD_MAX_CHARS} characters`,
  })
  expect((await wiki.getCard(tenant, source)).bodyMarkdown).toBe(bodyMarkdown)
  expect(await wiki.listCards(tenant, {})).toMatchObject([{ id: source }])
})

it('rejects the inline link marker in confirmed explicit edges before writing any cards', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const source = await seedCard(tenant, { title: '知识与练习', bodyMarkdown: sourceBody })
  const preview = await wiki.previewSplit(tenant, source, {})
  const edges = [{ fromTempKey: 'part-1', toTempKey: 'part-2', relationType: 'supplement' as const, reason: ` ${INLINE_WIKI_LINK_REASON} ` }]
  await expect(wiki.splitCard(tenant, source, { cards: preview.draftCards, edges }, preview.revision)).rejects.toMatchObject({
    code: 'VALIDATION_FAILED', httpStatus: 400, message: `Wiki split edge reason is reserved: ${INLINE_WIKI_LINK_REASON}`,
  })
  expect(await wiki.listCards(tenant, {})).toMatchObject([{ id: source }])
})

it.each([false, true])('skips split auto-quiz when the preference is off or the handler is absent (%s)', async (hasHandler) => {
  const tenant = await createTenant(dbHandle)
  const jobs = new DbJobQueue(dbHandle)
  if (hasHandler) jobs.registerHandler('card_auto_quiz', async () => ({}))
  jobs.registerHandler('card_auto_link', async () => ({}))
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(userMemories).values({ userId: tenant.userId, autoQuizOnSave: !hasHandler })
  })
  const wiki = new WikiService({ dbHandle, storage, jobs, embeddingProvider: new DisabledEmbeddingProvider() })
  const source = await seedCard(tenant, { title: '出题条件', bodyMarkdown: sourceBody })
  const preview = await wiki.previewSplit(tenant, source, {})
  await wiki.splitCard(tenant, source, { cards: preview.draftCards, edges: preview.suggestedEdges }, preview.revision)
  await vi.waitFor(async () => {
    expect((await jobs.listByTenant(tenant)).map(job => job.jobType)).toEqual(['card_auto_link', 'card_auto_link'])
  })
})

it('renders structured model drafts, removes foreign links and rejects invalid graphs', async () => {
  const tenant = await createTenant(dbHandle)
  const foreign = await createTenant(dbHandle)
  const source = await seedCard(tenant, { title: '知识与练习', bodyMarkdown: sourceBody })
  const related = await seedCard(tenant, { title: '练习方法', bodyMarkdown: '候选私有全文', summary: '相关摘要' })
  const unowned = await seedCard(foreign, { title: '知识与练习', bodyMarkdown: '其他租户私有全文' })
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(userApiKeys).values({
      id: `subloop-${tenant.userId}`, userId: tenant.userId, scene: 'sub_loop', modelId: 'fixture',
      provider: 'test', baseUrl: 'https://example.invalid', encryptedSecret: 'fixture',
    })
  })
  const draft = {
    kind: 'concept', summary: longSummary,
    definition: '先主动回忆所学内容，然后根据原始资料逐项纠正遗漏。',
    boundariesAndPitfalls: '遇到遗漏时记录形成错误判断的原因，以便下次练习时复核。',
  }
  const makeResult = (cardId: CardId, secondKey = 'draft-2', reason = '可结合使用') => ({
    text: JSON.stringify({
      draftCards: [
        { ...draft, tempKey: 'draft-1', title: '回忆练习', sections: [{
          heading: '练习方法',
          body: `先用自己的话回忆知识点，再尝试[阅读](wiki://${cardId})，并和下一张[间隔复习\\]](wiki://draft-2)结合。`,
        }] },
        { ...draft, tempKey: secondKey, title: '间隔复习', sections: [{
          heading: '复习时间', body: '分散复习时间，把需要掌握的内容分配到几次间隔的练习中。',
        }] },
      ],
      suggestedEdges: [{ fromTempKey: 'draft-1', toTempKey: 'draft-2', relationType: 'applies', reason }],
    }), modelId: 'fixture', provider: 'test', tokensUsed: 0, isFaux: false,
  })
  const runSubLoop = vi.fn(async (_params: SubLoopTaskParams) => makeResult(related))
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle), runSubLoop, decryptSecret: () => 'fixture' })
  const results = await wiki.previewSplit(tenant, source, { splitInstruction: '按练习方式拆分' })
  expect(results).toMatchObject({ isFaux: false, draftCards: [{ tempKey: 'draft-1' }, { tempKey: 'draft-2' }] })
  const prompt = runSubLoop.mock.calls[0]?.[0].userPrompt
  expect(prompt).toContain(related)
  expect(prompt).toContain('按练习方式拆分')
  expect(prompt).not.toContain('候选私有全文')
  expect(prompt).not.toContain(unowned)

  expect(results.draftCards[0]?.bodyMarkdown).toContain(`wiki://${related}`)
  expect(results.draftCards[0]?.bodyMarkdown).toContain('[间隔复习\\]](wiki://draft-2)')
  runSubLoop.mockResolvedValueOnce(makeResult(unowned))
  const cleaned = await wiki.previewSplit(tenant, source, {})
  expect(cleaned.draftCards[0]?.bodyMarkdown).toContain('再尝试阅读')
  expect(cleaned.draftCards[0]?.bodyMarkdown).not.toContain(unowned)
  for (const invalid of [makeResult(related, 'draft-1'), makeResult(related, 'draft-2', INLINE_WIKI_LINK_REASON)]) {
    runSubLoop.mockResolvedValueOnce(invalid)
    await expect(wiki.previewSplit(tenant, source, {})).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  }
  const confirmed = await wiki.splitCard(tenant, source, { cards: results.draftCards, edges: results.suggestedEdges }, results.revision)
  const [first, second] = confirmed.createdCards
  expect(first?.bodyMarkdown).toContain(`[间隔复习\\]](wiki://${second?.id})`)
  expect(first?.bodyMarkdown).not.toContain('wiki://draft-2')
  const edges = await readEdges(dbHandle, tenant, confirmed.createdCards.map(({ id }) => id))
  expect(edges).toContainEqual(expect.objectContaining({
    fromCardId: first?.id, toCardId: second?.id, relationType: 'supplement', reason: INLINE_WIKI_LINK_REASON,
  }))
  await expect(storage.getText(tenant.userId, buildVersionHistoryFilePath(tenant.userId, source, 1))).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('reports oversized, duplicate, orphaned and unsourced cards without crossing tenants', async () => {
  const tenant = await createTenant(dbHandle)
  const foreign = await createTenant(dbHandle)
  const first = await seedCard(tenant, {
    title: '甲', bodyMarkdown: '学'.repeat(4000), sourceRefsJson: [{ title: '资料' }],
    embedding: Array.from({ length: WIKI_EMBEDDING_DIMENSIONS }, (_, i) => Number(i === 0)),
  })
  const second = await seedCard(tenant, {
    title: '乙', bodyMarkdown: '其他说明', embedding: Array.from({ length: WIKI_EMBEDDING_DIMENSIONS },
      (_, i) => i === 0 ? 0.9 : i === 1 ? Math.sqrt(1 - 0.9 ** 2) : 0),
  })
  const isolated = await seedCard(tenant, { title: '丙', bodyMarkdown: '字'.repeat(3500), sourceRefsJson: [{ title: '资料' }] })
  const outside = await seedCard(foreign, { title: '甲', bodyMarkdown: '字'.repeat(4000) })
  await seedEdge(dbHandle, tenant, first, second)

  const result = await new WikiLintService({ dbHandle }).lint(tenant)
  expect(WikiLintResultSchema.safeParse(result).success).toBe(true)
  expect(result).toMatchObject({
    scannedCardCount: 3,
    oversizedCards: [{ cardId: first, charCount: 4000, softLimit: 3500 }],
    orphanCards: [{ cardId: isolated, title: '丙' }],
    unsourcedCards: [{ cardId: second, title: '乙' }],
  })
  expect(result.duplicatePairs).toHaveLength(1)
  const [pair] = result.duplicatePairs
  expect([pair?.cardAId, pair?.cardBId]).toEqual([first, second].sort())
  expect(pair?.similarity).toBeCloseTo(0.9)
  expect(JSON.stringify(result)).not.toContain(outside)
})
