import { and, asc, desc, eq, or, sql, type SQL } from 'drizzle-orm'
import { SourceSummaryPageSchema, type SourceSummaryQuery, type TenantContext } from '@zhizhi/contracts'
import { rawSources, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'

const meta = rawSources.frontmatterJson
const guide = sql`${meta}->>'readingGuide'`
const drafts = sql`jsonb_array_elements(${meta}->'wikiCardDrafts') draft where draft->>'savedCardId' is null`
export const pendingSource = and(eq(rawSources.disposition, 'wiki_card'), sql`exists (select 1 from ${drafts})`)
const filters = {
  all: undefined,
  videos: eq(rawSources.sourceType, 'video_note'),
  articles: eq(rawSources.sourceType, 'web_article'),
  files: eq(rawSources.sourceType, 'local_file'),
  excerpts: eq(rawSources.sourceType, 'chat_excerpt'),
  drafts: pendingSource,
}

function countMatching(predicate: SQL | undefined) {
  return predicate ? sql<number>`(count(*) filter (where ${predicate}))::int` : sql<number>`count(*)::int`
}

function sourcePreview(fragment: string) {
  const content = fragment.replace(/^# [^\n]+\n+/, '')
    .replace(/^## 视频基本信息[^\n]*\n(?:(?!## )[^\n]*\n)*/, '')
    .replace(/^(?:来源：.*|作者：.*|## 正文与字幕)$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*(?:\)|$)/g, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ').trim()
  return Array.from(content).slice(0, 180).join('')
}

export function readSourceSummaries(
  dbHandle: DatabaseHandle, tenant: TenantContext, { q, sort, filter, page, pageSize }: SourceSummaryQuery,
) {
  const match = (field: SQL | typeof rawSources.title | typeof rawSources.standardMarkdown) =>
    sql`strpos(lower(${field}), lower(${q}))`
  const guideMatch = sql`${match(guide)} > 0`
  const scope = and(
    eq(rawSources.userId, tenant.userId),
    q ? or(sql`${match(rawSources.title)} > 0`, guideMatch, sql`${match(rawSources.standardMarkdown)} > 0`) : undefined,
  )
  const useGuide = q ? guideMatch : sql`${guide} is not null`
  const excerpt = (field: SQL | typeof rawSources.standardMarkdown) => q
    ? sql`substring(${field} from greatest(1, ${match(field)} - 26) for 180)`
    : sql`left(${field}, 1024)`
  const by = sort === 'oldest' ? asc : desc

  // 筛选计数与当前页共用快照，避免采集完成或保存候选卡时两者错位。
  return withTenant(dbHandle, tenant, db => db.transaction(async (tx) => {
    const [counts] = await tx.select({
      all: countMatching(filters.all),
      videos: countMatching(filters.videos),
      articles: countMatching(filters.articles),
      files: countMatching(filters.files),
      excerpts: countMatching(filters.excerpts),
      drafts: countMatching(filters.drafts),
    }).from(rawSources).where(scope)
    if (!counts) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: '未取得来源统计' })

    const rows = await tx.select({
      id: rawSources.id, title: rawSources.title, pluginId: rawSources.pluginId,
      sourceType: rawSources.sourceType, disposition: rawSources.disposition,
      createdAt: rawSources.createdAt, updatedAt: rawSources.updatedAt,
      hasGuide: sql<boolean>`${guide} is not null`,
      pendingCount: sql<number>`case when ${rawSources.disposition} = 'wiki_card'
        then (select count(*)::int from ${drafts}) else 0 end`,
      assetCount: sql<number>`coalesce(jsonb_array_length(${meta}->'assets'), 0)`,
      thumbnailUrl: sql<string | null>`(select asset->>'url' from jsonb_array_elements(${meta}->'assets') asset
        where starts_with(asset->>'url', ${`asset://u/${tenant.userId}/assets/`})
          and asset->>'url' ~* '/[a-z0-9_-]+[.](webp|png|jpe?g|gif|avif)$' limit 1)`,
      summaryFrom: sql<string>`case when ${useGuide} then 'guide' else 'original' end`,
      summary: sql<string>`case when ${useGuide} then ${excerpt(guide)} else ${excerpt(rawSources.standardMarkdown)} end`,
    }).from(rawSources).where(and(scope, filters[filter]))
      .orderBy(by(sort === 'updated' ? rawSources.updatedAt : rawSources.createdAt), by(rawSources.id))
      .limit(pageSize).offset((page - 1) * pageSize)

    const sources = rows.map(({ thumbnailUrl, createdAt, updatedAt, summary, ...row }) => ({
      ...row, summary: q ? summary : sourcePreview(summary), ...(thumbnailUrl ? { thumbnailUrl } : {}),
      createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
    }))
    const result = SourceSummaryPageSchema.safeParse({ sources, total: counts[filter], counts })
    if (!result.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: '来源目录格式无效', cause: result.error })
    return result.data
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' }))
}
