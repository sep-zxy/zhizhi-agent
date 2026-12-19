import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintAttemptId, mintQuestionId, mintWikiEdgeId, mintWrongBookId } from '@zhizhi/brand'
import { DisabledEmbeddingProvider, EMBEDDING_DIMENSIONS, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import {
  CheckDuplicateResultSchema,
  ConfirmSplitCardResultSchema,
  SplitPreviewResultSchema,
  WIKI_CARD_HARD_MAX_CHARS,
  WIKI_CARD_SOFT_MAX_CHARS,
  WikiCardDetailSchema,
  WikiCardSummarySchema,
  WikiEdgeSchema,
  WikiIndexResultSchema,
  WikiLintResultSchema,
  WikiSearchResultSchema,
  WikiSplitPreviewHeader,
  WikiSplitPreviewRevisionSchema,
  WikiTopicSchema,
  type CreateWikiCardInput,
  type CreateWikiTopicInput,
  type SseEvent,
  type TenantContext,
} from '@zhizhi/contracts'
import { cardQuestions, createDatabase, quizAttempts, userApiKeys, wikiEdges, withTenant, wrongBook, type DatabaseHandle } from '@zhizhi/db'
import { buildCardFilePath, buildVersionHistoryFilePath, parseCardMarkdown } from '@zhizhi/domain-wiki'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'
import { registerUser, signAccessToken } from '../src/auth.ts'

const CardResponseSchema = z.object({ card: WikiCardDetailSchema })
const CardsResponseSchema = z.object({ cards: WikiCardSummarySchema.array() })
const TopicResponseSchema = z.object({ topic: WikiTopicSchema })
const ErrorResponseSchema = z.object({ error: z.object({ code: z.string() }) })
const SearchToolResultSchema = z.strictObject({
  query: z.string(),
  hits: WikiSearchResultSchema.shape.hits.element.extend({ card: WikiCardDetailSchema }).array(),
  hint: z.string().optional(),
})
const ReadToolResultSchema = CardResponseSchema.extend({ edges: WikiEdgeSchema.array() })
const SplitPayloadSchema = SplitPreviewResultSchema.extend({
  revision: WikiSplitPreviewRevisionSchema,
  requiresUserSave: z.literal(true),
})
const quizTools = { mcq: false, tf: false, blank: false, qa: false }
const jwtSecret = 'test-secret-key-32-bytes-minimum!!'
const fakeEmbedding: EmbeddingProvider = {
  providerId: 'wiki-test', modelId: 'fixed-vector', dimensions: EMBEDDING_DIMENSIONS, isEnabled: true,
  async embed(texts) {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) => Number(index === 0))
    return texts.map(() => vector)
  },
}
const runSubLoop = vi.fn<typeof runPiSubLoopTask>().mockResolvedValue({
  provider: 'zhizhi-faux', modelId: 'wiki-test', text: '', tokensUsed: 0, isFaux: true,
})
const unexpectedIo = new Error('Wiki P1 tests must not access external services')
const networkFetch = vi.fn<typeof fetch>().mockRejectedValue(unexpectedIo)
async function readJson<T>(response: Response, status: number, schema: z.ZodType<T>): Promise<T> {
  const data: unknown = await response.json()
  expect(response.status, JSON.stringify(data)).toBe(status)
  return schema.parse(data)
}

async function expectError(response: Response, status: number, code: string) {
  const { error } = await readJson(response, status, ErrorResponseSchema)
  expect(error.code).toBe(code)
}

