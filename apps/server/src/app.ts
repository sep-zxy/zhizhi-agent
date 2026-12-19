import { Hono } from 'hono'
import { createHash, timingSafeEqual } from 'node:crypto'
import { join, posix } from 'node:path'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  createDefaultToolRegistry,
  inspectPiAgentRuntime,
  runPiAgentTurn,
  runPiSubLoopTask,
  SubLoopRegistry,
  TenantJsonlSessionStore,
  type DispatchIngestInput,
  type KbSearchProvider,
  type ModelRouteSpec,
  type SessionHistoryStore,
  type SubLoopReceipt,
  type ZhizhiToolRegistry,
} from '@zhizhi/agent-runtime'
import {
  asBrand,
  mintMessageId,
  mintSessionId,
  mintSlotId,
  type SessionId,
} from '@zhizhi/brand'
import {
  CloudflareWhisperProvider,
  DisabledAsrProvider,
  OpenAiCompatibleAsrProvider,
  type AsrProvider,
} from '@zhizhi/cap-asr'
import { createEmbeddingProviderFromEnv, DisabledEmbeddingProvider, type EmbeddingProvider } from '@zhizhi/cap-embedding'
import { FfmpegKeyframeExtractor } from '@zhizhi/cap-media-frames'
import { LlamaIndexTsDocumentParser } from '@zhizhi/cap-doc-parser'
import {
  CanvasSlotStateSchema,
  ChatHistorySchema,
  ChatTurnRequestSchema,
  type Citation,
  PageSceneSchema,
  RawSourceIdSchema,
  WikiMergePreviewHeader,
  type SseEvent,
  WIKI_AGENT_SEARCH_LIMIT,
  WikiSplitPreviewHeader,
  type TenantContext,
} from '@zhizhi/contracts'
import {
  chatMessages,
  chatSessions,
  pageCanvasStates,
  userApiKeys,
  withTenant,
  type DatabaseHandle,
} from '@zhizhi/db'
import {
  QuizService,
  QuizStatsService,
  registerAutoQuizJobHandler,
  registerDiffQuizJobHandler,
  WrongBookService,
  type QuizDomainDeps,
} from '@zhizhi/domain-quiz'
import {
  registerAutoLinkJobHandler,
  registerSummaryJobHandler,
  WikiTopicManager,
  WikiIndexService,
  WikiLintService,
  WikiSearchService,
  createWikiCardSplitSpec,
  lookupWikiIndex,
  WikiService,
  type WikiWorkerDeps,
} from '@zhizhi/domain-wiki'
import { isZhizhiError, ZhizhiError } from '@zhizhi/errors'
import { createIngestToCardsSpec, IngestPipelineService } from '@zhizhi/ingest-pipeline'
import { DbJobQueue } from '@zhizhi/jobs'
import { createDouyinPluginFromEnv } from '@zhizhi/plugin-douyin'
import { createBilibiliPlugin } from '@zhizhi/plugin-bilibili'
import { createDocumentPlugin, pastedTextPlugin, webArticlePlugin } from '@zhizhi/plugin-document'
import { SourcePluginRegistry } from '@zhizhi/plugin-sdk'
import { LocalFsStorageProvider, type StorageProvider } from '@zhizhi/storage'
import { authenticateUser, registerUser, signAccessToken, verifyAccessToken } from './auth.ts'
import { createSecretCipher, type SecretCipher } from './crypto.ts'
import { createSourceRoutes } from './routes/sources.ts'
import { createSettingsRoutes, requireAllowedRoute } from './routes/settings.ts'
import { createBilibiliRoutes } from './routes/bilibili.ts'
import { createQuizRoutes, createWrongBookRoutes } from './quiz-routes.ts'
import { createWikiRoutes } from './wiki-routes.ts'

