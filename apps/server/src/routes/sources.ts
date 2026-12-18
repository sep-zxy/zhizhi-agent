import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { and, desc, eq, inArray, like, or, sql } from 'drizzle-orm'
import { extname } from 'node:path'
import { asBrand, mintPluginId, mintTodoId, type SourceId, type TodoId } from '@zhizhi/brand'
import {
  MaxSourceUploadBytes, RawSourceIdSchema, SourceDispositionSchema, SourceJobIdSchema, SourcesFrontmatterSchema,
  SourceSummaryQuerySchema, SourceTitleSchema, SourceTypeSchema, SourceUpdateSchema, UploadSourceFieldsSchema,
  type SourceUpdate, type TenantContext,
} from '@zhizhi/contracts'
import { rawSources, todoItems, users, wikiCards, wikiCardVersions, withTenant } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { RawIngestInput } from '@zhizhi/plugin-sdk'
import { z } from 'zod'
import type { ServerDependencies } from '../app.ts'
import { parseInput, parseJson } from './input.ts'
import { pendingSource, readSourceSummaries } from './source-summaries.ts'

const IngestSourceBodySchema = z.object({
  sourceType: SourceTypeSchema.default('video_note'),
  titleHint: SourceTitleSchema.optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  rawText: z.string().trim().min(1).max(100_000).refine(value => !value.includes('\0')).optional(),
  mimeType: z.string().optional(),
  disposition: SourceDispositionSchema.default('archive_only'),
  pluginId: z.string().min(1).optional(),
  maxKeyframes: z.number().int().min(1).max(8).optional(),
  splitCards: z.boolean().optional(),
  runNow: z.boolean().default(false),
}).refine(input => input.url !== undefined || input.rawText !== undefined, 'No source supplied')

const DocumentMimeByExtension: Readonly<Record<string, readonly string[]>> = {
  '.md': ['text/markdown', 'text/plain', 'text/x-markdown'],
  '.txt': ['text/plain'],
  '.pdf': ['application/pdf'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip'],
}

const assetPattern = /asset:\/\/u\/[a-zA-Z0-9_-]+\/assets\/[a-zA-Z0-9._-]+/g
const cleanKey = (url: string) => url.replace(/^asset:\/\//, '')

function removeAssetReferences(markdown: string, removed: ReadonlySet<string>): string {
  return markdown
    .replace(/!?\[[^\]\n]*\]\(<?(asset:\/\/u\/[a-zA-Z0-9_-]+\/assets\/[a-zA-Z0-9._-]+)>?(?:\s+"[^"\n]*")?\)/g,
      (match, url: string) => removed.has(cleanKey(url)) ? '' : match)
    .replace(assetPattern, url => removed.has(cleanKey(url)) ? '' : url)
}

function missingSource(): ZhizhiError {
  return new ZhizhiError({ code: 'NOT_FOUND', message: '来源不存在' })
}

async function updateSource(deps: ServerDependencies, tenant: TenantContext, id: SourceId, input: SourceUpdate) {
  const removeKeys = new Set((input.removeAssetKeys ?? []).map(cleanKey))
  const scope = and(eq(rawSources.id, id), eq(rawSources.userId, tenant.userId))
  const result = await withTenant(deps.dbHandle, tenant, db => db.transaction(async (tx) => {
    // 与来源去重入库、待学和 Wiki 写入使用同一租户锁，先检查引用再提交。
    await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
    const [current] = await tx.select().from(rawSources).where(scope)
    if (!current) throw missingSource()
    const frontmatter = parseInput(SourcesFrontmatterSchema, current.frontmatterJson, '来源元数据无效')
    const ownedAssets = new Set(frontmatter.assets.map(asset => cleanKey(asset.url)))
    for (const key of removeKeys) {
      if (!key.startsWith(`u/${tenant.userId}/assets/`) || !ownedAssets.has(key)) {
        throw new ZhizhiError({ code: 'TENANT_ISOLATION_VIOLATION', message: '不能移除其他来源的资产' })
      }
    }
    const incoming = input.standardMarkdown ?? current.standardMarkdown
    const initialReferences = new Set([...current.standardMarkdown.matchAll(assetPattern)].map(match => cleanKey(match[0])))
    const references = new Set([...incoming.matchAll(assetPattern)].map(match => cleanKey(match[0])))
    for (const key of references) {
      if (!ownedAssets.has(key)) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '正文包含未关联的来源资产' })
    }
    for (const key of initialReferences) if (ownedAssets.has(key) && !references.has(key)) removeKeys.add(key)

    const title = input.title ?? current.title
    const disposition = input.disposition ?? SourceDispositionSchema.parse(current.disposition)
    const standardMarkdown = removeAssetReferences(incoming, removeKeys).trim()
    if (!standardMarkdown) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '来源正文不能为空' })
    const drafts = frontmatter.wikiCardDrafts?.map(draft => ({
      ...draft,
      bodyMarkdown: removeAssetReferences(draft.bodyMarkdown, removeKeys).trim(),
    })).filter(draft => draft.bodyMarkdown)
    const [source] = await tx.update(rawSources).set({
      title, disposition, standardMarkdown, updatedAt: new Date(),
      frontmatterJson: {
        ...frontmatter,
        ...(standardMarkdown !== current.standardMarkdown ? { readingGuide: undefined } : {}),
        title,
        assets: frontmatter.assets.filter(asset => !removeKeys.has(cleanKey(asset.url))),
        ...(drafts ? { wikiCardDrafts: drafts } : {}),
      },
    }).where(scope).returning()
    if (!source) throw missingSource()
    const [todo] = await tx.select({ id: todoItems.id, status: todoItems.status }).from(todoItems)
      .where(and(eq(todoItems.userId, tenant.userId), eq(todoItems.sourceId, id))).limit(1)
    if (disposition === 'todo_queue' && !todo) {
      const todoId = mintTodoId()
      await tx.insert(todoItems).values({ id: todoId, userId: tenant.userId, title, sourceId: id })
      return { source: { ...source, todoId } }
    }
    if (todo && todo.status !== 'promoted') {
      await tx.update(todoItems).set({ title }).where(and(eq(todoItems.userId, tenant.userId), eq(todoItems.id, todo.id)))
      return { source: { ...source, todoId: asBrand<TodoId>(todo.id) } }
    }
    return { source }
  }))

  if (removeKeys.size > 0) await deleteUnreferencedAssets(deps, tenant, removeKeys)
  return result
}

