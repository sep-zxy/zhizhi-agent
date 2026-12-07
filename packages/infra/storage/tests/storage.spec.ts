import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mintUserId } from '@zhizhi/brand'
import { LocalFsStorageProvider } from '../src/index.ts'

const owner = mintUserId()
const other = mintUserId()
const card = `u/${owner}/wiki/concepts/card.md`
const moved = `u/${owner}/wiki/playbooks/card.md`
const history = `u/${owner}/wiki/.history/card/`
const body = Buffer.from('# 知识卡\n\n缓存穿透')
const markdown = 'text/markdown; charset=utf-8'

describe('LocalFs storage with explicit keys', () => {
  let root: string
  let storage: LocalFsStorageProvider

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-storage-'))
    storage = new LocalFsStorageProvider(root)
  })

  afterEach(async () => {
    await fs.rm(root, { force: true, recursive: true })
  })

  it('writes and replaces UTF-8 data, and moves it between directories', async () => {
    await storage.putAtKey(owner, card, Buffer.from('old'), markdown)
    const asset = await storage.putAtKey(owner, card, body, markdown)
    expect(asset).toEqual({ key: card, assetUrl: `asset://${card}`, byteLength: body.length, contentType: markdown })
    expect(await fs.readdir(path.dirname(path.join(root, card)))).toEqual(['card.md'])
    await storage.moveKey(owner, card, card, markdown)
    await expect(storage.moveKey(owner, card, `${card}/`, markdown)).rejects.toMatchObject({ code: 'TENANT_ISOLATION_VIOLATION' })
    await storage.moveKey(owner, card, moved, markdown)
    await expect(storage.getText(owner, moved)).resolves.toBe(body.toString('utf8'))
    await expect(storage.getText(owner, card)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('deletes a history subtree idempotently and retains neighboring files', async () => {
    const neighbor = `u/${owner}/wiki/.history/card-neighbor/v1.md`
    await storage.putAtKey(owner, `${history}v1.md`, body, markdown)
    await storage.putAtKey(owner, neighbor, body, markdown)
    await storage.putAtKey(other, `u/${other}/wiki/.history/card/v1.md`, body, markdown)
    await storage.deletePrefix(owner, history)
    await storage.deletePrefix(owner, history)
    await expect(storage.getText(owner, `${history}v1.md`)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(storage.getText(owner, neighbor)).resolves.toBe(body.toString('utf8'))
    await expect(storage.getText(other, `u/${other}/wiki/.history/card/v1.md`)).resolves.toBe(body.toString('utf8'))
  })

  it.each([
    `u/${other}/wiki/card.md`,
    `u/${owner}/wiki/../../${other}/wiki/card.md`,
    `u/${owner}/wiki/..\\..\\${other}\\wiki\\card.md`,
    `u/${owner}/wiki/card.md:stream`,
  ])('rejects an unsafe key %s at every entry point', async (unsafe) => {
    const violation = { code: 'TENANT_ISOLATION_VIOLATION' }
    await expect(storage.putAtKey(owner, unsafe, body, markdown)).rejects.toMatchObject(violation)
    await expect(storage.getText(owner, unsafe)).rejects.toMatchObject(violation)
    await expect(storage.moveKey(owner, unsafe, unsafe, markdown)).rejects.toMatchObject(violation)
    await expect(storage.moveKey(owner, card, unsafe, markdown)).rejects.toMatchObject(violation)
    await expect(storage.deletePrefix(owner, unsafe)).rejects.toMatchObject(violation)
  })
})