export interface ServerDependencies {
  readonly dbHandle: DatabaseHandle
  readonly storage: StorageProvider
  readonly jobs: DbJobQueue
  readonly plugins: SourcePluginRegistry
  readonly ingestPipeline: IngestPipelineService
  readonly wiki: WikiService
  readonly wikiTopics: WikiTopicManager
  readonly wikiSearch: WikiSearchService
  readonly wikiIndex: WikiIndexService
  readonly wikiLint: WikiLintService
  readonly quiz: QuizService
  readonly quizStats: QuizStatsService
  readonly wrongBook: WrongBookService
  readonly tools: ZhizhiToolRegistry
  readonly sessionHistory: SessionHistoryStore
  readonly runAgentTurn: typeof runPiAgentTurn
  readonly jwtSecret: string
  readonly inviteCodeHash?: Buffer
  readonly secrets: SecretCipher
  readonly modelBaseOrigins: ReadonlySet<string>
  readonly testModelConnection: typeof runPiSubLoopTask
  readonly bilibiliFetch: typeof fetch
}

type AppVariables = {
  tenant: TenantContext
}

const RegisterBodySchema = z.object({
  email: z.string().email(),
  displayName: z.string().min(1).max(60),
  password: z.string().min(8).max(128),
  inviteCode: z.string().trim().max(128).optional(),
})

const hashInvite = (code: string) => createHash('sha256').update(code).digest()

const LoginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

const SaveCanvasStateBodySchema = z.object({
  pageScene: PageSceneSchema,
  sessionId: z.string().min(1).default('default'),
  slots: z.array(CanvasSlotStateSchema),
})

const ChatSessionIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/).transform(asBrand<SessionId>)
const IngestJobReceiptSchema = z.object({ sourceId: RawSourceIdSchema, wikiCardDrafts: z.array(z.unknown()) })

async function dispatchChatIngest(
  jobs: DbJobQueue,
  plugins: SourcePluginRegistry,
  tenant: TenantContext,
  input: DispatchIngestInput,
  signal?: AbortSignal,
): Promise<SubLoopReceipt> {
  signal?.throwIfAborted()
  if (input.sourceJobId !== undefined) {
    const job = await jobs.getByIdForTenant(tenant, input.sourceJobId)
    if (job?.jobType !== 'ingest_sub_loop' || job.payload['disposition'] !== 'wiki_card') {
      throw new ZhizhiError({ code: 'NOT_FOUND', message: '找不到可用于制卡的上传任务' })
    }
    if (job.status === 'queued' || job.status === 'running') return { status: 'queued', jobId: job.id }
    const result = IngestJobReceiptSchema.safeParse(job.result)
    if (job.status !== 'succeeded' || !result.success) {
      throw new ZhizhiError({ code: 'JOB_FAILED', message: '来源任务未完成，可在任务中心查看状态' })
    }
    return { status: 'completed', sourceId: result.data.sourceId, draftCount: result.data.wikiCardDrafts.length }
  }

  const isVideo = /(^|\.)(?:bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com)$/i.test(new URL(input.url).hostname)
  const source = { sourceType: isVideo ? 'video_note' as const : 'web_article' as const, url: input.url }
  const plugin = plugins.resolveForInput(source)
  signal?.throwIfAborted()
  const jobId = await jobs.enqueue(tenant, {
    jobType: 'ingest_sub_loop', payload: { input: source, disposition: 'wiki_card', pluginId: plugin.pluginId },
  })
  return { status: 'queued', jobId }
}

