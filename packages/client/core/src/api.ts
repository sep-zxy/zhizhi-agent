import {
  ApiKeySummarySchema,
  BilibiliPollSchema,
  BilibiliQrCodeSchema,
  BilibiliStatusSchema,
  CreateWikiCardInputSchema,
  ModelKeyInputSchema,
  RawSourceIdSchema,
  SourceDispositionSchema,
  SourceJobIdSchema,
  SourceOwnerIdSchema,
  SourcesFrontmatterSchema,
  SourceTodoIdSchema,
  SourceTypeSchema,
  SourceUpdateSchema,
  WikiCardDetailSchema,
  WikiCardDraftItemSchema,
  type CreateWikiCardInput,
  type ModelKeyInput,
  type ModelKeyScene,
  type SourceDisposition,
  type SourceType,
  type SourceUpdate,
} from '@zhizhi/contracts'
import { z } from 'zod'

export interface ClientApiConfig {
  readonly baseUrl?: string
  readonly fetchImpl?: typeof fetch
}

export type AuthSession = z.infer<typeof AuthSessionSchema>

export interface PluginHealthItem {
  readonly pluginId: string
  readonly displayName: string
  readonly mode: 'in_process' | 'mcp'
  readonly supportedTypes: readonly SourceType[]
  readonly needsSubLoop: boolean
  readonly ok: boolean
  readonly detail?: string
}

export type WikiCardDraftSummary = z.infer<typeof WikiCardDraftSchema>
export type SourceJobResult = z.infer<typeof SourceJobResultSchema>
export type ClientJobItem = z.infer<typeof ClientJobItemSchema>
export type ClientSourceItem = z.infer<typeof ClientSourceItemSchema>
export type IngestSourceResponse = z.infer<typeof IngestSourceResponseSchema>

export interface IngestSourceRequest {
  readonly sourceType?: SourceType
  readonly titleHint?: string
  readonly url?: string
  readonly rawText?: string
  readonly disposition?: SourceDisposition
  readonly pluginId?: string
  readonly maxKeyframes?: number
  readonly splitCards?: boolean
  readonly runNow?: boolean
}

export interface UploadSourceRequest {
  readonly file: Blob
  readonly fileName: string
  readonly titleHint?: string
  readonly disposition?: SourceDisposition
  readonly splitCards?: boolean
}

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
})

const AuthSessionSchema = z.object({
  accessToken: z.string().min(1),
  user: z.object({
    userId: SourceOwnerIdSchema,
    role: z.enum(['user', 'admin']).default('user'),
    displayName: z.string().min(1),
  }),
})

const PluginHealthItemSchema = z.object({
  pluginId: z.string().min(1),
  displayName: z.string().min(1),
  mode: z.enum(['in_process', 'mcp']),
  supportedTypes: z.array(SourceTypeSchema),
  needsSubLoop: z.boolean(),
  ok: z.boolean(),
  detail: z.string().optional(),
})

const WikiCardDraftSchema = z.object({
  title: z.string(),
  bodyMarkdown: z.string(),
  sourceId: RawSourceIdSchema,
  requiresUserSave: z.literal(true),
})

const SourceJobResultSchema = z.object({
  sourceId: RawSourceIdSchema.optional(),
  disposition: SourceDispositionSchema.optional(),
  warnings: z.array(z.string()).optional(),
  wikiCardDraft: WikiCardDraftSchema.optional(),
  wikiCardDrafts: z.array(WikiCardDraftItemSchema).optional(),
})

const ClientJobItemSchema = z.object({
  id: SourceJobIdSchema,
  jobType: z.string().min(1),
  status: z.string().min(1),
  progress: z.number(),
  payload: z.record(z.string(), z.unknown()),
  result: SourceJobResultSchema.nullable().default(null),
  errorText: z.string().nullable().default(null),
  attempts: z.number(),
})

const ClientSourceItemSchema = z.object({
  id: RawSourceIdSchema,
  userId: SourceOwnerIdSchema,
  pluginId: z.string().min(1),
  sourceType: SourceTypeSchema,
  title: z.string(),
  disposition: SourceDispositionSchema,
  contentHash: z.string(),
  frontmatterJson: SourcesFrontmatterSchema,
  originAssetKey: z.string().nullable().optional(),
  todoId: SourceTodoIdSchema.optional(),
  standardMarkdown: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const IngestSourceResponseSchema = z.object({
  jobId: SourceJobIdSchema,
  pluginId: z.string().min(1),
  status: z.string().optional(),
  preflight: z.object({
    estimatedChars: z.number(),
    requiresSubLoop: z.boolean(),
    warningMessage: z.string().optional(),
  }),
  job: ClientJobItemSchema.nullable().optional(),
})

export function parseAuthSession(value: unknown): AuthSession | null {
  const result = AuthSessionSchema.safeParse(value)
  return result.success ? result.data : null
}

export class ZhizhiApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'ZhizhiApiError'
    this.code = code
    this.status = status
  }
}

