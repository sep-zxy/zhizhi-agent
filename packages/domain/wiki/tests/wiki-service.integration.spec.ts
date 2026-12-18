import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { ListWikiLogsQuerySchema } from '@zhizhi/contracts'
import { createDatabase, userMemories, wikiCardVersions, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { WikiService } from '../src/index.ts'
import { createTenant, fixtureQuestionPayload, readEdges, readPractice, seedEdge, seedPractice } from './fixtures.ts'

let dbHandle: DatabaseHandle
let storageRoot: string
let storage: LocalFsStorageProvider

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

it('accepts an unchanged merge preview when the Markdown omits a blank personal note', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const target = await wiki.createCard(tenant, { title: '保留卡', bodyMarkdown: '目标正文', personalNote: '' })
  const source = await wiki.createCard(tenant, { title: '来源卡', bodyMarkdown: '来源正文', personalNote: '  ' })
  const ids = { targetCardId: target.id, sourceCardId: source.id }
  const preview = await wiki.previewMerge(tenant, ids)
  await expect(wiki.mergeCards(tenant, {
    ...ids, mergedTitle: preview.draft.title, mergedBodyMarkdown: preview.draft.bodyMarkdown,
  }, preview.revision)).resolves.toMatchObject({ card: { id: target.id, personalNote: '' }, deletedSourceCardId: source.id })
})

