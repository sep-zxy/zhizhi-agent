import {
  ApiKeySummarySchema,
  CardLearningStateSchema,
  ConfirmSplitCardResultSchema,
  MergePreviewResultSchema,
  MergeWikiCardsResultSchema,
  SplitPreviewResultSchema,
  WikiMergePreviewHeader,
  WikiMergePreviewRevisionSchema,
  WikiSplitPreviewHeader,
  WikiSplitPreviewRevisionSchema,
  type ConfirmSplitCardInput,
  type MergePreviewInput,
  type MergeWikiCardsInput,
  DeleteCardImpactSchema,
  DrawnQuestionSchema,
  QuizAttemptSchema,
  QuizSettingsSchema,
  SubmitQuizAttemptResultSchema,
  WikiCardVersionSchema,
  WikiLintResultSchema,
  WikiSearchResultSchema,
  WikiTopicSchema,
  WikiTopicRunSchema,
  WikiTopicDecisionSchema,
  CreateWikiTopicInputSchema,
  UpdateWikiTopicInputSchema,
  WrongBookEntrySchema,
  WrongBookItemSchema,
  type CreateWikiTopicInput,
  type UpdateWikiTopicInput,
  type WikiTopicRun,
  type WikiTopicDecision,
  type WikiTopicSuggestion,
  type DrawnQuestion,
  type WikiTopic,
  type WrongBookItem,
  BilibiliPollSchema,
  BilibiliQrCodeSchema,
  BilibiliStatusSchema,
  CanvasSlotStateSchema,
  ChatHistorySchema,
  ChatTurnRequestSchema,
  SseEventSchema,
  WikiCardSummarySchema,
  UpdateWikiCardInputSchema,
  type UpdateWikiCardInput,
  type WikiCardDetail,
  type ChatTurnRequest,
  type SseEvent,
  CreateWikiCardInputSchema,
  ModelKeyInputSchema,
  RawSourceIdSchema,
  SourceDispositionSchema,
  SourceJobIdSchema,
  SourceOwnerIdSchema,
  SourcesFrontmatterSchema,
  SourceSummaryPageSchema,
  SourceSummaryQuerySchema,
  type SourceSummaryQuery,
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
export type ClientSourceSummary = z.infer<typeof SourceSummaryPageSchema>['sources'][number]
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
  skippedReason: z.string().optional(),
  title: z.string().optional(),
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

  async registrationPolicy(): Promise<{ inviteRequired: boolean }> {
    const raw = await this.requestJson('/api/v1/auth/registration', {})
    return parseOrThrow(z.object({ inviteRequired: z.boolean() }), raw, 'Invalid registration policy')
  }

  async register(params: {
    readonly email: string
    readonly displayName: string
    readonly inviteCode?: string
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

  async pendingSources(accessToken: string) {
    const raw = await this.requestJson('/api/v1/sources/pending', { accessToken })
    return parseOrThrow(z.object({ sources: z.array(z.object({
      id: RawSourceIdSchema, title: z.string().min(1), hasGuide: z.boolean(),
    })) }), raw, '待确认资料列表格式错误').sources
  }

  async listJobs(accessToken: string, view: 'full' | 'progress' = 'full'): Promise<ClientJobItem[]> {
    const raw = await this.requestJson(view === 'progress' ? '/api/v1/jobs?view=progress' : '/api/v1/jobs', { accessToken })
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

  async listSourceSummaries(accessToken: string, query: Partial<SourceSummaryQuery> = {}) {
    const options = parseOrThrow(SourceSummaryQuerySchema, query, '来源列表查询参数无效')
    const params = new URLSearchParams()
    for (const [field, value] of Object.entries(options)) params.set(field, String(value))
    const raw = await this.requestJson('/api/v1/sources/summaries?' + params.toString(), { accessToken })
    return parseOrThrow(SourceSummaryPageSchema, raw, '来源目录格式错误')
  }

  async getSource(accessToken: string, id: string): Promise<ClientSourceItem> {
    const sourceId = parseOrThrow(RawSourceIdSchema, id, '来源 ID 无效')
    const raw = await this.requestJson(`/api/v1/sources/${encodeURIComponent(sourceId)}`, { accessToken })
    return parseOrThrow(z.object({ source: ClientSourceItemSchema }), raw, '来源详情格式错误').source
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

  async listSourceCards(accessToken: string, sourceId: ClientSourceItem['id']) {
    const raw = await this.requestJson('/api/v1/wiki/cards?' + new URLSearchParams({ sourceId }), { accessToken })
    return parseOrThrow(z.object({ cards: z.array(WikiCardSummarySchema) }), raw, '来源关联知识卡格式错误').cards
  }

  async searchWiki(accessToken: string, q: string) {
    const raw = await this.requestJson('/api/v1/wiki/search?' + new URLSearchParams({ q, limit: '50' }), { accessToken })
    return parseOrThrow(WikiSearchResultSchema, raw, '检索响应格式错误')
  }

  async previewWikiMerge(accessToken: string, input: MergePreviewInput) {
    const response = await this.request('/api/v1/wiki/cards/merge-preview', { accessToken, method: 'POST', body: input })
    const preview = parseOrThrow(MergePreviewResultSchema, await readResponse(response), '合并预览格式错误')
    const revision = parseOrThrow(WikiMergePreviewRevisionSchema, response.headers.get(WikiMergePreviewHeader), '缺少有效合并版本')
    return { ...preview, revision }
  }

  async mergeWikiCards(accessToken: string, input: MergeWikiCardsInput, revision: string) {
    const raw = await this.requestJson('/api/v1/wiki/cards/merge', {
      accessToken, method: 'POST', body: input, headers: { [WikiMergePreviewHeader]: revision },
    })
    return parseOrThrow(MergeWikiCardsResultSchema, raw, '合并结果格式错误')
  }

  async previewWikiSplit(accessToken: string, id: WikiCardDetail['id'], splitInstruction: string) {
    const response = await this.request(`/api/v1/wiki/cards/${encodeURIComponent(id)}/split-preview`, {
      accessToken, method: 'POST', body: splitInstruction ? { splitInstruction } : {},
    })
    const preview = parseOrThrow(SplitPreviewResultSchema, await readResponse(response), '拆分预览格式错误')
    const revision = parseOrThrow(WikiSplitPreviewRevisionSchema, response.headers.get(WikiSplitPreviewHeader), '缺少有效拆分版本')
    return { ...preview, revision }
  }

  async splitWikiCard(accessToken: string, id: WikiCardDetail['id'], input: ConfirmSplitCardInput, revision: string) {
    const raw = await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}/split`, {
      accessToken, method: 'POST', body: input, headers: { [WikiSplitPreviewHeader]: revision },
    })
    return parseOrThrow(ConfirmSplitCardResultSchema, raw, '拆分结果格式错误')
  }

  async lintWiki(accessToken: string) {
    const raw = await this.requestJson('/api/v1/wiki/lint', { accessToken })
    return parseOrThrow(WikiLintResultSchema, raw, '知识库检查结果格式错误')
  }

  async listWikiTopics(accessToken: string) {
    const raw = await this.requestJson('/api/v1/wiki/topics', { accessToken })
    return parseOrThrow(z.object({ topics: z.array(WikiTopicSchema) }), raw, '知识主题列表格式错误').topics
  }

  async startWikiTopicRun(accessToken: string) {
    const raw = await this.requestJson('/api/v1/wiki/topic-runs', { accessToken, method: 'POST', body: {} })
    return parseOrThrow(WikiTopicRunSchema, raw, '主题整理结果格式错误')
  }

  async getWikiTopicRun(accessToken: string, id?: NonNullable<WikiTopicRun['id']>) {
    const raw = await this.requestJson('/api/v1/wiki/topic-runs/' + encodeURIComponent(id ?? 'latest'), { accessToken })
    return parseOrThrow(WikiTopicRunSchema, raw, '主题整理进度格式错误')
  }

  async decideWikiTopicSuggestion(accessToken: string, id: WikiTopicSuggestion['id'], input: WikiTopicDecision) {
    const raw = await this.requestJson('/api/v1/wiki/topic-suggestions/' + encodeURIComponent(id) + '/decision', {
      accessToken, method: 'POST', body: parseOrThrow(WikiTopicDecisionSchema, input, '请重新查看主题建议'),
    })
    return parseOrThrow(WikiTopicRunSchema, raw, '主题建议处理结果格式错误')
  }

  async saveWikiTopic(accessToken: string, ...[input, id]: [CreateWikiTopicInput] | [UpdateWikiTopicInput, WikiTopic['id']]) {
    const path = '/api/v1/wiki/topics' + (id ? '/' + encodeURIComponent(id) : '')
    const body = id ? parseOrThrow(UpdateWikiTopicInputSchema, input, '主题修改格式错误')
      : parseOrThrow(CreateWikiTopicInputSchema, input, '请填写主题名称')
    const raw = await this.requestJson(path, { accessToken, method: id ? 'PATCH' : 'POST', body })
    return parseOrThrow(z.object({ topic: WikiTopicSchema }), raw, '知识主题格式错误').topic
  }

  async deleteWikiTopic(accessToken: string, id: WikiTopic['id']) {
    await this.requestJson(`/api/v1/wiki/topics/${encodeURIComponent(id)}`, { accessToken, method: 'DELETE' })
  }

  async listCardVersions(accessToken: string, id: WikiCardDetail['id']) {
    const raw = await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}/versions`, { accessToken })
    return parseOrThrow(z.object({ versions: z.array(WikiCardVersionSchema) }), raw, '知识卡版本格式错误').versions
  }

  async rollbackWikiCard(accessToken: string, id: WikiCardDetail['id'], targetVersionNo: number) {
    const raw = await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}/rollback`, {
      accessToken, method: 'POST', body: { targetVersionNo },
    })
    return parseOrThrow(z.object({ card: WikiCardDetailSchema }), raw, '回退知识卡响应格式错误').card
  }

  async wikiCardDeleteImpact(accessToken: string, id: WikiCardDetail['id']) {
    const raw = await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}/delete-impact`, { accessToken })
    return parseOrThrow(DeleteCardImpactSchema, raw, '删除影响格式错误')
  }

  async deleteWikiCard(accessToken: string, id: WikiCardDetail['id']) {
    await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}`, { accessToken, method: 'DELETE' })
  }

  async getQuizSettings(accessToken: string) {
    return parseOrThrow(QuizSettingsSchema, await this.requestJson('/api/v1/quiz/settings', { accessToken }), '练习设置格式错误')
  }

  async updateQuizSettings(accessToken: string, autoQuizOnSave: boolean) {
    const raw = await this.requestJson('/api/v1/quiz/settings', { accessToken, method: 'PATCH', body: { autoQuizOnSave } })
    return parseOrThrow(QuizSettingsSchema, raw, '练习设置格式错误')
  }

  async quizStats(accessToken: string) {
    const raw = await this.requestJson('/api/v1/quiz/stats', { accessToken })
    return parseOrThrow(z.object({ states: z.array(CardLearningStateSchema) }), raw, '练习统计格式错误').states
  }

  async listQuestions(accessToken: string, id: WikiCardDetail['id']) {
    const raw = await this.requestJson(`/api/v1/quiz/cards/${encodeURIComponent(id)}/questions`, { accessToken })
    return parseOrThrow(z.object({ questions: z.array(DrawnQuestionSchema) }), raw, '练习列表格式错误').questions
  }

  async generateQuestions(accessToken: string, id: WikiCardDetail['id']) {
    const raw = await this.requestJson(`/api/v1/quiz/cards/${encodeURIComponent(id)}/generate`, {
      accessToken, method: 'POST', body: { count: 2 },
    })
    return parseOrThrow(z.object({ questions: z.array(DrawnQuestionSchema) }), raw, '生成练习响应格式错误').questions
  }

  async submitQuizAttempt(accessToken: string, questionId: DrawnQuestion['id'], selectedKeys: DrawnQuestion['options'][number]['key'][]) {
    const raw = await this.requestJson('/api/v1/quiz/attempts', { accessToken, method: 'POST', body: { questionId, selectedKeys } })
    return parseOrThrow(SubmitQuizAttemptResultSchema, raw, '答题反馈格式错误')
  }

  async listAttempts(accessToken: string, cardId?: WikiCardDetail['id']) {
    const query = new URLSearchParams({ limit: '100' })
    if (cardId) query.set('cardId', cardId)
    const raw = await this.requestJson('/api/v1/quiz/attempts?' + query, { accessToken })
    return parseOrThrow(z.object({ attempts: z.array(QuizAttemptSchema) }), raw, '练习记录格式错误').attempts
  }

  async listWrongBook(accessToken: string, status: 'active' | 'archived' = 'active') {
    const raw = await this.requestJson('/api/v1/wrong-book?status=' + status, { accessToken })
    return parseOrThrow(z.object({ entries: z.array(WrongBookItemSchema) }), raw, '错题本格式错误').entries
  }

  async generateVariant(accessToken: string, id: WrongBookItem['id']) {
    const raw = await this.requestJson(`/api/v1/wrong-book/${encodeURIComponent(id)}/variant`, { accessToken, method: 'POST' })
    return parseOrThrow(z.object({ question: DrawnQuestionSchema }), raw, '变式题格式错误').question
  }

  async archiveWrong(accessToken: string, id: WrongBookItem['id']) {
    const raw = await this.requestJson(`/api/v1/wrong-book/${encodeURIComponent(id)}`, {
      accessToken, method: 'PATCH', body: { status: 'archived' },
    })
    return parseOrThrow(z.object({ entry: WrongBookEntrySchema }), raw, '错题归档响应格式错误').entry
  }

  async deleteWrong(accessToken: string, id: WrongBookItem['id']) {
    await this.requestJson(`/api/v1/wrong-book/${encodeURIComponent(id)}`, { accessToken, method: 'DELETE' })
  }

  async listWikiCards(accessToken: string, keyword = '') {
    const query = keyword.trim() ? '?' + new URLSearchParams({ q: keyword.trim() }).toString() : ''
    const raw = await this.requestJson('/api/v1/wiki/cards' + query, { accessToken })
    return parseOrThrow(z.object({ cards: z.array(WikiCardSummarySchema) }), raw, '知识卡列表格式错误').cards
  }

  async chatCanvas(accessToken: string) {
    const raw = await this.requestJson('/api/v1/canvas-state?pageScene=chat_qa', { accessToken })
    return parseOrThrow(z.object({ slots: z.array(CanvasSlotStateSchema) }), raw, '对话画布格式错误').slots
  }

  async saveChatCanvas(accessToken: string, slots: readonly z.infer<typeof CanvasSlotStateSchema>[]) {
    await this.requestJson('/api/v1/canvas-state', {
      accessToken, method: 'PUT', body: { pageScene: 'chat_qa', slots: z.array(CanvasSlotStateSchema).parse(slots) },
    })
  }

  async latestChat(accessToken: string) {
    const raw = await this.requestJson('/api/v1/chat/latest', { accessToken })
    return parseOrThrow(ChatHistorySchema, raw, '对话历史格式错误')
  }

  async chatTurn(accessToken: string, input: ChatTurnRequest, emit: (event: SseEvent) => void, signal?: AbortSignal) {
    const response = await this.fetchImpl(this.baseUrl + '/api/v1/chat/turn', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(parseOrThrow(ChatTurnRequestSchema, input, '对话请求格式错误')),
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) await readResponse(response)
    if (!response.body) throw new ZhizhiApiError('NO_STREAM', '对话没有返回数据', 502)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        buffer += decoder.decode(value, { stream: !done })
        const lines = buffer.split('\n')
        buffer = done ? '' : lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data:')) continue
          const event = parseOrThrow(SseEventSchema, JSON.parse(line.slice(5)), '对话事件格式错误')
          if (event.type === 'error') throw new ZhizhiApiError(event.code, event.message, 502)
          emit(event)
          if (event.type === 'done') return ChatHistorySchema.shape.sessionId.unwrap().parse(event.sessionId)
        }
        if (done) throw new ZhizhiApiError('INCOMPLETE_STREAM', '对话连接中断，未收到完整回复', 502)
      }
    } finally {
      await reader.cancel()
    }
  }

  async createWikiCard(accessToken: string, input: CreateWikiCardInput) {
    const raw = await this.requestJson('/api/v1/wiki/cards', {
      method: 'POST', accessToken, body: parseOrThrow(CreateWikiCardInputSchema, input, 'Invalid Wiki card input'),
    })
    return parseOrThrow(z.object({ card: WikiCardDetailSchema }), raw, 'Invalid Wiki card response').card
  }

  async updateWikiCard(accessToken: string, id: WikiCardDetail['id'], input: UpdateWikiCardInput) {
    const raw = await this.requestJson(`/api/v1/wiki/cards/${encodeURIComponent(id)}`, {
      method: 'PATCH', accessToken, body: parseOrThrow(UpdateWikiCardInputSchema, input, '请填写标题和正文'),
    })
    return parseOrThrow(z.object({ card: WikiCardDetailSchema }), raw, '知识卡响应格式错误').card
  }

  async getWikiCard(accessToken: string, id: WikiCardDetail['id']) {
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

  private async requestJson(path: string, options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return readResponse(await this.request(path, options))
  }

  private async request(path: string, options: RequestOptions): Promise<Response> {
    const headers: Record<string, string> = { ...options.headers }
    if (options.accessToken) {
      headers['Authorization'] = `Bearer ${options.accessToken}`
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.form ? { body: options.form } : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    })
  }
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly accessToken?: string
  readonly body?: unknown
  readonly form?: FormData
  readonly headers?: Record<string, string>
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