/**
 * 零 DOM 跨端 API 客户端（Web 与未来 Capacitor / React Native 共用）。
 */
export class ZhizhiApiClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(config: ClientApiConfig = {}) {
    this.baseUrl = (config.baseUrl ?? '').replace(/\/+$/, '')
    this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  }

  async register(params: {
    readonly email: string
    readonly displayName: string
    readonly password: string
  }): Promise<AuthSession> {
    const raw = await this.requestJson('/api/v1/auth/register', {
      method: 'POST',
      body: params,
    })
    return parseOrThrow(AuthSessionSchema, raw, 'Invalid register response')
  }

  async login(params: {
    readonly email: string
    readonly password: string
  }): Promise<AuthSession> {
    const raw = await this.requestJson('/api/v1/auth/login', {
      method: 'POST',
      body: params,
    })
    return parseOrThrow(AuthSessionSchema, raw, 'Invalid login response')
  }

  async listPlugins(accessToken: string): Promise<PluginHealthItem[]> {
    const raw = await this.requestJson('/api/v1/plugins', { accessToken })
    const parsed = parseOrThrow(
      z.object({ plugins: z.array(PluginHealthItemSchema) }),
      raw,
      'Invalid plugins response',
    )
    return parsed.plugins.map(item => ({
      pluginId: item.pluginId,
      displayName: item.displayName,
      mode: item.mode,
      supportedTypes: item.supportedTypes,
      needsSubLoop: item.needsSubLoop,
      ok: item.ok,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
    }))
  }

  async ingestSource(
    accessToken: string,
    payload: IngestSourceRequest,
  ): Promise<IngestSourceResponse> {
    const raw = await this.requestJson('/api/v1/sources/ingest', {
      method: 'POST',
      accessToken,
      body: payload,
    })
    return parseOrThrow(IngestSourceResponseSchema, raw, 'Invalid ingest response')
  }

  async listJobs(accessToken: string): Promise<ClientJobItem[]> {
    const raw = await this.requestJson('/api/v1/jobs', { accessToken })
    const parsed = parseOrThrow(
      z.object({ jobs: z.array(ClientJobItemSchema) }),
      raw,
      'Invalid jobs response',
    )
    return parsed.jobs
  }

  async getJob(accessToken: string, jobId: string): Promise<ClientJobItem> {
    const raw = await this.requestJson(`/api/v1/jobs/${encodeURIComponent(jobId)}`, { accessToken })
    const parsed = parseOrThrow(
      z.object({ job: ClientJobItemSchema }),
      raw,
      'Invalid job detail response',
    )
    return parsed.job
  }

  async listSources(accessToken: string): Promise<ClientSourceItem[]> {
    const raw = await this.requestJson('/api/v1/sources', { accessToken })
    const parsed = parseOrThrow(
      z.object({ sources: z.array(ClientSourceItemSchema) }),
      raw,
      'Invalid sources response',
    )
    return parsed.sources
  }

  async uploadSourceFile(accessToken: string, request: UploadSourceRequest): Promise<IngestSourceResponse> {
    const form = new FormData()
    form.set('file', request.file, request.fileName)
    if (request.titleHint !== undefined) form.set('titleHint', request.titleHint)
    if (request.disposition !== undefined) form.set('disposition', request.disposition)
    if (request.splitCards !== undefined) form.set('splitCards', String(request.splitCards))
    const raw = await this.requestJson('/api/v1/sources/upload', { method: 'POST', accessToken, form })
    return parseOrThrow(IngestSourceResponseSchema, raw, 'Invalid source upload response')
  }

  async updateSource(accessToken: string, id: ClientSourceItem['id'], input: SourceUpdate): Promise<ClientSourceItem> {
    const raw = await this.requestJson(`/api/v1/sources/${encodeURIComponent(id)}`, {
      method: 'PATCH', accessToken, body: parseOrThrow(SourceUpdateSchema, input, 'Invalid source update input'),
    })
    return parseOrThrow(z.object({ source: ClientSourceItemSchema }), raw, 'Invalid source update response').source
  }

  async retryJob(accessToken: string, id: ClientJobItem['id']): Promise<ClientJobItem> {
    return this.changeJob(accessToken, id, 'retry')
  }

  async cancelJob(accessToken: string, id: ClientJobItem['id']): Promise<ClientJobItem> {
    return this.changeJob(accessToken, id, 'cancel')
  }

  private async changeJob(accessToken: string, id: ClientJobItem['id'], action: 'retry' | 'cancel'): Promise<ClientJobItem> {
    const raw = await this.requestJson(`/api/v1/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST', accessToken })
    return parseOrThrow(z.object({ job: ClientJobItemSchema }), raw, 'Invalid job action response').job
  }

  async createWikiCard(accessToken: string, input: CreateWikiCardInput) {
    const raw = await this.requestJson('/api/v1/wiki/cards', {
      method: 'POST', accessToken, body: parseOrThrow(CreateWikiCardInputSchema, input, 'Invalid Wiki card input'),
    })
    return parseOrThrow(z.object({ card: WikiCardDetailSchema }), raw, 'Invalid Wiki card response').card
  }

  async getWikiCard(accessToken: string, id: string) {
    const raw = await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}`, { accessToken })
    return parseOrThrow(z.object({ card: WikiCardDetailSchema }), raw, 'Invalid Wiki card response').card
  }

  async listApiKeys(accessToken: string) {
    const raw = await this.requestJson('/api/v1/settings/api-keys', { accessToken })
    return parseOrThrow(z.object({ keys: ApiKeySummarySchema.array() }), raw, 'Invalid API keys response').keys
  }

  async putApiKey(accessToken: string, input: ModelKeyInput) {
    const raw = await this.requestJson('/api/v1/settings/api-keys', {
      method: 'PUT', accessToken, body: parseOrThrow(ModelKeyInputSchema, input, 'Invalid API key input'),
    })
    return parseOrThrow(z.object({ key: ApiKeySummarySchema }), raw, 'Invalid API key response').key
  }

  async deleteApiKey(accessToken: string, scene: ModelKeyScene): Promise<void> {
    await this.requestJson(`/api/v1/settings/api-keys?${new URLSearchParams({ scene })}`, { method: 'DELETE', accessToken })
  }

  async testApiKey(accessToken: string, input: ModelKeyInput): Promise<void> {
    await this.requestJson('/api/v1/settings/api-keys/test', {
      method: 'POST', accessToken, body: parseOrThrow(ModelKeyInputSchema, input, 'Invalid API key input'),
    })
  }

  async createBilibiliQrCode(accessToken: string) {
    const raw = await this.requestJson('/api/v1/integrations/bilibili/qrcode', { method: 'POST', accessToken })
    return parseOrThrow(BilibiliQrCodeSchema, raw, 'Invalid Bilibili QR code response')
  }

  async pollBilibiliQrCode(accessToken: string, qrcodeKey: string) {
    const raw = await this.requestJson(`/api/v1/integrations/bilibili/qrcode/poll?${new URLSearchParams({ qrcodeKey })}`, { accessToken })
    return parseOrThrow(BilibiliPollSchema, raw, 'Invalid Bilibili poll response')
  }

  async getBilibiliStatus(accessToken: string) {
    const raw = await this.requestJson('/api/v1/integrations/bilibili/status', { accessToken })
    return parseOrThrow(BilibiliStatusSchema, raw, 'Invalid Bilibili status response')
  }

  async disconnectBilibili(accessToken: string): Promise<void> {
    await this.requestJson('/api/v1/integrations/bilibili/session', { method: 'DELETE', accessToken })
  }

  async fetchAsset(accessToken: string, assetUrlOrKey: string, signal?: AbortSignal): Promise<Blob> {
    const key = assetUrlOrKey.trim().replace(/^asset:\/\//, '')
    if (!/^u\/[\w-]+\/assets\/[\w.-]+$/.test(key)) {
      throw new ZhizhiApiError('VALIDATION_FAILED', 'Invalid source asset key', 400)
    }
    const response = await this.fetchImpl(`${this.baseUrl}/api/v1/assets?${new URLSearchParams({ key })}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) await readResponse(response)
    return response.blob()
  }

  /**
   * 将 StandardMarkdown 中的 `asset://u/{userId}/assets/...` 转换为受鉴权保护的可渲染 HTTP 地址。
   */
  resolveAssetUrl(accessToken: string, assetUrlOrKey: string): string {
    const trimmed = assetUrlOrKey.trim()
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    const key = trimmed.startsWith('asset://') ? trimmed.slice('asset://'.length) : trimmed
    const params = new URLSearchParams({ key, token: accessToken })
    return `${this.baseUrl}/api/v1/assets?${params.toString()}`
  }

  private async requestJson(
    path: string,
    options: {
      readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
      readonly accessToken?: string
      readonly body?: unknown
      readonly form?: FormData
    } = {},
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {}
    if (options.accessToken) {
      headers['Authorization'] = `Bearer ${options.accessToken}`
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.form ? { body: options.form } : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    })
    return readResponse(res)
  }
}

async function readResponse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  let data: unknown = {}
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text)
    } catch (_err) {
      throw new ZhizhiApiError('INVALID_JSON', `Unexpected non-JSON response (HTTP ${res.status})`, res.status)
    }
  }

  if (!res.ok) {
    const errParsed = ErrorEnvelopeSchema.safeParse(data)
    if (errParsed.success) {
      throw new ZhizhiApiError(errParsed.data.error.code, errParsed.data.error.message, res.status)
    }
    throw new ZhizhiApiError('HTTP_ERROR', `Request failed with HTTP ${res.status}`, res.status)
  }

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new ZhizhiApiError('SCHEMA_INVALID', 'Expected JSON object response', res.status)
  }
  return data as Record<string, unknown>
}

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, fallbackMessage: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ZhizhiApiError('SCHEMA_INVALID', fallbackMessage, 422)
  }
  return parsed.data
}
