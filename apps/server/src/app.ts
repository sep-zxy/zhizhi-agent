import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  createDefaultToolRegistry,
  inspectPiAgentRuntime,
  runPiAgentTurn,
  runPiSubLoopTask,
  type ModelRouteSpec,
  type ZhizhiToolRegistry,
} from '@zhizhi/agent-runtime'
import {
  mintMessageId,
  mintSessionId,
  mintSlotId,
} from '@zhizhi/brand'
import {
  DisabledAsrProvider,
  OpenAiCompatibleAsrProvider,
  type AsrProvider,
} from '@zhizhi/cap-asr'
import { FfmpegKeyframeExtractor } from '@zhizhi/cap-media-frames'
import { LlamaIndexTsDocumentParser } from '@zhizhi/cap-doc-parser'
import {
  CanvasSlotStateSchema,
  ChatTurnRequestSchema,
  PageSceneSchema,
  WikiMergePreviewHeader,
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
import { WikiService } from '@zhizhi/domain-wiki'
import { isZhizhiError, ZhizhiError } from '@zhizhi/errors'
import { IngestPipelineService } from '@zhizhi/ingest-pipeline'
import { DbJobQueue } from '@zhizhi/jobs'
import { createDouyinPluginFromEnv } from '@zhizhi/plugin-douyin'
import { createBilibiliPlugin } from '@zhizhi/plugin-bilibili'
import { createDocumentPlugin } from '@zhizhi/plugin-document'
import { SourcePluginRegistry } from '@zhizhi/plugin-sdk'
import type { StorageProvider } from '@zhizhi/storage'
import { authenticateUser, registerUser, signAccessToken, verifyAccessToken } from './auth.ts'
import { createSecretCipher, type SecretCipher } from './crypto.ts'
import { createSourceRoutes } from './routes/sources.ts'
import { createSettingsRoutes } from './routes/settings.ts'
import { createBilibiliRoutes } from './routes/bilibili.ts'
import { createWikiRoutes } from './wiki-routes.ts'

export interface ServerDependencies {
  readonly dbHandle: DatabaseHandle
  readonly storage: StorageProvider
  readonly jobs: DbJobQueue
  readonly plugins: SourcePluginRegistry
  readonly ingestPipeline: IngestPipelineService
  readonly wiki: WikiService
  readonly tools: ZhizhiToolRegistry
  readonly jwtSecret: string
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
})

const LoginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

const SaveCanvasStateBodySchema = z.object({
  pageScene: PageSceneSchema,
  sessionId: z.string().min(1).default('default'),
  slots: z.array(CanvasSlotStateSchema),
})

export function createServerApp(deps: ServerDependencies): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>()

  app.use('*', cors({ exposeHeaders: [WikiMergePreviewHeader] }))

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

  // V1 原生多人账号注册与登录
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
    const created = await registerUser(deps.dbHandle, parsed.data)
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
    const sessionId = parsed.data.sessionId ?? mintSessionId()

    // 确保会话归属当前租户并读取用户的 main_loop 模型配置（若已配置）
    const route = await withTenant(deps.dbHandle, tenant, async (db): Promise<ModelRouteSpec | undefined> => {
      await db
        .insert(chatSessions)
        .values({ id: sessionId, userId: tenant.userId, title: parsed.data.message.slice(0, 30) })
        .onConflictDoNothing()

      await db.insert(chatMessages).values({
        id: mintMessageId(),
        userId: tenant.userId,
        sessionId,
        role: 'user',
        content: parsed.data.message,
      })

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
      const result = await runPiAgentTurn({
        tenant,
        request: parsed.data,
        sessionId,
        registry: deps.tools,
        ...(route !== undefined ? { modelRoute: route } : {}),
        emit(event) {
          void stream.writeSSE({ data: JSON.stringify(event) })
        },
      })

      await withTenant(deps.dbHandle, tenant, async (db) => {
        await db.insert(chatMessages).values({
          id: mintMessageId(),
          userId: tenant.userId,
          sessionId,
          role: 'assistant',
          content: result.finalText,
        })
      })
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

  protectedApi.route('/wiki', createWikiRoutes(deps.wiki))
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
): ServerDependencies {
  const jobs = new DbJobQueue(dbHandle)
  const secrets = createSecretCipher(jwtSecret, env)
  const plugins = new SourcePluginRegistry()
  plugins.register(createDouyinPluginFromEnv(env))
  if (env['ZHIZHI_DISABLE_BILIBILI'] !== '1') plugins.register(createBilibiliPlugin())
  if (env['ZHIZHI_DISABLE_DOCUMENT'] !== '1') plugins.register(createDocumentPlugin())

  const ingestPipeline = new IngestPipelineService({
    dbHandle,
    storage,
    plugins,
    asr: createAsrProviderFromEnv(env),
    ...(env['ZHIZHI_DISABLE_DOCUMENT'] !== '1' ? { docParser: new LlamaIndexTsDocumentParser() } : {}),
    keyframes: new FfmpegKeyframeExtractor(),
    decryptSecret: secrets.decrypt,
  })
  ingestPipeline.registerJobHandler(jobs)

  return {
    dbHandle,
    storage,
    jobs,
    plugins,
    ingestPipeline,
    wiki: new WikiService({ dbHandle, jobs, decryptSecret: secrets.decrypt }),
    tools: createDefaultToolRegistry(),
    jwtSecret,
    secrets,
    modelBaseOrigins: new Set(['https://api.openai.com', 'https://api.deepseek.com',
      ...(env['ZHIZHI_MODEL_BASE_URLS'] ?? '').split(',').map(value => value.trim()).filter(Boolean),
    ]),
    testModelConnection: runPiSubLoopTask,
    bilibiliFetch: globalThis.fetch,
  }
}
