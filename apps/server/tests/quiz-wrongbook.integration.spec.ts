import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { asBrand, mintQuestionId, type CardId, type QuestionId, type UserId, type WrongBookId } from '@zhizhi/brand'
import {
  CardLearningStateSchema,
  DrawnQuestionSchema,
  QuizAttemptSchema,
  QuizSettingsSchema,
  SseEventSchema,
  SubmitQuizAttemptResultSchema,
  WikiCardDetailSchema,
  WrongBookEntrySchema,
  WrongBookItemSchema,
  type McqQuestionPayload,
  type QuizDimension,
  type SseEvent,
  type TenantContext,
} from '@zhizhi/contracts'
import { cardQuestions, createDatabase, quizAttempts, wikiCards, wikiCardVersions, withTenant, wrongBook, type DatabaseHandle } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'

const registration = z.object({ user: z.object({ userId: z.string() }), accessToken: z.string() })
const cardResponse = z.object({ card: WikiCardDetailSchema })
const hiddenQuestion = DrawnQuestionSchema.strict()
const questionList = z.object({ questions: hiddenQuestion.array() })
const oneQuestion = z.object({ question: hiddenQuestion })
const history = z.object({ attempts: QuizAttemptSchema.array() })
const wrongList = z.object({ entries: WrongBookItemSchema.extend({ question: hiddenQuestion }).array() })
const learningStates = z.object({ states: CardLearningStateSchema.array() })
const quizCanvasPayload = hiddenQuestion.extend({ questionId: z.string(), kind: z.literal('mcq') })
const switches = { skillGenCard: false, quizTools: { mcq: true, tf: false, blank: false, qa: false } }
const answerOptions: McqQuestionPayload['options'] = [
  { key: 'A', text: '先核查条件' }, { key: 'B', text: '直接执行' }, { key: 'C', text: '保留回退点' },
]

function modelQuestion(coverageSummary: string, dimension: QuizDimension = 'understanding', multiple = false) {
  const correctKeys: McqQuestionPayload['correctKeys'] = multiple ? ['A', 'C'] : ['A']
  return {
    coverageSummary, dimension, multiple, stem: '怎样应用' + coverageSummary + '？',
    options: answerOptions, correctKeys, explanation: '根据约束核查前提，再执行。',
  }
}

const runSubLoop = vi.fn<typeof runPiSubLoopTask>()
const externalFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('Integration test attempted a network request'))

function modelReturns(...questions: ReturnType<typeof modelQuestion>[]) {
  runSubLoop.mockResolvedValueOnce({
    text: JSON.stringify({ questions }), isFaux: false, provider: 'test', modelId: 'quiz-test', tokensUsed: 0,
  })
}

async function json<T>(response: Response, status: number, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(status)
  return schema.parse(body)
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('Expected a persisted test record')
  return value
}

