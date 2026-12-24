import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import {
  COLLECTOR_PAT_LOGOUT_PATH,
  CreateGitCollectorPatResultSchema,
  GIT_COLLECTOR_PATS_PATH,
  GIT_SUMMARY_INGEST_PATH,
  LOCAL_FILE_INGEST_PATH,
  LOCAL_FILE_MAX_BYTES,
  LOCAL_FILE_MIME_TYPES,
  LocalFileIngestResultSchema,
  ListGitCollectorPatsResultSchema,
} from '@zhizhi/contracts'
import { createDatabase, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import { IngestPipelineService } from '@zhizhi/ingest-pipeline'
import { LOCAL_FILE_PLUGIN_ID } from '@zhizhi/plugin-local-file'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'

const MODEL_DRAFT = '# 本地资料摘要\n\n整理后的要点。'
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
])

describe('local file PAT ingest', () => {
  let dbHandle: DatabaseHandle
  let tempStorageDir: string
  let app: ReturnType<typeof createServerApp>
  let storage: LocalFsStorageProvider
  let ownerJwt: string
  let otherJwt: string
  const summarize = vi.fn<typeof runPiSubLoopTask>()

  function apiRequest(url: string, token: string, method = 'GET', body?: unknown): Promise<Response> {
    return Promise.resolve(app.request(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }))
  }

  async function register(email: string): Promise<string> {
    const response = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, displayName: 'Local upload fixture', password: '{{SECRET_4q6m6ltk}}' }),
    })
    expect(response.status).toBe(201)
    return ((await response.json()) as { accessToken: string }).accessToken
  }

  async function issuePat(scope?: 'collector:ingest' | 'git:ingest' | 'text:ingest') {
    const response = await apiRequest(GIT_COLLECTOR_PATS_PATH, ownerJwt, 'POST', {
      name: 'Local upload token',
      ...(scope !== undefined ? { scope } : {}),
    })
    expect(response.status).toBe(201)
    return CreateGitCollectorPatResultSchema.parse(await response.json())
  }

  function upload(
    token: string,
    mimeType: string,
    bytes: Uint8Array,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return Promise.resolve(app.request(LOCAL_FILE_INGEST_PATH, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mimeType,
        ...headers,
      },
      body: bytes,
    }))
  }

  beforeAll(async () => {
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-local-file-storage-'))
    storage = new LocalFsStorageProvider(tempStorageDir)
    const deps = createDefaultDependencies(dbHandle, storage, 'local-file-tests-only-jwt-key', {})
    const ingestPipeline = new IngestPipelineService({
      dbHandle,
      storage,
      plugins: deps.plugins,
      subLoopRunner: summarize,
    })
    app = createServerApp({ ...deps, ingestPipeline })
    ownerJwt = await register('local-file-owner@example.test')
    otherJwt = await register('local-file-other@example.test')
    summarize.mockResolvedValue({
      text: MODEL_DRAFT,
      modelId: 'fixture',
      provider: 'test',
      tokensUsed: 12,
      isFaux: false,
    })
  })

  afterAll(async () => {
    await dbHandle.close()
    await fs.rm(tempStorageDir, { recursive: true, force: true })
  })

  it('supports unified collector PATs across both routes, preserves legacy scope isolation, and allows self-logout', async () => {
    const UnifiedPat = await issuePat()
    const GitPat = await issuePat('git:ingest')
    const TextPat = await issuePat('text:ingest')
    const list = ListGitCollectorPatsResultSchema.parse(await (await apiRequest(GIT_COLLECTOR_PATS_PATH, ownerJwt)).json())
    expect(list.pats).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: UnifiedPat.pat.id, scope: 'collector:ingest' }),
      expect.objectContaining({ id: GitPat.pat.id, scope: 'git:ingest' }),
      expect.objectContaining({ id: TextPat.pat.id, scope: 'text:ingest' }),
    ]))
    expect(LOCAL_FILE_MIME_TYPES).toContain('text/markdown')

    const marker = 'local-scope-fixture'
    expect((await upload(GitPat.token, 'text/plain', new TextEncoder().encode(marker))).status).toBe(401)
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, TextPat.token, 'POST', {
      repoLabel: 'sample',
      commitRange: `${'a'.repeat(40)}..${'b'.repeat(40)}`,
      commitMessages: ['note'],
      filteredDiff: 'diff --git a/a b/a\n+one',
      projectBrief: 'brief',
    })).status).toBe(401)
    expect((await upload(ownerJwt, 'text/plain', new TextEncoder().encode(marker))).status).toBe(401)
    expect(summarize).not.toHaveBeenCalled()

    // Unified collector:ingest PAT works on both local-file and git-summary routes.
    expect((await upload(UnifiedPat.token, 'text/plain', new TextEncoder().encode(marker))).status).toBe(201)
    summarize.mockResolvedValueOnce({
      text: JSON.stringify({
        title: '统一采集令牌验证',
        problem: '需要验证统一令牌同时支持 Git 采集。',
        alternatives: ['独立令牌', '统一令牌'],
        decision: '使用统一的 collector:ingest 令牌。',
        tradeoffs: ['简化桌面端登录流程。'],
        takeaways: ['一个令牌同时支持 Git 与拖拽上传。'],
      }),
      modelId: 'fixture',
      provider: 'test',
      tokensUsed: 12,
      isFaux: false,
    })
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, UnifiedPat.token, 'POST', {
      repoLabel: 'sample',
      commitRange: `${'a'.repeat(40)}..${'b'.repeat(40)}`,
      commitMessages: ['note'],
      filteredDiff: 'diff --git a/a b/a\n+one',
      projectBrief: 'brief',
    })).status).toBe(201)

    // Self-logout revokes the unified PAT immediately.
    expect((await apiRequest(COLLECTOR_PAT_LOGOUT_PATH, UnifiedPat.token, 'POST')).status).toBe(204)
    expect((await upload(UnifiedPat.token, 'text/plain', new TextEncoder().encode(marker))).status).toBe(401)

    const health = await apiRequest('/api/v1/plugins', ownerJwt)
    const healthBody = await health.json() as {
      plugins: Array<{ pluginId: string; mode: string; needsSubLoop: boolean; ok: boolean }>
    }
    expect(healthBody.plugins.some(plugin => plugin.pluginId === LOCAL_FILE_PLUGIN_ID
      && plugin.mode === 'in_process' && plugin.needsSubLoop && plugin.ok)).toBe(true)

    expect((await apiRequest(`${GIT_COLLECTOR_PATS_PATH}/${TextPat.pat.id}`, ownerJwt, 'DELETE')).status).toBe(204)
    expect((await upload(TextPat.token, 'text/plain', new TextEncoder().encode(marker))).status).toBe(401)
  })

  it('uploads text synchronously through the sub-loop without adding a persistent job', async () => {
    const { token } = await issuePat('text:ingest')
    summarize.mockClear()
    const beforeJobs: unknown = await (await apiRequest('/api/v1/jobs', ownerJwt)).json()
    const text = '\uFEFF# 周会记录\n\n决定先完成拖拽上传。'
    const response = await upload(token, 'text/markdown; charset=utf-8', new TextEncoder().encode(text), {
      'x-zhizhi-title': encodeURIComponent('  周会记录  '),
      'x-zhizhi-filename': encodeURIComponent('notes.md'),
    })
    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const { sourceId } = LocalFileIngestResultSchema.parse(await response.json())
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(summarize.mock.lastCall?.[0]).toMatchObject({ requireLiveProvider: true })
    expect(summarize.mock.lastCall?.[0].userPrompt).toContain('# 周会记录')
    expect(summarize.mock.lastCall?.[0].userPrompt).not.toContain('\uFEFF')
    expect(await (await apiRequest('/api/v1/jobs', ownerJwt)).json()).toEqual(beforeJobs)

    const detail = await apiRequest(`/api/v1/sources/${sourceId}`, ownerJwt)
    expect(detail.status).toBe(200)
    const detailBody = await detail.text()
    expect(detailBody).toContain('local-file')
    expect(detailBody).toContain('local_file')
    expect(detailBody).toContain('notes.md')
    expect(detailBody).toContain('周会记录')
    expect(detailBody).toContain('wiki_card')
    expect((JSON.parse(detailBody) as { source: { standardMarkdown: string } }).source.standardMarkdown).toBe(MODEL_DRAFT)
    expect((await apiRequest(`/api/v1/sources/${sourceId}`, otherJwt)).status).toBe(404)
  })

  it('stores image bytes as tenant assets and still requires explicit wiki card save', async () => {
    const { token } = await issuePat('text:ingest')
    summarize.mockClear()
    const response = await upload(token, 'image/png', PNG, {
      'x-zhizhi-title': encodeURIComponent('截图'),
      'x-zhizhi-filename': encodeURIComponent('截图.png'),
    })
    expect(response.status).toBe(201)
    const { sourceId } = LocalFileIngestResultSchema.parse(await response.json())
    expect(summarize.mock.lastCall?.[0].userPrompt).toContain('本地图片「截图」')
    const detail = await apiRequest(`/api/v1/sources/${sourceId}`, ownerJwt)
    const { source } = await detail.json() as {
      source: { disposition: string; frontmatterJson: { assets: Array<{ url: string; caption?: string }> } }
    }
    expect(source.disposition).toBe('wiki_card')
    expect(source.frontmatterJson.assets).toHaveLength(1)
    expect(source.frontmatterJson.assets[0]?.caption).toBe('截图')
    const assetKey = source.frontmatterJson.assets[0]?.url
    expect(assetKey).toBeTruthy()
    const assetResponse = await apiRequest(`/api/v1/assets?key=${encodeURIComponent(assetKey ?? '')}`, ownerJwt)
    expect(assetResponse.status).toBe(200)
    expect(Array.from(new Uint8Array(await assetResponse.arrayBuffer()))).toEqual(Array.from(PNG))
    expect((await apiRequest(`/api/v1/assets?key=${encodeURIComponent(assetKey ?? '')}`, otherJwt)).status).toBe(403)

    const cards = await apiRequest('/api/v1/wiki/cards', ownerJwt)
    expect(await cards.json()).toEqual({ cards: [] })
  })

  it('validates headers, content types, body size and text/image content before calling the model', async () => {
    const { token } = await issuePat('text:ingest')
    summarize.mockClear()
    for (const headers of [
      { 'x-zhizhi-title': '%E0%A4%A' },
      { 'x-zhizhi-title': encodeURIComponent('bad\0title') },
      { 'x-zhizhi-title': 'a'.repeat(201) },
      { 'x-zhizhi-filename': encodeURIComponent('../escape.txt') },
      { 'x-zhizhi-filename': encodeURIComponent('C:\\private\\a.txt') },
    ]) {
      expect((await upload(token, 'text/plain', new TextEncoder().encode('ok'), headers)).status).toBe(400)
    }
    expect((await upload(token, 'application/pdf', PNG)).status).toBe(400)
    expect((await upload(token, 'text/plain', new Uint8Array())).status).toBe(400)
    const badText = await upload(token, 'text/plain', new Uint8Array([0xff, 0xfe]))
    expect(badText.status).toBe(400)
    expect(await badText.text()).not.toContain('\uFFFD')
    expect((await upload(token, 'text/plain', new TextEncoder().encode('a\0b'))).status).toBe(400)
    expect((await upload(token, 'text/plain', new TextEncoder().encode('a'.repeat(120_001)))).status).toBe(400)
    expect((await upload(token, 'image/png', new TextEncoder().encode('not png'))).status).toBe(400)

    const oversized = new Uint8Array(LOCAL_FILE_MAX_BYTES + 1)
    const hinted = await app.request(LOCAL_FILE_INGEST_PATH, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'text/plain',
        'Content-Length': String(oversized.length),
      },
      body: oversized,
    })
    expect(hinted.status).toBe(413)
    const streamed = await upload(token, 'text/plain', oversized)
    expect(streamed.status).toBe(413)
    expect(summarize).not.toHaveBeenCalled()
  })

  it('does not leak provider errors or raw uploads in failure responses', async () => {
    const { token } = await issuePat('text:ingest')
    const marker = 'local-error-marker-92f'
    const before: unknown = await (await apiRequest('/api/v1/sources', ownerJwt)).json()
    summarize.mockResolvedValueOnce({
      text: '',
      modelId: 'fixture',
      provider: 'test',
      tokensUsed: 1,
      isFaux: false,
    })
    const invalid = await upload(token, 'text/plain', new TextEncoder().encode(marker))
    expect(invalid.status).toBe(422)
    expect(JSON.parse(await invalid.text())).toMatchObject({ error: { code: 'SCHEMA_INVALID' } })
    expect(await (await apiRequest('/api/v1/sources', ownerJwt)).json()).toEqual(before)

    summarize.mockRejectedValueOnce(new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: marker }))
    const failed = await upload(token, 'text/plain', new TextEncoder().encode(marker))
    expect(failed.status).toBe(502)
    const failedText = await failed.text()
    expect(failedText).not.toContain(marker)
    expect(JSON.parse(failedText)).toMatchObject({ error: { code: 'LLM_PROVIDER_ERROR' } })

    summarize.mockRejectedValueOnce(new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: marker }))
    const unavailable = await upload(token, 'text/plain', new TextEncoder().encode(marker))
    expect(unavailable.status).toBe(503)
    expect(JSON.parse(await unavailable.text())).toMatchObject({ error: { code: 'PLUGIN_UNAVAILABLE' } })
    expect(await (await apiRequest('/api/v1/sources', ownerJwt)).json()).toEqual(before)
  })
})
