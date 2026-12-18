import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import type { TenantContext } from '@zhizhi/contracts'
import { createDatabase, userApiKeys, withTenant, type DatabaseHandle } from '@zhizhi/db'
import type { StorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp, type ServerDependencies } from '../src/app.ts'

const settings = '/api/v1/settings/api-keys'
const bilibili = '/api/v1/integrations/bilibili'
const sampleApiKey = 'example-test-api-key'
const sampleSession = 'example-session%2Csignature'
const qrcodeKey = 'offline-qrcode-key'
const qrUrl = `https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=${qrcodeKey}&source=main-fe-header`
const credentialsStorage: StorageProvider = {
  driver: 'local',
  async putAtKey() { throw new Error('Credential endpoints do not need object storage') },
  async getText() { throw new Error('Credential endpoints do not need object storage') },
  async moveKey() { throw new Error('Credential endpoints do not need object storage') },
  async deletePrefix() { throw new Error('Credential endpoints do not need object storage') },
  async put() { throw new Error('Credential endpoints do not need object storage') },
  async get() { throw new Error('Credential endpoints do not need object storage') },
  async delete() { throw new Error('Credential endpoints do not need object storage') },
}

interface Account {
  readonly user: TenantContext
  readonly accessToken: string
}

describe('租户凭证配置与 B 站绑定', () => {
  let db: DatabaseHandle
  let deps: ServerDependencies
  let app: ReturnType<typeof createServerApp>
  let owner: Account
  let other: Account

  const testModelConnection = vi.fn<ServerDependencies['testModelConnection']>(async () => ({
    text: 'OK', provider: 'zhizhi-faux', modelId: 'mock-model', tokensUsed: 0, isFaux: true,
  }))
  const bilibiliFetch = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input)
    expect(url.origin).toBe('https://passport.bilibili.com')
    if (url.pathname.endsWith('/generate')) return Response.json({ code: 0, data: { qrcode_key: qrcodeKey, url: qrUrl } })
    expect(url.pathname).toBe('/x/passport-login/web/qrcode/poll')
    expect(url.searchParams.get('qrcode_key')).toBe(qrcodeKey)
    const headers = new Headers()
    headers.append('set-cookie', `SESSDATA=${sampleSession}; HttpOnly`)
    headers.append('set-cookie', 'bili_jct=fake0123; Secure')
    headers.append('set-cookie', 'DedeUserID=12345; Path=/')
    return Response.json({ code: 0, data: { code: 0 } }, { headers })
  })

  async function register(name: string): Promise<Account> {
    const res = await app.request('/api/v1/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${name}@example.test`, displayName: name, password: 'test-password' }),
    })
    expect(res.status).toBe(201)
    return await res.json() as Account
  }

  async function call(account: Account, url: string, method = 'GET', body?: object): Promise<Response> {
    return app.request(url, {
      method,
      headers: { authorization: `Bearer ${account.accessToken}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  }

  async function storedSecret(account: Account, scene: string): Promise<string | undefined> {
    const [row] = await withTenant(db, account.user, tx => tx.select({ secret: userApiKeys.encryptedSecret })
      .from(userApiKeys).where(and(eq(userApiKeys.userId, account.user.userId), eq(userApiKeys.scene, scene))))
    return row?.secret
  }

  beforeAll(async () => {
    db = await createDatabase({ databaseUrl: 'memory://' })
    await db.bootstrap()
    deps = {
      ...createDefaultDependencies(db, credentialsStorage, 'test-jwt-key-for-integration', { ZHIZHI_MASTER_KEY: 'test-master-key-for-integration' }),
      testModelConnection, bilibiliFetch,
    }
    app = createServerApp(deps)
    owner = await register('credentials-owner')
    other = await register('credentials-other')
  })

  afterAll(async () => db.close())

  it('加密模型 Key，校验租户与场景，GET/PUT 响应只包含模型设置', async () => {
    const { provider, modelId, scene } = { provider: 'deepseek', modelId: 'test-model', scene: 'sub_loop' } as const
    const secretInput = { scene, provider, modelId, apiKey: sampleApiKey }
    const config = { scene, provider, modelId, baseUrl: null }

    const connectionTest = await call(owner, `${settings}/test`, 'POST', secretInput)
    expect(connectionTest.status).toBe(204)
    expect(testModelConnection).toHaveBeenCalledWith(expect.objectContaining({ modelRoute: { provider, modelId, apiKey: sampleApiKey } }))
    expect(await storedSecret(owner, scene)).toBeUndefined()

    const save = await call(owner, settings, 'PUT', { ...secretInput, testConnection: true })
    expect(save.status).toBe(200)
    expect(save.headers.get('cache-control')).toBe('no-store')
    expect(await save.json()).toEqual({ key: config })
    expect(testModelConnection).toHaveBeenCalledTimes(2)

    const encrypted = await storedSecret(owner, scene)
    expect(encrypted).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(encrypted).not.toContain(sampleApiKey)
    expect(deps.secrets.decrypt(encrypted ?? '', owner.user, scene)).toBe(sampleApiKey)
    expect(() => deps.secrets.decrypt(encrypted ?? '', other.user, scene)).toThrow('凭证无法解密')
    expect(() => deps.secrets.decrypt(encrypted ?? '', owner.user, 'main_loop')).toThrow('凭证无法解密')

    expect(await (await call(owner, settings)).json()).toEqual({ keys: [config] })
    expect(await (await call(other, settings)).json()).toEqual({ keys: [] })
    expect((await call(other, `${settings}?scene=${scene}`, 'DELETE')).status).toBe(204)
    expect(await storedSecret(owner, scene)).toBe(encrypted)
    expect((await call(owner, `${settings}?scene=${scene}`, 'DELETE')).status).toBe(204)
    expect(await storedSecret(owner, scene)).toBeUndefined()
  })

  it('按账号校验扫码状态并写入加密会话，解绑只影响当前租户', async () => {
    const create = await call(owner, `${bilibili}/qrcode`, 'POST')
    expect(create.status).toBe(200)
    expect(await create.json()).toEqual({ qrcodeKey, url: qrUrl })

    const pollUrl = `${bilibili}/qrcode/poll?qrcodeKey=${qrcodeKey}`
    expect((await call(other, pollUrl)).status).toBe(404)
    expect(bilibiliFetch).toHaveBeenCalledTimes(1)

    const confirmed = await call(owner, pollUrl)
    expect(confirmed.status).toBe(200)
    expect(confirmed.headers.has('set-cookie')).toBe(false)
    expect(confirmed.headers.get('cache-control')).toBe('no-store')
    expect(await confirmed.json()).toEqual({ status: 'confirmed', dedeUserId: '12345' })

    const stored = await storedSecret(owner, 'bilibili_cookie')
    expect(stored).toMatch(/^v1\./)
    expect(stored).not.toContain(sampleSession)
    expect(deps.secrets.decrypt(stored ?? '', owner.user, 'bilibili_cookie'))
      .toBe(JSON.stringify({ sessdata: sampleSession, biliJct: 'fake0123', dedeUserId: '12345' }))
    expect(await storedSecret(other, 'bilibili_cookie')).toBeUndefined()
    expect(await (await call(owner, settings)).json()).toEqual({ keys: [] })

    const status = `${bilibili}/status`
    const session = `${bilibili}/session`
    expect(await (await call(other, status)).json()).toEqual({ connected: false })
    expect((await call(other, session, 'DELETE')).status).toBe(204)
    expect(await (await call(owner, status)).json()).toEqual({ connected: true, dedeUserId: '12345' })
    expect((await call(owner, session, 'DELETE')).status).toBe(204)
    expect(await (await call(owner, status)).json()).toEqual({ connected: false })
    expect(await storedSecret(owner, 'bilibili_cookie')).toBeUndefined()
  })
})
