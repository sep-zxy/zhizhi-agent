import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mintUserId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { createDatabase, users, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { DbJobQueue } from '@zhizhi/jobs'

describe('DbJobQueue background worker', () => {
  let dbHandle: DatabaseHandle

  beforeAll(async () => {
    dbHandle = await createDatabase({ databaseUrl: 'memory://' })
    await dbHandle.bootstrap()
  })

  afterAll(async () => {
    await dbHandle.close()
  })

  async function seedUser(role: 'user' | 'admin' = 'user'): Promise<TenantContext> {
    const tenant: TenantContext = { userId: mintUserId(), role }
    await withTenant(dbHandle, tenant, async (db) => {
      await db.insert(users).values({
        id: tenant.userId,
        email: `${tenant.userId}@zhizhi.dev`,
        displayName: 'Worker Test',
        passwordHash: 'unused',
        role,
      })
    })
    return tenant
  }

  it('reports skipped quiz generation in the compact task feed without exposing the full result', async () => {
    const tenant = await seedUser()
    const queue = new DbJobQueue(dbHandle)
    queue.registerHandler('card_auto_quiz', async () => ({ generated: 0, skippedReason: 'model_unavailable' }))
    const job = await queue.enqueue(tenant, { jobType: 'card_auto_quiz', payload: {} })
    await queue.runNextForTenant(tenant, job)
    const [summary] = await queue.listByTenant(tenant, 'progress')
    expect(summary?.result).toEqual({ skippedReason: 'model_unavailable' })
  })

  it('consumes queued jobs across tenants via startWorker while preserving TenantContext isolation', async () => {
    const tenantA = await seedUser('user')
    const tenantB = await seedUser('admin')
    const queue = new DbJobQueue(dbHandle)

    const seen: Array<{ userId: string; role: string; tag: string }> = []
    queue.registerHandler('ingest_sub_loop', async (job, tenant, reportProgress) => {
      await reportProgress(50)
      seen.push({ userId: tenant.userId, role: tenant.role, tag: String(job.payload['tag'] ?? '') })
      return { ok: true, owner: tenant.userId }
    })

    const jobA = await queue.enqueue(tenantA, { jobType: 'ingest_sub_loop', payload: { tag: 'first' } })
    const jobB = await queue.enqueue(tenantB, { jobType: 'ingest_sub_loop', payload: { tag: 'second' } })

    const stop = queue.startWorker({ pollIntervalMs: 50 })
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3_000
        const check = async (): Promise<void> => {
          const recA = await queue.getByIdForTenant(tenantA, jobA)
          const recB = await queue.getByIdForTenant(tenantB, jobB)
          if (recA?.status === 'succeeded' && recB?.status === 'succeeded') {
            resolve()
            return
          }
          if (Date.now() > deadline) {
            reject(new Error('Timed out waiting for background worker to finish jobs'))
            return
          }
          setTimeout(() => {
            void check()
          }, 30)
        }
        void check()
      })
    } finally {
      stop()
    }

    expect(seen).toEqual([
      { userId: tenantA.userId, role: 'user', tag: 'first' },
      { userId: tenantB.userId, role: 'admin', tag: 'second' },
    ])

    const crossRead = await queue.getByIdForTenant(tenantA, jobB)
    expect(crossRead).toBeNull()
  })

  it('cancels a running job and retries it without accepting its previous result', async () => {
    const tenant = await seedUser()
    const queue = new DbJobQueue(dbHandle)
    let signalStarted = (): void => { throw new Error('Test start notifier is unavailable') }
    const started = new Promise<void>((resolve) => { signalStarted = resolve })
    queue.registerHandler('ingest_sub_loop', async (job, _tenant, _progress, signal) => {
      if (job.attempts === 1) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
          signalStarted()
        })
        return { discarded: true }
      }
      return { retried: true }
    })
    const jobId = await queue.enqueue(tenant, { jobType: 'ingest_sub_loop', payload: {} })
    const job = queue.runNextForTenant(tenant, jobId)
    await started
    expect(await queue.cancel(tenant, jobId)).toMatchObject({ status: 'cancelled' })
    expect(await job).toMatchObject({ status: 'cancelled', result: null })
    expect(await queue.retry(tenant, jobId)).toMatchObject({ status: 'queued', attempts: 1, progress: 0 })
    expect(await queue.runNextForTenant(tenant, jobId)).toMatchObject({ status: 'succeeded', attempts: 2, result: { retried: true } })
  })

  it('claims a requested job once without running a different tenant’s job or an older job', async () => {
    const owner = await seedUser()
    const other = await seedUser()
    const queue = new DbJobQueue(dbHandle)
    let runs = 0
    queue.registerHandler('ingest_sub_loop', async () => ({ run: ++runs }))
    const older = await queue.enqueue(owner, { jobType: 'card_auto_summary', payload: {} })
    const target = await queue.enqueue(owner, { jobType: 'ingest_sub_loop', payload: {} })

    expect(await queue.runNextForTenant(other, target)).toBeNull()
    const claims = await Promise.all([queue.runNextForTenant(owner, target), queue.runNextForTenant(owner, target)])
    expect(claims.filter(claim => claim !== null)).toEqual([expect.objectContaining({ id: target, attempts: 1, status: 'succeeded' })])
    expect(runs).toBe(1)
    expect(await queue.getByIdForTenant(owner, older)).toMatchObject({ status: 'queued', attempts: 0 })
  })
})