it('rolls back all merge writes after a late log failure, then preserves original practice snapshots across successful merges', async () => {
  const tenant = await createTenant(dbHandle)
  const neighborTenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const t1 = await wiki.createTopic(tenant, { title: '共同主题' })
  const t2 = await wiki.createTopic(tenant, { title: '来源主题' })
  const target = await wiki.createCard(tenant, {
    title: '保留卡', bodyMarkdown: '保留内容', topicIds: [t1.id], sourceRefs: [{ title: '原出处' }],
  })
  const source = await wiki.createCard(tenant, {
    title: '来源卡', bodyMarkdown: '来源内容', topicIds: [t1.id, t2.id], sourceRefs: [{ title: '原来源' }],
  })
  const other = await wiki.createCard(tenant, { title: '关联卡', bodyMarkdown: '关联内容' })
  const foreign = await wiki.createCard(neighborTenant, { title: '其他用户的卡', bodyMarkdown: '自己的内容' })
  const origin = await wiki.updateCard(tenant, source.id, { title: '出处 v2 标题', bodyMarkdown: '出处 v2 正文' })
  await seedPractice(dbHandle, tenant, target.id, 1)
  await seedPractice(dbHandle, tenant, source.id, origin.currentVersionNo)
  await wiki.updateCard(tenant, source.id, { title: '出处 v3 标题', bodyMarkdown: '出处 v3 正文' })
  const targetEdge = await seedEdge(dbHandle, tenant, target.id, other.id)
  await seedEdge(dbHandle, tenant, source.id, other.id)
  const movedForward = await seedEdge(dbHandle, tenant, source.id, other.id, 'supplement')
  const movedBackward = await seedEdge(dbHandle, tenant, other.id, source.id)
  await seedEdge(dbHandle, tenant, source.id, target.id)
  await seedEdge(dbHandle, tenant, target.id, source.id)

  const affected = [target.id, source.id]
  const logsQuery = ListWikiLogsQuerySchema.parse({})
  const beforeCards = await wiki.listCards(tenant, {})
  const beforeVersions = await wiki.listVersions(tenant, source.id)
  const beforePractice = await readPractice(dbHandle, tenant, affected)
  const beforeEdges = await readEdges(dbHandle, tenant, affected)
  const beforeLogs = await wiki.listLogs(tenant, logsQuery)
  const mergeIds = { targetCardId: target.id, sourceCardId: source.id }
  const preview = await wiki.previewMerge(tenant, mergeIds)
  expect(preview).toMatchObject({
    impact: { questionCount: 3, wrongBookCount: 2, attemptCount: 1, topicCount: 2, edgeCount: 5 },
  })
  const confirmed = {
    ...mergeIds, mergedTitle: '确认标题', mergedBodyMarkdown: '只保存人工确认的正文', mergedPersonalNote: null,
    mergedSourceRefs: [{ title: '编辑后', url: 'https://example.com/edit' }, { title: '重复', url: 'https://example.com/edit' }],
  }
  await expect(wiki.mergeCards(neighborTenant, confirmed, preview.revision)).rejects.toMatchObject({ code: 'NOT_FOUND' })

  try {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.execute(sql`
        ALTER TABLE wiki_logs ADD CONSTRAINT wiki_test_reject_merge CHECK (action <> 'card_merged') NOT VALID
      `)
    })
    await expect(wiki.mergeCards(tenant, confirmed, preview.revision)).rejects.toMatchObject({
      cause: { code: '23514', constraint: 'wiki_test_reject_merge' },
    })
    expect(await wiki.listCards(tenant, {})).toEqual(beforeCards)
    expect(await wiki.listVersions(tenant, target.id)).toHaveLength(1)
    expect(await wiki.listVersions(tenant, source.id)).toEqual(beforeVersions)
    expect(await readPractice(dbHandle, tenant, affected)).toEqual(beforePractice)
    expect(await readEdges(dbHandle, tenant, affected)).toEqual(beforeEdges)
    expect(await wiki.listLogs(tenant, logsQuery)).toEqual(beforeLogs)
  } finally {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.execute(sql`ALTER TABLE wiki_logs DROP CONSTRAINT IF EXISTS wiki_test_reject_merge`)
    })
  }

  const result = await wiki.mergeCards(tenant, confirmed, preview.revision)
  expect(result).toMatchObject({
    card: {
      id: target.id, title: confirmed.mergedTitle, bodyMarkdown: confirmed.mergedBodyMarkdown, currentVersionNo: 2,
      questionCount: 6, wrongBookCount: 4, sourceRefs: [{ title: '编辑后', url: 'https://example.com/edit' }], personalNote: null,
    },
    deletedSourceCardId: source.id,
    migrated: { questionCount: 3, wrongBookCount: 3, attemptCount: 1, topicCount: 1, edgeCount: 2 },
  })
  expect(new Set(result.card.topicIds)).toEqual(new Set([t1.id, t2.id]))
  const afterPractice = await readPractice(dbHandle, tenant, affected)
  const withMovedCard = <T extends { cardId: string }>(rows: T[]) => rows.map(row => ({ ...row, cardId: target.id }))
  const originalQuestionPayload = {
    ...fixtureQuestionPayload,
    wikiOrigin: {
      cardId: source.id, versionNo: origin.currentVersionNo,
      snapshot: { title: origin.title, bodyMarkdown: origin.bodyMarkdown },
    },
  }
  expect(afterPractice.questions).toEqual(beforePractice.questions.map(question => ({
    ...question, cardId: target.id,
    questionJson: question.cardId === source.id ? originalQuestionPayload : question.questionJson,
  })))
  expect(afterPractice.attempts).toEqual(withMovedCard(beforePractice.attempts))
  expect(afterPractice.wrongEntries).toEqual(withMovedCard(beforePractice.wrongEntries))
  const afterEdges = await readEdges(dbHandle, tenant, affected)
  expect(afterEdges).toHaveLength(3)
  expect(afterEdges).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: targetEdge, fromCardId: target.id, toCardId: other.id, relationType: 'contrast' }),
    expect.objectContaining({ id: movedForward, fromCardId: target.id, toCardId: other.id, relationType: 'supplement' }),
    expect.objectContaining({ id: movedBackward, fromCardId: other.id, toCardId: target.id, relationType: 'contrast' }),
  ]))
  await expect(wiki.getCard(tenant, source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await wiki.getCard(neighborTenant, foreign.id)).toEqual(foreign)
  expect(await wiki.listLogs(neighborTenant, { limit: 50, targetId: target.id })).toEqual([])
  expect(await wiki.listLogs(tenant, { limit: 1, targetId: target.id })).toMatchObject([{
    action: 'card_merged',
  }])
  const [mergeLog] = await wiki.listLogs(tenant, { limit: 1, targetId: target.id })
  expect(mergeLog?.summary).toContain('出处 v3 标题')

  await expect(wiki.mergeCards(tenant, confirmed, preview.revision)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await wiki.listVersions(tenant, target.id)).toHaveLength(2)

  const remergeIds = { targetCardId: other.id, sourceCardId: target.id }
  const remergePreview = await wiki.previewMerge(tenant, remergeIds)
  const remerged = await wiki.mergeCards(tenant, {
    ...remergeIds, mergedTitle: '再次确认标题', mergedBodyMarkdown: '再次确认正文',
  }, remergePreview.revision)
  expect(remerged.card.currentVersionNo).toBe(2)
  await expect(wiki.getCard(tenant, target.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const finalPractice = await readPractice(dbHandle, tenant, [...affected, other.id])
  expect(finalPractice.questions).toEqual(afterPractice.questions.map(question => ({
    ...question, cardId: other.id,
    questionJson: question.cardVersionNo === origin.currentVersionNo ? question.questionJson : {
      ...fixtureQuestionPayload,
      wikiOrigin: { cardId: target.id, versionNo: 1, snapshot: { title: target.title, bodyMarkdown: target.bodyMarkdown } },
    },
  })))
  expect(finalPractice.attempts).toEqual(afterPractice.attempts.map(attempt => ({ ...attempt, cardId: other.id })))
  expect(finalPractice.wrongEntries).toEqual(afterPractice.wrongEntries.map(entry => ({ ...entry, cardId: other.id })))
  for (const practice of [...finalPractice.attempts, ...finalPractice.wrongEntries]) {
    if (practice.cardVersionNo !== origin.currentVersionNo) continue
    const question = finalPractice.questions.find(candidate => candidate.id === practice.questionId)
    expect(question?.questionJson).toEqual(originalQuestionPayload)
  }
})

it('marks a missing original snapshot without substituting another card version on a later merge', async () => {
  const tenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const source = await wiki.createCard(tenant, { title: '缺少历史的来源卡', bodyMarkdown: '来源 v1' })
  const target = await wiki.createCard(tenant, { title: '第一次目标卡', bodyMarkdown: '不同内容的 v1' })
  const final = await wiki.createCard(tenant, { title: '第二次目标卡', bodyMarkdown: '另一张卡的正文' })
  await seedPractice(dbHandle, tenant, source.id, source.currentVersionNo)
  await wiki.updateCard(tenant, source.id, { bodyMarkdown: '仍在的来源 v2' })
  // Simulate missing legacy history after creating valid cards and quiz records.
  await withTenant(dbHandle, tenant, async (db) => {
    await db.delete(wikiCardVersions).where(and(
      eq(wikiCardVersions.userId, tenant.userId), eq(wikiCardVersions.cardId, source.id),
      eq(wikiCardVersions.versionNo, source.currentVersionNo),
    ))
  })
  const draft = { mergedTitle: '确认标题', mergedBodyMarkdown: '确认正文' }
  const firstIds = { targetCardId: target.id, sourceCardId: source.id }
  const firstPreview = await wiki.previewMerge(tenant, firstIds)
  await wiki.mergeCards(tenant, { ...draft, ...firstIds }, firstPreview.revision)
  const first = await readPractice(dbHandle, tenant, [target.id])
  expect(first.questions.map(question => question.questionJson)).toEqual(Array.from({ length: 3 }, () => ({
    ...fixtureQuestionPayload,
    wikiOrigin: { cardId: source.id, versionNo: source.currentVersionNo, snapshot: null },
  })))
  const finalIds = { targetCardId: final.id, sourceCardId: target.id }
  const finalPreview = await wiki.previewMerge(tenant, finalIds)
  await wiki.mergeCards(tenant, { ...draft, ...finalIds }, finalPreview.revision)
  const last = await readPractice(dbHandle, tenant, [final.id])
  expect(last.questions).toEqual(first.questions.map(question => ({ ...question, cardId: final.id })))
})

it('enqueues only registered quiz hooks after commit and keeps queue payloads scoped to the tenant', async () => {
  const tenant = await createTenant(dbHandle)
  const disabled = await createTenant(dbHandle)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs })
  await wiki.createCard(tenant, { title: '无注册处理器', bodyMarkdown: '原正文' })
  expect(await jobs.listByTenant(tenant)).toEqual([])
  await withTenant(dbHandle, disabled, async (db) => {
    await db.insert(userMemories).values({ userId: disabled.userId, autoQuizOnSave: false })
  })
  const handler = vi.fn(async () => ({ generated: 2 }))
  jobs.registerHandler('card_auto_quiz', handler)
  jobs.registerHandler('card_diff_quiz', handler)

  let releaseEnqueue: () => void = () => undefined
  const enqueueGate = new Promise<void>((resolve) => { releaseEnqueue = resolve })
  const enqueue = jobs.enqueue.bind(jobs)
  const pending = vi.spyOn(jobs, 'enqueue').mockImplementationOnce(async (_tenant, input) => {
    await enqueueGate
    return enqueue(_tenant, input)
  })
  try {
    const card = await wiki.createCard(tenant, { title: '回复时入队尚未完成', bodyMarkdown: '原正文' })
    await vi.waitFor(() => { expect(pending).toHaveBeenCalledTimes(1) })
    expect(await wiki.getCard(tenant, card.id)).toEqual(card)
    expect(await jobs.listByTenant(tenant)).toEqual([])
    releaseEnqueue()
    await vi.waitFor(async () => {
      expect(await jobs.listByTenant(tenant)).toMatchObject([{
        jobType: 'card_auto_quiz', status: 'queued', payload: { cardId: card.id, versionNo: 1 },
      }])
    })
    await wiki.createCard(disabled, { title: '关闭自动出题', bodyMarkdown: '原正文' })
    await wiki.updateCard(tenant, card.id, { title: '只改标题' })
    await wiki.updateCard(tenant, card.id, { personalNote: '只改笔记' })
    expect(pending).toHaveBeenCalledTimes(1)
    await wiki.updateCard(tenant, card.id, { bodyMarkdown: '实质正文修改' })
    await vi.waitFor(async () => {
      const rows = await jobs.listByTenant(tenant)
      expect(rows).toHaveLength(2)
      expect(rows.find(row => row.jobType === 'card_diff_quiz')).toMatchObject({
        status: 'queued', payload: { cardId: card.id, fromVersionNo: 2, toVersionNo: 3 },
      })
    })
    expect(await jobs.listByTenant(disabled)).toEqual([])
    expect(handler).not.toHaveBeenCalled()
    expect(await jobs.runNextForTenant(disabled)).toBeNull()
    expect(await jobs.runNextForTenant(tenant)).toMatchObject({ status: 'succeeded', result: { generated: 2 } })
  } finally {
    releaseEnqueue()
    pending.mockRestore()
  }
})

