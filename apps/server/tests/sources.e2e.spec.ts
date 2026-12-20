import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { serve, type ServerType } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  BilibiliPollSchema, BilibiliQrCodeSchema, BilibiliStatusSchema, RawSourceIdSchema, SourceJobIdSchema, SourcesFrontmatterSchema,
  WikiCardDetailSchema, type WikiCardDraftItem,
} from '@zhizhi/contracts'
import { createDatabase, type DatabaseHandle } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'

const live = process.env['ZHIZHI_LIVE_E2E'] === '1'
const authSchema = z.object({ accessToken: z.string().min(1) })
const submissionSchema = z.object({ jobId: SourceJobIdSchema, pluginId: z.string(), status: z.literal('queued') })
const jobSchema = z.object({ job: z.object({
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  progress: z.number(),
  errorText: z.string().nullable(),
  result: z.object({ sourceId: RawSourceIdSchema, warnings: z.array(z.string()) }).nullable(),
}) })
const sourceSchema = z.object({ source: z.object({
  id: RawSourceIdSchema,
  title: z.string(),
  originAssetKey: z.string().nullable(),
  frontmatterJson: SourcesFrontmatterSchema,
  standardMarkdown: z.string().min(1),
}) })
const cardSchema = z.object({ card: WikiCardDetailSchema })

type Source = z.infer<typeof sourceSchema>['source']

async function loadLiveEnv(): Promise<NodeJS.ProcessEnv> {
  const values: NodeJS.ProcessEnv = {}
  for (const path of ['../../../.env', '../../../.env.local', '../.env', '../.env.local']) {
    const file = new URL(path, import.meta.url)
    if (!existsSync(file)) continue
    const config = parseEnv(await readFile(file, 'utf8'))
    for (const [name, value] of Object.entries(config)) values[name] ??= value
  }
  return { ...values, ...process.env }
}

function json(body: object): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