describe('Wiki P1 server', () => {
  let dbHandle: DatabaseHandle
  let tempStorageDir: string
  let storage: LocalFsStorageProvider
  let deps: ReturnType<typeof createDefaultDependencies>
  let app: ReturnType<typeof createServerApp>

  beforeAll(async () => {
    vi.stubGlobal('fetch', networkFetch)
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-wiki-p1-'))
    storage = new LocalFsStorageProvider(tempStorageDir)
    deps = createDefaultDependencies(dbHandle, storage, jwtSecret, {}, {
      embeddingProvider: new DisabledEmbeddingProvider(), runSubLoop,
    })
    app = createServerApp(deps)
  }, 20_000)

  afterAll(async () => {
    try {
      await dbHandle?.close()
      expect(networkFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      if (tempStorageDir) await fs.rm(tempStorageDir, { recursive: true, force: true })
    }
  })

  async function account(name: string) {
    const { userId } = await registerUser(dbHandle, {
      email: `${name}@wiki.example`, displayName: name, password: 'password123',
    })
    const tenant: TenantContext = { userId, role: 'user' }
    const token = await signAccessToken(tenant, jwtSecret)

    function request(method: string, route: string, input?: object | string, revision?: string, server = app) {
      return server.request(`/api/v1/wiki${route}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: 'http://localhost:5173',
          ...(revision === undefined ? {} : { [WikiSplitPreviewHeader]: revision }),
        },
        ...(input === undefined ? {} : { body: typeof input === 'string' ? input : JSON.stringify(input) }),
      })
    }

    return {
      tenant,
      request,
      async createCard(input: CreateWikiCardInput, server = app) {
        return (await readJson(await request('POST', '/cards', input, undefined, server), 201, CardResponseSchema)).card
      },
      async createTopic(input: CreateWikiTopicInput) {
        return (await readJson(await request('POST', '/topics', input), 201, TopicResponseSchema)).topic
      },
    }
  }

  function tools(tenant: TenantContext, skillGenCard: boolean, events: SseEvent[] = [], serverDeps = deps) {
    return serverDeps.tools.buildPiAgentTools({ skillGenCard, quizTools }, {
      tenant, pinnedSlotIds: new Set(['slot_b']), emit: (event) => { events.push(event) },
    })
  }

  function execute(tools: ReturnType<typeof deps.tools.buildPiAgentTools>, name: string, input: object) {
    const tool = tools.find(candidate => candidate.name === name)
    if (!tool) throw new Error(`Missing tool ${name}`)
    return tool.execute('wiki-test', input)
  }

  it('authenticates every new route and rejects malformed or unknown input', async () => {
    const owner = await account('validation')
    const endpoints = [
      ['GET', '/search?q=query'], ['GET', '/index'], ['POST', '/cards/check-duplicate'],
      ['POST', '/cards/id/split-preview'], ['POST', '/cards/id/split'], ['GET', '/lint'],
    ] as const
    for (const [method, route] of endpoints) {
      await expectError(await app.request(`/api/v1/wiki${route}`, { method }), 401, 'UNAUTHORIZED')
    }

    const invalidQueries = [
      '/search', '/search?q=%20', '/search?q=one&q=two', '/search?q=query&limit=51', '/search?q=query&limit=0x1',
      '/search?q=query&limit=1.5', '/search?q=query&topicId=', '/search?q=query&userId=another',
      '/index?includeUncategorized=nope', '/index?includeUncategorized=true&includeUncategorized=false', '/lint?userId=another',
      '/cards?cardKind=invalid', '/cards?cardKind=concept&cardKind=entity',
      '/search?q=query&cardKind=invalid', '/index?cardKind=invalid',
    ]
    for (const route of invalidQueries) await expectError(await owner.request('GET', route), 400, 'VALIDATION_FAILED')

    await expectError(await owner.request('POST', '/cards/check-duplicate', '{'), 400, 'VALIDATION_FAILED')
    await expectError(await owner.request('POST', '/cards/check-duplicate', {
      title: '卡片', bodyMarkdown: '正文', limit: '1',
    }), 400, 'VALIDATION_FAILED')
    await expectError(await owner.request('POST', '/cards/id/split-preview', { userId: 'another' }), 400, 'VALIDATION_FAILED')
    await expectError(await owner.request('POST', '/cards/id/split', { cards: [] }, '0'.repeat(64)), 400, 'VALIDATION_FAILED')
  })

  it('searches, browses the live index, checks duplicates and reports lint findings', async () => {
    const owner = await account('read-api')
    const root = await owner.createTopic({ title: '分布式系统' })
    const child = await owner.createTopic({ title: '锁', parentTopicId: root.id })
    const bodyMarkdown = `缓存互斥的具体做法。${'文'.repeat(WIKI_CARD_SOFT_MAX_CHARS)}`
    const card = await owner.createCard({ title: 'Redlock', bodyMarkdown, topicIds: [child.id] })
    const orphan = await owner.createCard({ title: 'Redlock', bodyMarkdown: '原始记录', sourceRefs: [{ title: '笔记' }] })

    const query = new URLSearchParams({ q: '缓存互斥', topicId: child.id, limit: '1' })
    const search = await readJson(await owner.request('GET', `/search?${query}`), 200, WikiSearchResultSchema)
    expect(search).toMatchObject({ query: '缓存互斥', total: 1, hits: [{ card: { id: card.id }, matchedBy: ['keyword'] }] })

    const index = await readJson(await owner.request('GET', '/index'), 200, WikiIndexResultSchema)
    expect(index).toMatchObject({
      level: 'root', currentTopic: null, totalCardCount: 2, uncategorizedCardCount: 1,
      childTopics: [{ id: root.id, childTopicCount: 1 }], cards: [{ id: orphan.id }],
    })
    const filtered = await readJson(await owner.request('GET', '/index?includeUncategorized=false'), 200, WikiIndexResultSchema)
    expect(filtered.cards).toEqual([])
    const parentIndex = await readJson(await owner.request('GET', `/index?topicId=${root.id}`), 200, WikiIndexResultSchema)
    expect(parentIndex).toMatchObject({ level: 'topic', childTopics: [{ id: child.id, directCardCount: 1 }], cards: [{ id: card.id }] })
    const childIndex = await readJson(await owner.request('GET', `/index?topicId=${child.id}`), 200, WikiIndexResultSchema)
    expect(childIndex.cards).toMatchObject([{ id: card.id, summary: card.summary, questionCount: 0, needsSplit: true }])

    const match = await readJson(await owner.request('POST', '/cards/check-duplicate', {
      title: card.title, bodyMarkdown, excludeCardId: card.id,
    }), 200, CheckDuplicateResultSchema)
    expect(match).toMatchObject({ recommendation: 'suggest_merge', candidates: [{ cardId: orphan.id }] })
    const different = await readJson(await owner.request('POST', '/cards/check-duplicate', {
      title: 'Diffusion', bodyMarkdown: '其他内容',
    }), 200, CheckDuplicateResultSchema)
    expect(different.recommendation).toBe('suggest_create')

    const lint = await readJson(await owner.request('GET', '/lint'), 200, WikiLintResultSchema)
    expect(lint).toMatchObject({
      scannedCardCount: 2,
      oversizedCards: [{ cardId: card.id, charCount: bodyMarkdown.length, softLimit: WIKI_CARD_SOFT_MAX_CHARS }],
      duplicatePairs: [{ similarity: 1 }], orphanCards: [{ cardId: orphan.id }], unsourcedCards: [{ cardId: card.id }],
    })
    const [pair] = lint.duplicatePairs
    expect(new Set([pair?.cardAId, pair?.cardBId])).toEqual(new Set([card.id, orphan.id]))
  })

  it('enforces soft and hard body limits and registers background Wiki jobs', async () => {
    const owner = await account('limits')
    const exactSoft = await owner.createCard({ title: '软上限', bodyMarkdown: '中'.repeat(WIKI_CARD_SOFT_MAX_CHARS) })
    const exactHard = await owner.createCard({ title: '硬上限', bodyMarkdown: '中'.repeat(WIKI_CARD_HARD_MAX_CHARS), summary: '人工简介' })
    expect(exactSoft.needsSplit).toBe(false)
    expect(exactSoft.summary).toMatch(/^中+\.\.\.$/u)
    expect(exactHard).toMatchObject({ needsSplit: true, summary: '人工简介' })
    const oversized = '中'.repeat(WIKI_CARD_HARD_MAX_CHARS + 1)
    await expectError(await owner.request('POST', '/cards', { title: '超限', bodyMarkdown: oversized }), 400, 'VALIDATION_FAILED')
    await expectError(await owner.request('PATCH', `/cards/${exactSoft.id}`, { bodyMarkdown: oversized }), 400, 'VALIDATION_FAILED')
    const selection = { sourceCardId: exactSoft.id, targetCardId: exactHard.id }
    await expectError(await owner.request('POST', '/cards/merge', {
      ...selection, mergedTitle: '合并超限', mergedBodyMarkdown: oversized,
    }), 400, 'VALIDATION_FAILED')
    expect(deps.jobs.hasHandler('card_auto_summary')).toBe(true)
    expect(deps.jobs.hasHandler('card_auto_link')).toBe(true)
    await expect.poll(() => deps.jobs.listByTenant(owner.tenant)).toEqual(expect.arrayContaining([
      expect.objectContaining({ jobType: 'card_auto_link', payload: { cardId: exactHard.id, versionNo: 1 } }),
      expect.objectContaining({ jobType: 'card_auto_link', payload: { cardId: exactSoft.id, versionNo: 1 } }),
      expect.objectContaining({ jobType: 'card_auto_quiz', payload: { cardId: exactHard.id, versionNo: 1 } }),
      expect.objectContaining({ jobType: 'card_auto_quiz', payload: { cardId: exactSoft.id, versionNo: 1 } }),
      expect.objectContaining({ jobType: 'card_auto_summary' }),
    ]))
    const queued = await deps.jobs.listByTenant(owner.tenant)
    expect(queued).toHaveLength(5)
    expect(queued.find(job => job.jobType === 'card_auto_summary')?.payload['cardId']).toBe(exactSoft.id)
  })

  it('filters all three HTTP entry points by kind and searches only final Markdown hits', async () => {
    const owner = await account('taxonomy-search')
    const bodyMarkdown = '## 自由编辑\n\n缓存穿透可能触发 409 CONFLICT。'
    const entity = await owner.createCard({
      cardKind: 'entity', title: 'Claude Code', bodyMarkdown, summary: '问题复盘',
    })
    const playbook = await owner.createCard({
      cardKind: 'playbook', title: '处理步骤', bodyMarkdown, summary: '操作指南',
    })
    await owner.createCard({ title: '无关卡片', bodyMarkdown: '其他主题' })
    const query = new URLSearchParams({ q: '缓存穿透', cardKind: 'entity', limit: '1' })
    const readMarkdown = vi.spyOn(storage, 'getText')
    try {
      const list = await readJson(await owner.request('GET', `/cards?${query}`), 200, CardsResponseSchema)
      expect(list.cards.map(card => card.id)).toEqual([entity.id])
      const index = await readJson(await owner.request('GET', '/index?cardKind=playbook'), 200, WikiIndexResultSchema)
      expect(index.cards.map(card => card.id)).toEqual([playbook.id])
      for (const keyword of ['缓存穿透', '409 CONFLICT']) {
        query.set('q', keyword)
        const result = await readJson(await owner.request('GET', `/search?${query}`), 200, WikiSearchResultSchema)
        expect(result.hits).toMatchObject([{ card: { id: entity.id }, matchedBy: ['keyword'] }])
        expect(result.hits[0]?.snippet).toContain(keyword)
      }
      const key = buildCardFilePath(owner.tenant.userId, entity.cardKind, entity.title, entity.id)
      expect(readMarkdown.mock.calls).toEqual([[owner.tenant.userId, key], [owner.tenant.userId, key]])
    } finally {
      readMarkdown.mockRestore()
    }

    for (const [cardKind, recommendation] of [['entity', 'suggest_merge'], ['playbook', 'suggest_create']] as const) {
      const duplicate = await readJson(await owner.request('POST', '/cards/check-duplicate', {
        cardKind, title: entity.title, bodyMarkdown, excludeCardId: playbook.id, limit: 1,
      }), 200, CheckDuplicateResultSchema)
      expect(duplicate).toMatchObject({ recommendation, candidates: [{ cardId: entity.id, similarity: 1 }] })
      if (cardKind === 'playbook') expect(duplicate.candidates[0]?.reason).toContain('跨类型')
    }
  })

  it('exposes only the split fingerprint header and requires a fresh preview to confirm', async () => {
    const owner = await account('split')
    const card = await owner.createCard({
      title: '拆卡', bodyMarkdown: '## 左侧\n左侧知识点\n## 右侧\n右侧知识点', sourceRefs: [{ title: '原卡出处' }],
    })
    const path = `/cards/${card.id}`
    const { userId } = owner.tenant
    await withTenant(dbHandle, owner.tenant, async (db) => {
      const questionId = mintQuestionId()
      const link = { userId, cardId: card.id, cardVersionNo: 1 }
      await db.insert(cardQuestions).values({
        ...link, id: questionId, toolType: 'mcq', dimension: 'understanding', coverageSummary: 'fixture', questionJson: {},
      })
      await db.insert(wrongBook).values({ ...link, id: mintWrongBookId(), questionId })
      await db.insert(quizAttempts).values({ ...link, id: mintAttemptId(), questionId, userAnswerJson: {}, isCorrect: false })
    })
    const original = await deps.wiki.getCard(owner.tenant, card.id)
    const impact = { questionCount: 1, wrongBookCount: 1, attemptCount: 1 }

    async function preview() {
      const response = await owner.request('POST', `${path}/split-preview`, { splitInstruction: '按主题拆成两张' })
      expect(response.headers.get('access-control-expose-headers')).toContain(WikiSplitPreviewHeader)
      const revision = WikiSplitPreviewRevisionSchema.parse(response.headers.get(WikiSplitPreviewHeader))
      const draft = await readJson(response, 200, SplitPreviewResultSchema.strict())
      return { revision, draft }
    }

    const preflight = await app.request(`/api/v1/wiki${path}/split`, {
      method: 'OPTIONS', headers: {
        origin: 'http://localhost:5173', 'access-control-request-method': 'POST',
        'access-control-request-headers': `authorization,content-type,${WikiSplitPreviewHeader.toLowerCase()}`,
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(WikiSplitPreviewHeader.toLowerCase())
    const first = await preview()
    expect(first.draft).toMatchObject({ sourceCardId: card.id, clearImpact: impact, isFaux: true })
    expect(first.draft.draftCards).toHaveLength(2)
    expect(await deps.wiki.getCard(owner.tenant, card.id)).toEqual(original)

    const firstInput = { cards: first.draft.draftCards }
    for (const revision of [undefined, 'X'.repeat(64), 'abc']) {
      await expectError(await owner.request('POST', `${path}/split`, firstInput, revision), 400, 'VALIDATION_FAILED')
    }
    const invalidCards = first.draft.draftCards.map(draft => ({ ...draft, userId }))
    await expectError(await owner.request('POST', `${path}/split`, { cards: invalidCards }, first.revision), 400, 'VALIDATION_FAILED')
    await readJson(await owner.request('PATCH', path, { title: '拆卡更新' }), 200, CardResponseSchema)
    await expectError(await owner.request('POST', `${path}/split`, firstInput, first.revision), 409, 'CONFLICT')

    const fresh = await preview()
    expect(fresh.revision).not.toBe(first.revision)
    const structured = {
      kind: 'concept',
      summary: '整理实际使用条件与具体操作的知识点，提供可以直接使用的示例说明。',
      definition: '此处详细描述所需的知识点、背景条件与使用目标，以便分别复习。',
      boundariesAndPitfalls: '遇到不同条件时应重新检查实际行为，并根据适用范围选择做法。',
    }
    await withTenant(dbHandle, owner.tenant, async (db) => {
      await db.insert(userApiKeys).values({
        id: `test-split-${userId}`, userId, scene: 'sub_loop', provider: 'test-fixture',
        modelId: 'wiki-test', encryptedSecret: deps.secrets.encrypt('unused-test-secret', owner.tenant, 'sub_loop'),
      })
    })
    runSubLoop.mockResolvedValueOnce({
      provider: 'zhizhi-faux', modelId: 'wiki-test', tokensUsed: 0, isFaux: false,
      text: JSON.stringify({
        draftCards: [
          { ...structured, tempKey: 'left', title: '左侧要点',
            sections: [{ heading: '具体用法', body: '# 使用说明\n\n本段进一步介绍[右侧](wiki://right)以及[无效引用](wiki://crd_fake)。' }] },
          { ...structured, tempKey: 'right', title: '右侧要点',
            sections: [{ heading: '示例解释', body: '给出可以复现操作效果的独立示例，说明各项步骤依赖的条件。' }] },
        ],
        suggestedEdges: [{ fromTempKey: 'left', toTempKey: 'right', relationType: 'applies', reason: '左侧流程应用右侧概念' }],
      }),
    })
    const structuredPreview = await preview()
    expect(structuredPreview.draft.isFaux).toBe(false)
    const [left, right] = structuredPreview.draft.draftCards
    if (!left || !right) throw new Error('Expected two draft cards')
    expect(left.bodyMarkdown).toContain('### 使用说明')
    expect(left.bodyMarkdown).toContain('[右侧](wiki://right)')
    expect(left.bodyMarkdown).toContain('无效引用')
    expect(left.bodyMarkdown).not.toContain('wiki://crd_fake')
    const split = await readJson(await owner.request('POST', `${path}/split`, {
      cards: [left, right], edges: structuredPreview.draft.suggestedEdges,
    }, structuredPreview.revision), 200, ConfirmSplitCardResultSchema)
    expect(split).toMatchObject({ deletedSourceCardId: card.id, clearedImpact: impact, createdEdgeCount: 2 })
    expect(split.createdCards).toHaveLength(2)
    expect(split.createdCards.map(created => created.currentVersionNo)).toEqual([1, 1])
    expect(split.createdCards[0]?.bodyMarkdown).toContain(`wiki://${split.createdCards[1]?.id}`)
    expect(split.createdCards[0]?.sourceRefs).toEqual(card.sourceRefs)
    for (const created of split.createdCards) {
      const markdown = await storage.getText(userId, buildCardFilePath(userId, created.cardKind, created.title, created.id))
      expect(parseCardMarkdown(markdown).bodyMarkdown).toEqual(created.bodyMarkdown)
    }
    const oldKey = buildCardFilePath(userId, card.cardKind, '拆卡更新', card.id)
    await expect(storage.getText(userId, oldKey)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(storage.getText(userId, buildVersionHistoryFilePath(userId, card.id, 1))).rejects
      .toMatchObject({ code: 'NOT_FOUND' })
    await expectError(await owner.request('GET', path), 404, 'NOT_FOUND')
    const remainingImpact = await withTenant(dbHandle, owner.tenant, async db => ({
      questionCount: await db.$count(cardQuestions, and(eq(cardQuestions.userId, userId), eq(cardQuestions.cardId, card.id))),
      wrongBookCount: await db.$count(wrongBook, and(eq(wrongBook.userId, userId), eq(wrongBook.cardId, card.id))),
      attemptCount: await db.$count(quizAttempts, and(eq(quizAttempts.userId, userId), eq(quizAttempts.cardId, card.id))),
    }))
    expect(remainingImpact).toEqual({ questionCount: 0, wrongBookCount: 0, attemptCount: 0 })
  })

  it('uses real Wiki data for all four Agent tools and isolates both HTTP and tool calls by tenant', async () => {
    const owner = await account('tool-owner')
    const other = await account('tool-other')
    const vectorDeps = createDefaultDependencies(dbHandle, storage, jwtSecret, { ZHIZHI_EMBEDDING_BASE_URL: 'unused' }, {
      embeddingProvider: fakeEmbedding, runSubLoop,
    })
    const vectorApp = createServerApp(vectorDeps)
    const root = await owner.createTopic({ title: '私有目录' })
    const leaf = await owner.createTopic({ title: '私有子主题', parentTopicId: root.id })
    const refs = [{ title: '私有出处', url: 'https://wiki.example/private' }]
    const cards = []
    for (let index = 0; index < 6; index += 1) {
      cards.push(await owner.createCard({
        title: `private-record-${index}`, bodyMarkdown: `完整的私有正文 ${index}`, summary: '私有简介', sourceRefs: refs,
        topicIds: [leaf.id], personalNote: '私有笔记',
      }, vectorApp))
    }
    const [source, incoming, outgoing] = cards
    if (!source || !incoming || !outgoing) throw new Error('Expected source card and edge peers')
    await readJson(await owner.request('PATCH', `/cards/${source.id}`, {
      bodyMarkdown: `## 左侧\n${source.bodyMarkdown}\n## 右侧\n[出边](wiki://${outgoing.id})`,
    }, undefined, vectorApp), 200, CardResponseSchema)
    await readJson(await owner.request('PATCH', `/cards/${incoming.id}`, {
      bodyMarkdown: `[入边](wiki://${source.id})`,
    }, undefined, vectorApp), 200, CardResponseSchema)
    const { userId } = owner.tenant
    await withTenant(dbHandle, owner.tenant, async (db) => {
      await db.insert(wikiEdges).values([
        { id: mintWikiEdgeId(), userId, fromCardId: incoming.id, toCardId: source.id, relationType: 'prerequisite', reason: '需前置' },
        { id: mintWikiEdgeId(), userId, fromCardId: source.id, toCardId: outgoing.id, relationType: 'prerequisite', reason: '可进阶' },
        { id: mintWikiEdgeId(), userId, fromCardId: source.id, toCardId: outgoing.id, relationType: 'applies', reason: '使用概念' },
        { id: mintWikiEdgeId(), userId, fromCardId: incoming.id, toCardId: source.id, relationType: 'applies', reason: '由示例应用' },
        { id: mintWikiEdgeId(), userId, fromCardId: outgoing.id, toCardId: source.id, relationType: 'contrast', reason: '案例对比' },
      ])
    })
    const current = await deps.wiki.getCard(owner.tenant, source.id)
    const sourceKey = buildCardFilePath(userId, source.cardKind, source.title, source.id)
    const originalMarkdown = await storage.getText(userId, sourceKey)
    const updatedBody = current.bodyMarkdown.replace('完整的私有正文', '文件中的私有正文')
    const updatedMarkdown = originalMarkdown.replace(current.bodyMarkdown, updatedBody)
    const relations = {
      prerequisites: [{ cardId: incoming.id }], followups: [{ cardId: outgoing.id }],
      appliesTo: [{ cardId: outgoing.id }], appliedBy: [{ cardId: incoming.id }],
      contrasts: [{ cardId: outgoing.id }],
    }
    try {
      await storage.putAtKey(userId, sourceKey, Buffer.from(updatedMarkdown), 'text/markdown')
      const { card } = await readJson(await owner.request('GET', `/cards/${source.id}`), 200, CardResponseSchema)
      expect(card).toMatchObject({ bodyMarkdown: updatedBody, relations })
      expect(new Set(card.relations.supplements.map(peer => peer.cardId))).toEqual(new Set([incoming.id, outgoing.id]))
      const toolsForOwner = tools(owner.tenant, false, [], vectorDeps)
      const read = ReadToolResultSchema.parse((await execute(toolsForOwner, 'kb_read_card', { cardId: source.id })).details)
      expect(read.card).toEqual(card)
    } finally {
      await storage.putAtKey(userId, sourceKey, Buffer.from(originalMarkdown), 'text/markdown')
    }
    await expect(storage.getText(other.tenant.userId, sourceKey)).rejects.toMatchObject({ code: 'TENANT_ISOLATION_VIOLATION' })
    await expectError(await other.request('GET', `/cards/${source.id}`), 404, 'NOT_FOUND')

    const searchPath = '/search?q=semantic-probe'
    await expect.poll(async () => {
      const response = await owner.request('GET', searchPath, undefined, undefined, vectorApp)
      return (await readJson(response, 200, WikiSearchResultSchema)).hits.filter(hit => hit.matchedBy.includes('vector')).length
    }).toBe(6)

    const core = tools(owner.tenant, false, [], vectorDeps)
    expect(core.map(tool => tool.name)).not.toContain('split_wiki_card')
    const search = SearchToolResultSchema.parse((await execute(core, 'kb_search', { query: 'semantic-probe', limit: 99 })).details)
    expect(search.hits).toHaveLength(5)
    for (const { card } of search.hits) {
      expect(card.sourceRefs).toEqual(refs)
      expect(card.bodyMarkdown).toBe((await deps.wiki.getCard(owner.tenant, card.id)).bodyMarkdown)
    }
    const rootIndex = WikiIndexResultSchema.parse((await execute(core, 'kb_browse_index', {})).details)
    expect(rootIndex).toMatchObject({ childTopics: [{ id: root.id }], cards: [] })
    const leafIndex = WikiIndexResultSchema.parse((await execute(core, 'kb_browse_index', { topicId: leaf.id })).details)
    expect(leafIndex.cards).toHaveLength(6)
    const read = ReadToolResultSchema.parse((await execute(core, 'kb_read_card', { cardId: source.id })).details)
    expect(read.card).toEqual(current)
    expect(read.edges).toHaveLength(7)
    expect(read.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ fromCardId: source.id, toCardId: outgoing.id }),
      expect.objectContaining({ fromCardId: incoming.id, toCardId: source.id }),
    ]))

    const events: SseEvent[] = []
    const enabled = tools(owner.tenant, true, events, vectorDeps)
    await execute(enabled, 'split_wiki_card', { cardId: source.id })
    expect(events).toHaveLength(1)
    const [event] = events
    if (event?.type !== 'canvas_op' || event.operation.op !== 'mount_card') throw new Error('Expected split preview canvas')
    expect(event.operation).toMatchObject({ slotId: 'slot_c', cardType: 'wiki_draft_diff', refId: source.id })
    const payload = SplitPayloadSchema.parse(event.operation.payload)
    expect(payload.sourceCardId).toBe(source.id)
    const httpPreview = await owner.request('POST', `/cards/${source.id}/split-preview`, {}, undefined, vectorApp)
    expect(httpPreview.headers.get(WikiSplitPreviewHeader)).toBe(payload.revision)
    expect(await deps.wiki.getCard(owner.tenant, source.id)).toEqual(current)
    expect(await deps.wiki.listCards(owner.tenant, {})).toHaveLength(6)

    const otherSearch = await readJson(await other.request('GET', searchPath, undefined, undefined, vectorApp), 200, WikiSearchResultSchema)
    expect(otherSearch.hits).toEqual([])
    const otherIndex = await readJson(await other.request('GET', '/index'), 200, WikiIndexResultSchema)
    expect(otherIndex).toMatchObject({ totalCardCount: 0, childTopics: [], cards: [] })
    await expectError(await other.request('GET', `/index?topicId=${leaf.id}`), 404, 'NOT_FOUND')
    const otherDuplicate = await readJson(await other.request('POST', '/cards/check-duplicate', {
      title: source.title, bodyMarkdown: source.bodyMarkdown,
    }, undefined, vectorApp), 200, CheckDuplicateResultSchema)
    expect(otherDuplicate).toMatchObject({ candidates: [], recommendation: 'suggest_create' })
    await expectError(await other.request('POST', `/cards/${source.id}/split-preview`, {}), 404, 'NOT_FOUND')
    await expectError(await other.request('POST', `/cards/${source.id}/split`, {
      cards: payload.draftCards,
    }, payload.revision), 404, 'NOT_FOUND')
    const otherLint = await readJson(await other.request('GET', '/lint'), 200, WikiLintResultSchema)
    expect(otherLint).toEqual({ scannedCardCount: 0, oversizedCards: [], duplicatePairs: [], orphanCards: [], unsourcedCards: [] })

    const otherEvents: SseEvent[] = []
    const otherTools = tools(other.tenant, true, otherEvents, vectorDeps)
    const miss = SearchToolResultSchema.parse((await execute(otherTools, 'kb_search', { query: 'semantic-probe' })).details)
    expect(miss.hits).toEqual([])
    expect(miss.hint).toContain('web_search')
    for (const [name, input] of [
      ['kb_browse_index', { topicId: leaf.id }], ['kb_read_card', { cardId: source.id }],
      ['split_wiki_card', { cardId: source.id }],
    ] as const) {
      await expect(execute(otherTools, name, input)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    expect(otherEvents).toEqual([])
    expect(await deps.wiki.getCard(owner.tenant, source.id)).toEqual(current)
  })

  it('disables env-configured embeddings by default under test', async () => {
    const owner = await account('test-env')
    const offlineDeps = createDefaultDependencies(dbHandle, storage, jwtSecret, { ZHIZHI_EMBEDDING_BASE_URL: 'invalid' }, { runSubLoop })
    const result = await offlineDeps.wikiSearch.search(owner.tenant, { q: 'offline' })
    expect(result.hits).toEqual([])
  })
})
