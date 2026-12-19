import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { WikiCardIdSchema, WikiTopicIdSchema, WikiTopicRunSchema, type TenantContext } from '@zhizhi/contracts'
import { createDatabase, userApiKeys, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'
import { registerUser, signAccessToken } from '../src/auth.ts'

const jwt = 'topic-manager-test-key-32-bytes-minimum'
let dbHandle: DatabaseHandle
let root: string
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-manager-'))
  dbHandle = await createDatabase({ databaseUrl: 'memory://' })
  await dbHandle.bootstrap()
}, 30_000)
afterAll(async () => {
  await dbHandle?.close()
  if (root) await fs.rm(root, { recursive: true, force: true })
})

const Input = z.object({
  mode: z.enum(['card', 'match', 'review']), focus: WikiTopicIdSchema.optional(),
  cards: z.array(z.object({ id: WikiCardIdSchema, title: z.string() })),
  topics: z.array(z.object({ id: WikiTopicIdSchema, title: z.string() })),
})
function reply(value: object, tokensUsed = 80) {
  return { provider: 'relay', modelId: 'test', isFaux: false, tokensUsed, text: JSON.stringify(value) }
}

async function setup(name: string, budget = 100000) {
  const { userId } = await registerUser(dbHandle, { email: name + '@example.org', displayName: name, password: 'test-example-123' })
  const tenant: TenantContext = { userId, role: 'user' }
  const token = await signAccessToken(tenant, jwt)
  const run = vi.fn<typeof runPiSubLoopTask>(async ({ userPrompt }) => {
    const input = Input.parse(JSON.parse(userPrompt))
    if (input.mode === 'match') return reply({ assignments: input.cards.map(c => ({ cardId: c.id, add: [input.focus] })) })
    if (input.mode === 'review') return reply({ assignments: [], guide: '主题阅读指南' })
    return reply({ assignments: [] })
  })
  const deps = createDefaultDependencies(dbHandle, new LocalFsStorageProvider(root), jwt, {
    ZHIZHI_MODEL_BASE_URLS: 'https://relay.test', ZHIZHI_TOPIC_TOKEN_BUDGET: String(budget),
  }, { runSubLoop: run })
  const app = createServerApp(deps)
  async function configure(baseUrl = 'https://relay.test/v1') {
    await withTenant(dbHandle, tenant, async (db) => {
      await db.insert(userApiKeys).values({ id: 'key-' + userId, userId, provider: 'relay', modelId: 'test', baseUrl,
        scene: 'sub_loop', encryptedSecret: deps.secrets.encrypt('secret-' + userId, tenant, 'sub_loop') })
    })
  }
  async function request(route: string, body?: object) {
    return app.request('/api/v1/wiki/' + route, {
      headers: { authorization: 'Bearer ' + token, origin: 'http://localhost:5173', 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  }
  async function start() {
    return WikiTopicRunSchema.parse(await (await request('topic-runs', {})).json())
  }
  async function worker(id?: string) {
    const queued = async () => (await deps.jobs.listByTenant(tenant)).find(j => j.jobType === 'wiki_topics' && j.status === 'queued'
      && (id === undefined || j.payload['runId'] === id || j.payload['cardId'] === id))
    await expect.poll(queued).toBeDefined()
    const next = await queued()
    if (!next) throw new Error('Missing topic task')
    let result = await deps.jobs.runNextForTenant(tenant, next.id)
    while (result?.status === 'queued') {
      if (result.attempts > 100) throw new Error('Topic task failed to converge')
      result = await deps.jobs.runNextForTenant(tenant, next.id)
    }
    return result
  }
  async function organize() {
    const batch = await start()
    if (batch.status === 'running' && batch.id) await worker(batch.id)
    return deps.wikiTopics.get(tenant)
  }
  return { tenant, run, wiki: deps.wiki, jobs: deps.jobs, request, start, configure, worker, organize }
}

it('新主题找到已经整理的旧卡，手动移出后保持排除，空批次零调用，进度按账号隔离', async () => {
  const { tenant, run, wiki, request, start, worker, configure, organize } = await setup('reverse')
  const initial = await wiki.createTopic(tenant, { title: '人工智能' })
  const old = await wiki.createCard(tenant, { title: '产品经理如何使用 AI', bodyMarkdown: '应用案例', topicIds: [initial.id] })
  expect((await organize()).status).toBe('partial')
  await configure()
  expect(await organize()).toMatchObject({ status: 'completed', remaining: 0 })
  const topic = await wiki.createTopic(tenant, { title: 'AI 产品经理' })
  const [first, second] = await Promise.all([start(), start()])
  expect(first.id).toBeTruthy()
  expect(first.id).toBe(second.id)
  expect((await worker(first.id ?? ''))?.status).toBe('succeeded')
  const result = WikiTopicRunSchema.parse(await (await request('topic-runs/latest')).json())
  expect(result).toMatchObject({ status: 'completed', assigned: 1, remaining: 0, assignments: [{ cardId: old.id, topicId: topic.id }] })
  expect((await wiki.getCard(tenant, old.id)).topicIds).toEqual([initial.id, topic.id])
  expect((await wiki.listTopics(tenant)).find(t => t.id === topic.id)?.guideMarkdown).toBe('主题阅读指南')
  expect(run.mock.calls.at(-1)?.[0].modelRoute).toMatchObject({ apiKey: 'secret-' + tenant.userId, baseUrl: 'https://relay.test/v1' })
  run.mockClear()
  expect((await start()).status).toBe('idle')
  expect(run).not.toHaveBeenCalled()
  await wiki.updateCard(tenant, old.id, { removeTopicIds: [topic.id] })
  await wiki.updateTopic(tenant, topic.id, { title: 'AI产品经理' })
  await organize()
  expect((await wiki.getCard(tenant, old.id)).topicIds).toEqual([initial.id])
  const other = await setup('viewer')
  expect((await other.request('topic-runs/' + first.id)).status).toBe(404)
  expect((await other.request('topic-runs', { userId: tenant.userId })).status).toBe(400)
})

it('保存后自动创建子主题，后续一次点击反查旧卡并补写父级导读', async () => {
  const { tenant, run, wiki, configure, worker, organize } = await setup('child')
  const parent = await wiki.createTopic(tenant, { title: '产品经理' })
  const old = await wiki.createCard(tenant, { title: '需求分析旧卡', bodyMarkdown: '需求分析' })
  await configure()
  await organize()
  const card = await wiki.createCard(tenant, { title: '新需求分析', bodyMarkdown: '内容', summary: '需求分析' })
  run.mockResolvedValueOnce(reply({ assignments: [{ cardId: card.id, create: [
    { title: '需求分析', guide: '如何分析需求', parentTopicId: parent.id },
  ] }] }))
  expect((await worker(card.id))?.status).toBe('succeeded')
  const child = (await wiki.listTopics(tenant)).find(t => t.parentTopicId === parent.id)
  expect(child?.title).toBe('需求分析')
  expect((await wiki.getCard(tenant, card.id)).topicIds).toEqual([child?.id])
  expect(await organize()).toMatchObject({ status: 'completed', remaining: 0 })
  expect((await wiki.getCard(tenant, old.id)).topicIds).toEqual([child?.id])
  expect((await wiki.listTopics(tenant)).find(t => t.id === parent.id)?.cardCount).toBe(2)
})

it('模型请求期间允许编辑，作废旧结果并保留进度，超时后不会自动重试扣费', async () => {
  const { tenant, run, wiki, configure, organize } = await setup('concurrent')
  const card = await wiki.createCard(tenant, { title: '原稿', bodyMarkdown: '旧卡' })
  await configure()
  run.mockImplementationOnce(async () => {
    await wiki.updateCard(tenant, card.id, { title: '新稿' })
    return reply({ assignments: [{ cardId: card.id, create: [{ title: '过期', guide: '旧数据', parentTopicId: null }] }] })
  })
  expect((await organize()).status).toBe('partial')
  expect(await wiki.listTopics(tenant)).toEqual([])
  run.mockClear().mockRejectedValueOnce(new Error('timeout'))
  const partial = await organize()
  expect(partial.tokens).toBeGreaterThan(0)
  expect(partial.status).toBe('partial')
  expect(run).toHaveBeenCalledTimes(1)
  expect((await organize()).remaining).toBe(0)
})

it('检查服务端允许的中转地址后才调用模型', async () => {
  const { tenant, run, wiki, configure, organize } = await setup('blocked')
  await wiki.createCard(tenant, { title: '未配置', bodyMarkdown: '内容' })
  await configure('https://elsewhere.test/v1')
  expect((await organize()).status).toBe('partial')
  expect(run).not.toHaveBeenCalled()
})

it('预算耗尽时保留已检查但未归类的配对，下一次从第 41 张继续', async () => {
  const { tenant, run, wiki, configure, organize } = await setup('pages', 12000)
  const ids = []
  for (let n = 0; n < 43; n++) {
    const card = await wiki.createCard(tenant, { title: '人工智能实例 ' + n, bodyMarkdown: '实例' })
    ids.push(card.id)
  }
  await configure()
  expect((await organize()).remaining).toBe(0)
  await wiki.createTopic(tenant, { title: '人工智能' })
  const seen: string[] = []
  run.mockImplementation(async ({ userPrompt }) => {
    const input = Input.parse(JSON.parse(userPrompt))
    if (input.mode === 'match') seen.push(...input.cards.map(c => c.id))
    return reply({ assignments: [] }, 3000)
  })
  expect(await organize()).toMatchObject({ status: 'partial', tokens: 12000 })
  expect(seen).toHaveLength(40)
  expect(await organize()).toMatchObject({ status: 'completed', remaining: 0 })
  expect(seen.sort()).toEqual(ids.sort())
}, 30000)

it('整理分批让出队列，模型遗漏导读时保留待办', async () => {
  const { tenant, run, wiki, jobs, configure, start, organize, worker } = await setup('missing')
  const topic = await wiki.createTopic(tenant, { title: '产品' })
  await wiki.createCard(tenant, { title: '方案', bodyMarkdown: '说明', topicIds: [topic.id] })
  await configure()
  const batch = await start()
  const job = (await jobs.listByTenant(tenant)).find(j => j.payload['runId'] === batch.id)
  if (!job || !batch.id) throw new Error('Missing batch')
  const step = await jobs.runNextForTenant(tenant, job.id)
  expect(step?.status).toBe('queued')
  run.mockResolvedValue(reply({ assignments: [] }))
  expect((await worker(batch.id))?.result).toMatchObject({ status: 'partial' })
  run.mockResolvedValue(reply({ assignments: [], guide: '从方案开始阅读。' }))
  expect(await organize()).toMatchObject({ status: 'completed', remaining: 0 })
  expect((await wiki.listTopics(tenant))[0]?.guideMarkdown).toBe('从方案开始阅读。')
})

it('整理当轮创建子主题并找回历史卡，同轮避免反向重复归类', async () => {
  const { tenant, run, wiki, configure, organize } = await setup('same-run')
  const parent = await wiki.createTopic(tenant, { title: '产品经理' })
  const old = await wiki.createCard(tenant, { title: '需求分析实践', bodyMarkdown: '需求分析' })
  await configure()
  await organize()
  const card = await wiki.createCard(tenant, { title: '需求分析与调研', bodyMarkdown: '需求分析' })
  const seen: string[] = []
  run.mockImplementation(async ({ userPrompt }) => {
    const { mode, cards, focus } = Input.parse(JSON.parse(userPrompt))
    if (mode === 'card') return reply({ assignments: [{ cardId: card.id, create: [
      { title: '需求分析', guide: '需求分析说明', parentTopicId: parent.id },
    ] }] })
    if (mode === 'match') {
      seen.push(...cards.map(c => c.id))
      return reply({ assignments: cards.map(c => ({ cardId: c.id, add: [focus] })) })
    }
    return reply({ assignments: cards.map(c => ({ cardId: c.id, remove: [focus] })), guide: '导读汇总' })
  })
  expect(await organize()).toMatchObject({ status: 'completed', created: 1, assigned: 2, remaining: 0 })
  expect(seen).toEqual([old.id])
  const topics = await wiki.listTopics(tenant)
  expect(topics.find(t => t.title === '需求分析')?.cardCount).toBe(2)
})
