import { createHash } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { resolvePiModelTarget, SubLoopRegistry, runPiSubLoopTask, type LlmScene, type ModelRouteSpec, type runPiSubAgentLoop } from '@zhizhi/agent-runtime'
import { asBrand, mintDraftId, mintPluginId, mintTodoId, type PluginId, type SourceId, type UserId } from '@zhizhi/brand'
import { DisabledAsrProvider, type AsrProvider, type TranscriptSegment } from '@zhizhi/cap-asr'
import { FfmpegKeyframeExtractor, type KeyframeExtractor } from '@zhizhi/cap-media-frames'
import {
  SourceDispositionSchema,
  SourceTypeSchema,
  WikiCardDraftItemSchema,
  type SourceDisposition,
  type StandardAssetRef,
  type StandardMarkdownDocument,
  type TenantContext,
  type WikiCardDraftItem,
} from '@zhizhi/contracts'
import { rawSources, todoItems, userApiKeys, users, withTenant, type DatabaseHandle, type ZhizhiDatabase } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { DbJobQueue } from '@zhizhi/jobs'
import {
  buildAndValidateStandardMarkdown,
  type DocumentParserProvider,
  type PluginExtractRuntime,
  type RawBinaryAsset,
  type RawExtractedBundle,
  type RawIngestInput,
  type SourcePluginRegistry,
} from '@zhizhi/plugin-sdk'
import type { StorageProvider, StoredAsset } from '@zhizhi/storage'
import { INGEST_TO_CARDS, createIngestToCardsSpec, type IngestToCardsOutput } from './ingest-to-cards.ts'
import { illustrateGuide, planVideoFrames } from './video-frames.ts'
import { archiveSource, buildSourceSections, cleanAssetReferences, formatAssetMarkdown, formatSpeech, structureSource, summarizeSourceSections, writeReadingGuide, type StructuredSource } from './structure.ts'

export { createIngestToCardsSpec } from './ingest-to-cards.ts'

