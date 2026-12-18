import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { CardId } from '@zhizhi/brand'
import type { EmbeddingProvider } from '@zhizhi/cap-embedding'
import { WIKI_EMBEDDING_DIMENSIONS, type TenantContext, type WikiTopic } from '@zhizhi/contracts'
import { users, wikiCards, wikiTopics, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import type { StorageProvider } from '@zhizhi/storage'
import { extractFallbackSummary } from './summary-utils.ts'
import { ownedCard, ownedTopic, readTopicMarkdown, type WikiTransaction } from './wiki-store.ts'

export interface CardEmbeddingSnapshot {
  readonly id: CardId
  readonly currentVersionNo: number
  readonly title: string
  readonly summary: string
  readonly bodyMarkdown: string
}

const EmbeddingSchema = z.array(z.number()).length(WIKI_EMBEDDING_DIMENSIONS).refine(vector => vector.some(value => value !== 0))

export function buildCardEmbeddingText(title: string, summary: string, bodyMarkdown: string): string {
  return `标题：${title}\n简介：${summary}\n\n${bodyMarkdown}`
}

export function buildTopicEmbeddingText(title: string, guideMarkdown: string): string {
  return `主题：${title}\n导读：${guideMarkdown}`
}

export async function embedWikiText(provider: EmbeddingProvider, text: string): Promise<number[] | null> {
  if (!provider.isEnabled) return null
  try {
    const [vector] = await provider.embed([text])
    return EmbeddingSchema.parse(vector)
  } catch (error) {
    const code = error instanceof ZhizhiError ? error.code : error instanceof z.ZodError ? 'SCHEMA_INVALID' : 'LLM_PROVIDER_ERROR'
    console.warn('Wiki embedding unavailable; continuing without a vector', { providerId: provider.providerId, code })
    return null
  }
}

export async function refreshCardEmbedding(
  dbHandle: DatabaseHandle, tenant: TenantContext, provider: EmbeddingProvider, card: CardEmbeddingSnapshot,
): Promise<void> {
  const summary = card.summary || extractFallbackSummary(card.bodyMarkdown)
  const embedding = await embedWikiText(provider, buildCardEmbeddingText(card.title, summary, card.bodyMarkdown))
  if (!embedding) return
  await withTenant(dbHandle, tenant, async (db) => {
    await db.update(wikiCards).set({ embedding }).where(and(
      ownedCard(tenant, card.id), eq(wikiCards.currentVersionNo, card.currentVersionNo),
      eq(wikiCards.title, card.title), eq(wikiCards.summary, card.summary),
    ))
  })
}

export async function refreshTopicEmbedding(
  dbHandle: DatabaseHandle, tenant: TenantContext, provider: EmbeddingProvider, topic: WikiTopic, storage: StorageProvider,
): Promise<void> {
  const embedding = await embedWikiText(provider, buildTopicEmbeddingText(topic.title, topic.guideMarkdown))
  if (!embedding) return
  await withTenant(dbHandle, tenant, db => db.transaction(async (tx: WikiTransaction) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, tenant.userId)).for('no key update')
    const [current] = await tx.select({ filePath: wikiTopics.filePath }).from(wikiTopics)
      .where(and(ownedTopic(tenant, topic.id), eq(wikiTopics.title, topic.title)))
    if (!current) return
    const { guideMarkdown } = await readTopicMarkdown(storage, tenant, current.filePath, topic.id)
    if (guideMarkdown !== topic.guideMarkdown) return
    await tx.update(wikiTopics).set({ embedding }).where(ownedTopic(tenant, topic.id))
  }))
}