it('keeps versions and the topic tree consistent across concurrent service calls', async () => {
  const tenant = await createTenant(dbHandle)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, storage, jobs })
  const concurrent = new WikiService({ dbHandle, storage, jobs })
  const card = await wiki.createCard(tenant, { title: '标题', bodyMarkdown: 'v1' })
  const edits = await Promise.all([
    wiki.updateCard(tenant, card.id, { title: '新标题' }), concurrent.updateCard(tenant, card.id, { bodyMarkdown: '新正文' }),
  ])
  expect(edits.map(edit => edit.currentVersionNo).sort()).toEqual([2, 3])
  expect(await wiki.getCard(tenant, card.id)).toMatchObject({ title: '新标题', bodyMarkdown: '新正文', currentVersionNo: 3 })
  expect((await wiki.listVersions(tenant, card.id)).map(version => version.versionNo)).toEqual([3, 2, 1])

  const a = await wiki.createTopic(tenant, { title: 'A' })
  const b = await wiki.createTopic(tenant, { title: 'B' })
  const changes = await Promise.allSettled([
    wiki.updateTopic(tenant, a.id, { parentTopicId: b.id }), concurrent.updateTopic(tenant, b.id, { parentTopicId: a.id }),
  ])
  expect(changes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const rejectedChange = changes.find(result => result.status === 'rejected')
  expect(rejectedChange).toMatchObject({ reason: { code: 'CONFLICT' } })
  const child = await wiki.createTopic(tenant, { title: 'C' })
  const deletion = await Promise.allSettled([
    wiki.deleteTopic(tenant, a.id), concurrent.updateTopic(tenant, child.id, { parentTopicId: a.id }),
  ])
  expect(deletion[0]?.status).toBe('fulfilled')
  const topics = await wiki.listTopics(tenant)
  expect(topics.find(topic => topic.id === child.id)?.parentTopicId).toBeNull()
  expect(topics.find(topic => topic.id === b.id)?.parentTopicId).toBeNull()

  const source = await wiki.createCard(tenant, { title: '合并来源', bodyMarkdown: '测试', sourceRefs: [{ title: '原出处' }] })
  const body = { mergedTitle: '确认', mergedBodyMarkdown: '确认正文', mergedSourceRefs: [] }
  const forward = { targetCardId: card.id, sourceCardId: source.id }
  const reverse = { targetCardId: source.id, sourceCardId: card.id }
  const [forwardPreview, reversePreview] = await Promise.all([
    wiki.previewMerge(tenant, forward), concurrent.previewMerge(tenant, reverse),
  ])
  const merges = await Promise.allSettled([
    wiki.mergeCards(tenant, { ...body, ...forward }, forwardPreview.revision),
    concurrent.mergeCards(tenant, { ...body, ...reverse }, reversePreview.revision),
  ])
  expect(merges.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(merges.find(result => result.status === 'fulfilled')).toMatchObject({ value: { card: { sourceRefs: [] } } })
  expect(merges.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'NOT_FOUND' } })
  expect(await wiki.listCards(tenant, {})).toHaveLength(1)
})