const JobIngestInputSchema = z.object({
  sourceType: SourceTypeSchema,
  titleHint: z.string().optional(),
  url: z.url().optional(),
  mimeType: z.string().optional(),
  rawText: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).transform(({ sourceType, titleHint, url, mimeType, rawText, metadata }): RawIngestInput => ({
  sourceType,
  ...(titleHint !== undefined ? { titleHint } : {}),
  ...(url !== undefined ? { url } : {}),
  ...(mimeType !== undefined ? { mimeType } : {}),
  ...(rawText !== undefined ? { rawText } : {}),
  ...(metadata !== undefined ? { metadata } : {}),
}))

export const IngestJobPayloadSchema = z.object({
  input: JobIngestInputSchema,
  disposition: SourceDispositionSchema.default('archive_only'),
  pluginId: z.string().trim().min(1).transform(mintPluginId).optional(),
  maxKeyframes: z.number().int().positive().optional(),
  originAssetKey: z.string().min(1).max(512).optional(),
  draftSplit: z.boolean().optional(),
})

export interface IngestPipelineDependencies {
  readonly dbHandle: DatabaseHandle
  readonly storage: StorageProvider
  readonly plugins: SourcePluginRegistry
  readonly asr?: AsrProvider
  readonly keyframes?: KeyframeExtractor
  readonly docParser?: DocumentParserProvider
  readonly subLoops?: SubLoopRegistry
  readonly subLoopRunner?: typeof runPiSubLoopTask
  readonly subAgentRunner?: typeof runPiSubAgentLoop
  readonly defaultSubLoopModelRoute?: ModelRouteSpec
  readonly decryptSecret?: (encryptedSecret: string, tenant: TenantContext, scene: LlmScene | 'bilibili_cookie') => string
}

export interface RunIngestPipelineParams extends Pick<PluginExtractRuntime, 'signal' | 'onProgress'> {
  readonly tenant: TenantContext
  readonly input: RawIngestInput
  readonly disposition: SourceDisposition
  readonly pluginId?: PluginId
  readonly maxKeyframes?: number
  readonly originAssetKey?: string
  readonly draftSplit?: boolean
}

export interface IngestPipelineResult {
  readonly sourceId: SourceId
  readonly disposition: SourceDisposition
  readonly document: StandardMarkdownDocument
  readonly warnings: readonly string[]
  readonly wikiCardDrafts: readonly WikiCardDraftItem[]
  readonly wikiCardDraft?: {
    readonly title: string
    readonly bodyMarkdown: string
    readonly sourceId: SourceId
    readonly requiresUserSave: true
  }
}

type RawSourceRow = typeof rawSources.$inferSelect
type SourceTransaction = Parameters<Parameters<ZhizhiDatabase['transaction']>[0]>[0]

interface PreparedAsset {
  readonly input: RawBinaryAsset
  readonly storageRef: StoredAsset
}

export interface IngestSourceRecord extends Omit<RawSourceRow, 'id' | 'userId' | 'pluginId'> {
  readonly id: SourceId
  readonly userId: UserId
  readonly pluginId: PluginId
}

function toSourceRecord(row: RawSourceRow): IngestSourceRecord {
  return {
    ...row,
    id: asBrand<SourceId>(row.id),
    userId: asBrand<UserId>(row.userId),
    pluginId: asBrand<PluginId>(row.pluginId),
  }
}

export class IngestPipelineService {
  private readonly asr: AsrProvider
  private readonly keyframes: KeyframeExtractor
  private readonly subLoopRunner: typeof runPiSubLoopTask
  private readonly subLoops: SubLoopRegistry

  constructor(private readonly deps: IngestPipelineDependencies) {
    this.asr = deps.asr ?? new DisabledAsrProvider()
    this.keyframes = deps.keyframes ?? new FfmpegKeyframeExtractor()
    this.subLoopRunner = deps.subLoopRunner ?? runPiSubLoopTask
    this.subLoops = deps.subLoops ?? new SubLoopRegistry()
    if (deps.subLoops === undefined) this.subLoops.register(createIngestToCardsSpec(deps.dbHandle))
  }

  async run(params: RunIngestPipelineParams): Promise<IngestPipelineResult> {
    const { tenant, input, disposition, signal, onProgress } = params
    const { plugins, storage } = this.deps
    const warnings: string[] = []
    const abortOptions = signal !== undefined ? { signal } : {}

    signal?.throwIfAborted()
    await onProgress?.('matching', 0)
    const plugin = params.pluginId !== undefined ? plugins.get(params.pluginId) : plugins.resolveForInput(input)
    const estimate = await plugin.preflight(input, tenant)
    if (estimate.warningMessage) warnings.push(estimate.warningMessage)
    await onProgress?.('matching', 1, `预估解析 ${estimate.estimatedChars} 字符`)

    signal?.throwIfAborted()
    const extracted = await plugin.extract(input, tenant, {
      ...abortOptions,
      ...(onProgress !== undefined ? { onProgress } : {}),
      capabilities: {
        asr: this.asr,
        keyframes: this.keyframes,
        ...(this.deps.docParser !== undefined ? { docParser: this.deps.docParser } : {}),
      },
      ...(this.deps.decryptSecret !== undefined ? {
        resolveIntegrationSecret: (provider: string) => this.resolveIntegrationSecret(tenant, provider),
      } : {}),
    })
    warnings.push(...(extracted.warnings ?? []))
    signal?.throwIfAborted()

    let transcript: readonly TranscriptSegment[] | undefined = extracted.transcript
    let transcribedText = ''
    if (!transcript?.length && extracted.needsAsr && extracted.mediaRef) {
      await onProgress?.('transcribing', 75)
      try {
        const health = await this.asr.healthcheck()
        signal?.throwIfAborted()
        if (health.ok) {
          const result = await this.asr.transcribe({
            media: extracted.mediaRef,
            context: { title: extracted.title, rawBody: extracted.rawBody, topics: extracted.candidateTopics ?? [] },
            ...abortOptions,
          })
          transcript = result.segments
          transcribedText = result.fullText.trim()
          if (!transcript.length && !transcribedText) warnings.push('ASR 未返回可用文案')
        } else {
          warnings.push('ASR 未配置或不可用，保留原有文案')
        }
      } catch (error) {
        signal?.throwIfAborted()
        const status = error instanceof ZhizhiError ? error.details?.['status'] : undefined
        const reason = typeof status === 'number' ? `（HTTP ${status}）` : ''
        warnings.push(`ASR 转写失败${reason}，保留原有文案`)
      }
    }
    signal?.throwIfAborted()

    const modelRoute = plugin.needsSubLoop ? await this.resolveSubLoopModelRoute(tenant) : undefined
    const modelOptions = { ...abortOptions, ...(modelRoute !== undefined ? { modelRoute } : {}) }
    let frameTokens = 0
    const binaryAssets = [...(extracted.binaryAssets ?? [])]
    if (extracted.needsKeyframes) {
      await onProgress?.('extracting_frames', 80)
      try {
        const frameMedia = extracted.frameMediaRef ?? extracted.mediaRef
        const plan = frameMedia?.kind === 'video' && transcript?.length && plugin.needsSubLoop && !resolvePiModelTarget(modelRoute).isFaux
          ? await planVideoFrames(extracted.title, transcript, this.subLoopRunner, modelOptions)
          : undefined
        if (plan) {
          frameTokens = plan.tokensUsed
          await onProgress?.('extracting_frames', 82, `AI 已选取 ${plan.targets.length} 个画面`)
        }
        const frames = await this.keyframes.extractKeyframes({
          ...(plan ? { targets: plan.targets } : {}),
          onWarning: message => warnings.push(message),
          ...(frameMedia !== undefined ? { media: frameMedia } : {}),
          ...(transcript !== undefined ? { transcript } : {}),
          ...(extracted.fallbackCoverUrl !== undefined ? { fallbackCoverUrl: extracted.fallbackCoverUrl } : {}),
          ...(extracted.fallbackCoverHeaders !== undefined ? { fallbackCoverHeaders: extracted.fallbackCoverHeaders } : {}),
          ...(params.maxKeyframes !== undefined ? { maxFrames: params.maxKeyframes } : {}),
          ...abortOptions,
        })
        if (frames.some(frame => frame.strategy === 'L3_cover_fallback')) {
          warnings.push('未取得视频截图，仅保存了封面')
        }
        binaryAssets.push(...frames)
      } catch (error) {
        signal?.throwIfAborted()
        const detail = error instanceof ZhizhiError && error.message.startsWith('截图计划') ? error.message : '关键帧提取失败'
        warnings.push(`${detail}，保留原有文案和附件`)
      }
    }
    signal?.throwIfAborted()

    await onProgress?.('storing_assets', 85)
    const assets: StandardAssetRef[] = []
    const preparedAssets: PreparedAsset[] = []
    const assetAliases = new Map<string, string>()
    for (const asset of binaryAssets) {
      signal?.throwIfAborted()
      const name = asset.name.replace(/[\\/]/g, '_')
      const stored = storage.describe?.(tenant.userId, name, asset.data, asset.contentType)
        ?? await storage.put(tenant.userId, name, asset.data, asset.contentType)
      preparedAssets.push({ input: { ...asset, name }, storageRef: stored })
      assetAliases.set(`asset://${asset.name}`, stored.assetUrl)
      assets.push({
        id: stored.key,
        url: stored.assetUrl,
        ...(asset.caption !== undefined ? { caption: asset.caption } : {}),
        ...(asset.timestampSec !== undefined ? { timestampSec: asset.timestampSec } : {}),
      })
    }
    signal?.throwIfAborted()

    const allowedUrls = new Set(assets.map(asset => asset.url))
    const clean = (text: string): string => cleanAssetReferences(text, allowedUrls, assetAliases)
    const bundle: RawExtractedBundle = {
      ...extracted,
      rawBody: clean(extracted.rawBody),
      ...(extracted.chunks !== undefined ? {
        chunks: extracted.chunks.map(chunk => ({ ...chunk, markdown: clean(chunk.markdown) })),
      } : {}),
    }
    const speech = clean(formatSpeech(transcript, transcribedText, assets))
    const coverage = extracted.needsAsr && !speech.trim() ? '未取得视频字幕或语音转写，以下内容仅依据已有文案和附件，无法覆盖完整视频。' : ''
    if (coverage && !extracted.mediaRef) warnings.push(coverage)
    const sourceText = [...new Set([coverage, bundle.rawBody.trim(), speech.trim()].filter(Boolean))].join('\n\n')
    const assetMarkdown = formatAssetMarkdown(assets.filter(asset => !sourceText.includes(asset.url)))
    const archive = { bundle, sourceText, assetMarkdown, author: input.metadata?.['author'] }
    const synthesize = plugin.needsSubLoop && disposition === 'wiki_card'
    let structured: StructuredSource = { bodyMarkdown: archiveSource(archive), tokensUsed: 0 }
    if (!plugin.needsSubLoop) {
      structured = { bodyMarkdown: [`# ${bundle.title}`, sourceText, assetMarkdown].filter(Boolean).join('\n\n'), tokensUsed: 0 }
    } else if (!synthesize) {
      structured = await structureSource({
        ...archive, ...modelOptions, ...(onProgress !== undefined ? { onProgress } : {}), map: this.subLoopRunner,
      })
    }
    const cleanedBody = clean(structured.bodyMarkdown).trim()
    const missingAssets = cleanedBody ? assets.filter(asset => !cleanedBody.includes(asset.url)) : []
    const bodyMarkdown = missingAssets.length > 0
      ? `${cleanedBody}\n\n## 已保存附件\n\n${formatAssetMarkdown(missingAssets)}`
      : cleanedBody

    signal?.throwIfAborted()
    let document = buildAndValidateStandardMarkdown({
      tenant,
      pluginId: plugin.pluginId,
      sourceType: input.sourceType,
      bundle,
      bodyMarkdown,
      assets,
      ...(structured.subLoopModel !== undefined ? { subLoopModel: structured.subLoopModel } : {}),
      tokensUsed: structured.tokensUsed + frameTokens,
    })
    let readingGuide: string | undefined
    let guideTokens = 0
    let candidates: IngestToCardsOutput['drafts']
    if (synthesize) {
      const sections = buildSourceSections(bundle, sourceText, speech)
      await onProgress?.('sub_loop', 87)
      try {
        if (!coverage && !resolvePiModelTarget(modelRoute).isFaux) {
          const guide = await writeReadingGuide(sections, this.subLoopRunner, modelOptions)
          readingGuide = extracted.needsKeyframes
            ? illustrateGuide(clean(guide.markdown), assets)
            : clean(guide.markdown)
          guideTokens = guide.tokensUsed
        }
        await onProgress?.('sub_loop', 90)
        const sourceSummary = this.deps.subAgentRunner && sections.length > 1
          ? await summarizeSourceSections(tenant, sections, this.subLoopRunner, this.deps.subAgentRunner, modelOptions)
          : undefined
        const result = await this.subLoops.run<IngestToCardsOutput>(INGEST_TO_CARDS, {
          title: bundle.title, originLabel: bundle.originLabel, sections, assets,
          candidateTopics: document.candidateTopics, preferSplit: params.draftSplit === true,
          ...(sourceSummary !== undefined ? { sourceSummary } : {}),
        }, { tenant, ...modelOptions })
        candidates = result.output.drafts
        document = {
          ...document,
          frontmatter: {
            ...document.frontmatter,
            parseTrace: {
              ...document.frontmatter.parseTrace, subLoopModel: result.modelId,
              tokensUsed: result.tokensUsed + guideTokens + frameTokens,
            },
          },
        }
      } catch (error) {
        signal?.throwIfAborted()
        await this.saveSource(params, document, [], preparedAssets, readingGuide, true)
        throw error
      }
    } else {
      candidates = [{ title: document.frontmatter.title, bodyMarkdown, candidateTopics: document.candidateTopics }]
    }
    const wikiCardDrafts = disposition === 'wiki_card' ? candidates.map((draft, index) => WikiCardDraftItemSchema.safeParse({
      ...draft,
      bodyMarkdown: [coverage, clean(draft.bodyMarkdown).trim()].filter(Boolean).join('\n\n'),
      draftId: mintDraftId(),
      selectedByDefault: index === 0,
      requiresUserSave: true,
    })).map((draft) => {
      if (!draft.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: '候选知识卡未通过校验' })
      return draft.data
    }) : []
    const sourceId = await this.saveSource(params, document, wikiCardDrafts, preparedAssets, readingGuide)
    const savedDocument = { ...document, frontmatter: { ...document.frontmatter, sourceId } }
    const firstDraft = wikiCardDrafts[0]

    return {
      sourceId,
      disposition,
      document: savedDocument,
      warnings,
      wikiCardDrafts,
      ...(firstDraft !== undefined ? {
        wikiCardDraft: { title: firstDraft.title, bodyMarkdown: firstDraft.bodyMarkdown, sourceId, requiresUserSave: true },
      } : {}),
    }
  }

  registerJobHandler(jobs: DbJobQueue): () => void {
    return jobs.registerHandler('ingest_sub_loop', async (job, tenant, reportProgress, signal) => {
      const parsed = IngestJobPayloadSchema.safeParse(job.payload)
      if (!parsed.success) {
        throw new ZhizhiError({
          code: 'VALIDATION_FAILED',
          message: 'Invalid ingest job payload',
          details: { issues: parsed.error.issues },
        })
      }
      const { input, disposition, pluginId, maxKeyframes, originAssetKey, draftSplit } = parsed.data
      signal?.throwIfAborted()
      const jobInput = originAssetKey !== undefined
        ? { ...input, rawBytes: await this.deps.storage.get(tenant.userId, originAssetKey) }
        : input
      let lastPercent = 0
      const result = await this.run({
        tenant,
        input: jobInput,
        disposition,
        ...(pluginId !== undefined ? { pluginId } : {}),
        ...(maxKeyframes !== undefined ? { maxKeyframes } : {}),
        ...(originAssetKey !== undefined ? { originAssetKey } : {}),
        ...(draftSplit !== undefined ? { draftSplit } : {}),
        ...(signal !== undefined ? { signal } : {}),
        async onProgress(_stage, percent) {
          const nextPercent = Math.min(99, Math.round(percent))
          if (Number.isFinite(nextPercent) && nextPercent > lastPercent) {
            lastPercent = nextPercent
            await reportProgress(nextPercent)
          }
        },
      })
      // 队列在持久化最终结果时同步把任务进度设为 100。
      return { ...result }
    })
  }

  async listSourcesByTenant(tenant: TenantContext): Promise<IngestSourceRecord[]> {
    return withTenant(this.deps.dbHandle, tenant, async (db) => {
      const rows = await db.select().from(rawSources)
        .where(eq(rawSources.userId, tenant.userId))
        .orderBy(desc(rawSources.createdAt), desc(rawSources.id))
      return rows.map(toSourceRecord)
    })
  }

  async getSourceByTenant(tenant: TenantContext, sourceId: SourceId): Promise<IngestSourceRecord | null> {
    return withTenant(this.deps.dbHandle, tenant, async (db) => {
      const [row] = await db.select().from(rawSources)
        .where(and(eq(rawSources.userId, tenant.userId), eq(rawSources.id, sourceId)))
        .limit(1)
      return row ? toSourceRecord(row) : null
    })
  }

  private async resolveSubLoopModelRoute(tenant: TenantContext): Promise<ModelRouteSpec | undefined> {
    return withTenant(this.deps.dbHandle, tenant, async (db) => {
      const [config] = await db.select().from(userApiKeys)
        .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, 'sub_loop')))
        .limit(1)
      if (!config) return this.deps.defaultSubLoopModelRoute
      return {
        provider: config.provider,
        modelId: config.modelId,
        apiKey: this.decryptSecret(config.encryptedSecret, tenant, 'sub_loop'),
        ...(config.baseUrl !== null ? { baseUrl: config.baseUrl } : {}),
      }
    })
  }

  private async resolveIntegrationSecret(tenant: TenantContext, provider: string): Promise<string | undefined> {
    if (provider !== 'bilibili_cookie') return undefined
    const config = await withTenant(this.deps.dbHandle, tenant, async (db) => {
      const [row] = await db.select({ encryptedSecret: userApiKeys.encryptedSecret }).from(userApiKeys)
        .where(and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, provider)))
        .limit(1)
      return row
    })
    return config ? this.decryptSecret(config.encryptedSecret, tenant, provider) : undefined
  }

  private decryptSecret(encryptedSecret: string, tenant: TenantContext, scene: LlmScene | 'bilibili_cookie'): string {
    const decrypt = this.deps.decryptSecret
    if (!decrypt) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: '来源服务未配置凭证解密器' })
    return decrypt(encryptedSecret, tenant, scene)
  }

  private async saveSource(
    params: RunIngestPipelineParams,
    document: StandardMarkdownDocument,
    wikiCardDrafts: readonly WikiCardDraftItem[],
    preparedAssets: readonly PreparedAsset[],
    readingGuide?: string,
    preserveDrafts = false,
  ): Promise<SourceId> {
    const { tenant, disposition, signal, originAssetKey } = params
    const { frontmatter, bodyMarkdown } = document
    const sourceFrontmatter = {
      ...frontmatter,
      ...(readingGuide ? { readingGuide } : {}),
      ...(wikiCardDrafts.length > 0 ? { wikiCardDrafts } : {}),
    }
    const contentHash = createHash('sha256')
      .update(JSON.stringify([frontmatter.pluginId, frontmatter.originRef.url || frontmatter.title, bodyMarkdown]))
      .digest('hex')

    return withTenant(this.deps.dbHandle, tenant, async db => db.transaction(async (tx: SourceTransaction) => {
      // 与来源 PATCH 删图使用相同的锁，避免在并发提交前移除同哈希对象。
      await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
      signal?.throwIfAborted()
      const { storage } = this.deps
      for (const { input, storageRef } of preparedAssets) {
        signal?.throwIfAborted()
        if (storage.describe === undefined) {
          try {
            await storage.get(tenant.userId, storageRef.key)
            continue
          } catch (error) {
            if (!(error instanceof ZhizhiError) || error.code !== 'NOT_FOUND') throw error
          }
        }
        const saved = await storage.put(tenant.userId, input.name, input.data, input.contentType)
        if (saved.key !== storageRef.key || saved.assetUrl !== storageRef.assetUrl) {
          throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: '来源附件存储地址在提交时发生变化' })
        }
      }
      const [source] = await tx.insert(rawSources).values({
        id: frontmatter.sourceId,
        userId: tenant.userId,
        pluginId: frontmatter.pluginId,
        sourceType: frontmatter.sourceType,
        title: frontmatter.title,
        disposition,
        contentHash,
        ...(originAssetKey !== undefined ? { originAssetKey } : {}),
        frontmatterJson: sourceFrontmatter,
        standardMarkdown: bodyMarkdown,
      }).onConflictDoUpdate({
        target: [rawSources.userId, rawSources.contentHash],
        set: {
          title: frontmatter.title,
          sourceType: frontmatter.sourceType,
          disposition,
          ...(originAssetKey !== undefined ? { originAssetKey } : {}),
          // 重采集时保留已有来源 ID，使 JSON frontmatter 与主键保持一致。
          frontmatterJson: preserveDrafts
            ? sql`jsonb_set(excluded.frontmatter_json, '{sourceId}', to_jsonb(${rawSources.id}))
                || jsonb_strip_nulls(jsonb_build_object('wikiCardDrafts', ${rawSources.frontmatterJson}->'wikiCardDrafts'))`
            : sql`jsonb_set(excluded.frontmatter_json, '{sourceId}', to_jsonb(${rawSources.id}))`,
          standardMarkdown: bodyMarkdown,
          updatedAt: new Date(),
        },
        setWhere: eq(rawSources.userId, tenant.userId),
      }).returning()

      if (!source) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Source upsert returned no row' })
      const sourceId = asBrand<SourceId>(source.id)

      if (disposition === 'todo_queue') {
        // 上面的 upsert 已锁住当前来源，重试同一来源不会新增重复的待学记录。
        const [existingTodo] = await tx.select({ id: todoItems.id }).from(todoItems)
          .where(and(eq(todoItems.userId, tenant.userId), eq(todoItems.sourceId, sourceId)))
          .limit(1)
        if (!existingTodo) {
          await tx.insert(todoItems).values({ id: mintTodoId(), userId: tenant.userId, title: frontmatter.title, sourceId })
        }
      }
      signal?.throwIfAborted()
      return sourceId
    }))
  }
}
