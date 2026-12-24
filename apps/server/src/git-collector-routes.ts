import { Hono } from 'hono'
import {
  CreateGitCollectorPatInputSchema,
  DESKTOP_AUTH_AUTHORIZE_PATH,
  DESKTOP_AUTH_TOKEN_PATH,
  DesktopAuthAuthorizeInputSchema,
  DesktopAuthTokenInputSchema,
  GIT_COLLECTOR_PATS_PATH,
  GIT_SUMMARY_MAX_BODY_BYTES,
  GitCollectorPatIdSchema,
  GitSummaryIngestPayloadSchema,
  type TenantContext,
} from '@zhizhi/contracts'
import type { DatabaseHandle } from '@zhizhi/db'
import { isZhizhiError, ZhizhiError } from '@zhizhi/errors'
import type { IngestPipelineService } from '@zhizhi/ingest-pipeline'
import {
  authenticateGitCollectorPat,
  createDesktopAuthCode,
  createGitCollectorPat,
  exchangeDesktopAuthCode,
  listGitCollectorPats,
  revokeGitCollectorPat,
} from './git-collector-pats.ts'

const PAT_BODY_LIMIT = 4_096
const GIT_SUMMARY_TIMEOUT_MS = 60_000
export const GIT_COLLECTOR_PATS_SUBPATH = GIT_COLLECTOR_PATS_PATH.slice('/api/v1'.length)
export const DESKTOP_AUTH_AUTHORIZE_SUBPATH = DESKTOP_AUTH_AUTHORIZE_PATH.slice('/api/v1'.length)

type GitCollectorRouteDependencies = {
  readonly dbHandle: DatabaseHandle
  readonly ingestPipeline: IngestPipelineService
}

function invalidInput(message: string): ZhizhiError {
  return new ZhizhiError({ code: 'VALIDATION_FAILED', message })
}

function bodyTooLarge(): ZhizhiError {
  return new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Request body exceeds the size limit', httpStatus: 413 })
}

type ChunkRead = { readonly done: false; readonly value: Uint8Array } | { readonly done: true }
type JsonBody = string | number | boolean | null | readonly JsonBody[] | { readonly [key: string]: JsonBody }

/** Enforce actual streamed size; Content-Length is only an early rejection hint. */
async function readLimitedJson(request: Request, maxBytes: number): Promise<JsonBody> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw invalidInput('Expected an application/json request body')
  }
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null && Number(contentLength) > maxBytes) throw bodyTooLarge()
  const reader = request.body?.getReader()
  if (!reader) throw invalidInput('Missing request body')

  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const result = await reader.read() as ChunkRead
      if (result.done) break
      const { value } = result
      bytes += value.byteLength
      if (bytes > maxBytes) {
        void reader.cancel().catch((_error: unknown) => undefined)
        throw bodyTooLarge()
      }
      if (value.byteLength > 0) chunks.push(value)
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))
    const value = JSON.parse(text) as JsonBody
    return value
  } catch (error) {
    if (isZhizhiError(error)) throw error
    throw invalidInput('Invalid JSON request body')
  } finally {
    reader.releaseLock()
  }
}

export function createGitCollectorPatRoutes(dbHandle: DatabaseHandle) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })
  routes.get('/', async (c) => {
    return c.json({ pats: await listGitCollectorPats(dbHandle, c.get('tenant')) })
  })
  routes.post('/', async (c) => {
    const input = CreateGitCollectorPatInputSchema.safeParse(await readLimitedJson(c.req.raw, PAT_BODY_LIMIT))
    if (!input.success) throw invalidInput('Invalid Git collector token settings')
    return c.json(await createGitCollectorPat(dbHandle, c.get('tenant'), input.data), 201)
  })
  routes.delete('/:id', async (c) => {
    const id = GitCollectorPatIdSchema.safeParse(c.req.param('id'))
    if (!id.success) throw invalidInput('Invalid Git collector token ID')
    await revokeGitCollectorPat(dbHandle, c.get('tenant'), id.data)
    return c.body(null, 204)
  })
  return routes
}

export function createGitSummaryRoutes({ dbHandle, ingestPipeline }: GitCollectorRouteDependencies) {
  const routes = new Hono()
  routes.post('/', async (c) => {
    c.header('Cache-Control', 'no-store')
    const tenant = await authenticateGitCollectorPat(dbHandle, c.req.header('authorization'))
    const payload = GitSummaryIngestPayloadSchema.safeParse(await readLimitedJson(c.req.raw, GIT_SUMMARY_MAX_BODY_BYTES))
    if (!payload.success) throw invalidInput('Invalid Git collector payload')

    const timer = AbortSignal.timeout(GIT_SUMMARY_TIMEOUT_MS)
    const signal = AbortSignal.any([timer, c.req.raw.signal])
    try {
      const sourceId = await ingestPipeline.runGitSummary(tenant, payload.data, signal)
      return c.json({ sourceId }, 201)
    } catch (error) {
      // A provider error may quote inputs. No raw request, provider error or issue details cross this boundary.
      if (timer.aborted) {
        throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: 'Git summary generation timed out', httpStatus: 504 })
      }
      if (isZhizhiError(error)) {
        if (error.code === 'PLUGIN_UNAVAILABLE') {
          throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'Configure a live sub-loop model for Git summaries' })
        }
        if (error.code === 'SCHEMA_INVALID') {
          throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Model did not return a valid Git architecture summary' })
        }
        if (error.code === 'LLM_PROVIDER_ERROR') {
          throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: 'Git summary model request failed' })
        }
      }
      throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Git summary could not be generated or saved' })
    }
  })
  return routes
}

/** Mounted behind the JWT middleware: only a signed-in user can authorize. */
export function createDesktopAuthAuthorizeRoutes(dbHandle: DatabaseHandle) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()
  routes.post('/', async (c) => {
    c.header('Cache-Control', 'no-store')
    const input = DesktopAuthAuthorizeInputSchema.safeParse(await readLimitedJson(c.req.raw, PAT_BODY_LIMIT))
    if (!input.success) throw invalidInput('Invalid desktop authorization request')
    return c.json(await createDesktopAuthCode(dbHandle, c.get('tenant'), input.data), 201)
  })
  return routes
}

/** Public exchange: the one-time code plus the desktop-held verifier. */
export function createDesktopAuthTokenRoutes(dbHandle: DatabaseHandle) {
  const routes = new Hono()
  routes.post(DESKTOP_AUTH_TOKEN_PATH, async (c) => {
    c.header('Cache-Control', 'no-store')
    const input = DesktopAuthTokenInputSchema.safeParse(await readLimitedJson(c.req.raw, PAT_BODY_LIMIT))
    if (!input.success) throw invalidInput('Invalid desktop authorization exchange')
    return c.json(await exchangeDesktopAuthCode(dbHandle, input.data))
  })
  return routes
}