async function deleteUnreferencedAssets(deps: ServerDependencies, tenant: TenantContext, keys: ReadonlySet<string>) {
  await withTenant(deps.dbHandle, tenant, db => db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
    const remaining = new Set(keys)
    const files = await tx.select({ path: wikiCards.filePath }).from(wikiCards)
      .where(eq(wikiCards.userId, tenant.userId))
      .unionAll(tx.select({ path: wikiCardVersions.filePath }).from(wikiCardVersions)
        .where(eq(wikiCardVersions.userId, tenant.userId)))
    for (const { path } of files) {
      if (!remaining.size) return
      const body = await deps.storage.getText(tenant.userId, path)
      for (const key of remaining) if (body.includes(`asset://${key}`)) remaining.delete(key)
    }
    for (const key of remaining) {
      const match = `%asset://${key.replace(/[_%\\]/g, '\\$&')}%`
      const [reference] = await tx.select({ id: rawSources.id }).from(rawSources).where(and(
        eq(rawSources.userId, tenant.userId),
        or(like(rawSources.standardMarkdown, match), like(sql`${rawSources.frontmatterJson}::text`, match)),
      )).unionAll(tx.select({ id: wikiCards.id }).from(wikiCards).where(and(
        eq(wikiCards.userId, tenant.userId), like(sql`${wikiCards.sourceRefsJson}::text`, match),
      ))).limit(1)
      if (!reference) await deps.storage.delete(tenant.userId, key)
    }
  }))
}

