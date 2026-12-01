import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { ListWikiLogsQuerySchema } from '@zhizhi/contracts'
import { createDatabase, userMemories, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import { WikiService } from '../src/index.ts'
import { createTenant, readEdges, readPractice, seedEdge, seedPractice } from './fixtures.ts'

let dbHandle: DatabaseHandle

beforeAll(async () => {
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
}, 30_000)

afterAll(async () => {
  await dbHandle?.close()
})

it('rolls back all merge writes after a late log failure, then moves all relations on retry', async () => {
  const tenant = await createTenant(dbHandle)
  const neighborTenant = await createTenant(dbHandle)
  const wiki = new WikiService({ dbHandle, jobs: new DbJobQueue(dbHandle) })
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
  await wiki.updateCard(tenant, source.id, { bodyMarkdown: '来源 v2' })
  await wiki.updateCard(tenant, source.id, { bodyMarkdown: '来源 v3' })
  await seedPractice(dbHandle, tenant, target.id, 1)
  await seedPractice(dbHandle, tenant, source.id, 3)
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
  expect(await wiki.previewMerge(tenant, mergeIds)).toMatchObject({
    impact: { questionCount: 3, wrongBookCount: 2, attemptCount: 1, topicCount: 2, edgeCount: 5 },
  })
  const confirmed = {
    ...mergeIds, mergedTitle: '确认标题', mergedBodyMarkdown: '只保存人工确认的正文', mergedPersonalNote: null,
    mergedSourceRefs: [{ title: '编辑后', url: 'https://example.com/edit' }, { title: '重复', url: 'https://example.com/edit' }],
  }
  await expect(wiki.mergeCards(neighborTenant, confirmed)).rejects.toMatchObject({ code: 'NOT_FOUND' })

  try {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.execute(sql`
        ALTER TABLE wiki_logs ADD CONSTRAINT wiki_test_reject_merge CHECK (action <> 'card_merged')
      `)
    })
    await expect(wiki.mergeCards(tenant, confirmed)).rejects.toMatchObject({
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

  const result = await wiki.mergeCards(tenant, confirmed)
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
  expect(afterPractice.questions).toEqual(withMovedCard(beforePractice.questions))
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
  expect(mergeLog?.summary).toContain('来源卡')
})

it('enqueues only registered quiz hooks after commit and keeps queue payloads scoped to the tenant', async () => {
  const tenant = await createTenant(dbHandle)
  const disabled = await createTenant(dbHandle)
  const jobs = new DbJobQueue(dbHandle)
  const wiki = new WikiService({ dbHandle, jobs })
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
  const wiki = new WikiService({ dbHandle, jobs })
  const concurrent = new WikiService({ dbHandle, jobs })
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
  const merges = await Promise.allSettled([
    wiki.mergeCards(tenant, { ...body, targetCardId: card.id, sourceCardId: source.id }),
    concurrent.mergeCards(tenant, { ...body, targetCardId: source.id, sourceCardId: card.id }),
  ])
  expect(merges.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(merges.find(result => result.status === 'fulfilled')).toMatchObject({ value: { card: { sourceRefs: [] } } })
  expect(merges.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'NOT_FOUND' } })
  expect(await wiki.listCards(tenant, {})).toHaveLength(1)
})