describe('knowledge-card quiz and wrong-book HTTP integration', () => {
  let directory: string
  let database: DatabaseHandle
  let storage: LocalFsStorageProvider
  let deps: ReturnType<typeof createDefaultDependencies>
  let app: ReturnType<typeof createServerApp>

  beforeAll(async () => {
    vi.stubGlobal('fetch', externalFetch)
    directory = await mkdtemp(join(tmpdir(), 'zhizhi-quiz-http-'))
    storage = new LocalFsStorageProvider(directory)
    database = await createDatabase({ databaseUrl: 'memory://' })
    await database.bootstrap()
    deps = createDefaultDependencies(database, storage, 'quiz-integration-local-secret-32-bytes', {}, {}, { runSubLoop })
    app = createServerApp(deps)
  }, 30_000)

  beforeEach(() => {
    runSubLoop.mockReset().mockRejectedValue(new Error('Unexpected quiz model invocation'))
  })

  afterAll(async () => {
    try {
      await database?.close()
      expect(externalFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  })

  async function account(name: string) {
    const signedUp = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: name + '@quiz.test', displayName: name, password: 'quiz-test-password' }),
    })
    const { user, accessToken } = await json(signedUp, 201, registration)
    const tenant: TenantContext = { userId: asBrand<UserId>(user.userId), role: 'user' }

    function request(method: string, path: string, body?: object) {
      return app.request('/api/v1' + path, {
        method,
        headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    }

    return {
      tenant,
      request,
      async createCard(title = '发布操作', bodyMarkdown = '准备发布材料。') {
        return (await json(await request('POST', '/wiki/cards', { title, bodyMarkdown }), 201, cardResponse)).card
      },
      async editCard(cardId: CardId, bodyMarkdown: string) {
        return (await json(await request('PATCH', '/wiki/cards/' + cardId, { bodyMarkdown }), 200, cardResponse)).card
      },
      async listQuestions(cardId: CardId) {
        const route = '/quiz/cards/' + cardId + '/questions'
        return (await json(await request('GET', route), 200, questionList)).questions
      },
      async answer(questionId: QuestionId, selectedKeys: McqQuestionPayload['correctKeys']) {
        const response = await request('POST', '/quiz/attempts', { questionId, selectedKeys })
        return json(response, 201, SubmitQuizAttemptResultSchema)
      },
      async variant(id: WrongBookId) {
        return (await json(await request('POST', '/wrong-book/' + id + '/variant'), 201, oneQuestion)).question
      },
    }
  }

  async function runScheduled(tenant: TenantContext, jobType: 'card_auto_quiz' | 'card_diff_quiz', cardId: CardId) {
    const find = async () => (await deps.jobs.listByTenant(tenant))
      .find(job => job.status === 'queued' && job.jobType === jobType && job.payload['cardId'] === cardId)
    await expect.poll(find, { timeout: 3_000 }).toBeDefined()
    return deps.jobs.runNextForTenant(tenant, required(await find()).id)
  }

  async function seedQuestions(tenant: TenantContext, cardId: CardId, topics: string[], multiSelectTopic?: string) {
    const rows = topics.map((topic, index) => {
      const { dimension, coverageSummary, ...payload } = modelQuestion(topic, 'understanding', topic === multiSelectTopic)
      return {
        id: mintQuestionId(), userId: tenant.userId, cardId, cardVersionNo: 1, createdAt: new Date(index * 1000),
        toolType: 'mcq', dimension, coverageSummary, questionJson: { kind: 'mcq', ...payload },
      }
    })
    await withTenant(database, tenant, async (db) => {
      await db.insert(cardQuestions).values(rows)
    })
    return rows
  }

  async function cardSnapshot(tenant: TenantContext, cardId: CardId) {
    const { card, versions } = await withTenant(database, tenant, async (db) => {
      const [cardRow] = await db.select().from(wikiCards)
        .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, cardId)))
      const versionRows = await db.select().from(wikiCardVersions)
        .where(and(eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, cardId)))
      return { card: required(cardRow), versions: versionRows }
    })
    const text = await Promise.all([card, ...versions].map(row => storage.getText(tenant.userId, row.filePath)))
    return { card, versions, text }
  }

  it('AC-01 saves both auto-quiz dimensions from a new card and ignores a duplicate job', async () => {
    const owner = await account('auto')
    const card = await owner.createCard()
    modelReturns(modelQuestion('发布前核查'), modelQuestion('回退演练', 'scenario_prediction'))
    const job = await runScheduled(owner.tenant, 'card_auto_quiz', card.id)
    expect(job).toMatchObject({ status: 'succeeded', result: { generated: 2 } })
    expect(runSubLoop.mock.calls[0]?.[0].userPrompt).toContain(card.bodyMarkdown)
    const repeat = await deps.jobs.enqueue(owner.tenant, {
      jobType: 'card_auto_quiz', payload: { cardId: card.id, versionNo: 1 },
    })
    expect(await deps.jobs.runNextForTenant(owner.tenant, repeat)).toMatchObject({
      status: 'succeeded', result: { generated: 0, skippedReason: 'already_covered' },
    })
    expect(runSubLoop).toHaveBeenCalledOnce()
    expect(await owner.listQuestions(card.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'understanding', coverageSummary: '发布前核查', cardVersionNo: 1 }),
      expect.objectContaining({ dimension: 'scenario_prediction', coverageSummary: '回退演练', cardVersionNo: 1 }),
    ]))
    expect(await owner.listQuestions(card.id)).toHaveLength(2)
  })

  it('AC-02 checks the automatic quiz setting on card creation, queued work and reenable', async () => {
    const owner = await account('settings')
    expect(await json(await owner.request('GET', '/quiz/settings'), 200, QuizSettingsSchema)).toEqual({ autoQuizOnSave: true })
    const queuedBeforeDisable = await owner.createCard('提前入队')
    const changeSetting = async (autoQuizOnSave: boolean) =>
      json(await owner.request('PATCH', '/quiz/settings', { autoQuizOnSave }), 200, QuizSettingsSchema)
    expect(await changeSetting(false)).toEqual({ autoQuizOnSave: false })
    const createdWhileDisabled = await owner.createCard('暂停出题期间建卡')
    const revised = await owner.editCard(createdWhileDisabled.id, '加入发布人检查。')
    expect(revised.currentVersionNo).toBe(2)
    expect(await runScheduled(owner.tenant, 'card_auto_quiz', queuedBeforeDisable.id)).toMatchObject({
      status: 'succeeded', result: { skippedReason: 'auto_quiz_disabled', generated: 0 },
    })
    expect(await runScheduled(owner.tenant, 'card_diff_quiz', revised.id)).toMatchObject({
      status: 'succeeded', result: { skippedReason: 'auto_quiz_disabled', generated: 0 },
    })
    expect((await deps.jobs.listByTenant(owner.tenant)).some(job =>
      job.jobType === 'card_auto_quiz' && job.payload['cardId'] === createdWhileDisabled.id)).toBe(false)
    expect(await owner.listQuestions(queuedBeforeDisable.id)).toEqual([])
    expect(await owner.listQuestions(revised.id)).toEqual([])
    expect(runSubLoop).not.toHaveBeenCalled()
    expect(await changeSetting(true)).toEqual({ autoQuizOnSave: true })
    const enabled = await owner.createCard('恢复后建卡')
    modelReturns(modelQuestion('检查清单'), modelQuestion('发布失败恢复', 'scenario_prediction'))
    expect(await runScheduled(owner.tenant, 'card_auto_quiz', enabled.id)).toMatchObject({
      status: 'succeeded', result: { generated: 2 },
    })
    expect(await owner.listQuestions(enabled.id)).toHaveLength(2)
    expect(runSubLoop).toHaveBeenCalledOnce()
  })

  it('AC-03 filters a formatting-only revision before calling the quiz model', async () => {
    const owner = await account('formatting')
    const card = await owner.createCard('排版演练', '## 发布说明\n\n1. **核查**，再发布。')
    const revised = await owner.editCard(card.id, '> 发布说明:\n\n  - _核查_ ,  再发布!')
    expect(revised.currentVersionNo).toBe(2)
    expect(await runScheduled(owner.tenant, 'card_diff_quiz', card.id)).toMatchObject({
      status: 'succeeded', result: { generated: 0, skippedReason: 'formatting_only' },
    })
    expect(await owner.listQuestions(card.id)).toEqual([])
    expect(runSubLoop).not.toHaveBeenCalled()
  })

  it('AC-04 delegates textual differences, limits auto additions to 15, and permits manual generation past the limit', async () => {
    const owner = await account('diff')
    const card = await owner.createCard('差量演练', '提交发部材料。')
    modelReturns()
    const corrected = await owner.editCard(card.id, '提交发布材料。')
    expect(await runScheduled(owner.tenant, 'card_diff_quiz', card.id)).toMatchObject({
      status: 'succeeded', result: { generated: 0 },
    })
    expect(runSubLoop).toHaveBeenCalledOnce()
    expect(runSubLoop.mock.calls[0]?.[0].userPrompt).toContain(card.bodyMarkdown)
    expect(runSubLoop.mock.calls[0]?.[0].userPrompt).toContain(corrected.bodyMarkdown)
    expect(await owner.listQuestions(card.id)).toEqual([])

    modelReturns(modelQuestion('运行端到端演练'), modelQuestion('核对权限'))
    await owner.editCard(card.id, '提交发布材料，执行端到端演练，并核对权限。')
    expect(await runScheduled(owner.tenant, 'card_diff_quiz', card.id)).toMatchObject({
      status: 'succeeded', result: { generated: 2 },
    })
    expect(await owner.listQuestions(card.id)).toHaveLength(2)
    await seedQuestions(owner.tenant, card.id, Array.from({ length: 12 }, (_, index) => '既有考点 ' + (index + 1)))
    modelReturns(modelQuestion('回滚条件'), modelQuestion('保护部署日志'), modelQuestion('验证告警'))
    await owner.editCard(card.id, '设置回滚条件、保护部署日志并验证告警。')
    expect(await runScheduled(owner.tenant, 'card_diff_quiz', card.id)).toMatchObject({
      status: 'succeeded', result: { generated: 1 },
    })
    const capped = await owner.listQuestions(card.id)
    expect(capped).toHaveLength(15)
    const capPrompt = z.object({ remaining: z.number(), existingCoverage: z.string().array() })
      .parse(JSON.parse(required(runSubLoop.mock.calls[2]?.[0]).userPrompt))
    expect(capPrompt.remaining).toBe(1)
    expect(capPrompt.existingCoverage).toHaveLength(14)
    expect(capPrompt.existingCoverage).toContain('核对权限')

    await owner.editCard(card.id, '增加部署后自动检查。')
    expect(await runScheduled(owner.tenant, 'card_diff_quiz', card.id)).toMatchObject({
      status: 'succeeded', result: { generated: 0, skippedReason: 'auto_cap_reached' },
    })
    expect(runSubLoop).toHaveBeenCalledTimes(3)
    expect(await owner.listQuestions(card.id)).toHaveLength(15)
    modelReturns(modelQuestion('部署完成后的自动检查', 'scenario_prediction'))
    const generated = await owner.request('POST', '/quiz/cards/' + card.id + '/generate', { count: 1, dimension: 'scenario_prediction' })
    const manual = await json(generated, 201, questionList)
    expect(manual.questions).toEqual([expect.objectContaining({ cardVersionNo: 5, coverageSummary: '部署完成后的自动检查' })])
    expect(await owner.listQuestions(card.id)).toHaveLength(16)
    expect(runSubLoop).toHaveBeenCalledTimes(4)
  })

  it('AC-05 draws unseen, active wrong and least-recently-practiced questions without answers', async () => {
    const owner = await account('draw')
    const card = await owner.createCard()
    const seeded = await seedQuestions(owner.tenant, card.id, ['最近做过', '最早做过', '活跃错题', '尚未做过'])
    const recent = required(seeded[0]).id
    const earlier = required(seeded[1]).id
    const active = required(seeded[2]).id
    const unseen = required(seeded[3]).id
    const later = await owner.answer(recent, ['A'])
    const first = await owner.answer(earlier, ['A'])
    await owner.answer(active, ['B'])
    await withTenant(database, owner.tenant, async (db) => {
      await db.update(quizAttempts).set({ createdAt: new Date('2026-12-02T00:00:00Z') })
        .where(and(eq(quizAttempts.userId, owner.tenant.userId), eq(quizAttempts.id, later.attempt.id)))
      await db.update(quizAttempts).set({ createdAt: new Date('2026-12-01T00:00:00Z') })
        .where(and(eq(quizAttempts.userId, owner.tenant.userId), eq(quizAttempts.id, first.attempt.id)))
    })
    const response = await owner.request('GET', '/quiz/cards/' + card.id + '/draw?limit=4')
    const { questions } = await json(response, 200, questionList)
    expect(questions.map(question => question.id)).toEqual([unseen, active, earlier, recent])
    expect(runSubLoop).not.toHaveBeenCalled()
  })

  it('AC-06 grades single and unordered multiple choice exactly and persists all attempts', async () => {
    const owner = await account('grading')
    const card = await owner.createCard()
    const seeded = await seedQuestions(owner.tenant, card.id, ['单选', '多选'], '多选')
    const single = required(seeded[0]).id
    const multiple = required(seeded[1]).id
    const cases: [QuestionId, McqQuestionPayload['correctKeys'], boolean][] = [
      [single, ['A'], true], [single, ['B'], false], [multiple, ['C', 'A'], true],
      [multiple, ['A'], false], [multiple, ['A', 'B', 'C'], false],
    ]
    const attempts = []
    for (const [questionId, selectedKeys, isCorrect] of cases) {
      const result = await owner.answer(questionId, selectedKeys)
      expect(result.isCorrect).toBe(isCorrect)
      expect(result.correctKeys).toEqual(questionId === single ? ['A'] : ['A', 'C'])
      expect(result.explanation).toBe('根据约束核查前提，再执行。')
      expect(result.attempt).toMatchObject({ cardId: card.id, questionId, selectedKeys, isCorrect, cardVersionNo: 1 })
      attempts.push(result.attempt)
    }
    const otherCard = await owner.createCard('另一张知识卡')
    const [otherQuestion] = await seedQuestions(owner.tenant, otherCard.id, ['另一张卡的题'])
    await owner.answer(required(otherQuestion).id, ['A'])
    const filtered = await owner.request('GET', '/quiz/attempts?cardId=' + card.id)
    const rows = (await json(filtered, 200, history)).attempts
    expect(rows.map(row => row.id).sort()).toEqual(attempts.map(row => row.id).sort())
    for (const row of rows) expect(row).toEqual(attempts.find(attempt => attempt.id === row.id))
  })

  it('AC-07 archives after two consecutive correct answers on the original question or across a variant', async () => {
    const owner = await account('streak')
    const card = await owner.createCard()
    const seeded = await seedQuestions(owner.tenant, card.id, ['仅原题', '原题与变式'])
    const first = required(seeded[0]).id
    const second = required(seeded[1]).id
    const original = required((await owner.answer(first, ['B'])).wrongBook)
    expect(original).toMatchObject({ status: 'active', consecutiveCorrectCount: 0 })
    expect((await owner.answer(first, ['A'])).wrongBook).toMatchObject({
      id: original.id, status: 'active', consecutiveCorrectCount: 1, archivedAt: null,
    })
    const archived = required((await owner.answer(first, ['A'])).wrongBook)
    expect(archived).toMatchObject({ id: original.id, status: 'archived', consecutiveCorrectCount: 2 })
    expect(archived.archivedAt).not.toBeNull()

    const secondWrong = required((await owner.answer(second, ['B'])).wrongBook)
    expect((await owner.answer(second, ['A'])).wrongBook).toMatchObject({
      id: secondWrong.id, status: 'active', consecutiveCorrectCount: 1,
    })
    modelReturns(modelQuestion('同一考点的新情境'))
    const variant = await owner.variant(secondWrong.id)
    expect(variant).toMatchObject({ cardId: card.id, isVariant: true, sourceWrongBookId: secondWrong.id })
    const answered = required((await owner.answer(variant.id, ['A'])).wrongBook)
    expect(answered).toMatchObject({ id: secondWrong.id, questionId: second, status: 'archived', consecutiveCorrectCount: 2 })
    expect(answered.archivedAt).not.toBeNull()
    const { entries } = await json(await owner.request('GET', '/wrong-book?status=archived'), 200, wrongList)
    expect(entries.map(entry => entry.id).sort()).toEqual([original.id, secondWrong.id].sort())
  })

  it('AC-08 persists a variant and resets the original wrong-book streak without a duplicate entry', async () => {
    const owner = await account('variants')
    const card = await owner.createCard()
    const [question] = await seedQuestions(owner.tenant, card.id, ['上线核查'])
    const questionId = required(question).id
    const original = required((await owner.answer(questionId, ['B'])).wrongBook)
    expect((await owner.answer(questionId, ['A'])).wrongBook?.consecutiveCorrectCount).toBe(1)
    modelReturns(modelQuestion('上线核查的变式'))
    const variant = await owner.variant(original.id)
    expect(variant).toMatchObject({ sourceWrongBookId: original.id, cardVersionNo: 1 })
    expect(await owner.listQuestions(card.id)).toHaveLength(2)
    const wrong = await owner.answer(variant.id, ['B'])
    expect(wrong.wrongBook).toMatchObject({
      id: original.id, questionId, status: 'active', consecutiveCorrectCount: 0, wrongCount: 2,
    })
    const { entries } = await json(await owner.request('GET', '/wrong-book'), 200, wrongList)
    expect(entries).toEqual([expect.objectContaining({ id: original.id, questionId })])
    const { savedVariant, wrongRows } = await withTenant(database, owner.tenant, async db => ({
      savedVariant: (await db.select().from(cardQuestions)
        .where(and(eq(cardQuestions.id, variant.id), eq(cardQuestions.userId, owner.tenant.userId))))[0],
      wrongRows: await db.select().from(wrongBook).where(eq(wrongBook.userId, owner.tenant.userId)),
    }))
    expect(savedVariant).toMatchObject({ sourceWrongBookId: original.id, cardId: card.id })
    expect(wrongRows).toEqual([expect.objectContaining({ id: original.id, questionId, wrongCount: 2 })])
  })

  it('AC-09 reopens repeat errors, supports manual wrong-book management and returns precise card statistics', async () => {
    const owner = await account('stats')
    const card = await owner.createCard()
    const idleCard = await owner.createCard('还未练习的卡')
    const seeded = await seedQuestions(owner.tenant, card.id, ['再错重新练', '继续活跃'])
    const questionId = required(seeded[0]).id
    const activeId = required(seeded[1]).id
    const original = required((await owner.answer(questionId, ['B'])).wrongBook)
    await owner.answer(questionId, ['A'])
    expect((await owner.answer(questionId, ['A'])).wrongBook?.status).toBe('archived')
    const reopened = await owner.answer(questionId, ['B'])
    expect(reopened.wrongBook).toMatchObject({
      id: original.id, status: 'active', consecutiveCorrectCount: 0, wrongCount: 2, archivedAt: null,
    })
    modelReturns(modelQuestion('复习题变式'))
    const variant = await owner.variant(original.id)
    expect((await owner.answer(variant.id, ['A'])).wrongBook?.consecutiveCorrectCount).toBe(1)
    const last = await owner.answer(activeId, ['B'])

    const before = await cardSnapshot(owner.tenant, card.id)
    const path = '/wrong-book/' + original.id
    const archived = await owner.request('PATCH', path, { status: 'archived' })
    expect((await json(archived, 200, z.object({ entry: WrongBookEntrySchema }))).entry).toMatchObject({
      id: original.id, status: 'archived',
    })
    expect((await owner.request('DELETE', path)).status).toBe(204)
    expect((await owner.request('POST', path + '/variant')).status).toBe(404)
    expect((await json(await owner.request('GET', '/wrong-book?status=archived'), 200, wrongList)).entries).toEqual([])
    expect((await json(await owner.request('GET', '/wrong-book'), 200, wrongList)).entries.map(entry => entry.questionId))
      .toEqual([activeId])
    const [deleted] = await withTenant(database, owner.tenant, db => db.select().from(wrongBook)
      .where(and(eq(wrongBook.userId, owner.tenant.userId), eq(wrongBook.id, original.id))))
    expect(deleted).toMatchObject({ status: 'deleted', wrongCount: 2 })
    expect(await cardSnapshot(owner.tenant, card.id)).toEqual(before)

    const result = {
      cardId: card.id, totalQuestions: 3, attemptedCount: 6, correctCount: 3, accuracy: 0.5,
      activeWrongCount: 1, lastAttemptAt: last.attempt.createdAt,
    }
    const idle = {
      cardId: idleCard.id, totalQuestions: 0, attemptedCount: 0, correctCount: 0, accuracy: 0, activeWrongCount: 0, lastAttemptAt: null,
    }
    const query = '/quiz/stats?cardIds=' + card.id + ',' + idleCard.id + '&cardIds=' + card.id
    const { states } = await json(await owner.request('GET', query), 200, learningStates)
    expect(states).toHaveLength(2)
    expect(states).toEqual(expect.arrayContaining([result, idle]))
    expect(await deps.quizStats.listCardLearningStates(owner.tenant, [card.id])).toEqual([result])
  })

  it('AC-10 generates a persisted Agent question on a free slot and isolates all HTTP and tool calls by account', async () => {
    const owner = await account('agent-owner')
    const other = await account('agent-other')
    const topic = '给我出一道选择题'
    const card = await owner.createCard(topic)
    const events: SseEvent[] = []

    function quizTool(tenant: TenantContext, pinnedSlotIds: string[]) {
      return required(deps.tools.buildPiAgentTools(switches, {
        tenant, pinnedSlotIds: new Set(pinnedSlotIds), emit: (event) => { events.push(event) },
      }).find(tool => tool.name === 'quiz_generate_mcq'))
    }

    await expect(quizTool(owner.tenant, ['slot_a', 'slot_b', 'slot_c']).execute('all-pinned', { cardId: card.id })).rejects
      .toMatchObject({ code: 'SLOT_PINNED' })
    expect(runSubLoop).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(await owner.listQuestions(card.id)).toEqual([])

    modelReturns(modelQuestion('对话生成知识题'))
    await quizTool(owner.tenant, ['slot_a', 'slot_b']).execute('quiz', { cardId: card.id })
    const [event] = events
    expect(event).toMatchObject({ type: 'canvas_op', operation: { op: 'mount_card', slotId: 'slot_c', cardType: 'quiz_mcq_card' } })
    if (event?.type !== 'canvas_op' || event.operation.op !== 'mount_card') throw new Error('Missing quiz canvas operation')
    const payload = quizCanvasPayload.parse(event.operation.payload)
    const question = required((await owner.listQuestions(card.id))[0])
    expect(payload).toMatchObject({ questionId: question.id, cardId: card.id, coverageSummary: '对话生成知识题' })
    expect(event.operation.refId).toBe(question.id)
    const original = required((await owner.answer(question.id, ['B'])).wrongBook)

    const cardRoute = '/quiz/cards/' + card.id
    for (const suffix of ['/questions', '/draw']) expect((await other.request('GET', cardRoute + suffix)).status).toBe(404)
    expect((await other.request('POST', cardRoute + '/generate', { count: 1 })).status).toBe(404)
    expect((await other.request('POST', '/quiz/attempts', { questionId: question.id, selectedKeys: ['A'] })).status).toBe(404)
    const { attempts } = await json(await other.request('GET', '/quiz/attempts?cardId=' + card.id), 200, history)
    expect(attempts).toEqual([])
    expect((await json(await other.request('GET', '/wrong-book'), 200, wrongList)).entries).toEqual([])
    expect((await other.request('POST', '/wrong-book/' + original.id + '/variant')).status).toBe(404)
    const { states } = await json(await other.request('GET', '/quiz/stats?cardIds=' + card.id), 200, learningStates)
    expect(states).toEqual([])
    await expect(quizTool(other.tenant, []).execute('foreign-card', { cardId: card.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(runSubLoop).toHaveBeenCalledOnce()

    modelReturns(modelQuestion('完整对话与知识卡关联'))
    const response = await owner.request('POST', '/chat/turn', {
      pageScene: 'chat_qa', message: topic, switches, pinnedSlotIds: ['slot_a', 'slot_b'],
    })
    expect(response.status).toBe(200)
    const sseEvents = (await response.text()).split(/\r?\n/)
      .filter(line => line.startsWith('data: '))
      .map(line => SseEventSchema.parse(JSON.parse(line.slice(6))))
    expect(sseEvents).toContainEqual(expect.objectContaining({ type: 'tool_end', ok: true, toolName: 'quiz_generate_mcq' }))
    const canvas = sseEvents.find(sseEvent => sseEvent.type === 'canvas_op')
    if (canvas?.operation.op !== 'mount_card') throw new Error('Missing quiz operation in streamed chat')
    expect(canvas.operation.slotId).toBe('slot_c')
    const streamed = quizCanvasPayload.parse(canvas.operation.payload)
    expect(streamed.cardId).toBe(card.id)
    expect((await owner.listQuestions(card.id)).map(row => row.id).sort()).toEqual([question.id, streamed.questionId].sort())
    expect(runSubLoop).toHaveBeenCalledTimes(2)
  })
})
