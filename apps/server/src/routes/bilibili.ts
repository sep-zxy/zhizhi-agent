import { Hono } from 'hono'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { BilibiliQrCodeKeySchema, BilibiliQrCodeSchema, type TenantContext } from '@zhizhi/contracts'
import { userApiKeys, withTenant } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { ServerDependencies } from '../app.ts'
import { parseInput } from './input.ts'

const PassportOrigin = 'https://passport.bilibili.com'
const QrPageOrigins = new Set([PassportOrigin, 'https://account.bilibili.com'])
const QrLifetimeMs = 180_000
const PollIntervalMs = 1_000
const scene = 'bilibili_cookie'
const GenerateSchema = z.object({ code: z.literal(0), data: z.object({ qrcode_key: BilibiliQrCodeKeySchema, url: z.string() }) })
const PollSchema = z.object({ code: z.literal(0), data: z.object({ code: z.int(), url: z.string().optional() }) })
const CookieSchema = z.object({
  sessdata: z.string().regex(/^[\w%.,+=/~-]{1,1024}$/),
  biliJct: z.string().regex(/^[a-zA-Z0-9]{1,128}$/).optional(),
  dedeUserId: z.string().regex(/^\d{1,24}$/).optional(),
})

function integrationError(cause?: unknown): ZhizhiError {
  return new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'B 站扫码服务暂不可用，请稍后重试', cause, retryable: true })
}

async function upstream<T>(fetchImpl: typeof fetch, url: URL, schema: z.ZodType<T>) {
  try {
    const response = await fetchImpl(url, {
      redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' },
    })
    if (!response.ok) throw integrationError()
    const data: unknown = await response.json()
    return { body: schema.parse(data), headers: response.headers }
  } catch (cause) {
    throw integrationError(cause)
  }
}

function parseCookies(headers: Headers, callback: string | undefined) {
  const values = new Map<string, string>()
  for (const cookie of headers.getSetCookie()) {
    const pair = cookie.slice(0, cookie.indexOf(';') < 0 ? undefined : cookie.indexOf(';'))
    const equals = pair.indexOf('=')
    if (equals > 0) values.set(pair.slice(0, equals).trim(), pair.slice(equals + 1).trim())
  }
  const params = callback ? URL.parse(callback)?.searchParams : undefined
  const sessdata = values.get('SESSDATA') ?? params?.get('SESSDATA')?.replace(/[;,]/g, char => encodeURIComponent(char))
  const result = CookieSchema.safeParse({
    sessdata, biliJct: values.get('bili_jct') ?? params?.get('bili_jct') ?? undefined,
    dedeUserId: values.get('DedeUserID') ?? params?.get('DedeUserID') ?? undefined,
  })
  if (!result.success) throw integrationError(result.error)
  return result.data
}

export function createBilibiliRoutes(deps: ServerDependencies) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()
  type PendingQr = { key: string; expiresAt: number; lastPollAt: number; status: 'waiting' | 'scanned' }
  const pending = new Map<TenantContext['userId'], PendingQr>()
  const starting = new Set<TenantContext['userId']>()
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })

  routes.post('/qrcode', async (c) => {
    const { userId } = c.get('tenant')
    for (const [user, qr] of pending) if (qr.expiresAt <= Date.now()) pending.delete(user)
    if (starting.has(userId)) throw new ZhizhiError({ code: 'CONFLICT', message: '正在生成二维码，请稍后重试' })
    starting.add(userId)
    try {
      const { body } = await upstream(deps.bilibiliFetch, new URL('/x/passport-login/web/qrcode/generate', PassportOrigin), GenerateSchema)
      const { qrcode_key: qrcodeKey, url } = body.data
      const qrPage = URL.parse(url)
      if (!qrPage || !QrPageOrigins.has(qrPage.origin) || qrPage.username || qrPage.password) throw integrationError()
      const output = BilibiliQrCodeSchema.parse({ qrcodeKey, url })
      pending.set(userId, { key: qrcodeKey, expiresAt: Date.now() + QrLifetimeMs, lastPollAt: 0, status: 'waiting' })
      return c.json(output)
    } finally {
      starting.delete(userId)
    }
  })

  routes.get('/qrcode/poll', async (c) => {
    const tenant = c.get('tenant')
    const key = parseInput(BilibiliQrCodeKeySchema, c.req.query('qrcodeKey'), '扫码凭证无效')
    const qr = pending.get(tenant.userId)
    if (qr?.key !== key) throw new ZhizhiError({ code: 'NOT_FOUND', message: '二维码不存在' })
    if (qr.expiresAt <= Date.now()) {
      pending.delete(tenant.userId)
      return c.json({ status: 'expired' })
    }
    if (Date.now() - qr.lastPollAt < PollIntervalMs) return c.json({ status: qr.status })
    qr.lastPollAt = Date.now()
    const url = new URL('/x/passport-login/web/qrcode/poll', PassportOrigin)
    url.searchParams.set('qrcode_key', key)
    const { body, headers } = await upstream(deps.bilibiliFetch, url, PollSchema)
    if (pending.get(tenant.userId) !== qr) return c.json({ status: 'expired' })
    if (body.data.code === 86101 || body.data.code === 86090) {
      qr.status = body.data.code === 86090 ? 'scanned' : 'waiting'
      return c.json({ status: qr.status })
    }
    if (body.data.code === 86038) {
      pending.delete(tenant.userId)
      return c.json({ status: 'expired' })
    }
    if (body.data.code !== 0) throw integrationError()
    const secret = parseCookies(headers, body.data.url)
    const encryptedSecret = deps.secrets.encrypt(JSON.stringify(secret), tenant, scene)
    const config = { provider: 'bilibili', modelId: secret.dedeUserId ?? 'bound', encryptedSecret }
    await withTenant(deps.dbHandle, tenant, async (db) => {
      if (pending.get(tenant.userId) !== qr) return
      await db.insert(userApiKeys).values({ ...config, id: `${tenant.userId}:${scene}`, userId: tenant.userId, scene })
        .onConflictDoUpdate({ target: [userApiKeys.userId, userApiKeys.scene], set: { ...config, updatedAt: new Date() } })
    })
    if (pending.get(tenant.userId) !== qr) return c.json({ status: 'expired' })
    pending.delete(tenant.userId)
    return c.json({ status: 'confirmed', dedeUserId: secret.dedeUserId })
  })

  routes.get('/status', async (c) => {
    const tenant = c.get('tenant')
    const [binding] = await withTenant(deps.dbHandle, tenant, db => db.select({ account: userApiKeys.modelId }).from(userApiKeys)
      .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, scene))))
    return c.json(binding ? { connected: true, ...(binding.account === 'bound' ? {} : { dedeUserId: binding.account }) } : { connected: false })
  })

  routes.delete('/session', async (c) => {
    const tenant = c.get('tenant')
    pending.delete(tenant.userId)
    await withTenant(deps.dbHandle, tenant, async (db) => {
      await db.delete(userApiKeys).where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, scene)))
    })
    return c.body(null, 204)
  })
  return routes
}
