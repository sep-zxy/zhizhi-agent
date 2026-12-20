import { Hono } from 'hono'
import { and, eq, inArray } from 'drizzle-orm'
import { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { ApiKeySummarySchema, ModelKeyInputSchema, ModelKeySceneSchema, type ModelKeyInput, type TenantContext } from '@zhizhi/contracts'
import { userApiKeys, withTenant } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { ServerDependencies } from '../app.ts'
import { parseInput, parseJson } from './input.ts'

export function requireAllowedRoute(input: Pick<ModelKeyInput, 'provider' | 'baseUrl'>, allowedOrigins: ReadonlySet<string>): void {
  if (input.baseUrl === undefined) {
    if (input.provider !== 'openai' && input.provider !== 'deepseek' && input.provider !== 'zhizhi-faux') {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '自定义模型服务需要提供 Base URL' })
    }
    return
  }
  const url = new URL(input.baseUrl)
  if (url.username || url.password || url.search || url.hash || !allowedOrigins.has(url.origin)) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '模型地址不在服务端配置的允许列表中' })
  }
}

async function testConnection(input: ModelKeyInput, check: typeof runPiSubLoopTask): Promise<void> {
  try {
    await check({
      systemPrompt: 'Reply with OK.', userPrompt: 'OK?', maxTokens: 8,
      modelRoute: {
        provider: input.provider, modelId: input.modelId, apiKey: input.apiKey,
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (cause) {
    throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: '模型连接失败，请检查模型名称、连接地址和密钥', cause })
  }
}

export function createSettingsRoutes(deps: ServerDependencies) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })

  routes.get('/api-keys', async (c) => {
    const tenant = c.get('tenant')
    const keys = await withTenant(deps.dbHandle, tenant, db => db.select({
      scene: userApiKeys.scene, provider: userApiKeys.provider, modelId: userApiKeys.modelId, baseUrl: userApiKeys.baseUrl,
    }).from(userApiKeys).where(and(eq(userApiKeys.userId, tenant.userId), inArray(userApiKeys.scene, ModelKeySceneSchema.options))))
    return c.json({ keys: ApiKeySummarySchema.array().parse(keys) })
  })

  routes.put('/api-keys', async (c) => {
    const input = await parseJson(ModelKeyInputSchema, c.req, '模型设置参数无效')
    requireAllowedRoute(input, deps.modelBaseOrigins)
    if (input.testConnection) await testConnection(input, deps.testModelConnection)
    const tenant = c.get('tenant')
    const config = { scene: input.scene, provider: input.provider, modelId: input.modelId, baseUrl: input.baseUrl ?? null }
    const encryptedSecret = deps.secrets.encrypt(input.apiKey, tenant, input.scene)
    await withTenant(deps.dbHandle, tenant, async (db) => {
      await db.insert(userApiKeys).values({
        ...config, id: `${tenant.userId}:${input.scene}`, userId: tenant.userId, encryptedSecret,
      }).onConflictDoUpdate({
        target: [userApiKeys.userId, userApiKeys.scene], set: { ...config, encryptedSecret, updatedAt: new Date() },
      })
    })
    return c.json({ key: config })
  })

  routes.post('/api-keys/test', async (c) => {
    const input = await parseJson(ModelKeyInputSchema, c.req, '模型设置参数无效')
    requireAllowedRoute(input, deps.modelBaseOrigins)
    await testConnection(input, deps.testModelConnection)
    return c.body(null, 204)
  })

  routes.delete('/api-keys', async (c) => {
    const scene = parseInput(ModelKeySceneSchema, c.req.query('scene'), '模型场景无效')
    const tenant = c.get('tenant')
    await withTenant(deps.dbHandle, tenant, async (db) => {
      await db.delete(userApiKeys).where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, scene)))
    })
    return c.body(null, 204)
  })
  return routes
}