export function createServerApp(deps: ServerDependencies): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>()
  const sessionTurns = new Map<SessionId, Promise<void>>()

  app.use('*', cors({ exposeHeaders: [WikiMergePreviewHeader, WikiSplitPreviewHeader] }))

  app.onError((err, c) => {
    if (isZhizhiError(err)) {
      return c.json({ error: err.toJSON() }, err.httpStatus as 400)
    }
    console.error('[zhizhi-server] Unexpected request error', { name: err.name })
    const fallback = new ZhizhiError({
      code: 'INTERNAL_ERROR',
      message: 'Unexpected server error',
    })
    return c.json({ error: fallback.toJSON() }, 500)
  })

  // 健康检查：暴露驱动形态、Pi Agent 运行时状态与已装载插槽插件
  app.get('/api/v1/health', (c) => {
    return c.json({
      status: 'ok',
      dbDriver: deps.dbHandle.driver,
      storageDriver: deps.storage.driver,
      agentRuntime: inspectPiAgentRuntime(),
      plugins: deps.plugins.list(),
    })
  })

  app.get('/api/v1/auth/registration', (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json({ inviteRequired: Boolean(deps.inviteCodeHash) })
  })

  app.post('/api/v1/auth/register', async (c) => {
    const raw: unknown = await c.req.json()
    const parsed = RegisterBodySchema.safeParse(raw)
    if (!parsed.success) {
      throw new ZhizhiError({
        code: 'VALIDATION_FAILED',
        message: 'Invalid registration payload',
        details: { issues: parsed.error.issues },
      })
    }
    const { inviteCode, ...account } = parsed.data
    if (deps.inviteCodeHash && (!inviteCode || !timingSafeEqual(hashInvite(inviteCode), deps.inviteCodeHash))) {
      throw new ZhizhiError({ code: 'FORBIDDEN', message: '邀请码不正确，请核对后再试。' })
    }
    const created = await registerUser(deps.dbHandle, account)
    const token = await signAccessToken({ userId: created.userId, role: 'user' }, deps.jwtSecret)
    return c.json({ user: created, accessToken: token }, 201)
  })

  app.post('/api/v1/auth/login', async (c) => {
    const raw: unknown = await c.req.json()
    const parsed = LoginBodySchema.safeParse(raw)
    if (!parsed.success) {
      throw new ZhizhiError({
        code: 'VALIDATION_FAILED',
        message: 'Invalid login payload',
        details: { issues: parsed.error.issues },
      })
    }
    const { tenant, displayName } = await authenticateUser(
      deps.dbHandle,
      parsed.data.email,
      parsed.data.password,
    )
    const token = await signAccessToken(tenant, deps.jwtSecret)
    return c.json({
      user: { userId: tenant.userId, role: tenant.role, displayName },
      accessToken: token,
    })
  })

  // 以下路由全部受严格多租户鉴权中间件保护（严禁信任前端传入 userId）
  const protectedApi = new Hono<{ Variables: AppVariables }>()

  protectedApi.use('*', async (c, next) => {
    const authHeader = c.req.header('authorization')
    let token: string | null = null
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim()
    } else if (c.req.method === 'GET' && c.req.path === '/api/v1/assets') {
      // 浏览器 <img> 标签无法附带自定义 Authorization 头，仅对只读资产流接口允许 query token 鉴权
      const queryToken = c.req.query('token')?.trim()
      if (queryToken) token = queryToken
    }
    if (!token) {
      throw new ZhizhiError({ code: 'UNAUTHORIZED', message: 'Missing Bearer access token' })
    }
    const tenant = await verifyAccessToken(token, deps.jwtSecret)
    c.set('tenant', tenant)
    await next()
  })

  protectedApi.get('/me', (c) => {
    const tenant = c.get('tenant')
    return c.json({ userId: tenant.userId, role: tenant.role })
  })

  // 按情境页保存 / 恢复页内卡片槽与 Pin 状态记忆（ADR-06）
  protectedApi.get('/canvas-state', async (c) => {
    const tenant = c.get('tenant')
    const sceneResult = PageSceneSchema.safeParse(c.req.query('pageScene') ?? 'chat_qa')
    if (!sceneResult.success) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid pageScene query' })
    }
    const sessionId = c.req.query('sessionId') ?? 'default'

    const slots = await withTenant(deps.dbHandle, tenant, async (db) => {
      const rows = await db
        .select()
        .from(pageCanvasStates)
        .where(
          and(
            eq(pageCanvasStates.userId, tenant.userId),
            eq(pageCanvasStates.pageScene, sceneResult.data),
            eq(pageCanvasStates.sessionId, sessionId),
          ),
        )
        .limit(1)
      return rows[0]?.slotsJson ?? []
    })

    return c.json({ pageScene: sceneResult.data, sessionId, slots })
  })

  protectedApi.put('/canvas-state', async (c) => {
    const tenant = c.get('tenant')
    const raw: unknown = await c.req.json()
    const parsed = SaveCanvasStateBodySchema.safeParse(raw)
    if (!parsed.success) {
      throw new ZhizhiError({
        code: 'VALIDATION_FAILED',
        message: 'Invalid canvas state payload',
        details: { issues: parsed.error.issues },
      })
    }

    await withTenant(deps.dbHandle, tenant, async (db) => {
      await db
        .insert(pageCanvasStates)
        .values({
          id: mintSlotId(),
          userId: tenant.userId,
          pageScene: parsed.data.pageScene,
          sessionId: parsed.data.sessionId,
          slotsJson: parsed.data.slots,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [pageCanvasStates.userId, pageCanvasStates.pageScene, pageCanvasStates.sessionId],
          set: { slotsJson: parsed.data.slots, updatedAt: new Date() },
        })
    })

    return c.json({ ok: true })
  })

  protectedApi.get('/chat/latest', async (c) => {
    const tenant = c.get('tenant')
    const history = await withTenant(deps.dbHandle, tenant, async (db) => {
      const [last] = await db.select({ sessionId: chatMessages.sessionId }).from(chatMessages)
        .where(eq(chatMessages.userId, tenant.userId))
        .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).limit(1)
      if (!last) return { sessionId: null, messages: [] }
      const rows = await db.select({
        role: chatMessages.role, content: chatMessages.content, citations: chatMessages.citationsJson,
      }).from(chatMessages)
        .where(and(eq(chatMessages.userId, tenant.userId), eq(chatMessages.sessionId, last.sessionId)))
        .orderBy(desc(chatMessages.createdAt), sql`case when ${chatMessages.role} = 'assistant' then 0 else 1 end`).limit(40)
      return { sessionId: last.sessionId, messages: rows.reverse().map(row => ({ ...row, citations: row.citations ?? [] })) }
    })
    return c.json(ChatHistorySchema.parse(history))
  })

  // 统一 AI 对话双通道 SSE 接口（真实 Pi Agent Core 主循环 + 文本流 + canvas_op 受控画布指令）
  protectedApi.post('/chat/turn', async (c) => {
    const tenant = c.get('tenant')
    const raw: unknown = await c.req.json()
    const parsed = ChatTurnRequestSchema.safeParse(raw)
    if (!parsed.success) {
      throw new ZhizhiError({
        code: 'VALIDATION_FAILED',
        message: 'Invalid chat turn payload',
        details: { issues: parsed.error.issues },
      })
    }
    const requestedSession = ChatSessionIdSchema.optional().safeParse(parsed.data.sessionId)
    if (!requestedSession.success) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid chat session ID' })
    }
    const sessionId = requestedSession.data ?? mintSessionId()

    // 确保会话归属当前租户并读取用户的 main_loop 模型配置（若已配置）
    const route = await withTenant(deps.dbHandle, tenant, async (db): Promise<ModelRouteSpec | undefined> => {
      await db
        .insert(chatSessions)
        .values({ id: sessionId, userId: tenant.userId, title: parsed.data.message.slice(0, 30) })
        .onConflictDoNothing()

      const [session] = await db.select({ id: chatSessions.id }).from(chatSessions)
        .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.userId, tenant.userId))).limit(1)
      if (!session) throw new ZhizhiError({ code: 'NOT_FOUND', message: '对话不存在' })

      const rows = await db
        .select()
        .from(userApiKeys)
        .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, 'main_loop')))
        .limit(1)
      const cfg = rows[0]
      if (!cfg) return undefined
      return {
        provider: cfg.provider,
        modelId: cfg.modelId,
        apiKey: deps.secrets.decrypt(cfg.encryptedSecret, tenant, 'main_loop'),
        ...(cfg.baseUrl !== null ? { baseUrl: cfg.baseUrl } : {}),
      }
    })

    return streamSSE(c, async (stream) => {
      const previousTurn = sessionTurns.get(sessionId)
      let releaseTurn = (): void => undefined
      const currentTurn = new Promise<void>((resolve) => { releaseTurn = resolve })
      sessionTurns.set(sessionId, currentTurn)
      const controller = new AbortController()
      stream.onAbort(() => controller.abort())
      let pendingWrites = Promise.resolve()
      const citations = new Map<string, Citation>()
      let errorSent = false
      function emit(event: SseEvent): void {
        if (event.type === 'error') errorSent = true
        if (event.type === 'citation') citations.set(event.citation.id, event.citation)
        pendingWrites = pendingWrites.then(async () => {
          await stream.writeSSE({ data: JSON.stringify(event) })
        })
      }

      try {
        await previousTurn
        controller.signal.throwIfAborted()
        const history = await deps.sessionHistory.loadEffectiveHistory(tenant.userId, sessionId).catch((error: unknown) => {
          if (isZhizhiError(error) && error.code === 'NOT_FOUND') return []
          throw error
        })
        await deps.runAgentTurn({
          tenant,
          request: parsed.data,
          sessionId,
          history,
          registry: deps.tools,
          signal: controller.signal,
          ...(parsed.data.sourceJobId !== undefined ? { sourceJobId: parsed.data.sourceJobId } : {}),
          ...(route !== undefined ? { modelRoute: route } : {}),
          emit,
          async beforeDone(result) {
            await deps.sessionHistory.appendTurn(tenant.userId, sessionId, result)
            await withTenant(deps.dbHandle, tenant, async (db) => {
              await db.insert(chatMessages).values([
                { id: mintMessageId(), userId: tenant.userId, sessionId, role: 'user', content: parsed.data.message },
                { id: mintMessageId(), userId: tenant.userId, sessionId, role: 'assistant', content: result.finalText, citationsJson: [...citations.values()] },
              ])
            })
            try {
              await deps.sessionHistory.compactIfNeeded(tenant.userId, sessionId, route ? { modelRoute: route } : {})
            } catch (_error) {
              console.warn('[zhizhi-server] 会话压缩失败，原始 JSONL 仍已保存', { sessionId })
            }
          },
        })
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error('[zhizhi-server] 对话执行或持久化失败', { sessionId })
          if (!errorSent) {
            emit({ type: 'error', code: isZhizhiError(error) ? error.code : 'INTERNAL_ERROR', message: '对话未能正常完成' })
          }
        }
      } finally {
        try {
          await pendingWrites
        } finally {
          releaseTurn()
          if (sessionTurns.get(sessionId) === currentTurn) sessionTurns.delete(sessionId)
        }
      }
    })
  })

  // 查询已注册来源插槽及实时健康状态（验证 ADR-02 可拆卸与离线降级）
  protectedApi.get('/plugins', async (c) => {
    const plugins = await deps.plugins.inspectHealth()
    return c.json({ plugins })
  })

  protectedApi.route('/', createSourceRoutes(deps))
  protectedApi.route('/settings', createSettingsRoutes(deps))
  protectedApi.route('/integrations/bilibili', createBilibiliRoutes(deps))

  // 读取当前租户落盘的二进制资产（用于 Markdown 中的 asset://u/{userId}/assets/... 图片直接渲染）
  protectedApi.get('/assets', async (c) => {
    const tenant = c.get('tenant')
    const rawKey = c.req.query('key')?.trim() ?? ''
    const key = rawKey.startsWith('asset://') ? rawKey.slice('asset://'.length) : rawKey
    if (!key) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Missing asset key query parameter' })
    }
    const assetScope = posix.normalize(key.replaceAll('\\', '/')).split('/')[2]
    if (assetScope?.replace(/[. ]+$/, '').toLowerCase() === 'sessions') {
      throw new ZhizhiError({ code: 'NOT_FOUND', message: '资产不存在' })
    }
    const bytes = await deps.storage.get(tenant.userId, key)
    const contentType = inferAssetContentType(key)
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    return c.body(body, 200, {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
  })

  protectedApi.route('/wiki', createWikiRoutes(deps))
  protectedApi.route('/quiz', createQuizRoutes(deps))
  protectedApi.route('/wrong-book', createWrongBookRoutes(deps))
  app.route('/api/v1', protectedApi)
  return app
}

