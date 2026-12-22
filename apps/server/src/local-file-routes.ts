import { Hono } from 'hono'
import {
  LOCAL_FILE_INGEST_SCOPE,
  LOCAL_FILE_MAX_BYTES,
  LOCAL_FILE_MAX_TITLE_CHARS,
  LocalFileMimeTypeSchema,
} from '@zhizhi/contracts'
import type { DatabaseHandle } from '@zhizhi/db'
import { isZhizhiError, ZhizhiError } from '@zhizhi/errors'
import type { IngestPipelineService } from '@zhizhi/ingest-pipeline'
import { LOCAL_FILE_PLUGIN_ID } from '@zhizhi/plugin-local-file'
import type { RawIngestInput } from '@zhizhi/plugin-sdk'
import { authenticateCollectorPat } from './git-collector-pats.ts'

const LOCAL_FILE_TIMEOUT_MS = 60_000
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u

type LocalFileRouteDependencies = {
  readonly dbHandle: DatabaseHandle
  readonly ingestPipeline: IngestPipelineService
}

type ChunkRead = { readonly done: false; readonly value: Uint8Array } | { readonly done: true }

function invalidInput(message: string): ZhizhiError {
  return new ZhizhiError({ code: 'VALIDATION_FAILED', message })
}

function bodyTooLarge(): ZhizhiError {
  return new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Request body exceeds the size limit', httpStatus: 413 })
}

async function readLimitedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null && Number(contentLength) > maxBytes) throw bodyTooLarge()
  const reader = request.body?.getReader()
  if (!reader) throw invalidInput('Missing request body')
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const result = await reader.read() as ChunkRead
      if (result.done) break
      const { value } = result
      total += value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch((_error: unknown) => undefined)
        throw bodyTooLarge()
      }
      if (value.byteLength > 0) chunks.push(value)
    }
  } catch (error) {
    if (isZhizhiError(error)) throw error
    throw invalidInput('Invalid request body')
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function decodeHeader(name: string, value: string | undefined, maxChars: number, allowPathSeparators: boolean): string | undefined {
  if (value === undefined) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    throw invalidInput(`Invalid ${name} header`)
  }
  const trimmed = decoded.trim()
  if (!trimmed || trimmed.length > maxChars || CONTROL_CHARACTERS.test(trimmed)) {
    throw invalidInput(`Invalid ${name} header`)
  }
  if (!allowPathSeparators && /[/\\]/.test(trimmed)) {
    throw invalidInput(`Invalid ${name} header`)
  }
  return trimmed
}

export function createLocalFileRoutes({ dbHandle, ingestPipeline }: LocalFileRouteDependencies) {
  const routes = new Hono()
  routes.post('/', async (c) => {
    c.header('Cache-Control', 'no-store')
    const tenant = await authenticateCollectorPat(dbHandle, c.req.header('authorization'), LOCAL_FILE_INGEST_SCOPE)
    const contentType = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    const mime = LocalFileMimeTypeSchema.safeParse(contentType)
    if (!mime.success) {
      throw invalidInput('Expected text/plain, text/markdown, image/png, image/jpeg or image/webp')
    }
    const title = decodeHeader('x-zhizhi-title', c.req.header('x-zhizhi-title'), LOCAL_FILE_MAX_TITLE_CHARS, true)
    const filename = decodeHeader('x-zhizhi-filename', c.req.header('x-zhizhi-filename'), LOCAL_FILE_MAX_TITLE_CHARS, false)
    const bytes = await readLimitedBody(c.req.raw, LOCAL_FILE_MAX_BYTES)
    if (bytes.length === 0) throw invalidInput('Local file must not be empty')

    const input: RawIngestInput = {
      sourceType: 'local_file',
      mimeType: mime.data,
      rawBytes: bytes,
      ...(title !== undefined ? { titleHint: title } : {}),
      ...(filename !== undefined ? { metadata: { filename } } : {}),
    }
    const timer = AbortSignal.timeout(LOCAL_FILE_TIMEOUT_MS)
    const signal = AbortSignal.any([timer, c.req.raw.signal])
    try {
      const result = await ingestPipeline.run({
        tenant,
        input,
        disposition: 'wiki_card',
        pluginId: LOCAL_FILE_PLUGIN_ID,
        requireLiveProvider: true,
        signal,
      })
      return c.json({ sourceId: result.sourceId }, 201)
    } catch (error) {
      // Provider errors may quote user content. Keep error responses generic and content-free.
      if (timer.aborted) {
        throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: 'Local file parsing timed out', httpStatus: 504 })
      }
      if (isZhizhiError(error)) {
        if (error.code === 'PLUGIN_UNAVAILABLE') {
          throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'Configure a live sub-loop model for local file parsing' })
        }
        if (error.code === 'SCHEMA_INVALID') {
          throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Model did not return valid Markdown for the local file' })
        }
        if (error.code === 'LLM_PROVIDER_ERROR') {
          throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: 'Local file parsing model request failed' })
        }
        if (error.code === 'VALIDATION_FAILED') {
          throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: error.message })
        }
      }
      throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Local file could not be parsed or saved' })
    }
  })
  return routes
}
