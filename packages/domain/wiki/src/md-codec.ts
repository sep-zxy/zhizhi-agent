import { createHash } from 'node:crypto'
import { parse, stringify } from 'yaml'
import { z, type ZodType } from 'zod'
import type { CardId, TopicId, UserId } from '@zhizhi/brand'
import { WikiCardIdSchema, WikiCardKindSchema, WikiSourceRefSchema, type WikiCardKind, type WikiSourceRef } from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'

export const WIKI_MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8'

const cardDirectories: Record<WikiCardKind, string> = {
  entity: 'entities',
  concept: 'concepts',
  playbook: 'playbooks',
}

export function wikiSlug(title: string, fallback: string): string {
  const slug = title.trim().replace(/\s+/gu, '-').replace(/[^\p{L}\p{N}-]/gu, '')
  return [...slug].slice(0, 40).join('').replace(/^-+|-+$/g, '') || fallback
}

export function buildCardFilePath(userId: UserId, cardKind: WikiCardKind, title: string, cardId: CardId): string {
  return `u/${userId}/wiki/${cardDirectories[cardKind]}/${wikiSlug(title, 'card')}-${cardId}.md`
}

export function buildVersionHistoryFilePath(userId: UserId, cardId: CardId, versionNo: number): string {
  return `u/${userId}/wiki/.history/${cardId}/v${versionNo}.md`
}

export function hashMarkdown(markdown: string): string {
  return createHash('sha256').update(markdown, 'utf8').digest('hex')
}

export function markdownTitle(title: string): string {
  return title.trim().replace(/[\r\n]+/g, ' ')
}

export function sectionMarker(name: string, ...text: string[]): string {
  let suffix = ''
  while (text.some(value => value.includes(`<!-- zhizhi:${name}${suffix} -->`))) suffix += '-'
  return `<!-- zhizhi:${name}${suffix} -->`
}

export function splitWikiSection(body: string, marker: string, heading: string): { before: string; after: string } | undefined {
  const markerStart = body.indexOf(marker)
  if (markerStart < 0) return undefined
  const beforeMarker = body.slice(0, markerStart)
  const separator = /\r?\n\r?\n$/.exec(beforeMarker)
  const following = /^\r?\n([^\r\n]+)(?:\r?\n|$)/.exec(body.slice(markerStart + marker.length))
  if (!separator || following?.[1] !== `## ${heading}`) return undefined
  return {
    before: beforeMarker.slice(0, separator.index),
    after: body.slice(markerStart + marker.length + following[0].length),
  }
}

export function serializeWikiMarkdown(header: object, body: string): string {
  return `---\n${stringify(header, { lineWidth: 0 })}---\n\n${body}\n`
}

export function parseWikiMarkdown<T>(markdown: string, schema: ZodType<T>): { header: T; body: string } {
  const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n){2}/.exec(markdown)
  if (!frontmatter?.[1]) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Wiki Markdown frontmatter is missing' })
  try {
    const value: unknown = parse(frontmatter[1], { maxAliasCount: 0 })
    return {
      header: schema.parse(value),
      body: markdown.slice(frontmatter[0].length).replace(/\r?\n$/, ''),
    }
  } catch (cause) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid Wiki Markdown frontmatter', cause })
  }
}

const CardHeaderSchema = z.object({
  id: WikiCardIdSchema,
  kind: WikiCardKindSchema,
  title: z.string(),
  summary: z.string(),
  version: z.int().positive(),
  topics: z.array(z.string()),
  sources: z.array(WikiSourceRefSchema),
  updated_at: z.iso.datetime(),
  body_has_title: z.literal(true).optional(),
  note_marker: z.string().min(1).optional(),
})

interface CardMarkdownInput {
  readonly id: CardId
  readonly kind: WikiCardKind
  readonly title: string
  readonly summary: string
  readonly version: number
  readonly topics: readonly { id: TopicId; title: string }[]
  readonly sources: readonly WikiSourceRef[]
  readonly updatedAt: Date | string
  readonly bodyMarkdown: string
  readonly personalNote?: string | null
}

export function serializeCardMarkdown(card: CardMarkdownInput): string {
  const title = `# ${markdownTitle(card.title)}`
  const firstLine = card.bodyMarkdown.split(/\r?\n/, 1)[0]
  const bodyHasTitle = firstLine === title
  const marker = card.personalNote?.trim() ? sectionMarker('personal-note', card.bodyMarkdown, card.personalNote) : undefined
  const body = `${bodyHasTitle ? '' : `${title}\n\n`}${card.bodyMarkdown}`
  return serializeWikiMarkdown({
    id: card.id,
    kind: card.kind,
    title: card.title,
    summary: card.summary,
    version: card.version,
    topics: card.topics.map(topic => `${topic.id} (${topic.title})`),
    sources: card.sources,
    updated_at: typeof card.updatedAt === 'string' ? card.updatedAt : card.updatedAt.toISOString(),
    ...(bodyHasTitle ? { body_has_title: true } : {}),
    ...(marker ? { note_marker: marker } : {}),
  }, marker ? `${body}\n\n${marker}\n## 个人心得\n${card.personalNote}` : body)
}

export function parseCardMarkdown(markdown: string) {
  const { header, body } = parseWikiMarkdown(markdown, CardHeaderSchema)
  const { updated_at: updatedAt, body_has_title: bodyHasTitle, note_marker: marker, ...metadata } = header
  const content = bodyHasTitle ? body : body.replace(/^# [^\r\n]*\r?\n\r?\n/, '')
  const noteSection = marker ? splitWikiSection(content, marker, '个人心得') : undefined
  if (marker && !noteSection) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Wiki Markdown personal note section is missing' })
  }
  return {
    ...metadata,
    updatedAt,
    bodyMarkdown: noteSection?.before ?? content,
    personalNote: noteSection?.after ?? null,
  }
}