function inferAssetContentType(key: string): string {
  const lower = key.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.mp4')) return 'video/mp4'
  return 'application/octet-stream'
}

function createAsrProviderFromEnv(env: NodeJS.ProcessEnv): AsrProvider {
  const accountId = env['ZHIZHI_ASR_CF_ACCOUNT_ID']?.trim()
  const gatewayId = env['ZHIZHI_ASR_CF_GATEWAY_ID']?.trim()
  const token = env['ZHIZHI_ASR_CF_TOKEN']?.trim()
  if (accountId || gatewayId || token) {
    if (!accountId || !gatewayId || !token) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Incomplete Cloudflare ASR configuration' })
    }
    return new CloudflareWhisperProvider({ accountId, gatewayId, apiKey: token })
  }
  const baseUrl = env['ZHIZHI_ASR_BASE_URL']?.trim()
  const apiKey = env['ZHIZHI_ASR_API_KEY']?.trim()
  const model = env['ZHIZHI_ASR_MODEL']?.trim() || 'FunAudioLLM/SenseVoiceSmall'
  if (baseUrl && apiKey) {
    return new OpenAiCompatibleAsrProvider({ baseUrl, apiKey, model })
  }
  return new DisabledAsrProvider()
}

export function createDefaultDependencies(
  dbHandle: DatabaseHandle,
  storage: StorageProvider,
  jwtSecret: string,
  env: NodeJS.ProcessEnv = process.env,
  wikiOverrides: Omit<WikiWorkerDeps, 'dbHandle' | 'storage'> = {},
  quizOverrides: Omit<QuizDomainDeps, 'dbHandle' | 'storage'> = {},
): ServerDependencies {
  const jobs = new DbJobQueue(dbHandle)
  const inviteCode = z.string().trim().min(1).max(128).optional().parse(env['ZHIZHI_INVITE_CODE'])
  const secrets = createSecretCipher(jwtSecret, env)
  const plugins = new SourcePluginRegistry()
  plugins.register(createDouyinPluginFromEnv(env))
  plugins.register(pastedTextPlugin)
  plugins.register(webArticlePlugin)
  if (env['ZHIZHI_DISABLE_BILIBILI'] !== '1') plugins.register(createBilibiliPlugin())
  if (env['ZHIZHI_DISABLE_DOCUMENT'] !== '1') plugins.register(createDocumentPlugin())

  const subLoops = new SubLoopRegistry()
  subLoops.register(createIngestToCardsSpec(dbHandle))
  subLoops.register(createWikiCardSplitSpec((tenant, input) => lookupWikiIndex(dbHandle, tenant, input)))
  const sessionRoot = env['ZHIZHI_SESSION_DATA_DIR'] ?? (storage instanceof LocalFsStorageProvider
    ? storage.rootDir
    : join(env['ZHIZHI_DATA_DIR'] ?? '.zhizhi', 'history'))

  const ingestPipeline = new IngestPipelineService({
    dbHandle,
    storage,
    plugins,
    asr: createAsrProviderFromEnv(env),
    ...(env['ZHIZHI_DISABLE_DOCUMENT'] !== '1' ? { docParser: new LlamaIndexTsDocumentParser() } : {}),
    keyframes: new FfmpegKeyframeExtractor(),
    decryptSecret: secrets.decrypt,
    subLoops,
  })
  ingestPipeline.registerJobHandler(jobs)

  const embeddingProvider = wikiOverrides.embeddingProvider ?? resolveWikiEmbeddingProvider(env)
  const wikiDeps = { ...wikiOverrides, dbHandle, storage, decryptSecret: secrets.decrypt, embeddingProvider }
  registerSummaryJobHandler(jobs, wikiDeps)
  registerAutoLinkJobHandler(jobs, wikiDeps)
  const quizDeps = {
    ...(env['DEEPSEEK_API_KEY']?.trim() ? { runSubLoop: runPiSubLoopTask } : {}),
    ...quizOverrides, dbHandle, storage, decryptSecret: secrets.decrypt,
  }
  registerAutoQuizJobHandler(jobs, quizDeps)
  registerDiffQuizJobHandler(jobs, quizDeps)

  const quiz = new QuizService(quizDeps)
  const modelBaseOrigins = new Set(['https://api.openai.com', 'https://api.deepseek.com',
    ...(env['ZHIZHI_MODEL_BASE_URLS'] ?? '').split(',').map(value => value.trim()).filter(Boolean),
  ])
  const wikiTopics = new WikiTopicManager({
    ...wikiDeps, jobs, checkRoute: route => requireAllowedRoute(route, modelBaseOrigins),
    tokenBudget: z.coerce.number().int().min(1).max(10_000_000).default(100_000).parse(env['ZHIZHI_TOPIC_TOKEN_BUDGET']),
  })
  const wiki = new WikiService({ ...wikiDeps, jobs, subLoops, scheduleTopicCard: wikiTopics.scheduleCard })
  const wikiSearch = new WikiSearchService({ dbHandle, storage, embeddingProvider })
  const wikiIndex = new WikiIndexService({ dbHandle, storage })
  const wikiLint = new WikiLintService({ dbHandle })
  const kbSearch: KbSearchProvider = {
    async search(tenant, q, limit) {
      const result = await wikiSearch.search(tenant, { q, limit: Math.min(limit, WIKI_AGENT_SEARCH_LIMIT) })
      const hits = await Promise.all(result.hits.map(async (hit) => {
        try {
          return { ...hit, card: await wiki.getCard(tenant, hit.card.id) }
        } catch (error) {
          if (isZhizhiError(error) && error.code === 'NOT_FOUND') return null
          throw error
        }
      }))
      return { ...result, hits: hits.filter(hit => hit !== null) }
    },
    async browseIndex(tenant, topicId) {
      return { ...await wikiIndex.browseIndex(tenant, { topicId }) }
    },
    async readCard(tenant, cardId) {
      const card = await wiki.getCard(tenant, cardId)
      const edges = await wiki.readCardEdges(tenant, cardId)
      return { card, edges }
    },
    previewSplit(tenant, cardId, splitInstruction) {
      return wiki.previewSplit(tenant, cardId, { splitInstruction })
    },
  }

  return {
    dbHandle,
    storage,
    jobs,
    plugins,
    ingestPipeline,
    sessionHistory: new TenantJsonlSessionStore(sessionRoot),
    runAgentTurn: runPiAgentTurn,
    wiki,
    wikiTopics,
    wikiSearch,
    wikiIndex,
    wikiLint,
    quiz,
    quizStats: new QuizStatsService({ dbHandle }),
    wrongBook: new WrongBookService(quizDeps),
    tools: createDefaultToolRegistry({
      kbSearch, quizGenerator: quiz,
      dispatchIngest: (input, tenant, signal) => dispatchChatIngest(jobs, plugins, tenant, input, signal),
    }),
    jwtSecret,
    ...(inviteCode ? { inviteCodeHash: hashInvite(inviteCode) } : {}),
    secrets,
    modelBaseOrigins,
    testModelConnection: runPiSubLoopTask,
    bilibiliFetch: globalThis.fetch,
  }
}

function resolveWikiEmbeddingProvider(env: NodeJS.ProcessEnv): EmbeddingProvider {
  if (process.env['NODE_ENV'] === 'test' || env['NODE_ENV'] === 'test') {
    return new DisabledEmbeddingProvider()
  }
  return createEmbeddingProviderFromEnv(env)
}
