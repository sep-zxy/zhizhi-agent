import { and, asc, eq, lt, or, sql } from 'drizzle-orm'
import { asBrand, mintJobId, type JobId, type UserId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { asyncJobs, users, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'

export type ZhizhiJobType =
  | 'ingest_sub_loop'
  | 'card_auto_quiz'
  | 'card_diff_quiz'
  | 'card_auto_summary'
  | 'card_auto_link'
  | 'wiki_topics'

export interface EnqueueJobInput {
  readonly jobType: ZhizhiJobType
  readonly payload: Record<string, unknown>
  readonly dedupeKey?: string
  readonly maxAttempts?: number
}

export interface JobRecord {
  readonly id: JobId
  readonly jobType: ZhizhiJobType
  readonly status: string
  readonly progress: number
  readonly payload: Record<string, unknown>
  readonly result: Record<string, unknown> | null
  readonly errorText: string | null
  readonly attempts: number
}

export type JobHandler = (
  job: JobRecord,
  tenant: TenantContext,
  reportProgress: (percent: number) => Promise<void>,
  signal: AbortSignal,
) => Promise<Record<string, unknown>>

export interface JobWorkerOptions {
  readonly pollIntervalMs?: number
  readonly onError?: (err: unknown) => void
}

/**
 * 基于 async_jobs 表的轻量持久化异步队列（V1 零 Redis 依赖，重启不丢任务）。
 * 承载：AI 解析子循环、知识卡入库默认 2 道选择题、补卡/改卡判重增量出题。
 */
export class DbJobQueue {
  private readonly handlers = new Map<ZhizhiJobType, JobHandler>()
  private readonly running = new Map<JobId, AbortController>()
  private readonly dbHandle: DatabaseHandle

  constructor(dbHandle: DatabaseHandle) {
    this.dbHandle = dbHandle
  }

  hasHandler(jobType: ZhizhiJobType): boolean {
    return this.handlers.has(jobType)
  }

  registerHandler(jobType: ZhizhiJobType, handler: JobHandler): () => void {
    this.handlers.set(jobType, handler)
    return () => {
      if (this.handlers.get(jobType) === handler) {
        this.handlers.delete(jobType)
      }
    }
  }

  async enqueue(tenant: TenantContext, input: EnqueueJobInput): Promise<JobId> {
    return withTenant(this.dbHandle, tenant, async (db) => {
      if (input.dedupeKey) {
        const existing = await db
          .select({ id: asyncJobs.id })
          .from(asyncJobs)
          .where(and(eq(asyncJobs.userId, tenant.userId), eq(asyncJobs.dedupeKey, input.dedupeKey)))
          .limit(1)
        const hit = existing[0]
        if (hit) {
          return asBrand<JobId>(hit.id)
        }
      }

      const id = mintJobId()
      const [inserted] = await db.insert(asyncJobs).values({
        id,
        userId: tenant.userId,
        jobType: input.jobType,
        dedupeKey: input.dedupeKey ?? null,
        status: 'queued',
        progress: 0,
        payloadJson: input.payload,
        maxAttempts: input.maxAttempts ?? 3,
      }).onConflictDoNothing({ target: [asyncJobs.userId, asyncJobs.dedupeKey] }).returning()
      if (inserted) return id
      if (input.dedupeKey) {
        const [existing] = await db.select({ id: asyncJobs.id }).from(asyncJobs)
          .where(and(eq(asyncJobs.userId, tenant.userId), eq(asyncJobs.dedupeKey, input.dedupeKey)))
        if (existing) return asBrand<JobId>(existing.id)
      }
      throw new ZhizhiError({ code: 'CONFLICT', message: '任务已更新，请重试' })
    })
  }

  async listByTenant(tenant: TenantContext, view: 'full' | 'progress' = 'full'): Promise<JobRecord[]> {
    return withTenant(this.dbHandle, tenant, async (db) => {
      const rows = await db
        .select({
          id: asyncJobs.id, jobType: asyncJobs.jobType, status: asyncJobs.status, progress: asyncJobs.progress,
          errorText: asyncJobs.errorText, attempts: asyncJobs.attempts,
          payloadJson: view === 'full' ? asyncJobs.payloadJson : sql`jsonb_strip_nulls(jsonb_build_object(
            'input', jsonb_build_object('titleHint', ${asyncJobs.payloadJson} #>> '{input,titleHint}'),
            'pluginId', ${asyncJobs.payloadJson}->'pluginId', 'disposition', ${asyncJobs.payloadJson}->'disposition'))`,
          resultJson: view === 'full' ? asyncJobs.resultJson : sql`case when ${asyncJobs.resultJson} is not null
            then jsonb_strip_nulls(jsonb_build_object('sourceId', ${asyncJobs.resultJson}->'sourceId',
              'title', ${asyncJobs.resultJson} #>> '{document,frontmatter,title}',
              'skippedReason', ${asyncJobs.resultJson}->'skippedReason',
              'warnings', ${asyncJobs.resultJson}->'warnings')) end`,
        })
        .from(asyncJobs)
        .where(eq(asyncJobs.userId, tenant.userId))
        .orderBy(asc(asyncJobs.createdAt))

      return rows.map(row => ({
        id: asBrand<JobId>(row.id),
        jobType: row.jobType as ZhizhiJobType,
        status: row.status,
        progress: row.progress,
        payload: row.payloadJson as Record<string, unknown>,
        result: (row.resultJson as Record<string, unknown> | null) ?? null,
        errorText: row.errorText,
        attempts: row.attempts,
      }))
    })
  }

  async getByIdForTenant(tenant: TenantContext, jobId: JobId): Promise<JobRecord | null> {
    return withTenant(this.dbHandle, tenant, async (db) => {
      const rows = await db
        .select()
        .from(asyncJobs)
        .where(and(eq(asyncJobs.userId, tenant.userId), eq(asyncJobs.id, jobId)))
        .limit(1)
      const row = rows[0]
      if (!row) return null
      return {
        id: asBrand<JobId>(row.id),
        jobType: row.jobType as ZhizhiJobType,
        status: row.status,
        progress: row.progress,
        payload: row.payloadJson as Record<string, unknown>,
        result: (row.resultJson as Record<string, unknown> | null) ?? null,
        errorText: row.errorText,
        attempts: row.attempts,
      }
    })
  }

  async retry(tenant: TenantContext, jobId: JobId): Promise<JobRecord> {
    return this.transition(tenant, jobId, ['failed', 'cancelled'], {
      status: 'queued', progress: 0, resultJson: null, errorText: null,
      // 保留累计尝试次数。取消后重新入队时，旧 worker 不能匹配到新的执行批次。
      maxAttempts: sql`${asyncJobs.attempts} + 3`,
    })
  }

  async cancel(tenant: TenantContext, jobId: JobId): Promise<JobRecord> {
    const job = await this.transition(tenant, jobId, ['queued', 'running'], { status: 'cancelled', errorText: null })
    this.running.get(jobId)?.abort()
    return job
  }

  private async transition(
    tenant: TenantContext, jobId: JobId, from: readonly string[], changes: Parameters<ReturnType<DatabaseHandle['db']['update']>['set']>[0],
  ): Promise<JobRecord> {
    return withTenant(this.dbHandle, tenant, async (db) => {
      const scope = and(eq(asyncJobs.userId, tenant.userId), eq(asyncJobs.id, jobId))
      const [current] = await db.select().from(asyncJobs).where(scope)
      if (!current) throw new ZhizhiError({ code: 'NOT_FOUND', message: '任务不存在' })
      if (current.jobType === 'wiki_topics') {
        throw new ZhizhiError({ code: 'CONFLICT', message: '请从知识库的整理页查看进度或继续整理' })
      }
      if (!from.includes(current.status) || (current.status === 'cancelled' && this.running.has(jobId))) {
        throw new ZhizhiError({ code: 'CONFLICT', message: '当前任务状态无法执行此操作，请刷新后重试' })
      }
      const [row] = await db.update(asyncJobs).set({ ...changes, updatedAt: new Date() })
        .where(and(scope, eq(asyncJobs.status, current.status), eq(asyncJobs.attempts, current.attempts))).returning()
      if (!row) throw new ZhizhiError({ code: 'CONFLICT', message: '任务状态已更新，请刷新后重试' })
      return {
        id: jobId, jobType: row.jobType as ZhizhiJobType, status: row.status, progress: row.progress,
        payload: row.payloadJson as Record<string, unknown>, result: null, errorText: row.errorText, attempts: row.attempts,
      }
    })
  }

  /**
   * 消费当前租户的一条待执行任务（便于同步测试与后台 Worker 轮询共用）。
   */
  async runNextForTenant(tenant: TenantContext, jobId?: JobId): Promise<JobRecord | null> {
    const picked = await withTenant(this.dbHandle, tenant, db => db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(asyncJobs)
        .where(and(eq(asyncJobs.userId, tenant.userId), claimable(),
          jobId === undefined ? undefined : eq(asyncJobs.id, jobId)))
        .orderBy(asc(asyncJobs.createdAt), asc(asyncJobs.id))
        .limit(1)
        .for('update', { skipLocked: true })
      if (!row) return null

      const [claimed] = await tx
        .update(asyncJobs)
        .set({ status: 'running', attempts: row.attempts + 1, updatedAt: new Date() })
        .where(and(eq(asyncJobs.id, row.id), eq(asyncJobs.userId, tenant.userId),
          eq(asyncJobs.status, row.status), eq(asyncJobs.attempts, row.attempts)))
        .returning()
      if (!claimed) return null

      return {
        id: asBrand<JobId>(row.id),
        jobType: row.jobType as ZhizhiJobType,
        status: 'running',
        progress: row.progress,
        payload: row.payloadJson as Record<string, unknown>,
        result: null,
        errorText: null,
        attempts: row.attempts + 1,
        maxAttempts: row.maxAttempts,
      }
    }))

    if (!picked) return null

    const activeClaim = () => and(eq(asyncJobs.id, picked.id), eq(asyncJobs.userId, tenant.userId),
      eq(asyncJobs.status, 'running'), eq(asyncJobs.attempts, picked.attempts))
    const handler = this.handlers.get(picked.jobType)
    if (!handler) {
      const errMsg = `No handler registered for job type "${picked.jobType}"`
      await withTenant(this.dbHandle, tenant, async (db) => {
        await db
          .update(asyncJobs)
          .set({ status: 'failed', errorText: errMsg, updatedAt: new Date() })
          .where(activeClaim())
      })
      throw new ZhizhiError({ code: 'JOB_FAILED', message: errMsg })
    }

    const controller = new AbortController()
    this.running.set(picked.id, controller)
    try {
      const result = await handler(picked, tenant, async (percent) => {
        controller.signal.throwIfAborted()
        const clamped = Math.max(0, Math.min(100, Math.round(percent)))
        const [active] = await withTenant(this.dbHandle, tenant, async (db) => {
          return db
            .update(asyncJobs)
            .set({ progress: clamped, updatedAt: new Date() })
            .where(activeClaim()).returning()
        })
        if (!active) controller.abort()
        controller.signal.throwIfAborted()
      }, controller.signal)

      // A single worker serves all accounts. Yield between pages of a topic run.
      if (picked.jobType === 'wiki_topics' && result['continue'] === true) {
        await withTenant(this.dbHandle, tenant, async (db) => {
          await db.update(asyncJobs).set({ status: 'queued', createdAt: new Date(), updatedAt: new Date() }).where(activeClaim())
        })
        return await this.getByIdForTenant(tenant, picked.id)
      }
      const [finished] = await withTenant(this.dbHandle, tenant, async (db) => {
        return db
          .update(asyncJobs)
          .set({ status: 'succeeded', progress: 100, resultJson: result, errorText: null, updatedAt: new Date() })
          .where(activeClaim()).returning()
      })
      return finished ? { ...picked, status: 'succeeded', progress: 100, result } : await this.getByIdForTenant(tenant, picked.id)
    } catch (err) {
      if (controller.signal.aborted) return await this.getByIdForTenant(tenant, picked.id)
      const message = err instanceof Error ? err.message : String(err)
      const nextStatus = picked.attempts < picked.maxAttempts ? 'queued' : 'failed'
      const [finished] = await withTenant(this.dbHandle, tenant, async (db) => {
        return db
          .update(asyncJobs)
          .set({ status: nextStatus, errorText: message, updatedAt: new Date() })
          .where(activeClaim()).returning()
      })
      return finished ? { ...picked, status: nextStatus, errorText: message } : await this.getByIdForTenant(tenant, picked.id)
    } finally {
      this.running.delete(picked.id)
    }
  }

  /**
   * 后台 Worker 单步调度：按入队时间捞取最早一条 queued 任务的所属租户，
   * 构造完整 TenantContext 后完全委托给 `runNextForTenant()` 在租户隔离内执行。
   */
  async runNextPending(): Promise<JobRecord | null> {
    const queued = await this.dbHandle.db
      .select({ userId: asyncJobs.userId })
      .from(asyncJobs)
      .where(claimable())
      .orderBy(asc(asyncJobs.createdAt))
      .limit(1)

    const nextRow = queued[0]
    if (!nextRow) return null

    const userId = asBrand<UserId>(nextRow.userId)
    const userRows = await this.dbHandle.db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    const role: TenantContext['role'] = userRows[0]?.role === 'admin' ? 'admin' : 'user'

    return this.runNextForTenant({ userId, role })
  }

  /**
   * 启动进程内轻量后台 Worker 轮询循环，返回 disposer 用于优雅停机。
   * 串行非重入调度，兼容嵌入式 PGlite 与 PostgreSQL，零额外队列中间件依赖。
   */
  startWorker(options: JobWorkerOptions = {}): () => void {
    const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1_000)
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const schedule = (delayMs: number): void => {
      if (stopped) return
      timer = setTimeout(() => {
        void tick()
      }, delayMs)
      timer.unref?.()
    }

    const tick = async (): Promise<void> => {
      if (stopped) return
      let ranJob = false
      try {
        const processed = await this.runNextPending()
        ranJob = processed !== null
      } catch (err) {
        options.onError?.(err)
      }
      schedule(ranJob ? 10 : pollIntervalMs)
    }

    schedule(pollIntervalMs)

    return () => {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
  }
}

// Topic workers renew before each bounded model request. An interrupted job can resume
// from its persisted cursor, with the new attempt number fencing out the old worker.
function claimable() {
  return or(eq(asyncJobs.status, 'queued'), and(eq(asyncJobs.jobType, 'wiki_topics'), eq(asyncJobs.status, 'running'),
    lt(asyncJobs.updatedAt, new Date(Date.now() - 5 * 60_000))))
}