export function createSourceRoutes(deps: ServerDependencies) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()

  routes.post('/sources/ingest', async (c) => {
    const tenant = c.get('tenant')
    const { sourceType, titleHint, url, rawText, mimeType, pluginId, disposition, maxKeyframes, runNow, splitCards } =
      await parseJson(IngestSourceBodySchema, c.req, '来源导入参数无效')
    const input: RawIngestInput = {
      sourceType,
      ...(titleHint !== undefined ? { titleHint } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(rawText !== undefined ? { rawText } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    }
    const plugin = pluginId !== undefined ? deps.plugins.get(mintPluginId(pluginId)) : deps.plugins.resolveForInput(input)
    const preflight = await plugin.preflight(input, tenant)
    const jobId = await deps.jobs.enqueue(tenant, {
      jobType: 'ingest_sub_loop',
      payload: {
        input, disposition, pluginId: plugin.pluginId,
        ...(maxKeyframes !== undefined ? { maxKeyframes } : {}),
        ...(splitCards !== undefined ? { draftSplit: splitCards } : {}),
      },
    })
    if (runNow) {
      const job = await deps.jobs.runNextForTenant(tenant, jobId) ?? await deps.jobs.getByIdForTenant(tenant, jobId)
      return c.json({ jobId, pluginId: plugin.pluginId, preflight, job }, 200)
    }
    return c.json({ jobId, pluginId: plugin.pluginId, preflight, status: 'queued' }, 202)
  })

  routes.post('/sources/upload', bodyLimit({ maxSize: MaxSourceUploadBytes + 64 * 1024 }), async (c) => {
    const tenant = c.get('tenant')
    const form = await c.req.formData().catch((cause: unknown) => {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '请使用表单上传文档', cause })
    })
    const fields = parseInput(UploadSourceFieldsSchema, Object.fromEntries(form), '上传参数无效')
    const file = form.get('file')
    if (!(file instanceof File) || file.size === 0 || file.size > MaxSourceUploadBytes) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '请选择非空文档，大小不能超过 20 MB' })
    }
    const extension = extname(file.name).toLowerCase()
    const types = DocumentMimeByExtension[extension]
    const mimeType = types?.[0]
    if (!mimeType || !types || (file.type && file.type !== 'application/octet-stream' && !types.includes(file.type))) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '请选择 Markdown、TXT、PDF 或 DOCX 文档' })
    }
    const filename = file.name.slice(0, 240)
    const bytes = new Uint8Array(await file.arrayBuffer())
    const input: RawIngestInput = {
      sourceType: 'local_file', mimeType, metadata: { filename },
      ...(fields.titleHint !== undefined ? { titleHint: fields.titleHint } : {}),
    }
    const plugin = deps.plugins.resolveForInput({ ...input, rawBytes: bytes })
    const preflight = await plugin.preflight({ ...input, rawBytes: bytes }, tenant)
    const stored = await deps.storage.put(tenant.userId, `originals/document${extension}`, bytes, mimeType)
    const jobId = await deps.jobs.enqueue(tenant, {
      jobType: 'ingest_sub_loop', payload: {
        input, disposition: fields.disposition, pluginId: plugin.pluginId, originAssetKey: stored.key,
        ...(fields.splitCards !== undefined ? { draftSplit: fields.splitCards } : {}),
      },
    })
    return c.json({ jobId, pluginId: plugin.pluginId, preflight, status: 'queued' }, 202)
  })

  routes.get('/sources', async (c) => {
    const tenant = c.get('tenant')
    const sources = await deps.ingestPipeline.listSourcesByTenant(tenant)
    const todos = await withTenant(deps.dbHandle, tenant, db => db.select({ id: todoItems.id, sourceId: todoItems.sourceId })
      .from(todoItems).where(and(eq(todoItems.userId, tenant.userId), inArray(todoItems.status, ['pending', 'learning']))))
    const todoBySource = new Map(todos.map(todo => [todo.sourceId, todo.id]))
    return c.json({ sources: sources.map(source => ({ ...source, todoId: todoBySource.get(source.id) })) })
  })

  routes.get('/sources/summaries', async (c) => {
    const query = parseInput(SourceSummaryQuerySchema, c.req.query(), '来源列表参数无效')
    return c.json(await readSourceSummaries(deps.dbHandle, c.get('tenant'), query))
  })

  routes.get('/sources/pending', async (c) => {
    const tenant = c.get('tenant')
    const sources = await withTenant(deps.dbHandle, tenant, db => db.select({
      id: rawSources.id,
      title: rawSources.title,
      hasGuide: sql<boolean>`${rawSources.frontmatterJson}->>'readingGuide' is not null`,
    }).from(rawSources).where(and(eq(rawSources.userId, tenant.userId), pendingSource)).orderBy(desc(rawSources.updatedAt)))
    return c.json({ sources })
  })

  routes.get('/sources/:id', async (c) => {
    const id = parseInput(RawSourceIdSchema, c.req.param('id'), '来源 ID 无效')
    const tenant = c.get('tenant')
    const source = await deps.ingestPipeline.getSourceByTenant(tenant, id)
    if (!source) throw missingSource()
    const [todo] = await withTenant(deps.dbHandle, tenant, db => db.select({ id: todoItems.id }).from(todoItems).where(and(
      eq(todoItems.userId, tenant.userId), eq(todoItems.sourceId, id), inArray(todoItems.status, ['pending', 'learning']),
    )).limit(1))
    return c.json({ source: { ...source, todoId: todo?.id } })
  })

  routes.patch('/sources/:id', async (c) => {
    const id = parseInput(RawSourceIdSchema, c.req.param('id'), '来源 ID 无效')
    const input = await parseJson(SourceUpdateSchema, c.req, '来源编辑参数无效')
    return c.json(await updateSource(deps, c.get('tenant'), id, input))
  })

  routes.get('/jobs', async c => c.json({
    jobs: await deps.jobs.listByTenant(c.get('tenant'), c.req.query('view') === 'progress' ? 'progress' : 'full'),
  }))
  routes.get('/jobs/:id', async (c) => {
    const id = parseInput(SourceJobIdSchema, c.req.param('id'), '任务 ID 无效')
    const job = await deps.jobs.getByIdForTenant(c.get('tenant'), id)
    if (!job) throw new ZhizhiError({ code: 'NOT_FOUND', message: '任务不存在' })
    return c.json({ job })
  })
  routes.post('/jobs/:id/retry', async c => c.json({ job: await deps.jobs.retry(c.get('tenant'),
    parseInput(SourceJobIdSchema, c.req.param('id'), '任务 ID 无效')) }))
  routes.post('/jobs/:id/cancel', async c => c.json({ job: await deps.jobs.cancel(c.get('tenant'),
    parseInput(SourceJobIdSchema, c.req.param('id'), '任务 ID 无效')) }))

  return routes
}
