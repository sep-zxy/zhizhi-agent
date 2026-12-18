import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, eq, or } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  asBrand,
  mintAttemptId,
  mintCardId,
  mintQuestionId,
  mintTopicId,
  mintWikiEdgeId,
  mintWrongBookId,
  type CardId,
  type UserId,
} from '@zhizhi/brand'
import { DisabledEmbeddingProvider } from '@zhizhi/cap-embedding'
import {
  DeleteCardImpactSchema,
  MergePreviewResultSchema,
  MergeWikiCardsResultSchema,
  WikiMergePreviewHeader,
  WikiMergePreviewRevisionSchema,
  WikiCardDetailSchema,
  WikiCardSummarySchema,
  WikiCardVersionSchema,
  WikiLogSchema,
  WikiTopicSchema,
  type CreateWikiCardInput,
  type CreateWikiTopicInput,
  type TenantContext,
} from '@zhizhi/contracts'
import {
  cardQuestions,
  createDatabase,
  quizAttempts,
  userMemories,
  wikiCards,
  wikiCardTopics,
  wikiCardVersions,
  wikiEdges,
  wikiTopics,
  withTenant,
  wrongBook,
  type DatabaseHandle,
} from '@zhizhi/db'
import { buildCardFilePath, buildTopicFilePath, buildVersionHistoryFilePath, parseCardMarkdown, WikiService } from '@zhizhi/domain-wiki'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp, type ServerDependencies } from '../src/app.ts'

const AccountSchema = z.object({
  user: z.object({ userId: z.string().transform(asBrand<UserId>) }),
  accessToken: z.string(),
})
const ErrorSchema = z.object({ error: z.object({ code: z.string() }) })
const CardBody = z.object({ card: WikiCardDetailSchema })
const CardsBody = z.object({ cards: WikiCardSummarySchema.array() })
const VersionsBody = z.object({ versions: WikiCardVersionSchema.array() })
const TopicBody = z.object({ topic: WikiTopicSchema })
const TopicsBody = z.object({ topics: WikiTopicSchema.array() })
const LogsBody = z.object({ logs: WikiLogSchema.array() })

const draft = {
  kind: 'concept',
  title: '模拟模型整理标题',
  summary: '模拟模型整理后的简介',
  definition: '这是合卡后关于知识点定义和基本背景的详细说明，包含适用范围。',
  sections: [{ heading: '模拟模型整理后的正文', body: '### 进一步说明\n\n本段保留两个来源的有效信息，并移除[失效链接](wiki://crd_fake)。' }],
  boundariesAndPitfalls: '应用时应检查环境和前提条件，并区分概念相似但使用方式不同的情况。',
}
const modelResult = {
  text: JSON.stringify(draft),
  provider: 'zhizhi-faux',
  modelId: 'wiki-test',
  tokensUsed: 0,
  isFaux: false,
}