describe('信源采集 HTTP 端到端', () => {
  let dataDir: string | undefined
  let db: DatabaseHandle | undefined
  let server: ServerType | undefined
  let stopWorker: (() => void) | undefined
  let origin: string
  let accessToken: string
  const asrStatuses: number[] = []

  async function request(path: string, expectedStatus: number, options?: RequestInit): Promise<Response> {
    const headers = new Headers(options?.headers)
    if (accessToken) headers.set('authorization', `Bearer ${accessToken}`)
    const response = await fetch(`${origin}${path}`, { ...options, headers, signal: AbortSignal.timeout(10_000) })
    expect(response.status, path.split('?')[0]).toBe(expectedStatus)
    return response
  }

  async function awaitSource(jobId: z.infer<typeof SourceJobIdSchema>): Promise<{ source: Source; warnings: string[] }> {
    const expiresAt = Date.now() + (live ? 210_000 : 8_000)
    while (Date.now() < expiresAt) {
      const { job } = jobSchema.parse(await (await request(`/jobs/${jobId}`, 200)).json())
      if (job.status === 'succeeded' && job.result) {
        expect(job.progress).toBe(100)
        const { source } = sourceSchema.parse(await (await request(`/sources/${job.result.sourceId}`, 200)).json())
        return { source, warnings: job.result.warnings }
      }
      if (job.status === 'failed' || job.status === 'cancelled') {
        const status = job.errorText?.match(/\b(?:401|402|403|404|412|429|500|502|503)\b/)?.[0]
        throw new Error(`采集任务 ${job.status}，上游状态 ${status ?? '未知'}`)
      }
      await delay(250)
    }
    await request(`/jobs/${jobId}/cancel`, 200, { method: 'POST' })
    throw new Error('采集任务未在限时内完成')
  }

  async function saveAndReadDraft(source: Source, draft: WikiCardDraftItem): Promise<void> {
    expect(draft.requiresUserSave).toBe(true)
    const input = {
      title: draft.title,
      bodyMarkdown: draft.bodyMarkdown,
      sourceDraftId: draft.draftId,
      sourceRefs: [{ sourceId: source.id, title: source.title, url: source.frontmatterJson.originRef.url }],
    }
    const { card } = cardSchema.parse(await (await request('/wiki/cards', 201, json(input))).json())
    const { card: persisted } = cardSchema.parse(await (await request(`/wiki/cards/${card.id}`, 200)).json())
    expect(persisted.bodyMarkdown === draft.bodyMarkdown).toBe(true)
    expect(persisted.sourceRefs[0]?.sourceId).toBe(source.id)
    const { source: refreshed } = sourceSchema.parse(await (await request(`/sources/${source.id}`, 200)).json())
    expect(refreshed.frontmatterJson.wikiCardDrafts?.find(item => item.draftId === draft.draftId)?.savedCardId).toBe(card.id)
  }

  beforeAll(async () => {
    const liveEnv = live ? await loadLiveEnv() : {}
    for (const name of ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL', 'OPENAI_API_KEY']) {
      vi.stubEnv(name, liveEnv[name] ?? '')
    }
    const { ZHIZHI_ASR_BASE_URL: asrBase, ZHIZHI_ASR_API_KEY: asrKey } = liveEnv
    const cfAccount = liveEnv['ZHIZHI_ASR_CF_ACCOUNT_ID']?.trim()
    if (live && (!liveEnv['DEEPSEEK_API_KEY']?.trim() || (!cfAccount && (!asrBase?.trim() || !asrKey?.trim())))) {
      throw new Error('真实 E2E 需要 DEEPSEEK_API_KEY 和音频转写服务配置')
    }
    const base = asrBase?.trim().replace(/\/+$/, '')
    const asrUrl = cfAccount
      ? `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/run/@cf/openai/whisper-large-v3-turbo`
      : base && new URL(base.endsWith('/audio/transcriptions') ? base : `${base}/audio/transcriptions`).href
    const realFetch = globalThis.fetch
    const fetchWithObservation: typeof fetch = async (input, options) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (!live && url.hostname !== '127.0.0.1') throw new Error('离线 E2E 拒绝外网请求')
      const response = await realFetch(input, options)
      if (url.href === asrUrl && options?.method === 'POST') asrStatuses.push(response.status)
      return response
    }
    vi.stubGlobal('fetch', fetchWithObservation)

    dataDir = await mkdtemp(join(tmpdir(), 'zhizhi-sources-e2e-'))
    db = await createDatabase({ databaseUrl: 'memory://', dataDir })
    await db.bootstrap()
    const deps = createDefaultDependencies(db, new LocalFsStorageProvider(dataDir), 'test-only-sources-e2e-secret-long-enough', {
      ...liveEnv, ZHIZHI_MASTER_KEY: '6'.repeat(64),
    })
    const app = createServerApp(deps)
    origin = await new Promise((resolve, reject) => {
      server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false }, ({ port }) => {
        resolve(`http://127.0.0.1:${port}/api/v1`)
      })
      server.once('error', reject)
    })
    stopWorker = deps.jobs.startWorker({ pollIntervalMs: 100 })
    const registration = await request('/auth/register', 201, json({
      email: 'zhizhi-sources-e2e@example.test', displayName: '信源验收', password: 'sources-e2e-local-password',
    }))
    accessToken = authSchema.parse(await registration.json()).accessToken
  }, 15_000)

  afterAll(async () => {
    try {
      stopWorker?.()
      if (server?.listening) {
        const listener = server
        await new Promise<void>((resolve, reject) => {
          listener.close(error => error ? reject(error) : resolve())
          if ('closeAllConnections' in listener) listener.closeAllConnections()
        })
      }
      await db?.close()
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      if (dataDir) await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('通过本地 HTTP 上传 Markdown、完成后台解析并保存知识卡', async () => {
    const markdown = '# 温室检查规程\n\n值班员每天八点和十六点抄录温湿度，注明区域、采样时间和仪表编号。'
      + '当温度跳变超过十度，用 G2 仪表复测。两次读数都填写到当日交接日志，留给下一班核对。'
    const form = new FormData()
    form.set('file', new File([markdown], 'synthetic-greenhouse.md', { type: 'text/markdown' }))
    form.set('disposition', 'wiki_card')
    const submitted = await request('/sources/upload', 202, { method: 'POST', body: form })
    const { jobId, pluginId } = submissionSchema.parse(await submitted.json())
    expect(pluginId).toBe('document')
    const { source } = await awaitSource(jobId)
    const trace = source.frontmatterJson.parseTrace
    if (live) {
      expect(trace.subLoopModel).toBeTruthy()
      expect(trace.subLoopModel).not.toBe('zhizhi-dev-mock')
      expect(trace.tokensUsed).toBeGreaterThan(0)
    } else {
      expect(trace.subLoopModel).toBe('zhizhi-dev-mock')
    }
    expect(source.frontmatterJson.wikiCardDrafts).toHaveLength(1)
    const draft = source.frontmatterJson.wikiCardDrafts?.[0]
    if (!source.originAssetKey || !draft) throw new Error('采集结果缺少原件或候选卡')
    const original = await request(`/assets?key=${encodeURIComponent(source.originAssetKey)}`, 200)
    expect(await original.text()).toBe(markdown)
    await saveAndReadDraft(source, draft)
  }, 105_000)

  it.skipIf(!live)('导入真实 B 站视频，经音频 ASR 与在线模型生成知识卡', async () => {
    const submission = await request('/sources/ingest', 202, json({
      sourceType: 'video_note', url: 'https://www.bilibili.com/video/BV1B5QtBME69/', disposition: 'wiki_card', maxKeyframes: 1,
    }))
    const { jobId, pluginId } = submissionSchema.parse(await submission.json())
    expect(pluginId).toBe('bilibili')
    const { source, warnings } = await awaitSource(jobId)
    expect(asrStatuses.some(status => status >= 200 && status < 300), 'ASR 转写服务应成功响应').toBe(true)
    expect(warnings).toContain('未取得 B 站原生字幕，改用音频转写')
    expect(warnings.some(warning => warning.includes('ASR'))).toBe(false)
    expect(source.frontmatterJson.parseTrace.subLoopModel).not.toBe('zhizhi-dev-mock')
    expect(source.frontmatterJson.parseTrace.tokensUsed).toBeGreaterThan(0)
    const draft = source.frontmatterJson.wikiCardDrafts?.[0]
    if (!draft) throw new Error('B 站采集结果缺少知识卡草稿')
    await saveAndReadDraft(source, draft)
  }, 225_000)

  it.skipIf(!live)('向 B 站发起扫码绑定，首次轮询返回等待扫码', async () => {
    const path = '/integrations/bilibili'
    const created = await request(`${path}/qrcode`, 200, { method: 'POST' })
    expect(created.headers.get('cache-control')).toBe('no-store')
    const qr = BilibiliQrCodeSchema.safeParse(await created.json())
    if (!qr.success) throw new Error('扫码响应缺少有效二维码')
    const officialOrigins = ['https://account.bilibili.com', 'https://passport.bilibili.com']
    expect(officialOrigins.includes(new URL(qr.data.url).origin)).toBe(true)
    const query = new URLSearchParams({ qrcodeKey: qr.data.qrcodeKey })
    const poll = await request(`${path}/qrcode/poll?${query.toString()}`, 200)
    expect(BilibiliPollSchema.parse(await poll.json()).status).toBe('waiting')
    const status = await request(`${path}/status`, 200)
    expect(BilibiliStatusSchema.parse(await status.json()).connected).toBe(false)
    await request(`${path}/session`, 204, { method: 'DELETE' })
  })
})
