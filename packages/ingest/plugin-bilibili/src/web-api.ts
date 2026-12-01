import { createHash } from 'node:crypto'
import { ZhizhiError } from '@zhizhi/errors'
import { z } from 'zod'

const API_ORIGIN = 'https://api.bilibili.com'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const DOWNLOAD_HEADERS = {
  Referer: 'https://www.bilibili.com/',
  'User-Agent': USER_AGENT,
}

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

const CACHE_TTL_MS = 10 * 60 * 1_000
const ApiEnvelopeSchema = z.object({ code: z.number(), data: z.unknown() })
const NavSchema = z.object({ wbi_img: z.object({ img_url: z.url(), sub_url: z.url() }) })
const COOKIE_VALUE = /^[\w.%+\/=!~*-]+$/
const SESSION_VALUE = /^[\w.,%+\/=!~*-]+$/
const FingerprintSchema = z.object({ b_3: z.string().regex(COOKIE_VALUE) })
const SessionSchema = z.object({
  sessdata: z.string().regex(SESSION_VALUE),
  biliJct: z.string().regex(/^[a-z0-9]+$/i).optional(),
  dedeUserId: z.string().regex(/^\d+$/).optional(),
})

function readCookie(secret: string | undefined, buvid3: string | undefined): string | undefined {
  const cookies = buvid3 ? [`buvid3=${buvid3}`] : []
  if (secret) {
    try {
      const session = SessionSchema.safeParse(JSON.parse(secret))
      if (session.success) {
        const { sessdata, biliJct, dedeUserId } = session.data
        cookies.push(`SESSDATA=${sessdata.replaceAll(',', '%2C')}`)
        if (biliJct) cookies.push(`bili_jct=${biliJct}`)
        if (dedeUserId) cookies.push(`DedeUserID=${dedeUserId}`)
      }
    } catch (_error) {
      // 兼容仅提供 SESSDATA 的调用方，仍须通过 Cookie 值校验。
      if (SESSION_VALUE.test(secret)) cookies.push(`SESSDATA=${secret.replaceAll(',', '%2C')}`)
    }
  }
  return cookies.length ? cookies.join('; ') : undefined
}

function mixinKey(imgUrl: string, subUrl: string): string {
  const keyPattern = /([a-z\d]{32})\.[a-z\d]+$/i
  const imgKey = keyPattern.exec(new URL(imgUrl).pathname)?.[1]
  const subKey = keyPattern.exec(new URL(subUrl).pathname)?.[1]
  if (!imgKey || !subKey) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'B 站 WBI 签名键格式不正确' })
  }
  const source = imgKey + subKey
  return MIXIN_KEY_ENC_TAB.map(index => source[index]).join('').slice(0, 32)
}

export function signBilibiliWbiQuery(params: Record<string, string>, key: string, unixSeconds: number): string {
  const withTime = { ...params, wts: String(unixSeconds) }
  const encoded = Object.entries(withTime)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value.replace(/[!'()*]/g, ''))}`)
    .join('&')
  return `${encoded}&w_rid=${createHash('md5').update(encoded + key).digest('hex')}`
}

export class BilibiliWebApi {
  private cachedMixin: { expiresAt: number; value: string } | undefined
  private cachedFingerprint: { expiresAt: number; value: string } | undefined

  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly timeoutMs: number,
    private readonly now: () => number,
  ) {}

  request(url: string, signal?: AbortSignal, redirect: 'manual' | 'error' = 'error', cookie?: string): Promise<Response> {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(this.timeoutMs)
    return this.fetchImpl(url, {
      headers: { ...DOWNLOAD_HEADERS, ...(cookie ? { Cookie: cookie } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect,
    })
  }

  async json<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal, cookie?: string, allowedCode = 0): Promise<T> {
    const response = await this.request(API_ORIGIN + path, signal, 'error', cookie)
    if (!response.ok) {
      await response.body?.cancel()
      throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: `B 站接口返回 HTTP ${response.status}`, retryable: true })
    }
    const envelope = ApiEnvelopeSchema.parse(await response.json())
    if (envelope.code !== 0 && envelope.code !== allowedCode) {
      if (envelope.code === -352 || envelope.code === -412) this.cachedMixin = undefined
      throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: `B 站接口返回错误 ${envelope.code}`, retryable: true })
    }
    return schema.parse(envelope.data)
  }

  async signed<T>(
    path: string,
    params: Record<string, string>,
    schema: z.ZodType<T>,
    cookie: string | undefined,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.cachedMixin || this.now() >= this.cachedMixin.expiresAt) {
      // 未登录状态的 nav 仍会给出公开 WBI 键，缓存中不包含任何租户数据。
      const { wbi_img: wbi } = await this.json('/x/web-interface/nav', NavSchema, signal, undefined, -101)
      this.cachedMixin = { value: mixinKey(wbi.img_url, wbi.sub_url), expiresAt: this.now() + CACHE_TTL_MS }
    }
    const signedQuery = signBilibiliWbiQuery(params, this.cachedMixin.value, Math.floor(this.now() / 1_000))
    return this.json(`${path}?${signedQuery}`, schema, signal, cookie)
  }

  async cookie(secret: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
    if (!this.cachedFingerprint || this.now() >= this.cachedFingerprint.expiresAt) {
      try {
        const fingerprint = await this.json('/x/frontend/finger/spi', FingerprintSchema, signal)
        this.cachedFingerprint = { value: fingerprint.b_3, expiresAt: this.now() + CACHE_TTL_MS }
      } catch (_error) {
        signal?.throwIfAborted()
        // 指纹接口暂不可用时，仍可使用现有租户凭证尝试字幕。
        this.cachedFingerprint = undefined
      }
    }
    return readCookie(secret, this.cachedFingerprint?.value)
  }
}