interface Account {
  readonly tenant: TenantContext
  readonly token: string
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

async function readJson<T>(response: Response, status: number, schema: z.ZodType<T>): Promise<T> {
  const data: unknown = await response.json()
  expect(response.status, JSON.stringify(data)).toBe(status)
  return schema.parse(data)
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  const { error } = await readJson(response, status, ErrorSchema)
  expect(error.code).toBe(code)
}

describe('Wiki HTTP API', () => {
  let dbHandle: DatabaseHandle
  let tempStorageDir: string
  let storage: LocalFsStorageProvider
  let app: ReturnType<typeof createServerApp>
  let deps: ServerDependencies
  const runSubLoop = vi.fn(async () => modelResult)

  beforeAll(async () => {
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-wiki-http-'))
    storage = new LocalFsStorageProvider(tempStorageDir)
    deps = createDefaultDependencies(dbHandle, storage, 'test-secret-key-32-bytes-minimum!!', {}, {
      embeddingProvider: new DisabledEmbeddingProvider(), runSubLoop,
    })
    app = createServerApp(deps)
  }, 20_000)

  afterAll(async () => {
    try {
      await dbHandle?.close()
    } finally {
      if (tempStorageDir) await fs.rm(tempStorageDir, { recursive: true, force: true })
    }
  })

  async function login(name: string): Promise<Account> {
    const credentials = { email: `${name}@wiki.example`, password: 'password123' }
    const headers = { 'content-type': 'application/json' }
    const register = await app.request('/api/v1/auth/register', {
      method: 'POST', headers, body: JSON.stringify({ ...credentials, displayName: name }),
    })
    await readJson(register, 201, AccountSchema)
    const response = await app.request('/api/v1/auth/login', {
      method: 'POST', headers, body: JSON.stringify(credentials),
    })
    const { user, accessToken } = await readJson(response, 200, AccountSchema)
    return { tenant: { userId: user.userId, role: 'user' }, token: accessToken }
  }

  function request(account: Account, method: Method, route: string, input?: object, previewRevision?: string) {
    return app.request(`/api/v1/wiki${route}`, {
      method,
      headers: {
        authorization: `Bearer ${account.token}`, 'content-type': 'application/json',
        ...(previewRevision === undefined ? {} : { [WikiMergePreviewHeader]: previewRevision }),
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    })
  }

  async function createCard(account: Account, input: CreateWikiCardInput) {
    const { card } = await readJson(await request(account, 'POST', '/cards', input), 201, CardBody)
    return card
  }

  async function createTopic(account: Account, input: CreateWikiTopicInput) {
    const { topic } = await readJson(await request(account, 'POST', '/topics', input), 201, TopicBody)
    return topic
  }

  async function seedRelations(tenant: TenantContext, cardId: CardId, questionCount: 1 | 2, otherCardId?: CardId) {
    const questionId = mintQuestionId()
    const questionIds = questionCount === 2 ? [questionId, mintQuestionId()] : [questionId]
    await withTenant(dbHandle, tenant, async (db) => {
      const card = { userId: tenant.userId, cardId, cardVersionNo: 1 }
      await db.insert(cardQuestions).values(questionIds.map(id => ({
        ...card, id, toolType: 'mcq', dimension: 'understanding', coverageSummary: 'Fixture question', questionJson: {},
      })))
      if (otherCardId === undefined) return
      await db.insert(wrongBook).values({ ...card, id: mintWrongBookId(), questionId })
      await db.insert(quizAttempts).values({
        ...card, id: mintAttemptId(), questionId, userAnswerJson: {}, isCorrect: false,
      })
      await db.insert(wikiEdges).values({
        id: mintWikiEdgeId(), userId: tenant.userId, fromCardId: cardId, toCardId: otherCardId,
        relationType: 'supplement', reason: 'Fixture edge',
      })
    })
    return questionIds
  }

  function readCardState(tenant: TenantContext, cardId: CardId) {
    const { userId } = tenant
    return withTenant(dbHandle, tenant, async db => ({
      cards: await db.select().from(wikiCards).where(and(eq(wikiCards.userId, userId), eq(wikiCards.id, cardId))),
      versions: await db.select().from(wikiCardVersions)
        .where(and(eq(wikiCardVersions.userId, userId), eq(wikiCardVersions.cardId, cardId))),
      questions: await db.select().from(cardQuestions)
        .where(and(eq(cardQuestions.userId, userId), eq(cardQuestions.cardId, cardId))),
      wrong: await db.select().from(wrongBook).where(and(eq(wrongBook.userId, userId), eq(wrongBook.cardId, cardId))),
      attempts: await db.select().from(quizAttempts)
        .where(and(eq(quizAttempts.userId, userId), eq(quizAttempts.cardId, cardId))),
      topics: await db.select().from(wikiCardTopics)
        .where(and(eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, cardId))),
      edges: await db.select().from(wikiEdges).where(and(
        eq(wikiEdges.userId, userId),
        or(eq(wikiEdges.fromCardId, cardId), eq(wikiEdges.toCardId, cardId)),
      )),
    }))
  }

  it('requires authentication for all 16 Wiki routes', async () => {
    const endpoints: Array<[Method, string]> = [
      ['GET', '/cards'], ['POST', '/cards'], ['POST', '/cards/merge-preview'], ['POST', '/cards/merge'],
      ['GET', '/cards/id'], ['PATCH', '/cards/id'], ['DELETE', '/cards/id'], ['GET', '/cards/id/versions'],
      ['POST', '/cards/id/rollback'], ['GET', '/cards/id/delete-impact'], ['PUT', '/cards/id/topics'],
      ['GET', '/topics'], ['POST', '/topics'], ['PATCH', '/topics/id'], ['DELETE', '/topics/id'], ['GET', '/logs'],
    ]
    for (const [method, route] of endpoints) {
      await expectError(await app.request(`/api/v1/wiki${route}`, { method }), 401, 'UNAUTHORIZED')
    }
  })

  it('creates, lists and edits cards, and preserves all versions after rollback', async () => {
    const owner = await login('versions')
    const topic = await createTopic(owner, { title: '版本主题' })
    const initial = { title: '原始标题', bodyMarkdown: '独立正文关键词' }
    const card = await createCard(owner, { ...initial, topicIds: [topic.id], changeSummary: '初稿' })
    const route = `/cards/${card.id}`
    expect(card).toMatchObject({ ...initial, currentVersionNo: 1, topicIds: [topic.id] })
    const v1 = await readJson(await request(owner, 'GET', `${route}/versions`), 200, VersionsBody)
    expect(v1.versions).toMatchObject([{ ...initial, versionNo: 1, changeSummary: '初稿' }])
    const created = await readJson(await request(owner, 'GET', `/logs?targetId=${card.id}`), 200, LogsBody)
    expect(created.logs).toMatchObject([{ targetId: card.id, action: 'card_created' }])

    for (const term of ['原始标题', '正文关键词']) {
      const query = new URLSearchParams({ topicId: topic.id, q: term })
      const { cards } = await readJson(await request(owner, 'GET', `/cards?${query}`), 200, CardsBody)
      expect(cards).toMatchObject([{ id: card.id, topicIds: [topic.id], questionCount: 0 }])
    }
    const unlisted = await readJson(await request(owner, 'GET', '/cards?q=absent'), 200, CardsBody)
    expect(unlisted.cards).toEqual([])

    const edited = await readJson(await request(owner, 'PATCH', route, { bodyMarkdown: 'v2 正文' }), 200, CardBody)
    expect(edited.card).toMatchObject({ currentVersionNo: 2, bodyMarkdown: 'v2 正文' })
    const notes = await readJson(await request(owner, 'PATCH', route, {
      personalNote: '我的笔记', masteryLevel: 2,
    }), 200, CardBody)
    expect(notes.card).toMatchObject({ currentVersionNo: 2, personalNote: '我的笔记', masteryLevel: 2 })
    const v2 = await readJson(await request(owner, 'GET', `${route}/versions`), 200, VersionsBody)
    expect(v2.versions.map(version => version.versionNo)).toEqual([2, 1])
    const v3 = await readJson(await request(owner, 'PATCH', route, { title: 'v3 标题' }), 200, CardBody)
    expect(v3.card.currentVersionNo).toBe(3)
    await expectError(await request(owner, 'POST', `${route}/rollback`, { targetVersionNo: 99 }), 404, 'NOT_FOUND')

    const rolled = await readJson(await request(owner, 'POST', `${route}/rollback`, { targetVersionNo: 1 }), 200, CardBody)
    expect(rolled.card).toMatchObject({ ...initial, currentVersionNo: 4, personalNote: '我的笔记' })
    const detail = await readJson(await request(owner, 'GET', route), 200, CardBody)
    expect(detail.card).toEqual(rolled.card)
    const history = await readJson(await request(owner, 'GET', `${route}/versions`), 200, VersionsBody)
    expect(history.versions.map(version => version.versionNo)).toEqual([4, 3, 2, 1])
    expect(history.versions[0]).toMatchObject({ ...initial, changeSummary: '回退自 v1' })
    for (const version of history.versions) {
      const { userId } = owner.tenant
      const text = await storage.getText(userId, buildVersionHistoryFilePath(userId, card.id, version.versionNo))
      expect(parseCardMarkdown(text)).toMatchObject({ version: version.versionNo, bodyMarkdown: version.bodyMarkdown })
    }
    const { logs } = await readJson(await request(owner, 'GET', `/logs?targetId=${card.id}`), 200, LogsBody)
    expect(logs.filter(log => log.action === 'card_updated')).toHaveLength(3)
    const limited = await readJson(await request(owner, 'GET', `/logs?targetId=${card.id}&limit=1`), 200, LogsBody)
    expect(limited.logs).toMatchObject([{ action: 'card_rolled_back' }])
  })

  it('keeps card YAML and the topic directory in sync when kind or membership changes', async () => {
    const owner = await login('file-topics')
    const { userId } = owner.tenant
    const topic = await createTopic(owner, { title: '运行工具', guideMarkdown: '按用途组织工具。' })
    const topicKey = buildTopicFilePath(userId, topic.title, topic.id)
    const refs = [{ title: '内部资料' }]
    const entity = await createCard(owner, { cardKind: 'entity', title: '软件', bodyMarkdown: '用途描述', sourceRefs: refs, topicIds: [topic.id] })
    const concept = await createCard(owner, { cardKind: 'concept', title: '运行原理', bodyMarkdown: '概念说明', topicIds: [topic.id] })
    const playbook = await createCard(owner, { cardKind: 'playbook', title: '安装步骤', bodyMarkdown: '详细步骤', topicIds: [topic.id] })
    const directory = await storage.getText(userId, topicKey)
    expect(directory).toContain('按用途组织工具。')
    expect(directory).toMatch(/### 实体卡[\s\S]*### 概念卡[\s\S]*### 操作卡/u)
    for (const card of [entity, concept, playbook]) {
      const fileKey = buildCardFilePath(userId, card.cardKind, card.title, card.id)
      const [indexCard] = (await readCardState(owner.tenant, card.id)).cards
      expect(indexCard?.filePath).toBe(fileKey)
      expect(parseCardMarkdown(await storage.getText(userId, fileKey))).toMatchObject({
        kind: card.cardKind, bodyMarkdown: card.bodyMarkdown, sources: card.sourceRefs, topics: [`${topic.id} (${topic.title})`],
      })
      expect(directory).toContain(`[${card.title}](wiki://${card.id})`)
    }
    const oldKey = buildCardFilePath(userId, concept.cardKind, concept.title, concept.id)
    const { card: moved } = await readJson(await request(owner, 'PATCH', `/cards/${concept.id}`, {
      cardKind: 'playbook',
    }), 200, CardBody)
    expect(moved.cardKind).toBe('playbook')
    const movedKey = buildCardFilePath(userId, moved.cardKind, moved.title, moved.id)
    await expect(storage.getText(userId, oldKey)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(parseCardMarkdown(await storage.getText(userId, movedKey)).kind).toBe('playbook')
    expect((await readCardState(owner.tenant, moved.id)).cards[0]?.filePath).toBe(movedKey)
    expect(await storage.getText(userId, topicKey)).not.toContain('### 概念卡')

    await readJson(await request(owner, 'PUT', `/cards/${moved.id}/topics`, { topicIds: [] }), 200, CardBody)
    expect(parseCardMarkdown(await storage.getText(userId, movedKey)).topics).toEqual([])
    expect(await storage.getText(userId, topicKey)).not.toContain(`wiki://${moved.id}`)
    const links = await withTenant(dbHandle, owner.tenant, db => db.$count(wikiCardTopics, and(
      eq(wikiCardTopics.userId, userId), eq(wikiCardTopics.cardId, moved.id),
    )))
    expect(links).toBe(0)
    const [indexedTopic] = await withTenant(dbHandle, owner.tenant, db => db.select({ filePath: wikiTopics.filePath })
      .from(wikiTopics).where(and(eq(wikiTopics.userId, userId), eq(wikiTopics.id, topic.id))))
    expect(indexedTopic?.filePath).toBe(topicKey)
    expect((await request(owner, 'DELETE', `/cards/${moved.id}`)).status).toBe(204)
    await expect(storage.getText(userId, movedKey)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(fs.readdir(path.join(tempStorageDir, `u/${userId}/wiki/.history/${moved.id}`))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('previews delete impact, cascades every association and retains the deletion log', async () => {
    const owner = await login('delete')
    const topic = await createTopic(owner, { title: '删卡预检' })
    const card = await createCard(owner, { title: '随测试删除', bodyMarkdown: '正文', topicIds: [topic.id] })
    const other = await createCard(owner, { title: '保留邻卡', bodyMarkdown: '正文' })
    await seedRelations(owner.tenant, card.id, 2, other.id)
    const route = `/cards/${card.id}`
    const impact = await readJson(await request(owner, 'GET', `${route}/delete-impact`), 200, DeleteCardImpactSchema)
    expect(impact).toEqual({ questionCount: 2, wrongBookCount: 1, attemptCount: 1, topicCount: 1, edgeCount: 1 })
    const before = await readJson(await request(owner, 'GET', route), 200, CardBody)
    expect(before.card).toMatchObject({ questionCount: 2, wrongBookCount: 1 })

    const response = await request(owner, 'DELETE', route)
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    await expectError(await request(owner, 'GET', route), 404, 'NOT_FOUND')
    expect(await readCardState(owner.tenant, card.id)).toEqual({
      cards: [], versions: [], questions: [], wrong: [], attempts: [], topics: [], edges: [],
    })
    const { logs } = await readJson(await request(owner, 'GET', `/logs?targetId=${card.id}`), 200, LogsBody)
    expect(logs.find(log => log.action === 'card_deleted')?.summary).toContain(card.title)
  })

  it('previews a merge without writes and migrates questions, attempts, topics and edges only on confirmation', async () => {
    const owner = await login('merge')
    const first = await createTopic(owner, { title: '共同主题' })
    const second = await createTopic(owner, { title: '旧卡主题' })
    const sharedRef = { title: '共同出处', url: 'https://example.test/shared' }
    const extraRef = { title: '旧卡出处', url: 'https://example.test/old' }
    const target = await createCard(owner, {
      title: '目标卡', bodyMarkdown: '目标正文', topicIds: [first.id], sourceRefs: [sharedRef],
    })
    const source = await createCard(owner, {
      title: '旧卡', bodyMarkdown: '旧卡正文', topicIds: [first.id, second.id], sourceRefs: [sharedRef, extraRef],
    })
    const other = await createCard(owner, { title: '邻接卡', bodyMarkdown: '邻接正文' })
    const targetQuestionIds = await seedRelations(owner.tenant, target.id, 1)
    const sourceQuestionIds = await seedRelations(owner.tenant, source.id, 2, other.id)
    const existingEdgeId = mintWikiEdgeId()
    await withTenant(dbHandle, owner.tenant, async (db) => {
      await db.insert(wikiEdges).values([
        {
          id: mintWikiEdgeId(), userId: owner.tenant.userId, fromCardId: target.id, toCardId: source.id,
          relationType: 'supplement', reason: 'This edge becomes a self-link',
        },
        {
          id: mintWikiEdgeId(), userId: owner.tenant.userId, fromCardId: source.id, toCardId: target.id,
          relationType: 'supplement', reason: 'This reverse edge also becomes a self-link',
        },
        {
          id: existingEdgeId, userId: owner.tenant.userId, fromCardId: other.id, toCardId: target.id,
          relationType: 'supplement', reason: 'Existing target edge',
        },
        {
          id: mintWikiEdgeId(), userId: owner.tenant.userId, fromCardId: other.id, toCardId: source.id,
          relationType: 'supplement', reason: 'This edge duplicates the existing target edge after migration',
        },
      ])
    })
    const selection = { targetCardId: target.id, sourceCardId: source.id }
    const sourceBefore = await readCardState(owner.tenant, source.id)
    const targetBefore = await readCardState(owner.tenant, target.id)
    const logsBefore = await readJson(await request(owner, 'GET', '/logs'), 200, LogsBody)

    const previewResponse = await request(owner, 'POST', '/cards/merge-preview', {
      ...selection, mergeInstruction: '合并并保留两段信息',
    })
    const revision = WikiMergePreviewRevisionSchema.parse(previewResponse.headers.get(WikiMergePreviewHeader))
    const preview = await readJson(previewResponse, 200, MergePreviewResultSchema)
    expect(preview).toMatchObject({
      draft: { cardKind: draft.kind, title: draft.title, summary: draft.summary, sourceRefs: [sharedRef, extraRef] }, isFaux: false,
      impact: { questionCount: 2, wrongBookCount: 1, attemptCount: 1, topicCount: 2, edgeCount: 4 },
    })
    expect(preview.draft.bodyMarkdown).toContain('## 概念定义')
    expect(preview.draft.bodyMarkdown).toContain('## 适用边界与常见误区')
    expect(preview.draft.bodyMarkdown).toContain('失效链接')
    expect(preview.draft.bodyMarkdown).not.toContain('wiki://crd_fake')
    runSubLoop.mockResolvedValueOnce({ ...modelResult, text: JSON.stringify({ ...draft, boundariesAndPitfalls: '' }) })
    await expectError(await request(owner, 'POST', '/cards/merge-preview', selection), 400, 'VALIDATION_FAILED')
    for (const isFaux of [true, false]) {
      runSubLoop.mockResolvedValueOnce({ ...modelResult, text: 'invalid JSON', isFaux })
      const fallback = await readJson(await request(owner, 'POST', '/cards/merge-preview', selection), 200, MergePreviewResultSchema)
      expect(fallback).toMatchObject({ isFaux, draft: { sourceRefs: [sharedRef, extraRef] }, impact: preview.impact })
      expect(fallback.draft.bodyMarkdown).toContain(target.bodyMarkdown)
      expect(fallback.draft.bodyMarkdown).toContain(source.bodyMarkdown)
    }
    await expectError(await request(owner, 'POST', '/cards/merge', { ...selection, mergedTitle: '标题' }), 400, 'VALIDATION_FAILED')
    await expectError(await request(owner, 'POST', '/cards/merge', { ...selection, mergedBodyMarkdown: '正文' }), 400, 'VALIDATION_FAILED')
    expect(await readCardState(owner.tenant, source.id)).toEqual(sourceBefore)
    expect(await readCardState(owner.tenant, target.id)).toEqual(targetBefore)
    expect(await readJson(await request(owner, 'GET', '/logs'), 200, LogsBody)).toEqual(logsBefore)

    const confirmed = { ...selection, mergedTitle: preview.draft.title, mergedBodyMarkdown: preview.draft.bodyMarkdown }
    const merged = await readJson(await request(owner, 'POST', '/cards/merge', confirmed, revision), 200, MergeWikiCardsResultSchema)
    expect(merged).toMatchObject({
      deletedSourceCardId: source.id,
      card: { id: target.id, title: confirmed.mergedTitle, bodyMarkdown: confirmed.mergedBodyMarkdown,
        currentVersionNo: 2, questionCount: 3, wrongBookCount: 1 },
      migrated: { questionCount: 2, wrongBookCount: 1, attemptCount: 1, topicCount: 1, edgeCount: 1 },
    })
    expect(new Set(merged.card.topicIds)).toEqual(new Set([first.id, second.id]))
    await expectError(await request(owner, 'GET', `/cards/${source.id}`), 404, 'NOT_FOUND')
    const { userId } = owner.tenant
    const mergedKey = buildCardFilePath(userId, merged.card.cardKind, merged.card.title, merged.card.id)
    expect(parseCardMarkdown(await storage.getText(userId, mergedKey)).bodyMarkdown).toEqual(preview.draft.bodyMarkdown)
    await expect(storage.getText(userId, buildCardFilePath(userId, source.cardKind, source.title, source.id))).rejects
      .toMatchObject({ code: 'NOT_FOUND' })
    await expect(storage.getText(userId, buildVersionHistoryFilePath(userId, source.id, 1))).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const after = await readCardState(owner.tenant, target.id)
    expect(after.versions.map(version => version.versionNo).sort()).toEqual([1, 2])
    expect(new Set(after.questions.map(question => question.id)))
      .toEqual(new Set([...targetQuestionIds, ...sourceQuestionIds]))
    expect(after.wrong).toMatchObject([{ id: sourceBefore.wrong[0]?.id, cardId: target.id }])
    expect(after.attempts).toMatchObject([{ id: sourceBefore.attempts[0]?.id, cardId: target.id }])
    expect(after.edges).toHaveLength(2)
    expect(after.edges.find(edge => edge.fromCardId === target.id)).toMatchObject({ toCardId: other.id })
    expect(after.edges.find(edge => edge.fromCardId === other.id)).toMatchObject({ id: existingEdgeId, toCardId: target.id })
    const { logs } = await readJson(await request(owner, 'GET', `/logs?targetId=${target.id}`), 200, LogsBody)
    expect(logs).toContainEqual(expect.objectContaining({ action: 'card_merged' }))
  })

  it('rejects stale merge previews without discarding a concurrent card edit', async () => {
    const owner = await login('merge-preview-revision')
    const target = await createCard(owner, { title: '目标卡', bodyMarkdown: '目标正文' })
    const source = await createCard(owner, { title: '来源卡', bodyMarkdown: '来源原文' })
    const selection = { targetCardId: target.id, sourceCardId: source.id }
    const confirmed = { ...selection, mergedTitle: '确认标题', mergedBodyMarkdown: '确认正文' }
    async function previewRevision() {
      const response = await request(owner, 'POST', '/cards/merge-preview', selection)
      expect(response.headers.get('Access-Control-Expose-Headers')).toContain(WikiMergePreviewHeader)
      await readJson(response, 200, MergePreviewResultSchema)
      return WikiMergePreviewRevisionSchema.parse(response.headers.get(WikiMergePreviewHeader))
    }

    const initial = await previewRevision()
    await readJson(await request(owner, 'PATCH', `/cards/${source.id}`, { bodyMarkdown: '他处重新保存的新正文' }), 200, CardBody)
    await expectError(await request(owner, 'POST', '/cards/merge', confirmed), 400, 'VALIDATION_FAILED')
    await expectError(await request(owner, 'POST', '/cards/merge', confirmed, initial), 409, 'CONFLICT')

    const next = await previewRevision()
    await readJson(await request(owner, 'PATCH', `/cards/${target.id}`, { personalNote: '他处重新保存的备注' }), 200, CardBody)
    await expectError(await request(owner, 'POST', '/cards/merge', confirmed, next), 409, 'CONFLICT')
    const { card: keptSource } = await readJson(await request(owner, 'GET', `/cards/${source.id}`), 200, CardBody)
    const { card: keptTarget } = await readJson(await request(owner, 'GET', `/cards/${target.id}`), 200, CardBody)
    expect(keptSource).toMatchObject({ bodyMarkdown: '他处重新保存的新正文', currentVersionNo: 2 })
    expect(keptTarget).toMatchObject({ personalNote: '他处重新保存的备注', currentVersionNo: 1 })

    const current = await previewRevision()
    const merged = await readJson(await request(owner, 'POST', '/cards/merge', confirmed, current), 200, MergeWikiCardsResultSchema)
    expect(merged.deletedSourceCardId).toBe(source.id)
  })

  it('updates topic trees and card assignments, and deletes a topic without deleting its cards', async () => {
    const owner = await login('topics')
    const parent = await createTopic(owner, { title: '父主题' })
    const child = await createTopic(owner, { title: '子主题', parentTopicId: parent.id })
    const card = await createCard(owner, { title: '主题卡', bodyMarkdown: '正文' })
    const { card: assigned } = await readJson(await request(owner, 'PUT', `/cards/${card.id}/topics`, {
      topicIds: [parent.id, child.id],
    }), 200, CardBody)
    expect(new Set(assigned.topicIds)).toEqual(new Set([parent.id, child.id]))
    expect(assigned.currentVersionNo).toBe(1)
    const parents = await readJson(await request(owner, 'GET', '/topics'), 200, TopicsBody)
    expect(parents.topics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: parent.id, parentTopicId: null, cardCount: 1 }),
      expect.objectContaining({ id: child.id, parentTopicId: parent.id, cardCount: 1 }),
    ]))
    const edit = await readJson(await request(owner, 'PATCH', `/topics/${child.id}`, {
      title: '子主题新标题', guideMarkdown: '阅读指引',
    }), 200, TopicBody)
    expect(edit.topic).toMatchObject({ id: child.id, title: '子主题新标题', guideMarkdown: '阅读指引' })
    for (const parentTopicId of [parent.id, child.id]) {
      await expectError(await request(owner, 'PATCH', `/topics/${parent.id}`, { parentTopicId }), 409, 'CONFLICT')
    }

    const deleted = await request(owner, 'DELETE', `/topics/${parent.id}`)
    expect(deleted.status).toBe(204)
    const remaining = await readJson(await request(owner, 'GET', '/topics'), 200, TopicsBody)
    expect(remaining.topics).toMatchObject([{ id: child.id, parentTopicId: null, cardCount: 1 }])
    const detail = await readJson(await request(owner, 'GET', `/cards/${card.id}`), 200, CardBody)
    expect(detail.card).toMatchObject({ id: card.id, topicIds: [child.id], bodyMarkdown: card.bodyMarkdown })
    const cleared = await readJson(await request(owner, 'PUT', `/cards/${card.id}/topics`, { topicIds: [] }), 200, CardBody)
    expect(cleared.card.topicIds).toEqual([])
    const history = await readJson(await request(owner, 'GET', `/logs?targetId=${parent.id}`), 200, LogsBody)
    expect(history.logs).toContainEqual(expect.objectContaining({ action: 'topic_deleted' }))
  })

  it('queues quiz jobs only when allowed and responds before a worker runs', async () => {
    const owner = await login('queue')
    const listQuizJobs = async () => (await deps.jobs.listByTenant(owner.tenant))
      .filter(job => job.jobType === 'card_auto_quiz' || job.jobType === 'card_diff_quiz')
    const wikiWithoutHandlers = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
    const card = await wikiWithoutHandlers.createCard(owner.tenant, { title: '无出题处理器', bodyMarkdown: '正文' })
    expect(await listQuizJobs()).toEqual([])
    expect(deps.jobs.hasHandler('card_auto_quiz')).toBe(true)
    expect(deps.jobs.hasHandler('card_diff_quiz')).toBe(true)
    let releaseEnqueue: () => void = () => undefined
    const enqueuePaused = new Promise<void>((resolve) => {
      releaseEnqueue = resolve
    })
    const enqueueJob = deps.jobs.enqueue.bind(deps.jobs)
    const enqueue = vi.spyOn(deps.jobs, 'enqueue').mockImplementation(async (tenant, input) => {
      if (input.jobType === 'card_auto_quiz') await enqueuePaused
      return enqueueJob(tenant, input)
    })
    try {
      const saved = vi.fn()
      const saving = createCard(owner, { title: '允许出题', bodyMarkdown: '正文' })
      void saving.then(saved, saved)
      await expect.poll(() => saved.mock.calls.length, { timeout: 2_000 }).toBe(1)
      const queued = await saving
      await expect.poll(() => enqueue.mock.calls.some(([, input]) => input.jobType === 'card_auto_quiz')).toBe(true)
      expect(await listQuizJobs()).toEqual([])
      releaseEnqueue()
      const autoJob = { jobType: 'card_auto_quiz', status: 'queued', payload: { cardId: queued.id } }
      await expect.poll(listQuizJobs).toMatchObject([autoJob])
      await readJson(await request(owner, 'PATCH', `/cards/${card.id}`, { bodyMarkdown: '改卡正文' }), 200, CardBody)
      await readJson(await request(owner, 'PATCH', `/cards/${card.id}`, { personalNote: '只改笔记' }), 200, CardBody)
      await withTenant(dbHandle, owner.tenant, async (db) => {
        await db.update(userMemories).set({ autoQuizOnSave: false }).where(eq(userMemories.userId, owner.tenant.userId))
      })
      await createCard(owner, { title: '关闭自动出题', bodyMarkdown: '正文' })
      await expect.poll(listQuizJobs).toMatchObject([
        autoJob,
        { jobType: 'card_diff_quiz', status: 'queued', payload: { cardId: card.id, fromVersionNo: 1, toVersionNo: 2 } },
      ])
    } finally {
      releaseEnqueue()
      enqueue.mockRestore()
    }
  })

  it('validates JSON syntax, payloads, path IDs and query parameters at the HTTP boundary', async () => {
    const owner = await login('validation')
    for (const body of ['{', '']) {
      const malformed = await app.request('/api/v1/wiki/cards', {
        method: 'POST', headers: { authorization: `Bearer ${owner.token}`, 'content-type': 'application/json' }, body,
      })
      await expectError(malformed, 400, 'VALIDATION_FAILED')
    }
    const id = mintCardId()
    const invalid: Array<[Method, string, object?]> = [
      ['POST', '/cards', { title: '标题', bodyMarkdown: '   ' }],
      ['POST', '/cards', { title: '标题\0', bodyMarkdown: '正文' }],
      ['PATCH', `/cards/${id}`, { personalNote: '备注\0' }],
      ['PATCH', `/cards/${id}`, { masteryLevel: -1 }],
      ['POST', `/cards/${id}/rollback`, { targetVersionNo: 0 }],
      ['PUT', `/cards/${id}/topics`, { topicIds: [' '] }],
      ['POST', '/cards/merge-preview', { targetCardId: id, sourceCardId: id }],
      ['POST', '/cards/merge', { targetCardId: id, sourceCardId: id, mergedTitle: '标题', mergedBodyMarkdown: '正文' }],
      ['POST', '/topics', { title: ' ' }],
      ['PATCH', `/topics/${mintTopicId()}`, { parentTopicId: 1 }],
      ['GET', '/cards/%20'],
      ['DELETE', '/topics/%20'],
      ['GET', '/cards?topicId=%20'],
      ['GET', '/logs?limit=201'],
      ['GET', '/logs?limit=1.5'],
      ['GET', '/logs?targetId=%20'],
    ]
    for (const [method, route, input] of invalid) {
      await expectError(await request(owner, method, route, input), 400, 'VALIDATION_FAILED')
    }
  })

  it('keeps unexpected internal error details out of the HTTP response', async () => {
    const owner = await login('internal-error')
    const target = await createCard(owner, { title: '目标卡', bodyMarkdown: '正文' })
    const source = await createCard(owner, { title: '来源卡', bodyMarkdown: '正文' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    runSubLoop.mockRejectedValueOnce(new Error('raw diagnostic with private query parameters'))
    try {
      const response = await request(owner, 'POST', '/cards/merge-preview', {
        targetCardId: target.id, sourceCardId: source.id,
      })
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({
        error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error', retryable: false },
      })
      expect(log).toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })

  it('isolates every Wiki resource between two logged-in tenants', async () => {
    const owner = await login('isolation-owner')
    const other = await login('isolation-other')
    const topic = await createTopic(owner, { title: '甲的主题' })
    const privateCard = await createCard(owner, { title: '甲的知识卡', bodyMarkdown: '甲的正文', topicIds: [topic.id] })
    const ownCard = await createCard(other, { title: '乙的知识卡', bodyMarkdown: '乙的正文' })
    const ownTopic = await createTopic(other, { title: '乙的主题' })
    const privateRoute = `/cards/${privateCard.id}`
    const ownRoute = `/cards/${ownCard.id}`
    const topicRoute = `/topics/${topic.id}`
    const cardInput = { title: '跨租户测试', bodyMarkdown: '正文' }
    const mergeCalls = runSubLoop.mock.calls.length

    const forbidden: Array<[Method, string, object?]> = [
      ['GET', privateRoute], ['GET', `${privateRoute}/versions`], ['GET', `${privateRoute}/delete-impact`],
      ['PATCH', privateRoute, { title: '越权更新' }], ['DELETE', privateRoute],
      ['POST', `${privateRoute}/rollback`, { targetVersionNo: 1 }],
      ['PUT', `${privateRoute}/topics`, { topicIds: [ownTopic.id] }],
      ['PUT', `${ownRoute}/topics`, { topicIds: [topic.id] }],
      ['POST', '/cards', { ...cardInput, topicIds: [ownTopic.id, topic.id] }],
      ['PATCH', ownRoute, { ...cardInput, topicIds: [ownTopic.id, topic.id] }],
      ['POST', '/topics', { title: '越权子主题', parentTopicId: topic.id }],
      ['PATCH', `/topics/${ownTopic.id}`, { parentTopicId: topic.id }],
      ['PATCH', topicRoute, { title: '越权改主题' }], ['DELETE', topicRoute],
    ]
    for (const [targetCardId, sourceCardId] of [[ownCard.id, privateCard.id], [privateCard.id, ownCard.id]]) {
      forbidden.push(['POST', '/cards/merge-preview', { targetCardId, sourceCardId }])
      forbidden.push(['POST', '/cards/merge', {
        targetCardId, sourceCardId, mergedTitle: '越权合卡', mergedBodyMarkdown: '正文',
      }])
    }
    for (const [method, route, input] of forbidden) {
      const revision = route === '/cards/merge' ? '0'.repeat(64) : undefined
      await expectError(await request(other, method, route, input, revision), 404, 'NOT_FOUND')
    }
    expect(runSubLoop).toHaveBeenCalledTimes(mergeCalls)

    const spoofed = await readJson(await request(other, 'POST', '/cards', {
      ...cardInput, userId: owner.tenant.userId,
    }), 201, CardBody)
    await expectError(await request(owner, 'GET', `/cards/${spoofed.card.id}`), 404, 'NOT_FOUND')
    const cards = await readJson(await request(other, 'GET', '/cards'), 200, CardsBody)
    expect(new Set(cards.cards.map(card => card.id))).toEqual(new Set([ownCard.id, spoofed.card.id]))
    const filtered = await readJson(await request(other, 'GET', `/cards?topicId=${topic.id}`), 200, CardsBody)
    expect(filtered.cards).toEqual([])
    const topics = await readJson(await request(other, 'GET', '/topics'), 200, TopicsBody)
    expect(topics.topics).toMatchObject([{ id: ownTopic.id, parentTopicId: null }])
    const logs = await readJson(await request(other, 'GET', '/logs'), 200, LogsBody)
    expect(new Set(logs.logs.map(log => log.targetId))).toEqual(new Set([ownCard.id, ownTopic.id, spoofed.card.id]))
    const filteredLogs = await readJson(await request(other, 'GET', `/logs?targetId=${privateCard.id}`), 200, LogsBody)
    expect(filteredLogs.logs).toEqual([])
    expect((await readJson(await request(owner, 'GET', privateRoute), 200, CardBody)).card).toEqual(privateCard)
    expect((await readJson(await request(other, 'GET', ownRoute), 200, CardBody)).card).toEqual(ownCard)
  })
})
