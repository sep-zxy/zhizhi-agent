import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintQuestionId, mintUserId, type CardId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { cardQuestions, createDatabase, userApiKeys, users, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { WikiService } from '@zhizhi/domain-wiki'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { normalizePlainTextForDiff } from '../src/diff-filter.ts'
import { QuizService, WrongBookService, registerAutoQuizJobHandler, registerDiffQuizJobHandler } from '../src/index.ts'
import { generateMcq, readQuizRoute, type GeneratedQuestion } from '../src/quiz-llm.ts'

const quizItem: GeneratedQuestion = {
  dimension: 'understanding', multiple: false, stem: 'What follows?',
  options: [{ key: 'A', text: 'Correct' }, { key: 'B', text: 'Incorrect' }, { key: 'C', text: 'Another option' }],
  correctKeys: ['A'], explanation: 'The application follows from the rule.', coverageSummary: 'Original topic',
}

function modelOutput(questions: readonly GeneratedQuestion[], isFaux = false) {
  return { text: JSON.stringify({ questions }), isFaux, provider: 'test', modelId: 'test', tokensUsed: 0 }
}

describe('model and Markdown validation', () => {
  it('normalizes formatting while preserving wording and code content', () => {
    const previous = '## 提交\n\n1. **先准备**，再[检查](https://example.test/one)。\n\n```ts\nrun(test)\n```'
    const current = '> 提交：\n   - _先准备_ 再[检查](https://example.test/two)\n\n`run(test)`'
    expect(normalizePlainTextForDiff(previous)).toBe(normalizePlainTextForDiff(current))
    expect(normalizePlainTextForDiff(current.replace('准备', '预备'))).not.toBe(normalizePlainTextForDiff(previous))
    expect(normalizePlainTextForDiff(current.replace('run(test)', 'run(build)')))
      .not.toBe(normalizePlainTextForDiff(previous))
  })

  it('retries invalid option keys and rejects twice-invalid answers', async () => {
    const invalid: GeneratedQuestion = { ...quizItem, multiple: true, correctKeys: ['A', 'A'] }
    const runSubLoop = vi.fn<typeof runPiSubLoopTask>()
      .mockResolvedValueOnce(modelOutput([invalid]))
      .mockResolvedValue(modelOutput([quizItem]))
    const prompt = { count: 1, instruction: 'test', context: {} }
    await expect(generateMcq({ runSubLoop }, undefined, prompt)).resolves.toEqual({ status: 'ready', questions: [quizItem] })
    expect(runSubLoop).toHaveBeenCalledTimes(2)
    runSubLoop.mockReset().mockResolvedValue(modelOutput([{ ...quizItem, correctKeys: ['E'] }]))
    await expect(generateMcq({ runSubLoop }, undefined, prompt)).resolves.toEqual({ status: 'invalid_model_output' })
    expect(runSubLoop).toHaveBeenCalledTimes(2)
  })

  it('skips missing routes and faux responses', async () => {
    const prompt = { instruction: 'test', context: {} }
    await expect(generateMcq({}, undefined, prompt)).resolves.toEqual({ status: 'model_unavailable' })
    const runSubLoop = vi.fn().mockResolvedValue(modelOutput([quizItem], true))
    await expect(generateMcq({ runSubLoop }, undefined, prompt)).resolves.toEqual({ status: 'model_unavailable' })
    expect(runSubLoop).toHaveBeenCalledOnce()
  })
})

describe('quiz domain with a temporary LocalFs and PGlite', () => {
  let dbHandle: DatabaseHandle
  let directory: string
  let storage: LocalFsStorageProvider

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'zhizhi-quiz-domain-'))
    storage = new LocalFsStorageProvider(directory)
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
  })

  afterAll(async () => {
    await dbHandle?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  async function fixture() {
    const userId = mintUserId()
    const tenant: TenantContext = { userId, role: 'user' }
    await withTenant(dbHandle, tenant, async (db) => {
      await db.insert(users).values({
        id: userId, email: userId + '@quiz.test', displayName: 'Test', passwordHash: 'unused',
      })
    })
    const deps = { dbHandle, storage }
    const wiki = new WikiService({ ...deps, jobs: new DbJobQueue(dbHandle) })
    const card = await wiki.createCard(tenant, { title: 'Quiz sample', bodyMarkdown: '## 知识\n\n**先计划**，再执行。' })
    return { tenant, card, wiki, deps }
  }

  async function seed(tenant: TenantContext, cardId: CardId, questions: readonly GeneratedQuestion[]) {
    const values = questions.map(({ dimension, coverageSummary, ...payload }) => ({
      id: mintQuestionId(), userId: tenant.userId, cardId, cardVersionNo: 1,
      toolType: 'mcq', dimension, coverageSummary, questionJson: { kind: 'mcq', ...payload },
    }))
    return withTenant(dbHandle, tenant, db => db.insert(cardQuestions).values(values).returning())
  }

  it('routes by quiz_gen, then sub_loop, then main_loop, and scopes the keys by tenant', async () => {
    const { tenant } = await fixture()
    const another = await fixture()
    const decryptSecret = vi.fn(() => 'decrypted-key')
    const query = () => withTenant(dbHandle, tenant, db => readQuizRoute(db, tenant, decryptSecret))
    await withTenant(dbHandle, another.tenant, async (db) => {
      await db.insert(userApiKeys).values({
        id: 'another-quiz-route', userId: another.tenant.userId, scene: 'quiz_gen',
        provider: 'test', modelId: 'foreign', encryptedSecret: 'fake-secret',
      })
    })
    await expect(query()).resolves.toBeUndefined()
    expect(decryptSecret).not.toHaveBeenCalled()
    for (const scene of ['main_loop', 'sub_loop', 'quiz_gen']) {
      await withTenant(dbHandle, tenant, async (db) => {
        await db.insert(userApiKeys).values({
          id: tenant.userId + scene, userId: tenant.userId, scene,
          provider: 'test', modelId: scene, encryptedSecret: 'fake-secret',
        })
      })
      await expect(query()).resolves.toMatchObject({ modelId: scene, apiKey: 'decrypted-key' })
      expect(decryptSecret).toHaveBeenLastCalledWith('fake-secret', tenant, scene)
    }
  })

  it('fills only the missing auto dimension and stops a duplicate job before the model call', async () => {
    const { tenant, card, deps } = await fixture()
    await seed(tenant, card.id, [quizItem])
    const runSubLoop = vi.fn().mockResolvedValue(modelOutput([{ ...quizItem, dimension: 'scenario_prediction' }]))
    const jobs = new DbJobQueue(dbHandle)
    registerAutoQuizJobHandler(jobs, { ...deps, runSubLoop })
    for (const generated of [1, 0]) {
      const id = await jobs.enqueue(tenant, { jobType: 'card_auto_quiz', payload: { cardId: card.id, versionNo: 1 } })
      const job = await jobs.runNextForTenant(tenant, id)
      expect(job).toMatchObject({ status: 'succeeded', result: { generated } })
    }
    expect(runSubLoop).toHaveBeenCalledOnce()
    const questions = await new QuizService(deps).listQuestionsForCard(tenant, card.id)
    expect(questions.map(question => question.dimension).sort()).toEqual(['scenario_prediction', 'understanding'])
    expect(questions.every(question => !('correctKeys' in question) && !('explanation' in question))).toBe(true)
  })

  it('skips formatting without touching the model and leaves exact retry provenance', async () => {
    const { tenant, card, wiki, deps } = await fixture()
    await wiki.updateCard(tenant, card.id, { bodyMarkdown: '知识：\n\n- 先计划 再执行' })
    await wiki.updateCard(tenant, card.id, { bodyMarkdown: '知识：\n\n- 先计划 再执行，最后复盘' })
    const runSubLoop = vi.fn().mockResolvedValue(modelOutput([quizItem]))
    const jobs = new DbJobQueue(dbHandle)
    registerDiffQuizJobHandler(jobs, { ...deps, runSubLoop })
    for (const [fromVersionNo, toVersionNo, expected] of [
      [1, 2, { generated: 0, skippedReason: 'formatting_only' }],
      [2, 3, { generated: 1 }],
      [2, 3, { generated: 0, skippedReason: 'already_covered' }],
    ] as const) {
      const id = await jobs.enqueue(tenant, { jobType: 'card_diff_quiz', payload: { cardId: card.id, fromVersionNo, toVersionNo } })
      expect(await jobs.runNextForTenant(tenant, id)).toMatchObject({ status: 'succeeded', result: expected })
    }
    expect(runSubLoop).toHaveBeenCalledOnce()
  })

  it('filters history, hides answers while drawing, and archives one shared wrong-book entry after a variant', async () => {
    const { tenant, card, deps } = await fixture()
    const [row] = await seed(tenant, card.id, [{ ...quizItem, multiple: true, correctKeys: ['A', 'C'] }])
    const quiz = new QuizService(deps)
    const service = new WrongBookService({ ...deps, runSubLoop: async () => modelOutput([{ ...quizItem, stem: 'New scenario' }]) })
    const [drawn] = await quiz.drawQuestionsForCard(tenant, card.id, {})
    expect(drawn).toMatchObject({ id: row?.id, multiple: true })
    if (!drawn) throw new Error('Expected a question')
    expect(drawn).not.toHaveProperty('correctKeys')
    await expect(quiz.submitAttempt(tenant, { questionId: drawn.id, selectedKeys: ['A'] })).resolves.toMatchObject({
      isCorrect: false, wrongBook: { status: 'active', consecutiveCorrectCount: 0 },
    })
    const firstCorrect = await quiz.submitAttempt(tenant, { questionId: drawn.id, selectedKeys: ['C', 'A', 'A'] })
    expect(firstCorrect).toMatchObject({ isCorrect: true, wrongBook: { status: 'active', consecutiveCorrectCount: 1 } })
    if (!firstCorrect.wrongBook) throw new Error('Expected a wrong-book entry')
    const variant = await service.generateVariantForWrongBook(tenant, firstCorrect.wrongBook.id)
    expect(variant).toMatchObject({ isVariant: true, sourceWrongBookId: firstCorrect.wrongBook.id })
    await expect(quiz.submitAttempt(tenant, { questionId: variant.id, selectedKeys: ['B'] })).resolves.toMatchObject({
      wrongBook: { id: firstCorrect.wrongBook.id, consecutiveCorrectCount: 0, wrongCount: 2 },
    })
    await quiz.submitAttempt(tenant, { questionId: drawn.id, selectedKeys: ['A', 'C'] })
    await expect(quiz.submitAttempt(tenant, { questionId: variant.id, selectedKeys: ['A'] })).resolves.toMatchObject({
      wrongBook: { id: firstCorrect.wrongBook.id, consecutiveCorrectCount: 2, status: 'archived' },
    })
    expect(await service.list(tenant, { status: 'archived' })).toHaveLength(1)
    expect(await quiz.listAttempts(tenant, { questionId: variant.id })).toHaveLength(2)
    await withTenant(dbHandle, tenant, async (db) => {
      const rows = await db.select().from(cardQuestions).where(eq(cardQuestions.userId, tenant.userId))
      expect(rows).toHaveLength(2)
    })
  })
})
