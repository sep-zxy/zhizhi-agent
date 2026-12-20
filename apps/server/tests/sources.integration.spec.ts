import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { mintPluginId, type SourceId } from '@zhizhi/brand'
import {
  RawSourceIdSchema, SourceDispositionSchema, SourceJobIdSchema, SourceOwnerIdSchema, SourcesFrontmatterSchema,
  SourceSummaryPageSchema, SourceTodoIdSchema,
} from '@zhizhi/contracts'
import { createDatabase, rawSources, todoItems, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp, type ServerDependencies } from '../src/app.ts'

const AuthSchema = z.object({ accessToken: z.string(), user: z.object({ userId: SourceOwnerIdSchema }) })
type TestAccount = z.infer<typeof AuthSchema>

const SourceSchema = z.object({
  id: RawSourceIdSchema,
  title: z.string(),
  disposition: SourceDispositionSchema,
  originAssetKey: z.string().nullable(),
  frontmatterJson: SourcesFrontmatterSchema,
  standardMarkdown: z.string(),
  todoId: SourceTodoIdSchema.optional(),
})
const SourceJobSchema = z.object({ jobId: SourceJobIdSchema, status: z.literal('queued') })
const SourceDetailSchema = z.object({ source: SourceSchema })
const SourceListSchema = z.object({ sources: z.array(SourceSchema) })
const ResultSchema = z.object({ sourceId: RawSourceIdSchema })
const ErrorSchema = z.object({ error: z.object({ code: z.string() }) })

