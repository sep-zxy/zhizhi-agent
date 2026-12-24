import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import {
  CreateGitCollectorPatResultSchema,
  DESKTOP_AUTH_AUTHORIZE_PATH,
  DESKTOP_AUTH_TOKEN_PATH,
  DesktopAuthAuthorizeResultSchema,
  DesktopAuthTokenResultSchema,
  GIT_COLLECTOR_PATS_PATH,
  GIT_SUMMARY_INGEST_PATH,
  GIT_SUMMARY_MAX_BODY_BYTES,
  GitSummaryIngestResultSchema,
  ListGitCollectorPatsResultSchema,
  type GitSummaryIngestPayload,
} from '@zhizhi/contracts'
import { createDatabase, gitCollectorPats, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import { IngestPipelineService } from '@zhizhi/ingest-pipeline'
import type { StorageProvider } from '@zhizhi/storage'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from '../src/app.ts'

const SAMPLE_INPUT: GitSummaryIngestPayload = {
  repoLabel: 'sample-repo',
  commitRange: `${'a'.repeat(40)}..${'b'.repeat(40)}`,
  commitMessages: ['synthetic-commit-note-c7g'],
  filteredDiff: 'diff --git a/queue.ts b/queue.ts\n@@ -1 +1 @@\n+const syntheticSourceFixture = 737\n',
  projectBrief: 'synthetic-project-brief-c7g',
}

const MODEL_DRAFT = {
  title: '任务状态应持久化',
  problem: '进程重启会丢失任务状态。',
  alternatives: ['进程内状态', '数据库持久化'],
  decision: '把任务状态与处理器分离。',
  tradeoffs: ['增加数据库写入，换取故障恢复能力。'],
  takeaways: ['重启恢复要求状态跨进程保存。'],
}

const nonWritingStorage: StorageProvider = {
  driver: 'local',
  async put() { throw new Error('Git ingest must not write to storage') },
  async get() { throw new Error('Unexpected storage read') },
  async delete() { throw new Error('Unexpected storage delete') },
  async putAtKey() { throw new Error('Git ingest must not write to storage') },
  async getText() { throw new Error('Unexpected storage read') },
  async moveKey() { throw new Error('Unexpected storage write') },
  async deletePrefix() { throw new Error('Unexpected storage delete') },
}

describe('Git collector ingest and scoped PAT', () => {
  let dbHandle: DatabaseHandle
  let tempStorageDir: string
  let app: ReturnType<typeof createServerApp>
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
      body: JSON.stringify({ email, displayName: 'Git collector fixture', password: 'git-collector-test-password' }),
    })
    expect(response.status).toBe(201)
    const data = await response.json() as { accessToken: string }
    return data.accessToken
  }

  async function issueToken(name: string) {
    const response = await apiRequest(GIT_COLLECTOR_PATS_PATH, ownerJwt, 'POST', { name })
    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    return CreateGitCollectorPatResultSchema.parse(await response.json())
  }

  beforeAll(async () => {
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-git-collector-storage-'))
    const storage = new LocalFsStorageProvider(tempStorageDir)
    const deps = createDefaultDependencies(dbHandle, storage, 'git-collector-tests-only-jwt-key', {})
    const ingestPipeline = new IngestPipelineService({
      dbHandle,
      storage: nonWritingStorage,
      plugins: deps.plugins,
      subLoopRunner: summarize,
    })
    app = createServerApp({ ...deps, ingestPipeline })
    ownerJwt = await register('git-collector-owner@example.test')
    otherJwt = await register('git-collector-other@example.test')
  })

  afterAll(async () => {
    await dbHandle.close()
    await fs.rm(tempStorageDir, { recursive: true, force: true })
  })

  it('shows the PAT only once, persists its hash, and scopes metadata and revocation to its owner', async () => {
    const { pat, token } = await issueToken('My test workstation')
    const [stored] = await dbHandle.db.select().from(gitCollectorPats).where(eq(gitCollectorPats.id, pat.id))
    const tokenHash = createHash('sha256').update(token).digest('hex')
    expect(stored?.tokenHash).toBe(tokenHash)
    expect(pat.scope).toBe('collector:ingest')
    const ownerList = await apiRequest(GIT_COLLECTOR_PATS_PATH, ownerJwt)
    const ownerText = await ownerList.text()
    expect(ownerText).not.toContain(token)
    expect(ownerText).not.toContain(tokenHash)
    expect(ListGitCollectorPatsResultSchema.parse(JSON.parse(ownerText)).pats).toContainEqual(pat)
    const otherList = await apiRequest(GIT_COLLECTOR_PATS_PATH, otherJwt)
    expect(ListGitCollectorPatsResultSchema.parse(await otherList.json()).pats).toEqual([])
    expect((await apiRequest(`${GIT_COLLECTOR_PATS_PATH}/${pat.id}`, otherJwt, 'DELETE')).status).toBe(404)
    expect((await apiRequest(GIT_COLLECTOR_PATS_PATH, token)).status).toBe(401)
    expect((await apiRequest(`${GIT_COLLECTOR_PATS_PATH}/${pat.id}`, ownerJwt, 'DELETE')).status).toBe(204)
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)).status).toBe(401)
  })

  it('rejects expired PATs and JWTs on the ingest route before using the model', async () => {
    summarize.mockClear()
    const { pat, token } = await issueToken('Expired fixture')
    await dbHandle.db.update(gitCollectorPats).set({ expiresAt: new Date(1) }).where(eq(gitCollectorPats.id, pat.id))
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)).status).toBe(401)
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, ownerJwt, 'POST', SAMPLE_INPUT)).status).toBe(401)
    expect(summarize).not.toHaveBeenCalled()
  })

  it('only stores the abstract draft and provenance and requires a separate owner JWT save', async () => {
    summarize.mockResolvedValueOnce({
      text: JSON.stringify(MODEL_DRAFT), modelId: 'fixture', provider: 'test', tokensUsed: 42, isFaux: false,
    })
    const { token } = await issueToken('Valid developer token')
    const response = await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)
    expect(response.status).toBe(201)
    const { sourceId } = GitSummaryIngestResultSchema.parse(await response.json())
    const lastParams = summarize.mock.lastCall?.[0]
    expect(lastParams).toMatchObject({ requireLiveProvider: true })
    expect(lastParams?.userPrompt).toContain('syntheticSourceFixture')
    const path = `/api/v1/sources/${sourceId}`
    const ownerSource = await apiRequest(path, ownerJwt)
    expect(ownerSource.status).toBe(200)
    const ownerBody = await ownerSource.text()
    expect(ownerBody).toContain('任务状态应持久化')
    expect(ownerBody).toContain(SAMPLE_INPUT.commitRange)
    expect(ownerBody).toContain('wiki_card')
    for (const marker of ['syntheticSourceFixture', SAMPLE_INPUT.projectBrief, ...SAMPLE_INPUT.commitMessages]) {
      expect(ownerBody).not.toContain(marker)
    }
    expect((await apiRequest(path, otherJwt)).status).toBe(404)
    expect((await apiRequest(path, token)).status).toBe(401)
    expect(await (await apiRequest('/api/v1/jobs', ownerJwt)).json()).toEqual({ jobs: [] })
    const card = { title: MODEL_DRAFT.title, bodyMarkdown: MODEL_DRAFT.decision, sourceRefs: [{ title: SAMPLE_INPUT.repoLabel, sourceId }] }
    expect((await apiRequest('/api/v1/wiki/cards', token, 'POST', card)).status).toBe(401)
    expect(await (await apiRequest('/api/v1/wiki/cards', ownerJwt)).json()).toEqual({ cards: [] })
    expect((await apiRequest('/api/v1/wiki/cards', ownerJwt, 'POST', card)).status).toBe(201)
  })

  it('preserves different commit ranges when their generated Markdown is identical', async () => {
    const { token } = await issueToken('Commit provenance fixture')
    const ranges = [SAMPLE_INPUT.commitRange, `${'a'.repeat(40)}..${'c'.repeat(40)}`]
    const sourceIds = new Set<string>()
    for (const commitRange of ranges) {
      summarize.mockResolvedValueOnce({
        text: JSON.stringify(MODEL_DRAFT), modelId: 'fixture', provider: 'test', tokensUsed: 42, isFaux: false,
      })
      const response = await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', { ...SAMPLE_INPUT, commitRange })
      expect(response.status).toBe(201)
      const { sourceId } = GitSummaryIngestResultSchema.parse(await response.json())
      sourceIds.add(sourceId)
      const source = await apiRequest(`/api/v1/sources/${sourceId}`, ownerJwt)
      expect(await source.text()).toContain(commitRange)
    }
    expect(sourceIds.size).toBe(2)
  })

  it('rejects legacy and oversized bodies or the generic persistent ingest route before running the model', async () => {
    summarize.mockClear()
    const beforeJobs: unknown = await (await apiRequest('/api/v1/jobs', ownerJwt)).json()
    const { token } = await issueToken('Bounded input token')
    const legacy = { repoLabel: 'sample', commitRange: SAMPLE_INPUT.commitRange, archSummaryMarkdown: 'Already summarized' }
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', legacy)).status).toBe(400)
    const syntheticCredential = `zzpat_${'x'.repeat(43)}`
    const credentialBody = { ...SAMPLE_INPUT, projectBrief: syntheticCredential }
    const rejectedCredential = await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', credentialBody)
    expect(rejectedCredential.status).toBe(400)
    expect(await rejectedCredential.text()).not.toContain(syntheticCredential)
    const oversized = { ...SAMPLE_INPUT, filteredDiff: '宽'.repeat(Math.floor(GIT_SUMMARY_MAX_BODY_BYTES / 3) + 1) }
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', oversized)).status).toBe(413)
    const misleadingLength = await app.request(GIT_SUMMARY_INGEST_PATH, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': '1' },
      body: JSON.stringify(oversized),
    })
    expect(misleadingLength.status).toBe(413)
    const queued = { sourceType: 'git_summary', rawText: SAMPLE_INPUT.filteredDiff, runNow: true }
    expect((await apiRequest('/api/v1/sources/ingest', ownerJwt, 'POST', queued)).status).toBe(400)
    expect(await (await apiRequest('/api/v1/jobs', ownerJwt)).json()).toEqual(beforeJobs)
    expect(summarize).not.toHaveBeenCalled()
  })

  it('does not accept the development mock as a Git summary provider', async () => {
    const { token } = await issueToken('No-model fixture')
    const before: unknown = await (await apiRequest('/api/v1/sources', ownerJwt)).json()
    summarize.mockResolvedValueOnce({
      text: JSON.stringify(MODEL_DRAFT), modelId: 'fixture', provider: 'test', tokensUsed: 0, isFaux: true,
    })
    const response = await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'PLUGIN_UNAVAILABLE' } })
    expect(await (await apiRequest('/api/v1/sources', ownerJwt)).json()).toEqual(before)
  })

  it('does not persist or echo provider failures or a model that reproduces source lines', async () => {
    const { token } = await issueToken('Synthetic failure token')
    const before: unknown = await (await apiRequest('/api/v1/sources', ownerJwt)).json()
    const beforeJobs: unknown = await (await apiRequest('/api/v1/jobs', ownerJwt)).json()
    summarize.mockRejectedValueOnce(new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: SAMPLE_INPUT.filteredDiff }))
    const failure = await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)
    expect(failure.status).toBe(502)
    const failureText = await failure.text()
    expect(failureText).not.toContain('syntheticSourceFixture')
    expect(JSON.parse(failureText)).toMatchObject({ error: { code: 'LLM_PROVIDER_ERROR' } })
    summarize.mockResolvedValueOnce({
      text: JSON.stringify({ ...MODEL_DRAFT, decision: 'const syntheticSourceFixture = 737' }),
      modelId: 'fixture', provider: 'test', tokensUsed: 42, isFaux: false,
    })
    const echoed = await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)
    expect(echoed.status).toBe(422)
    expect(await echoed.text()).not.toContain('syntheticSourceFixture')
    expect(await (await apiRequest('/api/v1/sources', ownerJwt)).json()).toEqual(before)
    expect(await (await apiRequest('/api/v1/jobs', ownerJwt)).json()).toEqual(beforeJobs)
  })

  it('binds desktop authorization to the local session verifier and spends the code once', async () => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authorize = await apiRequest(DESKTOP_AUTH_AUTHORIZE_PATH, ownerJwt, 'POST', {
      challenge,
      deviceName: 'Fixture workstation',
    })
    expect(authorize.status).toBe(201)
    const { code, expiresAt } = DesktopAuthAuthorizeResultSchema.parse(await authorize.json())
    expect(new Date(expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(120_000)

    const exchange = (body: unknown) => app.request(DESKTOP_AUTH_TOKEN_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    // A borrowed or forged link yields a code the attacker cannot spend:
    // without the verifier that never left the desktop, exchange fails and
    // does not consume the code.
    const forged = await exchange({ code, verifier: randomBytes(32).toString('base64url') })
    expect(forged.status).toBe(401)

    const exchanged = await exchange({ code, verifier })
    expect(exchanged.status).toBe(200)
    const { token, accountLabel } = DesktopAuthTokenResultSchema.parse(await exchanged.json())
    expect(accountLabel).toBe('Git collector fixture')
    summarize.mockResolvedValueOnce({
      text: JSON.stringify(MODEL_DRAFT), modelId: 'fixture', provider: 'test', tokensUsed: 42, isFaux: false,
    })
    expect((await apiRequest(GIT_SUMMARY_INGEST_PATH, token, 'POST', SAMPLE_INPUT)).status).toBe(201)

    // One-time: replaying the same code and verifier mints nothing.
    expect((await exchange({ code, verifier })).status).toBe(401)
    // Authorizing requires a signed-in user, not a collector token.
    expect((await apiRequest(DESKTOP_AUTH_AUTHORIZE_PATH, token, 'POST', {
      challenge,
      deviceName: 'Fixture workstation',
    })).status).toBe(401)
  })
})
