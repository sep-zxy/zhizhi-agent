import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { UserId } from '@zhizhi/brand'
import { ZhizhiError } from '@zhizhi/errors'

export interface StoredAsset {
  readonly key: string
  readonly assetUrl: string
  readonly byteLength: number
  readonly contentType: string
}

/**
 * 对象存储能力缝隙（Capability Seam）：
 * 所有对象键强制按 u/{userId}/... 进行租户隔离。
 */
export interface StorageProvider {
  readonly driver: 'local' | 's3'
  /** 若实现，必须返回同参数 put() 所使用的对象键，且不得执行 I/O。 */
  describe?(userId: UserId, relativeName: string, data: Uint8Array, contentType: string): StoredAsset
  put(userId: UserId, relativeName: string, data: Uint8Array, contentType: string): Promise<StoredAsset>
  get(userId: UserId, key: string): Promise<Uint8Array>
  delete(userId: UserId, key: string): Promise<void>
  putAtKey(userId: UserId, key: string, data: Uint8Array, contentType: string): Promise<StoredAsset>
  getText(userId: UserId, key: string): Promise<string>
  moveKey(userId: UserId, fromKey: string, toKey: string, contentType: string): Promise<void>
  deletePrefix(userId: UserId, keyPrefix: string): Promise<void>
}

function assertOwnedKey(userId: UserId, key: string): void {
  const prefix = `u/${userId}/`
  const segments = key.split('/')
  if (!key.startsWith(prefix) || key.includes('..') || /[\\:\0]/.test(key)
    || segments.some(segment => !segment || /[. ]$/.test(segment))) {
    throw new ZhizhiError({
      code: 'TENANT_ISOLATION_VIOLATION',
      message: `Asset key "${key}" is outside tenant scope`,
    })
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export class LocalFsStorageProvider implements StorageProvider {
  readonly driver = 'local' as const
  readonly rootDir: string

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir)
  }

  describe(
    userId: UserId,
    relativeName: string,
    data: Uint8Array,
    contentType: string,
  ): StoredAsset {
    const ext = path.extname(relativeName).replace(/[^a-zA-Z0-9.]/g, '') || '.bin'
    const digest = crypto.createHash('sha256').update(data).digest('hex').slice(0, 24)
    const scope = relativeName.startsWith('originals/') ? 'originals' : 'assets'
    const key = `u/${userId}/${scope}/${digest}${ext}`
    return {
      key,
      assetUrl: `asset://${key}`,
      byteLength: data.byteLength,
      contentType,
    }
  }

  async put(userId: UserId, relativeName: string, data: Uint8Array, contentType: string): Promise<StoredAsset> {
    const asset = this.describe(userId, relativeName, data, contentType)
    return this.putAtKey(userId, asset.key, data, contentType)
  }

  async putAtKey(userId: UserId, key: string, data: Uint8Array, contentType: string): Promise<StoredAsset> {
    assertOwnedKey(userId, key)
    const fullPath = path.resolve(this.rootDir, key)
    await fs.mkdir(path.dirname(fullPath), { recursive: true })
    const tempPath = path.join(path.dirname(fullPath), `.tmp-${crypto.randomBytes(16).toString('hex')}`)
    try {
      await fs.writeFile(tempPath, data, { flag: 'wx' })
      await fs.rename(tempPath, fullPath)
    } finally {
      await fs.rm(tempPath, { force: true })
    }
    return { key, assetUrl: `asset://${key}`, byteLength: data.byteLength, contentType }
  }

  async get(userId: UserId, key: string): Promise<Uint8Array> {
    assertOwnedKey(userId, key)
    const fullPath = path.resolve(this.rootDir, key)
    try {
      const buf = await fs.readFile(fullPath)
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    } catch (err) {
      throw new ZhizhiError({
        code: isMissing(err) ? 'NOT_FOUND' : 'INTERNAL_ERROR',
        message: isMissing(err) ? `Asset not found: ${key}` : `Unable to read asset: ${key}`,
        cause: err,
      })
    }
  }

  async getText(userId: UserId, key: string): Promise<string> {
    return Buffer.from(await this.get(userId, key)).toString('utf8')
  }

  async delete(userId: UserId, key: string): Promise<void> {
    assertOwnedKey(userId, key)
    const fullPath = path.resolve(this.rootDir, key)
    try {
      await fs.unlink(fullPath)
    } catch (err) {
      if (!isMissing(err)) throw err
    }
  }

  async moveKey(userId: UserId, fromKey: string, toKey: string, contentType: string): Promise<void> {
    assertOwnedKey(userId, fromKey)
    assertOwnedKey(userId, toKey)
    if (fromKey === toKey) return
    const sourcePath = path.resolve(this.rootDir, fromKey)
    const destinationPath = path.resolve(this.rootDir, toKey)
    if (process.platform === 'win32' && sourcePath.toLowerCase() === destinationPath.toLowerCase()) {
      await fs.rename(sourcePath, destinationPath)
      return
    }
    await this.putAtKey(userId, toKey, await this.get(userId, fromKey), contentType)
    await this.delete(userId, fromKey)
  }

  async deletePrefix(userId: UserId, keyPrefix: string): Promise<void> {
    const directory = keyPrefix.replace(/\/$/, '')
    assertOwnedKey(userId, directory)
    await fs.rm(path.resolve(this.rootDir, directory), { recursive: true, force: true })
  }
}
