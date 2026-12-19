import { and, asc, desc, eq, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { runPiSubLoopTask, type ModelRouteSpec } from '@zhizhi/agent-runtime'
import { asBrand, mintId, mintJobId, type CardId, type TopicRunId, type TopicSuggestionId } from '@zhizhi/brand'
import {
  WikiCardIdSchema, WikiTopicRunIdSchema, WikiTopicRunSchema, type TenantContext, type WikiTopicDecision, type WikiTopicRun,
} from '@zhizhi/contracts'
import {
  asyncJobs, userApiKeys, wikiTopicChanges as changes, wikiTopicRuns as runs, wikiTopics, withTenant,
} from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { DbJobQueue, JobRecord } from '@zhizhi/jobs'
import type { WikiWorkerDeps } from './summary-worker.ts'
import { applyTopics } from './topic-apply.ts'
import { prepareTopicInput, revisionOf, type Change } from './topic-input.ts'
import { askTopics, reserveTokens } from './topic-model.ts'
import { decideSuggestion, listSuggestions } from './topic-suggestions.ts'
import { refreshTopicEmbedding } from './wiki-embedding.ts'
import { readSubLoopModelRoute, withWikiRead, withWikiWrite, type WikiTransaction } from './wiki-store.ts'

interface Dependencies extends WikiWorkerDeps {
  jobs: DbJobQueue
  tokenBudget: number
  checkRoute: (route: ModelRouteSpec) => void
}

const Payload = z.union([z.strictObject({ runId: WikiTopicRunIdSchema }), z.strictObject({ cardId: WikiCardIdSchema })])
type Task = z.infer<typeof Payload>

function pending(tenant: TenantContext) {
  return and(eq(changes.userId, tenant.userId), eq(changes.done, false))
}

function active(tenant: TenantContext, runId: TopicRunId) {
  return and(eq(runs.userId, tenant.userId), eq(runs.id, runId), eq(runs.status, 'running'))
}

function scope(tenant: TenantContext, task: Task, through: number) {
  return and(pending(tenant), 'runId' in task ? or(lte(changes.seq, through), eq(changes.runId, task.runId))
    : and(eq(changes.kind, 'card'), eq(changes.objectId, task.cardId)))
}

async function claimCurrent(tx: WikiTransaction, tenant: TenantContext, job: JobRecord) {
  const [row] = await tx.select({ id: asyncJobs.id }).from(asyncJobs).where(and(
    eq(asyncJobs.userId, tenant.userId), eq(asyncJobs.id, job.id), eq(asyncJobs.status, 'running'),
    eq(asyncJobs.attempts, job.attempts),
  )).for('update')
  return Boolean(row)
}

// Resolve cards first, then reverse matches, then guides from leaves to roots.
async function nextChange(tx: WikiTransaction, tenant: TenantContext, task: Task, through: number) {
  const filter = scope(tenant, task, through)
  for (const kind of ['card', 'match'] as const) {
    const [change] = await tx.select().from(changes).where(and(filter, eq(changes.kind, kind)))
      .orderBy(desc(changes.seq)).limit(1)
    if (change) return change
  }
  if ('cardId' in task) return undefined
  const reviews = await tx.selectDistinctOn([changes.objectId]).from(changes).where(and(filter, eq(changes.kind, 'review')))
    .orderBy(asc(changes.objectId), desc(changes.seq))
  if (reviews.length < 2) return reviews[0]
  const topics = await tx.select({ id: wikiTopics.id, parent: wikiTopics.parentTopicId }).from(wikiTopics)
    .where(eq(wikiTopics.userId, tenant.userId))
  const parents = new Map(topics.map(t => [t.id, t.parent]))
  function depth(id: string) {
    const path = new Set<string>()
    let current: string | null | undefined = id
    while (current && !path.has(current)) {
      path.add(current)
      current = parents.get(current)
    }
    return path.size
  }
  return reviews.sort((a, b) => depth(b.objectId) - depth(a.objectId) || b.seq - a.seq)[0]
}

async function advance(
  tx: WikiTransaction, tenant: TenantContext, task: Task, through: number, change: Change, next: object | null,
) {
  // Coalesce only committed input up to this snapshot and changes caused by this run.
  const same = and(scope(tenant, task, through), eq(changes.kind, change.kind), eq(changes.objectId, change.objectId))
  await tx.update(changes).set({ done: true }).where(same)
  if (next) {
    await tx.update(changes).set({ done: false, payload: next })
      .where(and(eq(changes.userId, tenant.userId), eq(changes.seq, change.seq)))
  }
}

async function statusOf(tx: WikiTransaction, tenant: TenantContext, id?: TopicRunId | null): Promise<WikiTopicRun> {
  const [run] = id === null ? [] : await tx.select().from(runs).where(and(eq(runs.userId, tenant.userId), id ? eq(runs.id, id) : undefined))
    .orderBy(desc(runs.createdAt), desc(runs.id)).limit(1)
  if (id && !run) throw new ZhizhiError({ code: 'NOT_FOUND', message: '找不到本次整理' })
  const remaining = await tx.$count(changes, pending(tenant))
  const suggestions = await listSuggestions(tx, tenant)
  return WikiTopicRunSchema.parse({ ...run, id: run?.id ?? null, status: run?.status ?? 'idle',
    assigned: run?.assigned ?? 0, created: run?.created ?? 0, guides: run?.guides ?? 0,
    tokens: run?.tokens ?? 0, processed: run?.processed ?? 0, remaining, suggestions,
    message: run?.message ?? (remaining ? '有变化待整理' : '暂无需要整理的变化') })
}

export class WikiTopicManager {
  constructor(private readonly deps: Dependencies) {
    deps.jobs.registerHandler('wiki_topics', async (job, tenant, report) => {
      const task = Payload.parse(job.payload)
      try {
        const progress = await this.step(tenant, task, job)
        if (progress !== 'stop' && 'runId' in task) {
          await report(Math.max(job.progress, progress))
          return { continue: true }
        }
        return { status: 'finished' }
      } catch (error) {
        if (!('runId' in task)) throw new ZhizhiError({ code: 'JOB_FAILED', message: '自动归类未完成，可在知识库继续整理' })
        await withWikiWrite(deps.dbHandle, deps.storage, tenant, async (tx) => {
          if (!await claimCurrent(tx, tenant, job)) return
          const message = error instanceof ZhizhiError && error.code === 'VALIDATION_FAILED'
            ? '请检查资料整理模型的服务地址和配置。' : '本轮未完成，已保存进度。请检查资料整理模型后继续。'
          await tx.update(runs).set({ status: 'partial', message }).where(active(tenant, task.runId))
        })
        return { status: 'partial' }
      }
    })
  }

  readonly scheduleCard = async (tenant: TenantContext, cardId: CardId) => {
    const configured = await withTenant(this.deps.dbHandle, tenant, db => db.$count(userApiKeys,
      and(eq(userApiKeys.userId, tenant.userId), eq(userApiKeys.scene, 'sub_loop'))))
    if (configured) await this.deps.jobs.enqueue(tenant, { jobType: 'wiki_topics', payload: { cardId },
      dedupeKey: 'topic-card:' + cardId, maxAttempts: 1 })
  }

  get(tenant: TenantContext, id?: TopicRunId) {
    return withWikiRead(this.deps.dbHandle, tenant, tx => statusOf(tx, tenant, id))
  }

  async decide(tenant: TenantContext, id: TopicSuggestionId, input: WikiTopicDecision) {
    await decideSuggestion(this.deps, tenant, id, input)
    return this.get(tenant)
  }

  start(tenant: TenantContext) {
    return withWikiWrite(this.deps.dbHandle, this.deps.storage, tenant, async (tx) => {
      const { userId } = tenant
      const [existing] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.userId, userId), eq(runs.status, 'running')))
      if (existing) return statusOf(tx, tenant, asBrand<TopicRunId>(existing.id))
      const [last] = await tx.select({ seq: changes.seq }).from(changes).where(pending(tenant)).orderBy(desc(changes.seq)).limit(1)
      if (!last) return statusOf(tx, tenant, null)
      const runId = mintId<TopicRunId>('trn')
      await tx.insert(runs).values({ userId, id: runId, through: last.seq, status: 'running' })
      // Publish the batch and its queue entry atomically, even on concurrent clicks.
      await tx.insert(asyncJobs).values({ id: mintJobId(), userId, jobType: 'wiki_topics', dedupeKey: 'topic-run:' + runId,
        payloadJson: { runId }, maxAttempts: 1 })
      return statusOf(tx, tenant, runId)
    })
  }

  private async step(tenant: TenantContext, task: Task, job: JobRecord) {
    const { dbHandle, storage, decryptSecret, tokenBudget, runSubLoop = runPiSubLoopTask, embeddingProvider } = this.deps
    const runId = 'runId' in task ? task.runId : undefined
    const prepared = await withWikiWrite(dbHandle, storage, tenant, async (tx) => {
      if (!await claimCurrent(tx, tenant, job)) return 'stop' as const
      const [run] = runId ? await tx.select().from(runs).where(active(tenant, runId)) : []
      if (runId && !run) return 'stop' as const
      const through = run?.through ?? 0
      const change = await nextChange(tx, tenant, task, through)
      if (!change) {
        if (runId) await tx.update(runs).set({ status: 'completed', message: '本轮整理完成' }).where(active(tenant, runId))
        return 'stop' as const
      }
      const page = await prepareTopicInput(tx, storage, tenant, change, runId)
      if (!page) {
        await advance(tx, tenant, task, through, change, null)
        return 0
      }
      const route = await readSubLoopModelRoute(tx, tenant, decryptSecret)
      if (!route) {
        if (runId) await tx.update(runs).set({ status: 'partial', message: '请先在设置里配置资料整理模型，再继续整理。' })
          .where(active(tenant, runId))
        return 'stop' as const
      }
      this.deps.checkRoute(route)
      const { input } = page
      let reserved = reserveTokens(input)
      if (run && runId) {
        while (reserved + run.tokens > tokenBudget && input.cards.length > 1) {
          input.cards.pop()
          reserved = reserveTokens(input)
        }
        if (reserved + run.tokens > tokenBudget) {
          await tx.update(runs).set({ status: 'partial', message: '已达到本轮 Token 预算，下次从这里继续。' }).where(active(tenant, runId))
          return 'stop' as const
        }
        await tx.update(runs).set({ tokens: run.tokens + reserved }).where(active(tenant, runId))
      }
      return { route, page, change, run, through, revision: await revisionOf(tx, tenant, input) }
    })
    if (typeof prepared !== 'object') return prepared
    const { route, page, change, run, through, revision } = prepared
    const { input } = page
    const { output, tokens } = await askTopics(runSubLoop, route, input)
    if (input.mode === 'review' && (page.hasChildren || input.cards.length) && !output.guide) {
      throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: '模型缺少主题导读，请继续整理。' })
    }
    const embeddings = await withWikiWrite(dbHandle, storage, tenant, async (tx, files) => {
      if (!await claimCurrent(tx, tenant, job)) return null
      const [current] = await tx.select({ seq: changes.seq }).from(changes)
        .where(and(scope(tenant, task, through), eq(changes.seq, change.seq)))
      if (!current || revision !== await revisionOf(tx, tenant, input)) {
        if (runId) await tx.update(runs).set({ status: 'partial', message: '整理期间内容有变动，已保留进度，请继续整理。' })
          .where(active(tenant, runId))
        return null
      }
      const next = page.nextPage(output.guide)
      const result = await applyTopics(tx, files, storage, tenant, input, output, runId,
        !next && (page.hasChildren || input.cards.length > 0))
      await advance(tx, tenant, task, through, change, next)
      if (run && runId) {
        await tx.update(runs).set({
          processed: run.processed + Math.max(1, input.cards.length),
          tokens: run.tokens + tokens,
          assigned: run.assigned + result.assignments.length,
          assignments: sql`${runs.assignments} || ${JSON.stringify(result.assignments)}::jsonb`,
          created: run.created + result.created,
          guides: run.guides + result.embeddings.length,
        }).where(active(tenant, runId))
      }
      return result.embeddings
    })
    if (!embeddings) return 'stop' as const
    if (embeddingProvider) {
      for (const topic of embeddings) await refreshTopicEmbedding(dbHandle, tenant, embeddingProvider, topic, storage)
    }
    return Math.min(99, Math.floor(100 * ((run?.tokens ?? 0) + tokens) / tokenBudget))
  }
}
