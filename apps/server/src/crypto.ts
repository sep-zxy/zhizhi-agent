import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import type { ModelKeyScene, TenantContext } from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'

type SecretScene = ModelKeyScene | 'bilibili_cookie'

export function createSecretCipher(jwtSecret: string, env: NodeJS.ProcessEnv) {
  const master = env['ZHIZHI_MASTER_KEY']?.trim()
  if (!master && env['NODE_ENV'] === 'production') {
    throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'ZHIZHI_MASTER_KEY is required in production' })
  }
  if (!master) console.warn('[zhizhi-server] ZHIZHI_MASTER_KEY is unset. Deriving the local key from ZHIZHI_JWT_SECRET.')
  const key = Buffer.from(hkdfSync('sha256', master ?? jwtSecret, 'zhizhi-secrets-v1', 'tenant-api-key', 32))
  const aad = (tenant: TenantContext, scene: SecretScene) => Buffer.from(JSON.stringify([tenant.userId, scene]))

  return {
    encrypt(secret: string, tenant: TenantContext, scene: SecretScene): string {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad(tenant, scene))
      const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
      return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.')
    },
    decrypt(payload: string, tenant: TenantContext, scene: SecretScene): string {
      try {
        const [version, iv, tag, encrypted, extra] = payload.split('.')
        if (version !== 'v1' || !iv || !tag || !encrypted || extra !== undefined) throw new Error('Invalid secret envelope')
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 })
        decipher.setAAD(aad(tenant, scene))
        decipher.setAuthTag(Buffer.from(tag, 'base64url'))
        return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8')
      } catch (cause) {
        throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '凭证无法解密，请在设置中重新保存或绑定', cause })
      }
    },
  }
}

export type SecretCipher = ReturnType<typeof createSecretCipher>
