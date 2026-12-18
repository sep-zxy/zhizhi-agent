import { mintPluginId, type PluginId } from '@zhizhi/brand'
import {
  LOCAL_FILE_MAX_BYTES,
  LOCAL_FILE_MAX_TITLE_CHARS,
  LOCAL_FILE_MIME_TYPES,
  type LocalFileMimeType,
  type TenantContext,
} from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import type {
  PluginExtractRuntime,
  PreflightEstimate,
  RawBinaryAsset,
  RawExtractedBundle,
  RawIngestInput,
  SourcePlugin,
} from '@zhizhi/plugin-sdk'

export const LOCAL_FILE_PLUGIN_ID: PluginId = mintPluginId('local-file')
export const LOCAL_FILE_MAX_TEXT_CHARS = 120_000

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/

function isMimeType(value: string | undefined): value is LocalFileMimeType {
  return value !== undefined && (LOCAL_FILE_MIME_TYPES as readonly string[]).includes(value)
}

function normalizeTitle(input: RawIngestInput, filename: string | undefined, image: boolean): string {
  const raw = input.titleHint?.trim() || filename || (image ? '本地图片' : '本地文字')
  const clean = Array.from(raw.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, LOCAL_FILE_MAX_TITLE_CHARS)
    .join('')
  return clean || (image ? '本地图片' : '本地文字')
}

function safeFilename(input: RawIngestInput): string | undefined {
  const value = input.metadata?.['filename']
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || Array.from(trimmed).length > LOCAL_FILE_MAX_TITLE_CHARS || CONTROL_CHARACTERS.test(trimmed)) {
    return undefined
  }
  if (/[/\\]/.test(trimmed)) return undefined
  return trimmed
}

function requireText(input: RawIngestInput, bytes: Uint8Array | undefined): string {
  let text: string
  if (bytes !== undefined) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local text must be valid UTF-8' })
    }
  } else {
    text = input.rawText ?? ''
  }
  if (CONTROL_CHARACTERS.test(text)) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local text contains unsupported control characters' })
  }
  if (!text.trim()) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local text must not be blank' })
  }
  if (text.length > LOCAL_FILE_MAX_TEXT_CHARS) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local text exceeds the 120000 character limit' })
  }
  return text
}

function validPng(bytes: Uint8Array): boolean {
  return bytes.length >= 33
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    && bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 0x0d
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
}

function validJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false
  for (const byte of bytes.subarray(3)) {
    if (byte === 0xff) continue
    return (byte >= 0xc0 && byte <= 0xcf)
      || (byte >= 0xdb && byte <= 0xdf)
      || (byte >= 0xe0 && byte <= 0xef)
      || byte === 0xf8
      || byte === 0xfe
  }
  return false
}

function u32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0)
    + ((bytes[offset + 1] ?? 0) << 8)
    + ((bytes[offset + 2] ?? 0) << 16)
    + ((bytes[offset + 3] ?? 0) * 0x1000000)
}

function validWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return false
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return false
  const riffSize = u32(bytes, 4)
  const chunkSize = u32(bytes, 16)
  if (riffSize + 8 !== bytes.length) return false
  if (20 + chunkSize + (chunkSize % 2) > bytes.length) return false
  const kind = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0)
  if (kind === 'VP8 ') return chunkSize >= 10
  if (kind === 'VP8L') return chunkSize >= 5
  return kind === 'VP8X' && chunkSize === 10
}

function validImage(mime: LocalFileMimeType, bytes: Uint8Array): boolean {
  if (mime === 'image/png') return validPng(bytes)
  if (mime === 'image/jpeg') return validJpeg(bytes)
  return validWebp(bytes)
}

function binaryAsset(mime: LocalFileMimeType, bytes: Uint8Array, title: string): RawBinaryAsset {
  const extension = mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp'
  return {
    name: `local-image.${extension}`,
    contentType: mime,
    data: bytes,
    caption: title,
  }
}

function validateInput(input: RawIngestInput): { mime: LocalFileMimeType; image: boolean } {
  if (input.sourceType !== 'local_file') {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local file plugin only accepts local_file sources' })
  }
  if (!isMimeType(input.mimeType)) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Unsupported local file MIME type' })
  }
  const image = input.mimeType.startsWith('image/')
  const bytes = input.rawBytes
  if (bytes !== undefined && bytes.length === 0) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local file must not be empty' })
  }
  if (bytes !== undefined && bytes.length > LOCAL_FILE_MAX_BYTES) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local file exceeds the upload size limit' })
  }
  if (image) {
    if (bytes === undefined) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local image bytes are required' })
    }
    if (!validImage(input.mimeType, bytes)) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local image content does not match its MIME type' })
    }
  } else {
    requireText(input, bytes)
  }
  return { mime: input.mimeType, image }
}

export class LocalFileSourcePlugin implements SourcePlugin {
  readonly pluginId = LOCAL_FILE_PLUGIN_ID
  readonly displayName = '本地文件采集插件'
  readonly mode = 'in_process' as const
  readonly supportedTypes = ['local_file'] as const
  readonly needsSubLoop = true

  match(input: RawIngestInput): boolean {
    return input.sourceType === 'local_file'
  }

  async healthcheck(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: 'In-process local text and image parser ready' }
  }

  async preflight(input: RawIngestInput, _tenant: TenantContext): Promise<PreflightEstimate> {
    const { image } = validateInput(input)
    if (image) {
      return {
        estimatedChars: 200,
        requiresSubLoop: true,
        warningMessage: '图片仅保存为原始附件，当前未启用 OCR 识别',
      }
    }
    const text = requireText(input, input.rawBytes)
    return { estimatedChars: text.length, requiresSubLoop: true }
  }

  async extract(input: RawIngestInput, _tenant: TenantContext, _runtime?: PluginExtractRuntime): Promise<RawExtractedBundle> {
    const { mime, image } = validateInput(input)
    const filename = safeFilename(input)
    const title = normalizeTitle(input, filename, image)
    const originLabel = filename ?? title
    const anchors = [`local_file:${mime}`]
    if (image) {
      const bytes = input.rawBytes
      if (bytes === undefined) {
        throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Local image bytes are required' })
      }
      return {
        title,
        originKind: 'local_file',
        originLabel,
        anchors,
        rawBody: `本地图片「${title}」已作为原始附件保存。`,
        candidateTopics: [],
        binaryAssets: [binaryAsset(mime, bytes, title)],
        needsAsr: false,
        needsKeyframes: false,
      }
    }
    const text = requireText(input, input.rawBytes)
    return {
      title,
      originKind: 'local_file',
      originLabel,
      anchors,
      rawBody: text,
      candidateTopics: [],
      needsAsr: false,
      needsKeyframes: false,
    }
  }
}

export function createLocalFilePlugin(): LocalFileSourcePlugin {
  return new LocalFileSourcePlugin()
}
