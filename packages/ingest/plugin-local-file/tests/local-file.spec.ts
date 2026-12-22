import { describe, expect, it } from 'vitest'
import type { TenantContext } from '@zhizhi/contracts'
import type { RawIngestInput } from '@zhizhi/plugin-sdk'
import {
  createLocalFilePlugin,
  LOCAL_FILE_MAX_TEXT_CHARS,
  LOCAL_FILE_PLUGIN_ID,
} from '../src/index.ts'

const tenant: TenantContext = { userId: 'usr_plugin_test' as TenantContext['userId'], role: 'user' }

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
])

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
  0x05, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00,
])

function textInput(overrides: Partial<RawIngestInput> = {}): RawIngestInput {
  return {
    sourceType: 'local_file',
    mimeType: 'text/markdown',
    titleHint: '  本地笔记  ',
    metadata: { filename: 'notes.md' },
    rawBytes: new TextEncoder().encode('\uFEFF# 标题\n\n正文内容'),
    ...overrides,
  }
}

describe('LocalFileSourcePlugin', () => {
  it('extracts UTF-8 text, strips a BOM and validates the MIME type', async () => {
    const plugin = createLocalFilePlugin()
    expect(plugin.pluginId).toBe(LOCAL_FILE_PLUGIN_ID)
    expect(plugin.needsSubLoop).toBe(true)
    expect(await plugin.healthcheck()).toMatchObject({ ok: true })
    const estimate = await plugin.preflight(textInput(), tenant)
    expect(estimate).toMatchObject({ requiresSubLoop: true })
    expect(estimate.estimatedChars).toBe('# 标题\n\n正文内容'.length)
    const bundle = await plugin.extract(textInput(), tenant)
    expect(bundle).toMatchObject({
      title: '本地笔记',
      originKind: 'local_file',
      originLabel: 'notes.md',
      rawBody: '# 标题\n\n正文内容',
      candidateTopics: [],
    })
    expect(bundle.binaryAssets).toBeUndefined()
    await expect(plugin.extract(textInput({ mimeType: 'application/pdf' }), tenant)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })

  it('rejects blank, binary, oversized and invalid UTF-8 text', async () => {
    const plugin = createLocalFilePlugin()
    const cases: RawIngestInput[] = [
      textInput({ rawBytes: new TextEncoder().encode(' \n\t') }),
      textInput({ rawBytes: new Uint8Array([0x61, 0x00, 0x62]) }),
      textInput({ rawBytes: new Uint8Array([0xff, 0xfe]) }),
      textInput({ rawBytes: new TextEncoder().encode('a'.repeat(LOCAL_FILE_MAX_TEXT_CHARS + 1)) }),
    ]
    for (const input of cases) {
      await expect(plugin.preflight(input, tenant)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    }
  })

  it('keeps image bytes as a binary asset with an OCR warning', async () => {
    const plugin = createLocalFilePlugin()
    for (const [mimeType, bytes, extension] of [
      ['image/png', PNG, 'png'],
      ['image/jpeg', JPEG, 'jpg'],
      ['image/webp', WEBP, 'webp'],
    ] as const) {
      const input: RawIngestInput = {
        sourceType: 'local_file',
        mimeType,
        titleHint: '截图',
        metadata: { filename: '截图' },
        rawBytes: bytes,
      }
      const estimate = await plugin.preflight(input, tenant)
      expect(estimate.warningMessage).toContain('OCR')
      const bundle = await plugin.extract(input, tenant)
      expect(bundle.title).toBe('截图')
      expect(bundle.originLabel).toBe('截图')
      expect(bundle.binaryAssets).toHaveLength(1)
      expect(bundle.binaryAssets?.[0]).toMatchObject({
        name: `local-image.${extension}`,
        contentType: mimeType,
        caption: '截图',
      })
      expect(Array.from(bundle.binaryAssets?.[0]?.data ?? [])).toEqual(Array.from(bytes))
    }
  })

  it('rejects image content whose signature does not match the MIME type', async () => {
    const plugin = createLocalFilePlugin()
    const bad = textInput({ sourceType: 'local_file', mimeType: 'image/png', titleHint: '坏图', rawBytes: new TextEncoder().encode('not an image') })
    await expect(plugin.preflight(bad, tenant)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    const sized = textInput({ sourceType: 'local_file', mimeType: 'image/webp', titleHint: '坏图', rawBytes: new Uint8Array(24) })
    await expect(plugin.extract(sized, tenant)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })
})