describe('来源工作台与 PGlite、队列和对象存储', () => {
  let rootDir: string
  let dbHandle: DatabaseHandle
  let storage: LocalFsStorageProvider
  let deps: ServerDependencies
  let app: ReturnType<typeof createServerApp>
  let alice: TestAccount
  let bob: TestAccount

  function request(account: TestAccount, path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers)
    headers.set('authorization', `Bearer ${account.accessToken}`)
    return app.request(`/api/v1${path}`, { ...options, headers })
  }

  function json(method: 'POST' | 'PATCH', body: object): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  }

  async function register(name: string): Promise<TestAccount> {
    const response = await app.request('/api/v1/auth/register', json('POST', {
      email: `${name}@zhizhi.test`, displayName: name, password: 'password123',
    }))
    expect(response.status).toBe(201)
    return AuthSchema.parse(await response.json())
  }

  beforeAll(async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', '')
    vi.stubEnv('OPENAI_API_KEY', '')
    rootDir = await mkdtemp(join(tmpdir(), 'zhizhi-sources-integration-'))
    dbHandle = await createDatabase({ databaseUrl: 'memory://', dataDir: rootDir })
    await dbHandle.bootstrap()
    storage = new LocalFsStorageProvider(rootDir)
    deps = createDefaultDependencies(dbHandle, storage, 'test-secret-key-32-bytes-minimum!!', { ZHIZHI_MASTER_KEY: 'a'.repeat(64) })
    app = createServerApp(deps)
    alice = await register('alice-source')
    bob = await register('bob-source')
  }, 15_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    try {
      await dbHandle?.close()
    } finally {
      if (rootDir) await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('上传 Markdown 后保存原件和候选卡，并在 Wiki 入库事务中流转待学记录', async () => {
    const markdown = '# 集成示例\n\n## 原始文档\n\n资料用于测试来源落盘。'
    const form = new FormData()
    form.append('file', new Blob([markdown], { type: 'text/markdown' }), 'origin.md')
    form.set('titleHint', '上传测试')
    const upload = await request(alice, '/sources/upload', { method: 'POST', body: form })
    expect(upload.status).toBe(202)
    const { jobId } = SourceJobSchema.parse(await upload.json())
    const aliceTenant = { userId: alice.user.userId, role: 'user' as const }
    const job = await deps.jobs.runNextForTenant(aliceTenant, jobId)
    expect(job).toMatchObject({ status: 'succeeded', progress: 100, errorText: null })
    const { sourceId } = ResultSchema.parse(job?.result)

    const detail = await request(alice, `/sources/${sourceId}`)
    expect(detail.status).toBe(200)
    const { source } = SourceDetailSchema.parse(await detail.json())
    expect(source).toMatchObject({ title: '上传测试', disposition: 'wiki_card' })
    expect(source.originAssetKey).toMatch(new RegExp(`^u/${alice.user.userId}/originals/[^/]+\\.md$`))
    expect(source.standardMarkdown).toContain('资料用于测试来源落盘。')
    expect(source.frontmatterJson.wikiCardDrafts).toHaveLength(1)
    const draft = source.frontmatterJson.wikiCardDrafts?.[0]
    if (!draft || !source.originAssetKey) throw new Error('上传结果缺少原件或候选卡')
    expect(new TextDecoder().decode(await storage.get(alice.user.userId, source.originAssetKey))).toBe(markdown)

    const edited = await request(alice, `/sources/${sourceId}`, json('PATCH', { disposition: 'todo_queue' }))
    expect(edited.status).toBe(200)
    const { source: queued } = SourceDetailSchema.parse(await edited.json())
    if (!queued.todoId) throw new Error('待学记录未生成')
    expect(await (await request(alice, `/sources/${sourceId}`)).json()).toMatchObject({ source: { todoId: queued.todoId } })
    const repeated = await request(alice, `/sources/${sourceId}`, json('PATCH', { disposition: 'todo_queue' }))
    expect(repeated.status).toBe(200)
    expect(SourceDetailSchema.parse(await repeated.json()).source.todoId).toBe(queued.todoId)
    const save = json('POST', {
      title: draft.title,
      bodyMarkdown: draft.bodyMarkdown,
      sourceRefs: [{ sourceId, title: source.title, excerpt: '原始文档' }],
      todoId: queued.todoId,
      sourceDraftId: draft.draftId,
    })
    const saved = await request(alice, '/wiki/cards', save)
    expect(saved.status).toBe(201)
    const cardResponse = z.object({ card: z.object({ id: z.string(), title: z.string(), bodyMarkdown: z.string() }) })
    const { card } = cardResponse.parse(await saved.json())
    const retry = await request(alice, '/wiki/cards', save)
    expect(retry.status).toBe(201)
    expect(cardResponse.parse(await retry.json()).card).toEqual(card)
    const refreshed = await request(alice, `/sources/${sourceId}`)
    expect(SourceDetailSchema.parse(await refreshed.json()).source.frontmatterJson.wikiCardDrafts?.[0]?.savedCardId).toBe(card.id)
    expect((await request(bob, '/wiki/cards', save)).status).toBe(404)
    const todos = await withTenant(dbHandle, aliceTenant, db => db.select().from(todoItems)
      .where(and(eq(todoItems.userId, aliceTenant.userId), eq(todoItems.sourceId, sourceId))))
    expect(todos).toEqual([expect.objectContaining({ id: queued.todoId, status: 'promoted' })])

    const bobList = await request(bob, '/sources')
    expect(SourceListSchema.parse(await bobList.json()).sources).toEqual([])
    for (const [path, options] of [
      [`/sources/${sourceId}`, undefined],
      [`/sources/${sourceId}`, json('PATCH', { title: '不能跨租户修改' })],
      [`/jobs/${jobId}`, undefined],
      [`/jobs/${jobId}/cancel`, { method: 'POST' }],
      [`/jobs/${jobId}/retry`, { method: 'POST' }],
    ] satisfies [string, RequestInit | undefined][]) {
      const denied = await request(bob, path, options)
      expect(denied.status).toBe(404)
      expect(ErrorSchema.parse(await denied.json()).error.code).toBe('NOT_FOUND')
    }
    const deniedAsset = await request(bob, `/assets?key=${encodeURIComponent(source.originAssetKey)}`)
    expect(deniedAsset.status).toBe(403)
    expect(ErrorSchema.parse(await deniedAsset.json()).error.code).toBe('TENANT_ISOLATION_VIOLATION')
  })

  it('文字摘录在确认后可按正文查回，问答和历史引用只属于本账号', async () => {
    const submitted = await request(alice, '/sources/ingest', json('POST', {
      sourceType: 'chat_excerpt', rawText: '消息去重。事件编号使用唯一约束，写入与业务变更一起提交。', disposition: 'wiki_card',
    }))
    expect(submitted.status).toBe(202)
    const { jobId } = SourceJobSchema.parse(await submitted.json())
    const job = await deps.jobs.runNextForTenant({ userId: alice.user.userId, role: 'user' }, jobId)
    const { sourceId } = ResultSchema.parse(job?.result)
    const { source } = SourceDetailSchema.parse(await (await request(alice, `/sources/${sourceId}`)).json())
    const draft = source.frontmatterJson.wikiCardDrafts?.[0]
    if (!draft) throw new Error('没有生成候选卡')
    const progress = await (await request(alice, '/jobs?view=progress')).text()
    expect(progress).toContain(sourceId)
    expect(progress).not.toContain('唯一约束')
    expect(await (await request(alice, '/sources/pending')).json()).toMatchObject({ sources: [{ id: sourceId }] })
    expect(await (await request(bob, '/sources/pending')).json()).toEqual({ sources: [] })
    const drafts = '/sources/summaries?filter=drafts&q=' + encodeURIComponent('唯一约束')
    expect(await (await request(alice, drafts)).json()).toMatchObject({
      total: 1, counts: { all: 1, drafts: 1, excerpts: 1 }, sources: [{ id: sourceId, pendingCount: 1 }],
    })
    expect(await (await request(bob, drafts)).json()).toMatchObject({ sources: [], total: 0, counts: { all: 0, drafts: 0 } })
    const path = '/wiki/cards?q=' + encodeURIComponent('唯一约束')
    expect(await (await request(alice, path)).json()).toEqual({ cards: [] })
    const saved = await request(alice, '/wiki/cards', json('POST', {
      title: draft.title, bodyMarkdown: draft.bodyMarkdown,
      sourceDraftId: draft.draftId, sourceRefs: [{ sourceId, title: source.title }],
    }))
    const { card } = z.object({ card: z.object({ id: z.string() }) }).parse(await saved.json())
    expect(await (await request(alice, '/sources/pending')).json()).toEqual({ sources: [] })
    expect(await (await request(alice, drafts)).json()).toMatchObject({ sources: [], total: 0, counts: { all: 1, drafts: 0 } })
    expect(await (await request(alice, path)).json()).toMatchObject({ cards: [{ id: card.id }] })
    expect(await (await request(bob, path)).json()).toEqual({ cards: [] })
    const question = json('POST', { message: '唯一约束' })
    const answer = await (await request(alice, '/chat/turn', question)).text()
    expect(answer).toContain('"type":"citation"')
    expect(answer).toContain(card.id)
    expect(answer).toContain('"type":"done"')
    expect(await (await request(alice, '/chat/latest')).json()).toMatchObject({ messages: [
      { role: 'user', content: '唯一约束' },
      { role: 'assistant', citations: [{ kind: 'wiki_card', id: card.id }] },
    ] })
    expect(await (await request(bob, '/chat/latest')).json()).toEqual({ sessionId: null, messages: [] })
    expect(await (await request(bob, '/chat/turn', question)).text()).not.toContain(card.id)
  })

  it('来源目录跨页检索完整导读和原文，只返回命中片段，页码越界仍保留计数', async () => {
    const account = await register('catalog')
    const tenant = { userId: account.user.userId, role: 'user' as const }
    const marker = 'a_B%17'
    const paragraph = '这一段说明背景和适用条件。'.repeat(150)
    const ids: SourceId[] = []
    for (const text of [paragraph + marker, '原始笔记']) {
      const result = await deps.ingestPipeline.run({
        tenant, input: { sourceType: 'chat_excerpt', rawText: text }, disposition: 'archive_only',
        pluginId: mintPluginId('pasted-text'),
      })
      ids.push(result.sourceId)
      if (text === '原始笔记') {
        await withTenant(dbHandle, tenant, async (db) => {
          await db.update(rawSources).set({
            frontmatterJson: { ...result.document.frontmatter, readingGuide: '# 导读\n\n## 视频基本信息\n\n- UP 主：示例\n\n## 如何理解限制\n\n' + paragraph + marker },
          }).where(and(eq(rawSources.userId, tenant.userId), eq(rawSources.id, result.sourceId)))
        })
      }
    }
    const list = async (page: number) => {
      const params = new URLSearchParams({ q: marker.toLowerCase(), pageSize: '1', page: String(page), sort: 'oldest' })
      const response = await request(account, '/sources/summaries?' + params.toString())
      expect(response.status).toBe(200)
      return SourceSummaryPageSchema.parse(await response.json())
    }
    const overview = await request(account, '/sources/summaries')
    const catalog = SourceSummaryPageSchema.parse(await overview.json())
    expect(catalog.sources.find(item => item.hasGuide)?.summary).toMatch(/^如何理解限制 这一段说明背景/)
    const first = await list(1)
    const second = await list(2)
    expect(first).toMatchObject({ total: 2, sources: [{ id: ids[0], summaryFrom: 'original' }] })
    expect(second).toMatchObject({ total: 2, sources: [{ id: ids[1], summaryFrom: 'guide', hasGuide: true }] })
    for (const item of [...first.sources, ...second.sources]) {
      expect(item.summary).toContain(marker)
      expect(item.summary.length).toBeLessThanOrEqual(180)
    }
    expect(await list(3)).toMatchObject({ sources: [], total: 2, counts: { all: 2, excerpts: 2 } })
    expect((await request(account, '/sources/summaries?pageSize=101')).status).toBe(400)
  })

  it('编辑标题、正文并移除配图时删除独占文件，保留 Wiki 和其他来源正在引用的图片', async () => {
    const pluginId = mintPluginId('integration-images')
    const unique = Uint8Array.of(1, 10, 20)
    const sharedSource = Uint8Array.of(2, 10, 20)
    const sharedWiki = Uint8Array.of(3, 10, 20)
    const dispose = deps.plugins.register({
      pluginId,
      displayName: '配图测试插件',
      mode: 'in_process',
      supportedTypes: ['web_article'],
      needsSubLoop: false,
      healthcheck: () => Promise.resolve({ ok: true }),
      preflight: () => Promise.resolve({ requiresSubLoop: false, estimatedChars: 18 }),
      extract(input) {
        const title = input.titleHint ?? '配图来源'
        const binaryAssets = (title === '引用来源' ? [sharedSource] : [unique, sharedSource, sharedWiki])
          .map(data => ({ name: 'fixture.png', contentType: 'image/png', data, caption: `图片 ${data[0]}` }))
        return Promise.resolve({ title, originKind: 'web', originLabel: '本地测试', anchors: [], rawBody: '图文资料', binaryAssets })
      },
    })
    const tenant = { userId: alice.user.userId, role: 'user' as const }
    try {
      const first = await deps.ingestPipeline.run({ tenant, input: { sourceType: 'web_article' }, disposition: 'wiki_card', pluginId })
      await deps.ingestPipeline.run({
        tenant, input: { sourceType: 'web_article', titleHint: '引用来源' }, disposition: 'archive_only', pluginId,
      })
      const [uniqueAsset, sharedSourceAsset, sharedWikiAsset] = first.document.frontmatter.assets
      if (!uniqueAsset || !sharedSourceAsset || !sharedWikiAsset) throw new Error('缺少测试配图')
      const list = await request(alice, '/sources/summaries?filter=articles&q=' + encodeURIComponent('配图来源'))
      expect(await list.json()).toMatchObject({ sources: [{ id: first.sourceId, thumbnailUrl: uniqueAsset.url, assetCount: 3 }] })
      const card = await request(alice, '/wiki/cards', json('POST', {
        title: '使用配图的知识卡',
        bodyMarkdown: `保留这张图：\n\n![共享](${sharedWikiAsset.url})`,
        sourceRefs: [{ sourceId: first.sourceId, title: '配图来源' }],
      }))
      expect(card.status).toBe(201)

      const update = await request(alice, `/sources/${first.sourceId}`, json('PATCH', {
        title: '编辑后的标题',
        standardMarkdown: `更新后的正文\n\n![待删除](${uniqueAsset.url})`,
        removeAssetKeys: [uniqueAsset.id],
      }))
      expect(update.status).toBe(200)
      const { source } = SourceDetailSchema.parse(await update.json())
      expect(source.title).toBe('编辑后的标题')
      expect(source.standardMarkdown).toBe('更新后的正文')
      expect(source.frontmatterJson.assets).toEqual([])
      expect(source.frontmatterJson.wikiCardDrafts?.[0]?.bodyMarkdown).not.toContain('asset://')
      await expect(storage.get(tenant.userId, uniqueAsset.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(storage.get(tenant.userId, sharedSourceAsset.id)).resolves.toEqual(sharedSource)
      await expect(storage.get(tenant.userId, sharedWikiAsset.id)).resolves.toEqual(sharedWiki)
    } finally {
      dispose()
    }
  })
})
