import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SubLoopRegistry, fauxAssistantMessage, fauxToolCall, runPiSubAgentLoop, runPiSubLoopTask,
  type AgentEvent, type SubLoopContext, type SubLoopId,
} from '@zhizhi/agent-runtime'
import { mintCardId, mintPluginId, mintUserId } from '@zhizhi/brand'
import type { AsrProvider, TranscriptSegment } from '@zhizhi/cap-asr'
import type { KeyframeExtractor } from '@zhizhi/cap-media-frames'
import { StandardMarkdownDocumentSchema, WikiLookupResultSchema, type TenantContext } from '@zhizhi/contracts'
import { chatMessages, createDatabase, todoItems, userApiKeys, users, wikiCards, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'
import {
  SourcePluginRegistry,
  type RawExtractedBundle,
  type RawIngestInput,
  type SourcePlugin,
} from '@zhizhi/plugin-sdk'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { IngestJobPayloadSchema, IngestPipelineService, createIngestToCardsSpec } from '../src/index.ts'

const textInput: RawIngestInput = { sourceType: 'web_article', rawText: '这是待整理的文章。' }
const textBundle = {
  title: '文章标题',
  originKind: 'web',
  originLabel: '文章测试站',
  originUrl: 'https://example.com/article',
  anchors: [],
  rawBody: '先理解概念，再进行应用。',
  candidateTopics: ['学习'],
} satisfies RawExtractedBundle
const videoInput: RawIngestInput = {
  sourceType: 'video_note',
  url: 'https://example.com/video',
  metadata: { author: '视频作者' },
}
const videoBundle = {
  title: '视频标题',
  originKind: 'video',
  originLabel: '视频测试站',
  originUrl: 'https://example.com/video',
  anchors: ['00:02'],
  rawBody: '这是视频简介。',
  mediaRef: { kind: 'video', remoteUrl: 'https://example.com/video.mp4', durationSec: 20 },
  fallbackCoverUrl: 'https://example.com/cover.jpg',
  needsAsr: true,
  needsKeyframes: true,
} satisfies RawExtractedBundle
const fauxRoute = { provider: 'zhizhi-faux', modelId: 'zhizhi-dev-mock' }
const imageBytes = Uint8Array.of(10, 20, 30)

function cardBody(definition: string, mechanics: string, anchor: string): string {
  return [
    `## 核心定义与解决的问题\n\n${definition}`,
    `## 关键机制与权衡\n\n${mechanics}`,
    '## 边界条件与常见误区\n\n先核对现场条件，再应用结论。',
    `## 来源锚点\n\n${anchor}`,
  ].join('\n\n')
}

function createPlugin(overrides: Partial<SourcePlugin> = {}): SourcePlugin {
  return {
    pluginId: mintPluginId('test-source'),
    displayName: '测试来源插件',
    mode: 'in_process',
    supportedTypes: ['web_article'],
    needsSubLoop: false,
    async healthcheck() {
      return { ok: true }
    },
    async preflight() {
      return { requiresSubLoop: false, estimatedChars: textBundle.rawBody.length }
    },
    async extract() {
      return textBundle
    },
    ...overrides,
  }
}

describe('IngestJobPayloadSchema', () => {
  it('defaults to archiving, strips untrusted tenant data and validates job options', () => {
    expect(IngestJobPayloadSchema.parse({
      tenant: { userId: 'ignored' },
      input: { ...textInput, userId: 'ignored' },
    })).toEqual({ input: textInput, disposition: 'archive_only' })
    expect(IngestJobPayloadSchema.safeParse({ input: { sourceType: 'unsupported' } }).success).toBe(false)
    expect(IngestJobPayloadSchema.safeParse({ input: textInput, maxKeyframes: 0 }).success).toBe(false)
    expect(IngestJobPayloadSchema.safeParse({ input: textInput, pluginId: ' ' }).success).toBe(false)
    expect(IngestJobPayloadSchema.safeParse({ input: textInput, disposition: 'publish' }).success).toBe(false)
  })
})

describe('IngestPipelineService', () => {
  let rootDir: string
  let dbHandle: DatabaseHandle
  let storage: LocalFsStorageProvider
  let tenant: TenantContext
  let otherTenant: TenantContext
  let plugins: SourcePluginRegistry

  beforeAll(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'zhizhi-ingest-'))
    dbHandle = await createDatabase({ databaseUrl: 'memory://', dataDir: rootDir })
    await dbHandle.bootstrap()
    storage = new LocalFsStorageProvider(rootDir)
  }, 15_000)

  afterAll(async () => {
    try {
      await dbHandle?.close()
    } finally {
      if (rootDir) await rm(rootDir, { recursive: true, force: true })
    }
  })

  beforeEach(async () => {
    tenant = { userId: mintUserId(), role: 'user' }
    otherTenant = { userId: mintUserId(), role: 'user' }
    for (const ctx of [tenant, otherTenant]) {
      await withTenant(dbHandle, ctx, async (db) => {
        await db.insert(users).values({
          id: ctx.userId,
          email: `${ctx.userId}@example.com`,
          displayName: '测试用户',
          passwordHash: 'unused',
        })
      })
    }
    plugins = new SourcePluginRegistry()
  })

  it('补齐字幕和关键帧，Pi 子循环使用预定附件地址并在归档时落盘', async () => {
    const segments: TranscriptSegment[] = [{ startSec: 2, endSec: 5, text: '先理解基础概念。' }]
    const asr: AsrProvider = {
      providerId: 'test-asr',
      supportsTimestamps: true,
      healthcheck: vi.fn(async () => ({ ok: true })),
      transcribe: vi.fn(async () => ({ providerId: 'test-asr', fullText: '先理解基础概念。', segments })),
    }
    const keyframes: KeyframeExtractor = {
      async healthcheck() {
        return { ok: true }
      },
      extractKeyframes: vi.fn<KeyframeExtractor['extractKeyframes']>(async () => [{
        name: 'frame.jpg',
        contentType: 'image/jpeg',
        data: imageBytes,
        caption: '概念图',
        timestampSec: 2,
        strategy: 'L1_timestamp',
      }]),
    }
    const signal = new AbortController().signal
    const onProgress = vi.fn()
    const preflight = vi.fn(async () => ({ requiresSubLoop: true, estimatedChars: 80, warningMessage: '估算提示' }))
    const extract = vi.fn(async () => videoBundle)
    plugins.register(createPlugin({ supportedTypes: ['video_note'], needsSubLoop: true, preflight, extract }))
    const subLoopRunner = vi.fn<typeof runPiSubLoopTask>(async (params) => {
      expect(params.userPrompt).toContain('视频作者')
      expect(params.userPrompt).toContain(videoBundle.originLabel)
      const assetKey = params.userPrompt.match(/asset:\/\/(u\/[^)]+)\)/)?.[1]
      if (!assetKey) throw new Error('解析子循环未收到预定的关键帧引用')
      expect(assetKey).toBe(storage.describe(tenant.userId, 'frame.jpg', imageBytes, 'image/jpeg').key)
      await expect(storage.get(tenant.userId, assetKey)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      return runPiSubLoopTask(params)
    })
    const service = new IngestPipelineService({
      dbHandle,
      storage,
      plugins,
      asr,
      keyframes,
      subLoopRunner,
      defaultSubLoopModelRoute: fauxRoute,
    })

    const result = await service.run({ tenant, input: videoInput, disposition: 'archive_only', signal, onProgress, maxKeyframes: 2 })

    expect(preflight).toHaveBeenCalledWith(videoInput, tenant)
    expect(extract).toHaveBeenCalledWith(videoInput, tenant, { signal, onProgress, capabilities: { asr, keyframes } })
    expect(asr.healthcheck).toHaveBeenCalledOnce()
    expect(asr.transcribe).toHaveBeenCalledWith({
      media: videoBundle.mediaRef,
      context: { title: videoBundle.title, rawBody: videoBundle.rawBody, topics: [] },
      signal,
    })
    expect(vi.mocked(keyframes.extractKeyframes).mock.calls[0]?.[0]).toMatchObject({
      media: videoBundle.mediaRef,
      transcript: segments,
      fallbackCoverUrl: videoBundle.fallbackCoverUrl,
      maxFrames: 2,
      signal,
    })
    const subLoopCall = subLoopRunner.mock.calls[0]?.[0]
    expect(subLoopCall?.modelRoute).toEqual(fauxRoute)
    expect(subLoopCall?.userPrompt).toContain('[00:02–00:05] 先理解基础概念。')
    expect(result.warnings).toEqual(['估算提示'])
    expect(StandardMarkdownDocumentSchema.safeParse(result.document).success).toBe(true)
    expect(result.document.frontmatter.parseTrace.subLoopModel).toBe(fauxRoute.modelId)
    const [asset] = result.document.frontmatter.assets
    expect(asset).toMatchObject({ caption: '概念图', timestampSec: 2 })
    if (!asset) throw new Error('未保存关键帧')
    expect(asset.url).toBe(`asset://${asset.id}`)
    expect(asset.id).toMatch(new RegExp(`^u/${tenant.userId}/assets/[^/]+\\.jpg$`))
    expect(await readFile(join(rootDir, asset.id))).toEqual(Buffer.from(imageBytes))
    const persisted = await service.getSourceByTenant(tenant, result.sourceId)
    expect(persisted).toMatchObject({
      id: result.sourceId,
      userId: tenant.userId,
      frontmatterJson: result.document.frontmatter,
      standardMarkdown: result.document.bodyMarkdown,
    })
    expect(persisted?.contentHash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('ASR 不可用时保留原文，仍可将无字幕媒体交给关键帧兜底', async () => {
    plugins.register(createPlugin({ supportedTypes: ['video_note'], async extract() { return videoBundle } }))
    const keyframes: KeyframeExtractor = {
      async healthcheck() {
        return { ok: true }
      },
      extractKeyframes: vi.fn(async () => []),
    }
    const subLoopRunner = vi.fn<typeof runPiSubLoopTask>()
    const service = new IngestPipelineService({ dbHandle, storage, plugins, keyframes, subLoopRunner })

    const result = await service.run({ tenant, input: videoInput, disposition: 'archive_only' })

    expect(result.warnings).toEqual([expect.stringContaining('ASR')])
    expect(result.document.bodyMarkdown).toContain(videoBundle.rawBody)
    expect(vi.mocked(keyframes.extractKeyframes).mock.calls[0]?.[0]).toMatchObject({
      media: videoBundle.mediaRef,
      fallbackCoverUrl: videoBundle.fallbackCoverUrl,
    })
    expect(subLoopRunner).not.toHaveBeenCalled()
  })

  it('ASR 执行失败时降级，但取消转写时不继续写入来源', async () => {
    const controller = new AbortController()
    const cancelled = new Error('采集已取消')
    const asr: AsrProvider = {
      providerId: 'test-asr',
      supportsTimestamps: true,
      async healthcheck() {
        return { ok: true }
      },
      async transcribe({ signal }) {
        if (signal === controller.signal) controller.abort(cancelled)
        throw new Error('ASR 暂不可用')
      },
    }
    plugins.register(createPlugin({
      supportedTypes: ['video_note'],
      async extract() {
        return { ...videoBundle, needsKeyframes: false }
      },
    }))
    const service = new IngestPipelineService({ dbHandle, storage, plugins, asr })

    const degraded = await service.run({ tenant, input: videoInput, disposition: 'archive_only' })
    expect(degraded.document.bodyMarkdown).toContain(videoBundle.rawBody)
    expect(degraded.warnings).toEqual([expect.stringContaining('ASR 转写失败')])

    await expect(service.run({ tenant: otherTenant, input: videoInput, disposition: 'archive_only', signal: controller.signal }))
      .rejects.toBe(cancelled)
    expect(await service.listSourcesByTenant(otherTenant)).toEqual([])
  })

  it('来源写入按租户与内容幂等，待学不重复追加，知识卡仅返回待保存草稿', async () => {
    plugins.register(createPlugin())
    const service = new IngestPipelineService({ dbHandle, storage, plugins })

    const queued = await service.run({ tenant, input: textInput, disposition: 'todo_queue' })
    const repeated = await service.run({ tenant, input: textInput, disposition: 'todo_queue' })
    const draft = await service.run({ tenant, input: textInput, disposition: 'wiki_card' })
    const other = await service.run({ tenant: otherTenant, input: textInput, disposition: 'archive_only' })
    const firstRow = await service.getSourceByTenant(tenant, queued.sourceId)
    const otherRow = await service.getSourceByTenant(otherTenant, other.sourceId)

    expect(other.sourceId).not.toBe(queued.sourceId)
    expect(otherRow?.contentHash).toBe(firstRow?.contentHash)
    expect(repeated.sourceId).toBe(queued.sourceId)
    expect(draft.wikiCardDraft).toEqual({
      title: textBundle.title,
      bodyMarkdown: draft.document.bodyMarkdown,
      sourceId: queued.sourceId,
      requiresUserSave: true,
    })
    expect(draft.document.frontmatter.sourceId).toBe(queued.sourceId)
    expect(await service.listSourcesByTenant(tenant)).toEqual([expect.objectContaining({
      id: queued.sourceId,
      disposition: 'wiki_card',
      frontmatterJson: { ...draft.document.frontmatter, wikiCardDrafts: draft.wikiCardDrafts },
    })])
    await withTenant(dbHandle, tenant, async (db) => {
      const todos = await db.select().from(todoItems).where(eq(todoItems.userId, tenant.userId))
      expect(todos).toEqual([expect.objectContaining({ sourceId: queued.sourceId, title: textBundle.title, status: 'pending' })])
      const cards = await db.select().from(wikiCards).where(eq(wikiCards.userId, tenant.userId))
      expect(cards).toEqual([])
    })
  })

  it('队列使用已认证租户、上报中间进度，并在任务成功后写入 100', async () => {
    const jobs = new DbJobQueue(dbHandle)
    const plugin = createPlugin({
      pluginId: mintPluginId('explicit-plugin'),
      match: () => false,
      async extract(_input, ctx, runtime) {
        expect(ctx).toEqual(tenant)
        await runtime?.onProgress?.('fetching_meta', 25)
        const [running] = await jobs.listByTenant(tenant)
        expect(running).toMatchObject({ status: 'running', progress: 25 })
        return textBundle
      },
    })
    plugins.register(plugin)
    const service = new IngestPipelineService({ dbHandle, storage, plugins })
    const dispose = service.registerJobHandler(jobs)
    try {
      const id = await jobs.enqueue(tenant, {
        jobType: 'ingest_sub_loop',
        payload: { input: textInput, pluginId: plugin.pluginId, tenant: otherTenant },
      })
      expect(await jobs.runNextForTenant(otherTenant)).toBeNull()
      const run = await jobs.runNextForTenant(tenant)
      expect(run).toMatchObject({ id, status: 'succeeded', progress: 100 })
      const [source] = await service.listSourcesByTenant(tenant)
      expect(source).toMatchObject({ pluginId: plugin.pluginId, disposition: 'archive_only' })
      const [persistedJob] = await jobs.listByTenant(tenant)
      expect(persistedJob).toMatchObject({
        id,
        status: 'succeeded',
        progress: 100,
      })
      expect(persistedJob?.result?.['sourceId']).toBe(source?.id)
      const invalidId = await jobs.enqueue(tenant, {
        jobType: 'ingest_sub_loop',
        payload: { input: { sourceType: 'unsupported' } },
        maxAttempts: 1,
      })
      expect(await jobs.runNextForTenant(tenant)).toMatchObject({
        id: invalidId,
        status: 'failed',
        errorText: 'Invalid ingest job payload',
      })
    } finally {
      dispose()
    }
  })

  it('按租户和场景分别解密模型与 B 站凭证，离线租户用默认路由且原文不写入对话', async () => {
    const secrets = new Map<
      string,
      { readonly tenant: TenantContext; readonly scene: 'sub_loop' | 'bilibili_cookie'; readonly plaintext: string }
    >([
      ['cipher-model', { tenant, scene: 'sub_loop', plaintext: 'test-key' }],
      ['cipher-bilibili', { tenant, scene: 'bilibili_cookie', plaintext: '{"sessdata":"bili-test-key"}' }],
    ])
    const decryptSecret = vi.fn<NonNullable<ConstructorParameters<typeof IngestPipelineService>[0]['decryptSecret']>>(
      (ciphertext, context, scene) => {
        const expected = secrets.get(ciphertext)
        expect(expected).toMatchObject({ tenant: context, scene })
        if (!expected) throw new Error('未配置的测试密文')
        return expected.plaintext
      },
    )
    const receivedSecrets: (string | undefined)[] = []
    plugins.register(createPlugin({
      needsSubLoop: true,
      async extract(_input, _context, runtime) {
        receivedSecrets.push(await runtime?.resolveIntegrationSecret?.('bilibili_cookie'))
        return textBundle
      },
    }))
    const subLoopRunner = vi.fn<typeof runPiSubLoopTask>(async () => ({
      text: '```markdown\n# 整理结果\n```',
      modelId: 'test-model',
      provider: 'test-provider',
      tokensUsed: 12,
      isFaux: true,
    }))
    await withTenant(dbHandle, tenant, async (db) => {
      await db.insert(userApiKeys).values([
        {
          id: `${tenant.userId}-main`,
          userId: tenant.userId,
          scene: 'main_loop',
          provider: 'ignored',
          modelId: 'ignored',
          encryptedSecret: 'ignored',
        },
        {
          id: `${tenant.userId}-sub`,
          userId: tenant.userId,
          scene: 'sub_loop',
          provider: 'test-provider',
          modelId: 'test-model',
          baseUrl: 'https://example.com/v1',
          encryptedSecret: 'cipher-model',
        },
        {
          id: `${tenant.userId}-bilibili`,
          userId: tenant.userId,
          scene: 'bilibili_cookie',
          provider: 'bilibili',
          modelId: 'bilibili',
          encryptedSecret: 'cipher-bilibili',
        },
      ])
    })
    const service = new IngestPipelineService({
      dbHandle, storage, plugins, subLoopRunner, decryptSecret, defaultSubLoopModelRoute: fauxRoute,
    })

    const result = await service.run({ tenant, input: textInput, disposition: 'archive_only' })
    await service.run({ tenant: otherTenant, input: textInput, disposition: 'archive_only' })

    expect(subLoopRunner).toHaveBeenNthCalledWith(1, expect.objectContaining({
      modelRoute: { provider: 'test-provider', modelId: 'test-model', baseUrl: 'https://example.com/v1', apiKey: 'test-key' },
    }))
    expect(subLoopRunner).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelRoute: fauxRoute }))
    expect(receivedSecrets).toEqual(['{"sessdata":"bili-test-key"}', undefined])
    expect(decryptSecret).toHaveBeenCalledTimes(2)
    expect(result.document.bodyMarkdown).toBe('# 整理结果')
    expect(result.document.frontmatter.parseTrace).toMatchObject({ subLoopModel: 'test-model', tokensUsed: 12 })
    expect(JSON.stringify(result)).not.toContain('test-key')
    expect(JSON.stringify(result)).not.toContain('cipher-model')
    await withTenant(dbHandle, tenant, async (db) => {
      expect(await db.select().from(chatMessages).where(eq(chatMessages.userId, tenant.userId))).toEqual([])
    })
  })

  it('长文档在新 Pi 子代理中归并，保留多个候选卡、锚点和有效附件并落库', async () => {
    const first = `${'第一章详细说明。'.repeat(575)}\n\n![内嵌图片](asset://image.png)`
    const second = `${'第二章专项示例。'.repeat(575)}\n\n![跨租户](asset://u/wrong-user/assets/secret.png)`
    plugins.register(createPlugin({
      supportedTypes: ['local_file'],
      needsSubLoop: true,
      async extract(input) {
        const firstSection = input.titleHint === '短文档' ? '简短的第一章' : first
        const secondSection = input.titleHint === '短文档' ? '简短的第二章' : second
        return {
          ...textBundle,
          rawBody: `${firstSection}\n\n${secondSection}`,
          chunks: [
            { chunkIndex: 0, headingPath: ['第一章'], anchorLabel: 'P1', markdown: firstSection },
            { chunkIndex: 1, headingPath: ['第二章'], anchorLabel: 'P2', markdown: secondSection },
          ],
          binaryAssets: [{ name: 'image.png', contentType: 'image/png', data: imageBytes }],
        }
      },
    }))
    const subLoopRunner = vi.fn(runPiSubLoopTask)
    const subAgentRunner = vi.fn(runPiSubAgentLoop)
    const service = new IngestPipelineService({
      dbHandle, storage, plugins, defaultSubLoopModelRoute: fauxRoute, subLoopRunner, subAgentRunner,
    })
    const result = await service.run({ tenant, input: { sourceType: 'local_file' }, disposition: 'wiki_card' })
    expect(subLoopRunner).toHaveBeenCalledTimes(2)
    expect(subLoopRunner.mock.calls.every(([call]) => call.userPrompt.length <= 5_000)).toBe(true)
    expect(subAgentRunner).toHaveBeenCalledOnce()
    expect(result.wikiCardDrafts).toMatchObject([
      { title: '第一章', excerptAnchor: 'P1', requiresUserSave: true },
      { title: '第二章', excerptAnchor: 'P2', requiresUserSave: true },
    ])
    const [firstDraft] = result.wikiCardDrafts
    expect(result.wikiCardDraft).toEqual({
      title: firstDraft?.title, bodyMarkdown: firstDraft?.bodyMarkdown, sourceId: result.sourceId, requiresUserSave: true,
    })
    expect(firstDraft?.bodyMarkdown).toContain(result.document.frontmatter.assets[0]?.url)
    expect(JSON.stringify(result)).not.toContain('wrong-user')
    const persisted = await service.getSourceByTenant(tenant, result.sourceId)
    expect(persisted?.frontmatterJson).toMatchObject({ sourceId: result.sourceId, wikiCardDrafts: result.wikiCardDrafts })

    const explicitSplit = await service.run({
      tenant, input: { sourceType: 'local_file', titleHint: '短文档' }, disposition: 'wiki_card', draftSplit: true,
    })
    expect(explicitSplit.wikiCardDrafts.map(draft => draft.title)).toEqual(['第一章', '第二章'])
  })

  it('双租户不可跨读来源和资产，同内容可在不同租户各自归档', async () => {
    plugins.register(createPlugin({
      async extract() {
        return { ...textBundle, binaryAssets: [{ name: 'image.png', contentType: 'image/png', data: imageBytes }] }
      },
    }))
    const service = new IngestPipelineService({ dbHandle, storage, plugins })
    const first = await service.run({ tenant, input: textInput, disposition: 'archive_only' })
    const [asset] = first.document.frontmatter.assets
    if (!asset) throw new Error('未保存图文附件')

    expect(first.document.bodyMarkdown).toContain(asset.url)
    expect(await service.listSourcesByTenant(otherTenant)).toEqual([])
    expect(await service.getSourceByTenant(otherTenant, first.sourceId)).toBeNull()
    expect(await storage.get(tenant.userId, asset.id)).toEqual(imageBytes)
    await expect(storage.get(otherTenant.userId, asset.id)).rejects.toMatchObject({ code: 'TENANT_ISOLATION_VIOLATION' })

    const second = await service.run({ tenant: otherTenant, input: textInput, disposition: 'archive_only' })
    expect(second.sourceId).not.toBe(first.sourceId)
    expect(second.document.frontmatter.assets[0]?.id).toMatch(new RegExp(`^u/${otherTenant.userId}/assets/`))
    expect(await service.getSourceByTenant(tenant, second.sourceId)).toBeNull()
  })

  it('拒绝不符合标准文档 Schema 的结果，且不写入来源', async () => {
    plugins.register(createPlugin({ needsSubLoop: true }))
    const subLoopRunner = vi.fn<typeof runPiSubLoopTask>(async () => ({
      text: '  ',
      modelId: 'test-model',
      provider: 'test-provider',
      tokensUsed: 0,
      isFaux: true,
    }))
    const service = new IngestPipelineService({ dbHandle, storage, plugins, subLoopRunner })

    await expect(service.run({ tenant, input: textInput, disposition: 'todo_queue' }))
      .rejects.toMatchObject({ code: 'SCHEMA_INVALID' })
    expect(await service.listSourcesByTenant(tenant)).toEqual([])
  })

  it('保留完整转写和独立导读，制卡失败也可从来源回看导读', async () => {
    const transcript = [
      { startSec: 1, endSec: 10, text: '先读水温。' },
      { startSec: 21, endSec: 29, text: '探头故障时要人工复测。' },
    ]
    plugins.register(createPlugin({
      supportedTypes: ['video_note'], needsSubLoop: true,
      async extract() { return { ...textBundle, transcript } },
    }))
    const guide = '## 水温检查\n\n[00:01] 先读水温。[00:21] 探头故障时改为人工复测。'
    const subLoops = new SubLoopRegistry()
    const service = new IngestPipelineService({
      dbHandle, storage, plugins, subLoops,
      defaultSubLoopModelRoute: { provider: 'test-guide', modelId: 'guide', baseUrl: 'https://example.com' },
      async subLoopRunner({ userPrompt }) {
        expect(userPrompt).toContain('先读水温。')
        expect(userPrompt).toContain('[00:21–00:29]')
        return { isFaux: false, text: guide, tokensUsed: 12, provider: 'test-guide', modelId: 'guide' }
      },
    })
    await expect(service.run({ tenant, input: videoInput, disposition: 'wiki_card' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const [source] = await service.listSourcesByTenant(tenant)
    expect(source?.standardMarkdown).toContain('探头故障时要人工复测。')
    expect(source?.standardMarkdown).not.toContain(guide)
    expect(source?.frontmatterJson).toMatchObject({ readingGuide: guide })
    expect(source?.frontmatterJson).not.toHaveProperty('wikiCardDrafts')
  })

  it('routes short video_note under 6,000 chars through ingest_to_cards sub-loop instead of copying raw body', async () => {
    const rawBody = '大家好，今天先聊聊近况。回到主题：定期检查并记录水温，可以及时发现异常。'
    const asset = storage.describe(tenant.userId, 'water.png', imageBytes, 'image/png')
    plugins.register(createPlugin({
      supportedTypes: ['video_note'], needsSubLoop: true,
      async extract() {
        return {
          title: '短视频记录', originKind: 'bilibili_video', originLabel: 'B 站测试视频', anchors: ['00:03'], rawBody,
          binaryAssets: [{ name: 'water.png', contentType: 'image/png', data: imageBytes }],
          transcript: [{ startSec: 3, endSec: 8, text: '检查水温并记录，及时发现异常。' }],
        }
      },
    }))
    const subLoops = new SubLoopRegistry()
    const draft = {
      title: '定期水温监测', bodyMarkdown: cardBody('用定时记录发现水温异常。', `![水温检查图](${asset.assetUrl})`, '00:03'),
      candidateTopics: ['水温监测'],
    }
    subLoops.register({
      ...createIngestToCardsSpec(dbHandle),
      buildFauxResponses: () => [fauxAssistantMessage([fauxToolCall('submit_ingest_cards', { drafts: [draft] })])],
    })
    const run = vi.spyOn(subLoops, 'run')
    const service = new IngestPipelineService({ dbHandle, storage, plugins, subLoops, defaultSubLoopModelRoute: fauxRoute })

    const result = await service.run({ tenant, input: videoInput, disposition: 'wiki_card' })
    const persisted = await service.getSourceByTenant(tenant, result.sourceId)

    expect(run).toHaveBeenCalledExactlyOnceWith('ingest_to_cards', expect.anything(), { tenant, modelRoute: fauxRoute })
    expect(persisted?.standardMarkdown).toBe(result.document.bodyMarkdown)
    expect(persisted?.standardMarkdown).toContain(rawBody)
    expect(persisted?.standardMarkdown).toContain('[00:03–00:08] 检查水温并记录，及时发现异常。')
    expect(result.wikiCardDrafts).toMatchObject([draft])
    expect(result.wikiCardDrafts[0]?.title).not.toBe(result.document.frontmatter.title)
    expect(result.wikiCardDrafts[0]?.bodyMarkdown).not.toBe(persisted?.standardMarkdown)
    expect(result.wikiCardDrafts[0]?.bodyMarkdown).toContain(asset.assetUrl)
  })

  it('uses outline + section tools and lookup_wiki_index in ingest_to_cards without batch-fragmenting long docs', async () => {
    const title = '温室水温监测'
    const cards = [{ id: mintCardId(), tenant }, { id: mintCardId(), tenant: otherTenant }]
    const cardExisting = cards[0]
    const cardOther = cards[1]
    if (!cardExisting || !cardOther) throw new Error('测试卡片未初始化')
    for (const card of cards) {
      await withTenant(dbHandle, card.tenant, async (db) => {
        await db.insert(wikiCards).values({
          id: card.id, userId: card.tenant.userId, title, summary: '旧版水温采样规程。',
          filePath: `u/${card.tenant.userId}/wiki/${card.id}.md`, contentHash: 'fixture',
        })
      })
    }
    const chunks = Array.from({ length: 12 }, (_, chunkIndex) => ({
      chunkIndex, headingPath: [chunkIndex < 6 ? '采样' : '复测'], anchorLabel: `P${chunkIndex + 1}`,
      markdown: (chunkIndex < 6 ? '探头在固定点定时取样。' : '发现异常后用备用仪表复核。').repeat(200),
    }))
    plugins.register(createPlugin({
      supportedTypes: ['local_file'], needsSubLoop: true,
      async extract() {
        return { ...textBundle, title, chunks, rawBody: chunks.map(chunk => chunk.markdown).join('\n\n') }
      },
    }))
    const events: AgentEvent[] = []
    const subLoops = new class extends SubLoopRegistry {
      override run<TOutput>(id: SubLoopId, input: unknown, ctx: SubLoopContext) {
        return super.run<TOutput>(id, input, { ...ctx, onEvent: event => events.push(event) })
      }
    }()
    subLoops.register({
      ...createIngestToCardsSpec(dbHandle),
      buildFauxResponses: () => [
        fauxAssistantMessage([fauxToolCall('list_source_outline', {}), fauxToolCall('lookup_wiki_index', { query: title })]),
        fauxAssistantMessage([fauxToolCall('read_source_section', { sectionIndex: 0 }), fauxToolCall('read_source_section', { sectionIndex: 6 })]),
        (context) => {
          const lookupMessage = context.messages.find(message => message.role === 'toolResult' && message.toolName === 'lookup_wiki_index')
          const content = lookupMessage?.role === 'toolResult' ? lookupMessage.content[0] : undefined
          if (content?.type !== 'text') throw new Error('模型上下文缺少 Wiki 索引')
          const [matched] = WikiLookupResultSchema.parse(JSON.parse(content.text)).cards
          if (!matched) throw new Error('没有命中当前租户的 Wiki 卡片')
          return fauxAssistantMessage([fauxToolCall('submit_ingest_cards', { drafts: [
            {
              title: '固定点定时采样', bodyMarkdown: cardBody('建立对照时间序列。', '固定探头位置和采样间隔。', 'P1–P6'),
              candidateTopics: ['采样'], actionHint: 'append_existing', targetCardId: matched.id,
            }, {
              title: '仪表独立复测', bodyMarkdown: cardBody('区分真实异常与仪表故障。', '用备用仪表复核异常读数。', 'P7–P12'),
              candidateTopics: ['复测'],
            },
          ] })])
        },
      ],
    })
    const run = vi.spyOn(subLoops, 'run')
    const service = new IngestPipelineService({ dbHandle, storage, plugins, subLoops, defaultSubLoopModelRoute: fauxRoute })

    const result = await service.run({ tenant, input: { sourceType: 'local_file' }, disposition: 'wiki_card' })

    expect(result.document.bodyMarkdown.length).toBeGreaterThan(20_000)
    expect(run).toHaveBeenCalledTimes(1)
    expect(events.filter(event => event.type === 'agent_start')).toHaveLength(1)
    const executions = events.filter(event => event.type === 'tool_execution_end')
    expect(executions.filter(event => !event.isError).map(event => event.toolName)).toEqual([
      'list_source_outline', 'lookup_wiki_index', 'read_source_section', 'read_source_section', 'submit_ingest_cards',
    ])
    const outline = executions.find(event => event.toolName === 'list_source_outline')
    expect(outline?.result).toMatchObject({
      details: chunks.map(({ chunkIndex, anchorLabel }) => ({ sectionIndex: chunkIndex, anchor: anchorLabel })),
    })
    const lookup = executions.find(event => event.toolName === 'lookup_wiki_index')
    expect(lookup?.result).toMatchObject({ details: { cards: [{ id: cardExisting.id, title }] } })
    expect(JSON.stringify(lookup?.result)).not.toContain(cardOther.id)
    expect(result.wikiCardDrafts).toMatchObject([
      { title: '固定点定时采样', actionHint: 'append_existing', targetCardId: cardExisting.id },
      { title: '仪表独立复测' },
    ])
  })

  it('invokes SubLoopRegistry ingest_to_cards identically from DbJobQueue worker', async () => {
    plugins.register(createPlugin({ needsSubLoop: true }))
    const subLoops = new SubLoopRegistry()
    const draft = {
      title: '先理解再应用', bodyMarkdown: cardBody('先理解概念再进行应用。', '用例检验理解。', '文章测试站'), candidateTopics: ['学习'],
    }
    subLoops.register({
      ...createIngestToCardsSpec(dbHandle),
      buildFauxResponses: () => [fauxAssistantMessage([fauxToolCall('submit_ingest_cards', { drafts: [draft] })])],
    })
    const run = vi.spyOn(subLoops, 'run')
    const service = new IngestPipelineService({ dbHandle, storage, plugins, subLoops, defaultSubLoopModelRoute: fauxRoute })
    const jobs = new DbJobQueue(dbHandle)
    const dispose = service.registerJobHandler(jobs)
    try {
      const direct = await service.run({ tenant, input: textInput, disposition: 'wiki_card' })
      const id = await jobs.enqueue(tenant, { jobType: 'ingest_sub_loop', payload: { input: textInput, disposition: 'wiki_card' } })
      await jobs.runNextForTenant(tenant, id)
      const job = await jobs.getByIdForTenant(tenant, id)
      const source = await service.getSourceByTenant(tenant, direct.sourceId)

      expect(run).toHaveBeenCalledTimes(2)
      expect(run).toHaveBeenNthCalledWith(2, 'ingest_to_cards', run.mock.calls[0]?.[1], expect.objectContaining({ tenant, modelRoute: fauxRoute }))
      expect(direct.wikiCardDrafts).toMatchObject([draft])
      expect(job).toMatchObject({ status: 'succeeded', result: { sourceId: direct.sourceId, wikiCardDrafts: [draft] } })
      expect(source?.frontmatterJson).toMatchObject({ wikiCardDrafts: job?.result?.['wikiCardDrafts'] })
    } finally {
      dispose()
    }
  })
})
