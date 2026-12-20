import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { createDeterministicFauxProvider, fauxAssistantMessage, fauxToolCall, runPiAgentTurn } from '@zhizhi/agent-runtime'
import { mintSessionId, type JobId, type PluginId, type UserId } from '@zhizhi/brand'
import { SourceJobIdSchema, SourceOwnerIdSchema, StandardMarkdownDocumentSchema } from '@zhizhi/contracts'
import { chatMessages, createDatabase, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { IngestPipelineService, type IngestPipelineResult, type IngestSourceRecord } from '@zhizhi/ingest-pipeline'
import { DbJobQueue, type JobRecord } from '@zhizhi/jobs'
import { createDouyinPlugin, DOUYIN_PLUGIN_ID } from '@zhizhi/plugin-douyin'
import { SourcePluginRegistry, type SourcePluginHealthReport } from '@zhizhi/plugin-sdk'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'

describe('server foundation: multi-tenant auth, canvas memory, SSE turn & jobs', () => {
  let dbHandle: DatabaseHandle
  let tempStorageDir: string
  let app: ReturnType<typeof createServerApp>

  beforeAll(async () => {
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-test-storage-'))
    const storage = new LocalFsStorageProvider(tempStorageDir)
    const deps = createDefaultDependencies(dbHandle, storage, 'test-secret-key-32-bytes-minimum!!', {})
    app = createServerApp(deps)
  })

  afterAll(async () => {
    await dbHandle.close()
    await fs.rm(tempStorageDir, { recursive: true, force: true })
  })

  it('returns healthy status with pglite driver and pi-agent runtime', async () => {
    const res = await app.request('/api/v1/health')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { status: string; dbDriver: string; agentRuntime: { piAgentAvailable: boolean } }
    expect(body.status).toBe('ok')
    expect(body.dbDriver).toBe('pglite')
    expect(body.agentRuntime.piAgentAvailable).toBe(true)
  })

  it('checks invitations before creating accounts and leaves login independent of invitations', async () => {
    const code = crypto.getRandomValues(new Uint32Array(2)).join('')
    const gated = createServerApp(createDefaultDependencies(dbHandle, new LocalFsStorageProvider(tempStorageDir),
      'test-secret-key-32-bytes-minimum!!', { ZHIZHI_INVITE_CODE: code }))
    const policy = await gated.request('/api/v1/auth/registration')
    expect(await policy.json()).toEqual({ inviteRequired: true })
    const account = { email: 'invited@example.test', displayName: 'Invited', password: 'example-password' }
    const request = (path: string, inviteCode?: string) => gated.request('/api/v1/auth/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...account, inviteCode }),
    })
    expect((await request('register')).status).toBe(403)
    expect((await request('register', 'invalid')).status).toBe(403)
    expect((await request('register', code)).status).toBe(201)
    expect((await request('login')).status).toBe(200)
  })

  it('enforces strict tenant isolation between two registered users', async () => {
    const regA = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@zhizhi.dev', displayName: 'Alice', password: 'password123' }),
    })
    expect(regA.status).toBe(201)
    const tokenA = ((await regA.json()) as { accessToken: string }).accessToken

    const regB = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'bob@zhizhi.dev', displayName: 'Bob', password: 'password123' }),
    })
    expect(regB.status).toBe(201)
    const tokenB = ((await regB.json()) as { accessToken: string }).accessToken

    // Alice saves her pinned slot on chat_qa scene
    const saveRes = await app.request('/api/v1/canvas-state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        pageScene: 'chat_qa',
        sessionId: 'default',
        slots: [
          {
            slotId: 'slot_a',
            cardType: 'wiki_card_viewer',
            title: 'Alice Private Card',
            isPinned: true,
            payload: {},
            updatedAt: '2026-11-27T00:00:00.000Z',
          },
        ],
      }),
    })
    expect(saveRes.status).toBe(200)

    // Alice reads back her state
    const getA = await app.request('/api/v1/canvas-state?pageScene=chat_qa', {
      headers: { authorization: `Bearer ${tokenA}` },
    })
    const bodyA = (await getA.json()) as { slots: Array<{ title: string }> }
    expect(bodyA.slots).toHaveLength(1)
    expect(bodyA.slots[0]?.title).toBe('Alice Private Card')

    // Bob sees an empty canvas (strict tenant isolation)
    const getB = await app.request('/api/v1/canvas-state?pageScene=chat_qa', {
      headers: { authorization: `Bearer ${tokenB}` },
    })
    const bodyB = (await getB.json()) as { slots: unknown[] }
    expect(bodyB.slots).toEqual([])
  })

  it('streams an SSE turn when quiz generation has no matching card', async () => {
    const reg = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'charlie@zhizhi.dev', displayName: 'Charlie', password: 'password123' }),
    })
    const token = ((await reg.json()) as { accessToken: string }).accessToken

    const turnRes = await app.request('/api/v1/chat/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        pageScene: 'chat_qa',
        message: '给我出一道选择题',
        switches: {
          skillGenCard: false,
          quizTools: { mcq: true, tf: false, blank: false, qa: false },
        },
        pinnedSlotIds: ['slot_a'],
      }),
    })
    expect(turnRes.status).toBe(200)
    const sseBody = await turnRes.text()
    expect(sseBody).toContain('"type":"tool_start"')
    expect(sseBody).toContain('"toolName":"quiz_generate_mcq"')
    expect(sseBody).toMatch(/"type":"tool_end","toolName":"quiz_generate_mcq","callId":"[^"]+","ok":false/)
    expect(sseBody).not.toContain('"type":"canvas_op"')
    expect(sseBody).toContain('"type":"done"')
  })

  it('replays TenantJsonlSessionStore window across /chat/turn turns and keeps sub-loop receipt compact', async () => {
    const marker = 'RAW_SOURCE_SECRET_MARKER_XYZ'
    const memory = '请记住温室巡检交班时间是下午四点。'
    const faux = createDeterministicFauxProvider()
    faux.setResponses([
      fauxAssistantMessage('已记住交班时间。'),
      fauxAssistantMessage([fauxToolCall('dispatch_ingest_subloop', {})]),
      fauxAssistantMessage('候选知识卡已就绪，请预览后保存。'),
    ])
    const runAgentTurn = vi.fn<typeof runPiAgentTurn>(params => runPiAgentTurn({ ...params, fauxProvider: faux }))
    const storage = new LocalFsStorageProvider(tempStorageDir)
    const deps = createDefaultDependencies(dbHandle, storage, 'test-secret-key-32-bytes-minimum!!', {})
    const memoryApp = createServerApp({ ...deps, runAgentTurn })
    const registration = z.object({ accessToken: z.string(), user: z.object({ userId: SourceOwnerIdSchema }) })
    const register = async (name: string) => registration.parse(await (await memoryApp.request('/api/v1/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${name}@example.test`, displayName: name, password: 'password123' }),
    })).json())
    const owner = await register('session-owner')
    const other = await register('session-other')
    const tenant = { userId: owner.user.userId, role: 'user' as const }
    const sessionId = mintSessionId()
    const model = await memoryApp.request('/api/v1/settings/api-keys', {
      method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.accessToken}` },
      body: JSON.stringify({ scene: 'sub_loop', provider: 'zhizhi-faux', modelId: 'zhizhi-dev-mock', apiKey: 'offline' }),
    })
    expect(model.status).toBe(200)
    const form = new FormData()
    form.set('file', new File([`# 温室巡检\n\n${marker}\n\n记录温湿度仪表编号与读数。`], 'greenhouse.md', { type: 'text/markdown' }))
    const upload = await memoryApp.request('/api/v1/sources/upload', {
      method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}` }, body: form,
    })
    expect(upload.status).toBe(202)
    const { jobId } = z.object({ jobId: SourceJobIdSchema }).parse(await upload.json())
    const sourceJob = await deps.jobs.runNextForTenant(tenant, jobId)
    expect(sourceJob?.status).toBe('succeeded')
    expect(JSON.stringify(sourceJob?.result)).toContain(marker)

    const turn = (token: string, message: string, sourceJobId?: JobId) => memoryApp.request('/api/v1/chat/turn', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId, message, sourceJobId, switches: { skillGenCard: true } }),
    })
    const first = await turn(owner.accessToken, memory)
    expect(await first.text()).toContain('"type":"done"')
    const second = await turn(owner.accessToken, '请把刚上传的文件整理成知识卡。', jobId)
    const sse = await second.text()
    expect(sse).toContain('"toolName":"dispatch_ingest_subloop"')
    expect(sse).toContain('"type":"done"')
    expect(sse).not.toContain(marker)
    expect(JSON.stringify(runAgentTurn.mock.calls[1]?.[0].history)).toContain(memory)

    const jsonl = await fs.readFile(path.join(tempStorageDir, 'u', tenant.userId, 'sessions', `${sessionId}.jsonl`), 'utf8')
    expect(jsonl).toContain('subloop_receipt')
    expect(jsonl).toContain('"status":"completed"')
    expect(jsonl).toContain('"draftCount":1')
    expect(jsonl).not.toContain(marker)
    const rows = await withTenant(dbHandle, tenant, db => db.select({ content: chatMessages.content }).from(chatMessages)
      .where(and(eq(chatMessages.userId, tenant.userId), eq(chatMessages.sessionId, sessionId))))
    expect(rows).toHaveLength(4)
    expect(JSON.stringify(rows)).not.toContain(marker)

    const denied = await turn(other.accessToken, '请恢复这段历史。')
    expect(denied.status).toBe(404)
    expect(await denied.text()).not.toContain(memory)
    expect(runAgentTurn).toHaveBeenCalledTimes(2)
  })

  it('reports the default Douyin in-process plugin as healthy', async () => {
    const reg = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'plugin-health@zhizhi.dev', displayName: 'Health', password: 'password123' }),
    })
    expect(reg.status).toBe(201)
    const token = ((await reg.json()) as { accessToken: string }).accessToken

    const res = await app.request('/api/v1/plugins', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { plugins: SourcePluginHealthReport[] }
    const douyin = body.plugins.find(plugin => plugin.pluginId === DOUYIN_PLUGIN_ID)
    expect(douyin).toMatchObject({ pluginId: 'douyin', mode: 'in_process', ok: true })
  })

  it('ingests a Douyin short link in process, persists StandardMarkdown, and isolates tenants', async () => {
    const awemeId = '7700419372729168881'
    const shortUrl = 'https://v.douyin.com/VerifySlot1/'
    const feedHost = 'api5-normal-c-hl.amemv.com'
    const title = '抖音插槽端到端验证'
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.href === shortUrl && init?.redirect === 'manual') {
        return new Response(null, {
          status: 302,
          headers: { location: `https://www.douyin.com/video/${awemeId}` },
        })
      }
      if (url.hostname === feedHost && url.pathname === '/aweme/v1/feed/' && url.searchParams.get('aweme_id') === awemeId) {
        return Response.json({
          status_code: 0,
          aweme_list: [{
            aweme_id: awemeId,
            desc: title,
            author: { nickname: '测试博主' },
            video: {
              duration: 30_000,
              play_addr: { url_list: ['https://v1.douyinvod.com/video/test.mp4'] },
            },
          }],
        })
      }
      throw new Error(`Unexpected Douyin request: ${url.href}`)
    })

    const storage = new LocalFsStorageProvider(tempStorageDir)
    const customDeps = createDefaultDependencies(dbHandle, storage, 'test-secret-key-32-bytes-minimum!!', {})
    const plugins = new SourcePluginRegistry()
    plugins.register(createDouyinPlugin({ fetchImpl: mockFetch }))
    const jobs = new DbJobQueue(dbHandle)
    const ingestPipeline = new IngestPipelineService({
      dbHandle,
      storage,
      plugins,
      keyframes: {
        async healthcheck() {
          return { ok: true }
        },
        async extractKeyframes() {
          return []
        },
      },
      defaultSubLoopModelRoute: { provider: 'zhizhi-faux', modelId: 'zhizhi-dev-mock' },
    })
    ingestPipeline.registerJobHandler(jobs)
    const ingestApp = createServerApp({ ...customDeps, plugins, jobs, ingestPipeline })

    const regOwner = await ingestApp.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner-dy@zhizhi.dev', displayName: 'Owner', password: 'password123' }),
    })
    expect(regOwner.status).toBe(201)
    const owner = (await regOwner.json()) as { user: { userId: UserId }; accessToken: string }
    const ownerToken = owner.accessToken

    const regOther = await ingestApp.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'other-dy@zhizhi.dev', displayName: 'Other', password: 'password123' }),
    })
    expect(regOther.status).toBe(201)
    const otherToken = ((await regOther.json()) as { accessToken: string }).accessToken

    const tenant = { userId: owner.user.userId, role: 'user' } as const
    jobs.registerHandler('card_auto_summary', async () => ({ updated: false }))
    const summaryJobId = await jobs.enqueue(tenant, { jobType: 'card_auto_summary', payload: {} })

    const ingestRes = await ingestApp.request('/api/v1/sources/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        sourceType: 'video_note',
        rawText: `3.12 复制打开抖音 ${shortUrl} 看架构设计`,
        disposition: 'wiki_card',
        runNow: true,
      }),
    })
    expect(ingestRes.status).toBe(200)
    const ingestBody = (await ingestRes.json()) as {
      jobId: JobId
      pluginId: PluginId
      job: Omit<JobRecord, 'result'> & { result: IngestPipelineResult }
    }
    expect(ingestBody.pluginId).toBe(DOUYIN_PLUGIN_ID)
    expect(ingestBody.job).toMatchObject({ id: ingestBody.jobId, status: 'succeeded', progress: 100 })
    expect(await jobs.getByIdForTenant(tenant, summaryJobId)).toMatchObject({ status: 'queued', attempts: 0 })
    const { sourceId, wikiCardDraft } = ingestBody.job.result
    expect(wikiCardDraft).toMatchObject({ sourceId, requiresUserSave: true })

    const requestedUrls = mockFetch.mock.calls.map(([input]) => input instanceof Request ? input.url : String(input))
    expect(requestedUrls).toEqual(expect.arrayContaining([shortUrl, expect.stringContaining(feedHost)]))

    // 来源详情从 raw_sources 回读，不依赖采集任务返回的文档。
    const ownerDetail = await ingestApp.request(`/api/v1/sources/${sourceId}`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    })
    expect(ownerDetail.status).toBe(200)
    const { source } = (await ownerDetail.json()) as { source: IngestSourceRecord }
    expect(source).toMatchObject({ id: sourceId, disposition: 'wiki_card' })
    const document = StandardMarkdownDocumentSchema.parse({
      frontmatter: source.frontmatterJson,
      bodyMarkdown: source.standardMarkdown,
    })
    expect(document.frontmatter).toMatchObject({ sourceId, userId: owner.user.userId, pluginId: DOUYIN_PLUGIN_ID, title })
    expect(document.bodyMarkdown).toBe(ingestBody.job.result.document.bodyMarkdown)

    const otherDetail = await ingestApp.request(`/api/v1/sources/${sourceId}`, {
      headers: { authorization: `Bearer ${otherToken}` },
    })
    expect(otherDetail.status).toBe(404)

    const otherJob = await ingestApp.request(`/api/v1/jobs/${ingestBody.jobId}`, {
      headers: { authorization: `Bearer ${otherToken}` },
    })
    expect(otherJob.status).toBe(404)

    // 校验 /api/v1/assets 资产直出与多租户隔离（支持 query token 供 <img> 渲染）
    const stored = await storage.put(
      owner.user.userId,
      'frame.jpg',
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      'image/jpeg',
    )
    const ownerAssetRes = await ingestApp.request(
      `/api/v1/assets?key=${encodeURIComponent(stored.assetUrl)}&token=${encodeURIComponent(ownerToken)}`,
    )
    expect(ownerAssetRes.status).toBe(200)
    expect(ownerAssetRes.headers.get('content-type')).toBe('image/jpeg')
    const ownerBytes = new Uint8Array(await ownerAssetRes.arrayBuffer())
    expect(Array.from(ownerBytes)).toEqual([0xff, 0xd8, 0xff, 0xd9])

    // 跨租户读取必须被拦截（403 TENANT_ISOLATION_VIOLATION）
    const otherAssetRes = await ingestApp.request(
      `/api/v1/assets?key=${encodeURIComponent(stored.assetUrl)}&token=${encodeURIComponent(otherToken)}`,
    )
    expect(otherAssetRes.status).toBe(403)
  })
})
